import fs from 'node:fs';
import path from 'node:path';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { REPO, ROOT } from './site';

const slug = (text: string) => text.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The repository's own PRIVACY.md and CHANGELOG.md, so the site never says something the repo does not. Links to other repo files point at GitHub, and every heading gets an anchor. */
export const renderMarkdown = (file: string) => {
  let md = fs.readFileSync(path.join(ROOT, file), 'utf8');
  // The changelog's file-format boilerplate ("this file", Keep a Changelog) means nothing on a web page.
  if (file === 'CHANGELOG.md') md = md.replace(/^# Changelog\n[\s\S]*?(?=\n## )/, '# Changelog\n\nWhat changed in each version of WebGenie.\n');
  return micromark(md, { extensions: [gfm()], htmlExtensions: [gfmHtml()] })
    .replace(/href="(?!https?:|#|mailto:)([^"]+)"/g, (_, href) => `href="${REPO}/blob/main/${href.replace(/^\.\//, '')}"`)
    .replace(/<h([23])>(.*?)<\/h\1>/g, (_, level, inner) => `<h${level} id="${slug(inner)}">${inner}</h${level}>`);
};
