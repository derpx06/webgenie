import { googleAccessToken, googleTarget, isGoogleAccount } from './googleAuth';
import type { ProviderConfig } from './llmProviders';
import { llmProviderModelNames, ProviderTypeEnum } from './types';

/** How a service answered the check of a key or an address. */
export type ProviderCheck =
  | { status: 'ok'; models: string[] }
  /** rejected: it refused the key. denied: the key (or, for Ollama, this extension) may not use it. notFound: nothing like an AI service at that address. busy: over a limit or out of credit. unchecked: no check exists for this service. */
  | { status: 'rejected' | 'denied' | 'notFound' | 'busy' | 'unreachable' | 'unchecked'; /** The service's own reason, with the key taken out. */ detail?: string };

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail?: string,
  ) {
    super(`model list ${status}`);
  }
}

/** Checks a key and address by reading the service's model list. Nothing goes anywhere but that service. */
export async function checkProvider(providerType: ProviderTypeEnum | undefined, config: ProviderConfig): Promise<ProviderCheck> {
  try {
    if (providerType === ProviderTypeEnum.VertexAI && config.apiKey?.trim()) {
      const missing = await probeVertex(config);
      const listed = await readModels(providerType, config).catch(() => null);
      const names = (listed && chatModels(listed)) ?? llmProviderModelNames[ProviderTypeEnum.VertexAI];
      return { status: 'ok', models: names.filter(name => !missing.includes(name)) };
    }
    const models = await readModels(providerType, config);
    if (!models) return { status: 'unchecked' };
    // Ollama answers a page's reads and still refuses its posts, which is what a task sends, unless OLLAMA_ORIGINS
    // names the extension. An empty post is refused (403) or turned down as empty (400) without running anything.
    if (providerType === ProviderTypeEnum.Ollama) {
      const url = `${cleanBaseUrl(providerType, config.baseUrl) || OLLAMA_URL}/api/show`;
      const reply = await fetch(url, { method: 'POST', body: '{}', signal: AbortSignal.timeout(10_000) });
      if (reply.status === 403) return { status: 'denied' };
    }
    return { status: 'ok', models: chatModels(models) ?? [] };
  } catch (error) {
    if (error instanceof SyntaxError) return { status: 'notFound' }; // a web page, not an API
    const status = error instanceof HttpError ? error.status : 0;
    const detail = error instanceof HttpError ? error.detail : undefined;
    // Google and xAI answer a wrong key with 400, not 401; Google sends other refusals (a country it does not serve) as 400 too.
    const google = providerType === ProviderTypeEnum.Gemini || providerType === ProviderTypeEnum.VertexAI;
    if (status === 401 || (status === 400 && (detail ? /api[ _]?key/i.test(detail) : google))) return { status: 'rejected', detail };
    if (status === 403 || (status === 400 && google)) return { status: 'denied', detail };
    if (status === 402 || status === 429) return { status: 'busy', detail };
    if (status >= 400 && status < 500) return { status: 'notFound', detail };
    return { status: 'unreachable', detail };
  }
}

/**
 * Asks Vertex AI to count the tokens of one word, on the address and with the sign-in a task uses, without running a
 * model. The model list alone proved nothing: Google does not document it for API keys, and an account may read it with
 * no right to run a model in the project. Returns the recommended models this project and location do not have; throws
 * when the call is refused, or when they have none.
 */
async function probeVertex(config: ProviderConfig): Promise<string[]> {
  const key = config.apiKey.trim();
  const account = isGoogleAccount(key);
  const { project, location } = googleTarget(config);
  const host = account && location !== 'global' ? `${location}-aiplatform.googleapis.com` : 'aiplatform.googleapis.com';
  const headers = await vertexHeaders(key);
  const missing: string[] = [];
  for (const model of llmProviderModelNames[ProviderTypeEnum.VertexAI]) {
    try {
      await getJson(`https://${host}/v1/${account ? `projects/${project}/locations/${location}/` : ''}publishers/google/models/${model}:countTokens`, headers, undefined, {
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      });
      return missing;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      missing.push(model);
      if (missing.length === llmProviderModelNames[ProviderTypeEnum.VertexAI].length) throw error;
    }
  }
  return missing;
}

