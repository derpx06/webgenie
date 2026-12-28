// Every internal link, picture and anchor in the built site must resolve; nothing may load from another site.
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.join(import.meta.dirname, 'out');
const pages = fs.readdirSync(OUT).filter(f => f.endsWith('.html'));
const bad = [];
for (const page of pages) {
  const html = fs.readFileSync(path.join(OUT, page), 'utf8');
  for (const [, tag, ref] of html.matchAll(/<(\w+)[^>]*?\s(?:href|src|srcset|poster)="([^"]+)"/g)) {
    if (/^(https?:|mailto:|data:)/.test(ref)) {
      if (tag !== 'a' && tag !== 'link') bad.push(`${page}: loads ${ref}`);
      continue;
    }
    const [file, anchor] = ref.split('#');
    const target = file === '/' ? 'index.html' : file || page;
    if (!fs.existsSync(path.join(OUT, target))) bad.push(`${page}: ${ref}`);
    else if (anchor && !fs.readFileSync(path.join(OUT, target), 'utf8').includes(`id="${anchor}"`)) bad.push(`${page}: ${ref}`);
  }
}
if (bad.length) {
  console.error(`Broken links:\n  ${bad.join('\n  ')}`);
  process.exit(1);
}
console.log(`${pages.length} pages, all internal links resolve.`);
