import { expect, it } from 'vitest';
import type { GeneralSettingsConfig } from '@extension/storage';
import { applyTracingEnv } from '../tracing-env';

it('stops LangSmith tracing when it is turned off, not only starts it when it is on', () => {
  const traced = () => Object.keys(process.env).filter(name => /^LANG(SMITH|CHAIN)_/.test(name));
  const settings = { enableTracing: true, langsmithApiKey: 'key-1' } as GeneralSettingsConfig;
  applyTracingEnv(settings);
  expect(process.env.LANGCHAIN_TRACING_V2).toBe('true');
  expect(process.env.LANGSMITH_API_KEY).toBe('key-1');
  applyTracingEnv({ ...settings, enableTracing: false });
  expect(traced()).toEqual([]);
  applyTracingEnv(settings);
  applyTracingEnv(undefined);
  expect(traced()).toEqual([]);
});
