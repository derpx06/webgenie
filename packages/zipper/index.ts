import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { zipBundle } from './lib/zip-bundle';

const YYYYMMDD = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const HHmmss = new Date().toISOString().slice(11, 19).replace(/:/g, '');
const fileName = `extension-${YYYYMMDD}-${HHmmss}`;

// A dist preset by `pnpm seed:vertex` holds an access token: it is for local use and must never be packaged.
if (existsSync(resolve(__dirname, '../../dist/dev-seed.json'))) {
  throw new Error('dist/dev-seed.json holds a credential from pnpm seed:vertex. Run pnpm build (without the preset) before zipping.');
}

// package the root dist file
zipBundle({
  distDirectory: resolve(__dirname, '../../dist'),
  buildDirectory: resolve(__dirname, '../../dist-zip'),
  archiveName: process.env.__FIREFOX__ ? `${fileName}.xpi` : `${fileName}.zip`,
});
