import type { ProviderConfig } from './llmProviders';

/**
 * How a key for Google's cloud (Vertex AI) is used. Four kinds arrive in the same field: an API key, an access token
 * (`ya29.…`, gone after an hour), and the JSON of a service account key or of gcloud's own login, which give a fresh
 * access token whenever one is needed.
 */
interface GoogleLogin {
  type?: string;
  project_id?: string;
  quota_project_id?: string;
  client_email?: string;
  private_key?: string;
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
}

/** Always Google's own address: a pasted file must not be able to name where its key is sent. */
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** The JSON login in a key field; null when the field holds a plain key or a file that cannot sign in. */
export function googleLogin(key: string): GoogleLogin | null {
  if (!key.trim().startsWith('{')) return null;
  try {
    const login = JSON.parse(key) as GoogleLogin;
    return (login.client_email && login.private_key) || (login.client_id && login.client_secret && login.refresh_token) ? login : null;
  } catch {
    return null;
  }
}

/** Whether calls are made as an account (on a project's own address) and not with an API key (on the shared one). */
export const isGoogleAccount = (key: string): boolean => key.startsWith('ya29.') || key.trim().startsWith('{');

/**
 * The project and location of a Vertex AI service, from whatever is in its endpoint field: a full address, a console
 * address (`?project=`), a regional host, or the project ID alone. The project of a JSON login is the fallback, and
 * `global` the location: the current Gemini models are offered there first, and in some regions not at all.
 */
export function googleTarget(config: Pick<ProviderConfig, 'apiKey' | 'baseUrl'>): { project?: string; location: string } {
  const text = config.baseUrl?.trim() ?? '';
  const login = googleLogin(config.apiKey ?? '');
  const named = (/projects\/([^/?#\s]+)/.exec(text) ?? /[?&]project=([^&#\s]+)/.exec(text) ?? /^((?:[a-z][a-z0-9.-]*:)?[a-z][a-z0-9-]{4,28}[a-z0-9])$/.exec(text))?.[1];
  const project = named && named !== 'YOUR_PROJECT_ID' ? decodeURIComponent(named) : (login?.project_id ?? login?.quota_project_id);
  const location = (/locations\/([^/?#\s]+)/.exec(text) ?? /^https?:\/\/([a-z]+-[a-z]+\d+)-aiplatform\./.exec(text))?.[1] ?? 'global';
  return { project, location };
}

const base64Url = (data: string | ArrayBuffer): string => {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** The signed statement a service account trades for an access token (RFC 7523). */
async function signedAssertion(login: GoogleLogin): Promise<string> {
  const pem = (login.private_key ?? '').replace(/-----[^-]+-----|\s/g, '');
  const der = Uint8Array.from(atob(pem), char => char.charCodeAt(0));
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('pkcs8', der, algorithm, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: login.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: TOKEN_URL, iat: now, exp: now + 3600 };
  const unsigned = `${base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64Url(JSON.stringify(claims))}`;
  return `${unsigned}.${base64Url(await crypto.subtle.sign(algorithm.name, key, new TextEncoder().encode(unsigned)))}`;
}

const tokens = new Map<string, { expires: number; token: Promise<string> }>();

/** An access token for a `ya29.` key (itself) or a JSON login (kept until five minutes before it runs out). */
export async function googleAccessToken(key: string): Promise<string> {
  const login = googleLogin(key);
  if (!login) {
    if (key.startsWith('ya29.')) return key;
    throw new Error('Google authentication failed: this is not a service account key file.');
  }
  const known = tokens.get(key);
  if (known && known.expires > Date.now()) return known.token;
  const entry = { expires: Date.now() + 60_000, token: Promise.resolve('') };
  entry.token = (async () => {
    const grant: Record<string, string> = login.private_key
      ? { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signedAssertion(login) }
      : { grant_type: 'refresh_token', client_id: login.client_id!, client_secret: login.client_secret!, refresh_token: login.refresh_token! };
    const reply = await fetch(TOKEN_URL, { method: 'POST', body: new URLSearchParams(grant), signal: AbortSignal.timeout(15_000) });
    const body = (await reply.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!reply.ok || !body.access_token) {
      const why = body.error_description || body.error || 'no reason given';
      // 5xx is Google being away, not a bad key: worded so that it is tried again.
      throw new Error(reply.status >= 500 ? `Google sign-in is unavailable (${reply.status}): ${why}` : `Google authentication failed (${reply.status}): ${why}`);
    }
    entry.expires = Date.now() + ((body.expires_in ?? 3600) - 300) * 1000;
    return body.access_token;
  })();
  tokens.set(key, entry);
  // A failed sign-in is not kept: the next call tries again.
  entry.token.catch(() => tokens.get(key) === entry && tokens.delete(key));
  return entry.token;
}
