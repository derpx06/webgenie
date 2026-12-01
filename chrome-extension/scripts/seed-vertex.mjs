#!/usr/bin/env node
/**
 * Presets a local build on Vertex AI: writes dist/dev-seed.json with a Vertex provider and the agents' models, which the
 * extension applies on its next start (src/background/dev-seed.ts). The access token is minted by gcloud and lasts
 * about an hour; run `pnpm seed:vertex` again (or `pnpm build:vertex`) and reload the extension for a fresh one.
 *
 *   VERTEX_ADC=<credentials file path>   mint from that file (handed to gcloud by path, never read here); default: gcloud login
 *   VERTEX_PROJECT=<id>                  default: gcloud's configured project
 *   VERTEX_LOCATION=global               default global (spreads load across regions: fewer 429s at busy times)
 *   VERTEX_MODEL / VERTEX_PLANNER_MODEL / VERTEX_FALLBACK_MODEL
 *
 * The file holds a credential: `pnpm zip` refuses a dist that contains it. Never commit or share such a build.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dist = resolve(import.meta.dirname, '../../dist');
if (!existsSync(resolve(dist, 'manifest.json'))) {
  console.error('No build in dist/. Run pnpm build first (or pnpm build:vertex).');
  process.exit(1);
}
// Output is captured and never printed: it is an access token.
const run = (args, env = process.env) => execFileSync('gcloud', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
const adc = process.env.VERTEX_ADC ?? process.env.E2E_ADC;
const token = adc
  ? run(['auth', 'application-default', 'print-access-token'], { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: adc })
  : run(['auth', 'print-access-token']);
if (!token.startsWith('ya29.')) {
  console.error('gcloud did not return an access token. Check `gcloud auth login` or VERTEX_ADC.');
  process.exit(1);
}
const project = process.env.VERTEX_PROJECT ?? process.env.E2E_PROJECT ?? run(['config', 'get-value', 'project']);
const location = process.env.VERTEX_LOCATION ?? 'global';
const model = process.env.VERTEX_MODEL ?? 'gemini-3.5-flash-lite';
const plannerModel = process.env.VERTEX_PLANNER_MODEL ?? model;
// A different model for busy times: it has its own capacity, so a 429 on the main one rarely hits both.
const fallbackModel = process.env.VERTEX_FALLBACK_MODEL ?? 'gemini-3.5-flash';
const models = [...new Set([model, plannerModel, fallbackModel, 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview'])];

const seed = {
  createdAt: Date.now(),
  providerId: 'vertex_ai',
  provider: {
    type: 'vertex_ai',
    name: 'Google Vertex AI',
    apiKey: token,
    baseUrl: `https://${location === 'global' ? '' : `${location}-`}aiplatform.googleapis.com/v1/projects/${project}/locations/${location}`,
    modelNames: models,
    createdAt: Date.now(),
  },
  agents: {
    navigator: { modelName: model, temperature: 0.3, topP: 0.85 },
    planner: { modelName: plannerModel, temperature: 0.7, topP: 0.9 },
    fallback: { modelName: fallbackModel, temperature: 0.3, topP: 0.85 },
  },
};
writeFileSync(resolve(dist, 'dev-seed.json'), JSON.stringify(seed));
console.log(`Preset written: Vertex AI (${project}, ${location}), navigator/planner ${model}${plannerModel !== model ? `/${plannerModel}` : ''}, backup ${fallbackModel}.`);
console.log('Token lasts about an hour. Reload the extension in chrome://extensions to apply it.');
