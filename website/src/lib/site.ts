import fs from 'node:fs';
import path from 'node:path';

export const REPO = 'https://github.com/derpx06/webgenie';
export const STORE = 'https://chromewebstore.google.com/detail/mhagfkijiejnlldapgagkmlgchcpdkki';
/** The repository: the site is always run from website/. */
export const ROOT = path.resolve(process.cwd(), '..');
export const VERSION: string = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  .version.replace(/^(0\.\d+)\.0$/, '$1')
  .replace(/^0.*/, '$& beta');
