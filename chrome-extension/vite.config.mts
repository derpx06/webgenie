import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { defineConfig, type PluginOption, loadEnv } from "vite";
import libAssetsPlugin from '@laynezh/vite-plugin-lib-assets';
import makeManifestPlugin from './utils/plugins/make-manifest-plugin';
import { watchPublicPlugin, watchRebuildPlugin } from '@extension/hmr';
import { isDev, isProduction, watchOption } from '@extension/vite-config';

const rootDir = resolve(__dirname);
const srcDir = resolve(rootDir, 'src');

const outDir = resolve(rootDir, '..', 'dist');

export default defineConfig(({ mode }) => {
  // Load environment variables from the parent directory
  const env = loadEnv(mode, resolve(rootDir, '..'), 'VITE_');
  
  return {
  resolve: {
    alias: {
      '@root': rootDir,
      '@src': srcDir,
      '@assets': resolve(srcDir, 'assets'),
      '@smithy/shared-ini-file-loader': resolve(srcDir, 'background/agent/mocks/bedrock-fix.ts'),
      '@aws-sdk/credential-provider-node': resolve(srcDir, 'background/agent/mocks/bedrock-fix.ts'),
      'node:async_hooks': resolve(srcDir, 'background/agent/mocks/async-hooks-mock.ts'),
      'async_hooks': resolve(srcDir, 'background/agent/mocks/async-hooks-mock.ts'),
    },
    conditions: ['browser', 'module', 'import', 'default'],
    mainFields: ['browser', 'module', 'main']
  },
  server: {
    // Restrict CORS to only allow localhost
    cors: {
      origin: ['http://localhost:5173', 'http://localhost:3000'],
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      credentials: true
    },
    host: 'localhost',
    sourcemapIgnoreList: false,
  },
  plugins: [
    // Tests transform modules for Node, which skips package.json "browser" maps; the AWS SDK's maps swap in its browser
    // runtime (fetch, no shared config files), so tests follow them as the extension bundle does.
    ...(process.env.VITEST ? [{
      name: 'aws-browser-map',
      enforce: 'pre',
      resolveId(source: string, importer?: string) {
        const pkg = importer?.match(/^(.*\/node_modules\/@(?:aws-sdk|smithy)\/[^/]+)\//)?.[1];
        if (!pkg || !source.startsWith('.')) return null;
        const browser = JSON.parse(readFileSync(resolve(pkg, 'package.json'), 'utf8')).browser;
        if (!browser || typeof browser !== 'object') return null;
        const key = './' + relative(pkg, resolve(importer!, '..', source)).replace(/\.js$/, '');
        const mapped = browser[key] ?? browser[key + '.js'];
        return typeof mapped === 'string' ? resolve(pkg, mapped.endsWith('.js') ? mapped : mapped + '.js') : null;
      },
    } as PluginOption] : []),
    libAssetsPlugin({
      outputPath: outDir,
    }) as PluginOption,
    watchPublicPlugin(),
    makeManifestPlugin({ outDir }),
    isDev && watchRebuildPlugin({ reload: true, id: 'chrome-extension-hmr' }),
  ],
  publicDir: resolve(rootDir, 'public'),
  build: {
    lib: {
      formats: ['iife'],
      entry: resolve(__dirname, 'src/background/index.ts'),
      name: 'BackgroundScript',
      fileName: 'background',
    },
    outDir,
    emptyOutDir: false,
    sourcemap: isDev,
    minify: isProduction,
    reportCompressedSize: isProduction,
    watch: watchOption,
    rollupOptions: {
      external: [
        'chrome',
        // 'chromium-bidi/lib/cjs/bidiMapper/BidiMapper.js'
      ],
    },
  },

  define: {
    'import.meta.env.DEV': isDev,
    'import.meta.env.VITE_POSTHOG_API_KEY': JSON.stringify(env.VITE_POSTHOG_API_KEY || process.env.VITE_POSTHOG_API_KEY || ''),
  },

  envDir: '../',
  envPrefix: 'VITE_',

  // The content script's pure helpers (overlay geometry, easing, stage colours) and the e2e harness's own pure helpers
  // are unit tested here: this is the only package with a test runner.
  test: {
    include: ['src/**/*.test.ts', '../pages/content/src/**/*.test.ts', 'e2e/**/*.test.mjs'],
    // The AWS SDK's browser build imports without file extensions; Vite resolves those, Node does not, so the Bedrock
    // adapter is run through Vite exactly as in the bundle.
    server: { deps: { inline: [/@smithy\//, /@aws-sdk\//, /@aws-crypto\//, /@langchain\/aws/] } },
  },
  };
});
