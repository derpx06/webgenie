import type { GeneralSettingsConfig } from '@extension/storage';

/**
 * LangChain reads these on every call and traces whenever they are set, with or without our own tracer. They live as long
 * as the worker, so turning tracing off has to take them away, or prompts keep going to LangSmith until it restarts.
 */
export function applyTracingEnv(settings?: GeneralSettingsConfig): void {
  const env = globalThis.process?.env;
  if (!env) return;
  const on = !!(settings?.enableTracing && settings.langsmithApiKey);
  const project = settings?.langsmithProject || 'web-surfer';
  const values: Record<string, string | undefined> = {
    LANGSMITH_TRACING: 'true',
    LANGSMITH_ENDPOINT: settings?.langsmithEndpoint || 'https://api.smith.langchain.com',
    LANGSMITH_API_KEY: settings?.langsmithApiKey,
    LANGSMITH_PROJECT: project,
    LANGCHAIN_TRACING_V2: 'true',
    LANGCHAIN_API_KEY: settings?.langsmithApiKey,
    LANGCHAIN_PROJECT: project,
    LANGCHAIN_CALLBACKS_BACKGROUND: 'false',
  };
  for (const [name, value] of Object.entries(values)) {
    if (on && value) env[name] = value;
    else delete env[name];
  }
}