async function vertexHeaders(key: string): Promise<Record<string, string>> {
  if (!isGoogleAccount(key)) return { 'x-goog-api-key': key };
  const token = await googleAccessToken(key).catch((error: Error) => {
    throw /authentication failed|key data|pkcs8|decode/i.test(`${error.name} ${error.message}`) || error.name === 'DataError' ? new HttpError(401, error.message) : error;
  });
  return { Authorization: `Bearer ${token}` };
}

const OLLAMA_URL = 'http://localhost:11434';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1';

/** An address as the agent needs it: the base, without the path of one call that people copy along with it. */
export function cleanBaseUrl(providerType: ProviderTypeEnum | undefined, baseUrl: string | undefined): string {
  const url = (baseUrl ?? '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  return providerType === ProviderTypeEnum.Ollama ? url.replace(/\/(v1|api)$/i, '') : url;
}

/**
 * The models a provider offers today, read from its own list endpoint with the user's key. A hard-coded list went stale
 * as providers retired models (gemini-2.5-flash and gemini-3-pro-preview began answering 404), so the options page
 * refreshes each provider's list from here and keeps the built-in one only as a fallback.
 *
 * Returns null when the provider has no list endpoint the key can read (Azure deployments are the user's own; Bedrock's
 * list needs a separately signed control-plane call) or the request fails; the caller then keeps what it has.
 */
export async function fetchProviderModels(
  providerType: ProviderTypeEnum | undefined,
  config: ProviderConfig,
  signal?: AbortSignal,
): Promise<string[] | null> {
  try {
    const models = await readModels(providerType, config, signal);
    return models && chatModels(models);
  } catch {
    return null;
  }
}

/** Every model the provider lists, or null when it has no list to read. Throws when the provider refuses or is away. */
async function readModels(providerType: ProviderTypeEnum | undefined, config: ProviderConfig, signal?: AbortSignal): Promise<string[] | null> {
  const key = config.apiKey?.trim() ?? '';
  const base = (fallback: string) => cleanBaseUrl(providerType, config.baseUrl) || fallback;
  const bearer = { Authorization: `Bearer ${key}` };
  switch (providerType) {
    case ProviderTypeEnum.Gemini: {
      if (!key) return null;
      const names: string[] = [];
      let pageToken = '';
      do {
        const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const body = await getJson(url, { 'x-goog-api-key': key }, signal);
        for (const model of (body.models ?? []) as { name?: string; supportedGenerationMethods?: string[] }[]) {
          if (model.name && model.supportedGenerationMethods?.includes('generateContent')) names.push(model.name.replace(/^models\//, ''));
        }
        pageToken = String(body.nextPageToken ?? '');
      } while (pageToken);
      return names;
    }
    case ProviderTypeEnum.VertexAI: {
      if (!key) return null;
      // Google's publisher models; an account's reads are billed to the project in the endpoint.
      const { project } = googleTarget(config);
      const headers = { ...(await vertexHeaders(key)), ...(isGoogleAccount(key) && project ? { 'x-goog-user-project': project } : {}) };
      const names: string[] = [];
      let pageToken = '';
      do {
        const url = `https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const body = await getJson(url, headers, signal);
        for (const model of (body.publisherModels ?? []) as { name?: string }[]) {
          const name = model.name?.split('/').pop() ?? '';
          if (name.startsWith('gemini-')) names.push(name);
        }
        pageToken = String(body.nextPageToken ?? '');
      } while (pageToken);
      return names;
    }
    case ProviderTypeEnum.Anthropic: {
      if (!key) return null;
      const body = await getJson(
        'https://api.anthropic.com/v1/models?limit=1000',
        { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
        signal,
      );
      return ids(body);
    }
    case ProviderTypeEnum.OpenAI:
      return key ? ids(await getJson(`${base('https://api.openai.com/v1')}/models`, bearer, signal)) : null;
    case ProviderTypeEnum.Grok:
      return key ? ids(await getJson(`${base('https://api.x.ai/v1')}/models`, bearer, signal)) : null;
    case ProviderTypeEnum.DeepSeek:
      return key ? ids(await getJson(`${base('https://api.deepseek.com')}/models`, bearer, signal)) : null;
    case ProviderTypeEnum.Groq:
      return key ? ids(await getJson(`${base('https://api.groq.com/openai/v1')}/models`, bearer, signal)) : null;
    case ProviderTypeEnum.Cerebras:
      return key ? ids(await getJson(`${base('https://api.cerebras.ai/v1')}/models`, bearer, signal)) : null;
    case ProviderTypeEnum.OpenRouter:
      // The list is public and says nothing about the key, so a wrong key looked fine until the first task.
      if (key && base(OPENROUTER_URL).startsWith('https://openrouter.ai/')) {
        await getJson(`${base(OPENROUTER_URL)}/key`, bearer, signal).catch(error => {
          if (error instanceof HttpError && error.status === 401) throw error;
        });
      }
      return ids(await getJson(`${base(OPENROUTER_URL)}/models`, {}, signal));
    case ProviderTypeEnum.Ollama: {
      const body = await getJson(`${base(OLLAMA_URL)}/api/tags`, {}, signal);
      return ((body.models ?? []) as { name?: string }[]).map(model => model.name ?? '');
    }
    case ProviderTypeEnum.Llama:
    case ProviderTypeEnum.CustomOpenAI:
      return config.baseUrl ? ids(await getJson(`${base('')}/models`, key ? bearer : {}, signal)) : null;
    default:
      return null;
  }
}

async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal, post?: unknown): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(url, {
    ...(post ? { method: 'POST', body: JSON.stringify(post) } : {}),
    headers: post ? { ...headers, 'content-type': 'application/json' } : headers,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new HttpError(response.status, await refusalReason(response, Object.values(headers)));
  return (await response.json()) as Record<string, unknown>;
}

/** The reason a service gives for refusing, short and without the key, which some of them repeat. */
async function refusalReason(response: Response, sent: string[]): Promise<string | undefined> {
  const body = (await response.json().catch(() => null)) as { error?: { message?: unknown } | string; message?: unknown } | null;
  const said = typeof body?.error === 'object' ? body.error?.message : (body?.error ?? body?.message);
  if (typeof said !== 'string' || !said.trim()) return undefined;
  const clean = sent.map(value => value.replace(/^Bearer /, '')).filter(value => value.length > 7).reduce((text, value) => text.split(value).join('…'), said);
  // Several services echo a masked key ("sk-ab***yz"): not worth keeping either.
  const flat = clean.replace(/\S*\*{3,}\S*/g, '…').replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? `${flat.slice(0, 219)}…` : flat;
}

const ids = (body: Record<string, unknown>) => ((body.data ?? []) as { id?: string }[]).map(model => model.id ?? '');

/** Models that cannot run a task: embeddings, speech, music, images, video, moderation, search, legacy completions, robots, and whole agents sold as models. */
const NOT_CHAT = /(embed|tts|whisper|transcribe|audio|realtime|speech|image|imagen|dall-e|veo|moderation|guard|(?<!re)search|davinci|babbage|^gpt-3\.5-turbo-instruct|aqa|vision-preview|-live|live-|nano-banana|lyria|sora|gemini-omni|robotics|computer-use|deep-research|antigravity|:batch$)/i;

/** Chat models only, each once, newest-looking first (higher version numbers sort first). */
export function chatModels(names: string[]): string[] | null {
  const kept = [...new Set(names.map(name => name.trim()).filter(name => name && !NOT_CHAT.test(name)))];
  if (kept.length === 0) return null;
  return kept.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

/**
 * The list to show: the built-in recommended models the provider still offers, in their recommended order, then every
 * other model it offers. A recommended name the provider no longer lists drops out instead of failing a task later.
 */
export function mergeModelLists(recommended: readonly string[], live: readonly string[]): string[] {
  const offered = new Set(live);
  const first = recommended.filter(name => offered.has(name));
  return [...first, ...live.filter(name => !first.includes(name))];
}

/** The service's list with the user's edits: the IDs they typed first, without the ones they took off. */
export function withModelEdits(names: readonly string[], edits: Pick<ProviderConfig, 'addedModels' | 'hiddenModels'>): string[] {
  const added = (edits.addedModels ?? []).filter(name => !names.includes(name));
  return [...added, ...names.filter(name => !edits.hiddenModels?.includes(name))];
}
