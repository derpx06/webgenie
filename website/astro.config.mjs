import { defineConfig } from 'astro/config';

// Static pages with their old addresses (guide.html, privacy.html), written to website/out.
export default defineConfig({
  site: 'https://webgenie.derpx06.com',
  outDir: './out',
  build: { format: 'file', assets: 'build' },
  server: { port: 4330 },
  devToolbar: { enabled: false },
});
