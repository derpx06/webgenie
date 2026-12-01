/**
 * A local build's preset model: `pnpm build:vertex` writes dist/dev-seed.json with a Vertex AI provider (a short-lived
 * access token minted from the developer's gcloud credentials) and the agents' models. Each worker start applies a
 * seed newer than the last one applied, so a rebuild refreshes the token. A release build has no such file: the fetch
 * fails and nothing happens. The zip step refuses to package a dist that holds one.
 */
import type { AgentNameEnum} from '@extension/storage';
import { agentModelStore, generalSettingsStore, llmProviderStore, type ProviderConfig } from '@extension/storage';
import { createLogger } from './log';

const logger = createLogger('DevSeed');
const APPLIED_KEY = 'dev-seed-applied-at';

interface DevSeed {
  createdAt: number;
  providerId: string;
  provider: ProviderConfig;
  agents: Partial<Record<AgentNameEnum, { modelName: string; temperature: number; topP: number }>>;
}

export async function applyDevSeed(): Promise<void> {
  let seed: DevSeed;
  try {
    const response = await fetch(chrome.runtime.getURL('dev-seed.json'));
    if (!response.ok) return;
    seed = (await response.json()) as DevSeed;
  } catch {
    return; // no seed: a normal build
  }
  const applied = Number((await chrome.storage.local.get(APPLIED_KEY))[APPLIED_KEY] ?? 0);
  if (!seed?.createdAt || seed.createdAt <= applied) return;

  await llmProviderStore.setProvider(seed.providerId, seed.provider);
  for (const [agent, model] of Object.entries(seed.agents)) {
    if (!model) continue;
    await agentModelStore.setAgentModel(agent as AgentNameEnum, {
      provider: seed.providerId,
      modelName: model.modelName,
      parameters: { temperature: model.temperature, topP: model.topP },
    });
  }
  // A local developer build: its owner has read the notice (a release build has no seed and still shows it).
  const general = await generalSettingsStore.getSettings();
  if (!general.dataDisclosureAcceptedAt) await generalSettingsStore.updateSettings({ dataDisclosureAcceptedAt: Date.now() });
  await chrome.storage.local.set({ [APPLIED_KEY]: seed.createdAt });
  logger.info(`preset ${seed.provider.name} applied (${Object.keys(seed.agents).join(', ')})`);
}
