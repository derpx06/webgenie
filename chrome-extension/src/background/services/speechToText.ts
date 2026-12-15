import { HumanMessage } from '@langchain/core/messages';
import { AgentNameEnum, agentModelStore, getLlmCapabilities, speechToTextModelStore, type ProviderConfig } from '@extension/storage';
import { t } from '@extension/i18n';
import { createChatModel } from '../agent/helper';
import { invokeLLM } from '../agent/agents/base';

const TRANSCRIPTION_PROMPT = [
  'Transcribe the speech in this audio exactly.',
  '- Output only the transcribed text, with no commentary or formatting.',
  '- Keep the casing and punctuation as spoken.',
  '- If there is no speech, output nothing.',
].join('\n');

const hearsAudio = (providers: Record<string, ProviderConfig>, c?: { provider: string; modelName: string }) =>
  !!c?.modelName && !!providers[c.provider] && getLlmCapabilities(providers[c.provider].type ?? c.provider, c.modelName).audioInput;

/**
 * The model chosen for voice input, or else the first agent model that takes audio (Gemini and Vertex AI do), so the
 * microphone works without a separate choice.
 */
async function voiceModel(providers: Record<string, ProviderConfig>) {
  const chosen = await speechToTextModelStore.getSpeechToTextModel();
  if (hearsAudio(providers, chosen)) return chosen!;
  for (const agent of [AgentNameEnum.Navigator, AgentNameEnum.Planner, AgentNameEnum.Fallback]) {
    const model = await agentModelStore.getAgentModel(agent);
    if (hearsAudio(providers, model)) return { provider: model!.provider, modelName: model!.modelName };
  }
  return undefined;
}

/** Transcribes recorded audio with the configured speech-to-text model. Any provider marked audio-capable works. */
export async function transcribeAudio(
  providers: Record<string, ProviderConfig>,
  base64Audio: string,
  mimeType = 'audio/webm',
): Promise<string> {
  const config = await voiceModel(providers);
  if (!config) throw new Error(t('chat_stt_model_notFound'));
  const provider = providers[config.provider];

  const model = createChatModel(provider, {
    provider: config.provider,
    modelName: config.modelName,
    parameters: { temperature: 0.1, topP: 0.8 },
    reasoningEffort: 'minimal',
  });
  const message = new HumanMessage({
    content: [
      { type: 'text', text: TRANSCRIPTION_PROMPT },
      { type: 'media', data: base64Audio, mimeType },
    ],
  });
  const response = await invokeLLM(model, [message], { component: 'SpeechToText', model: config.modelName });
  return response.text.trim();
}
