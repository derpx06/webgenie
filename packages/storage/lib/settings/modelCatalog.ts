import type { ProviderConfig } from './llmProviders';
import { ProviderTypeEnum } from './types';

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
  const key = config.apiKey?.trim() ?? '';
  const base = (fallback: string) => (config.baseUrl?.trim() || fallback).replace(/\/+$/, '');
  const bearer = { Authorization: `Bearer ${key}` };
  try {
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
        return chatModels(names);
      }
      case ProviderTypeEnum.VertexAI: {
        if (!key) return null;
        // Google's publisher models, readable with an OAuth token (billed to the project in the base URL) or an API key.
        const project = config.baseUrl?.match(/projects\/([^/]+)/)?.[1];
        const headers: Record<string, string> = key.startsWith('ya29.')
          ? { Authorization: `Bearer ${key}`, ...(project ? { 'x-goog-user-project': project } : {}) }
          : { 'x-goog-api-key': key };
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
        return chatModels(names);
      }
      case ProviderTypeEnum.Anthropic: {
        if (!key) return null;
        const body = await getJson(
          'https://api.anthropic.com/v1/models?limit=1000',
          { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
          signal,
        );
        return chatModels(ids(body));
      }
      case ProviderTypeEnum.OpenAI:
        return key ? chatModels(ids(await getJson(`${base('https://api.openai.com/v1')}/models`, bearer, signal))) : null;
      case ProviderTypeEnum.Grok:
        return key ? chatModels(ids(await getJson(`${base('https://api.x.ai/v1')}/models`, bearer, signal))) : null;
      case ProviderTypeEnum.DeepSeek:
        return key ? chatModels(ids(await getJson(`${base('https://api.deepseek.com')}/models`, bearer, signal))) : null;
      case ProviderTypeEnum.Groq:
        return key ? chatModels(ids(await getJson(`${base('https://api.groq.com/openai/v1')}/models`, bearer, signal))) : null;
      case ProviderTypeEnum.Cerebras:
        return key ? chatModels(ids(await getJson(`${base('https://api.cerebras.ai/v1')}/models`, bearer, signal))) : null;
      case ProviderTypeEnum.OpenRouter:
        // The list is public; the key is not needed to read it.
        return chatModels(ids(await getJson(`${base('https://openrouter.ai/api/v1')}/models`, {}, signal)));
      case ProviderTypeEnum.Ollama: {
        const body = await getJson(`${base('http://localhost:11434')}/api/tags`, {}, signal);
        return chatModels(((body.models ?? []) as { name?: string }[]).map(model => model.name ?? ''));
      }
      case ProviderTypeEnum.Llama:
      case ProviderTypeEnum.CustomOpenAI:
        return config.baseUrl ? chatModels(ids(await getJson(`${base('')}/models`, key ? bearer : {}, signal))) : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(url, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new Error(`model list ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

const ids = (body: Record<string, unknown>) => ((body.data ?? []) as { id?: string }[]).map(model => model.id ?? '');

/** Models that are not chat models: embeddings, speech, images, moderation, search and legacy completions. */
const NOT_CHAT = /(embed|tts|whisper|transcribe|audio|realtime|speech|image|imagen|dall-e|veo|moderation|guard|search|davinci|babbage|instruct$|aqa|vision-preview|-live|live-|nano-banana|:batch$)/i;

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
