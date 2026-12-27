// Builds the static site into website/out: the hand-written pages in src/, plus the privacy policy and the changelog
// rendered from the repository's own PRIVACY.md and CHANGELOG.md, so the site never says something the repo does not.
// Run: pnpm site   Preview: pnpm site:serve
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const OUT = path.join(HERE, 'out');
const REPO = 'https://github.com/derpx06/webgenie';
const SITE = 'https://webgenie.derpx06.com';
const STORE = 'https://chromewebstore.google.com/detail/mhagfkijiejnlldapgagkmlgchcpdkki';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version.replace(/^(0\.\d+)\.0$/, '$1').replace(/^0.*/, '$& beta');

const PAGES = [
  { file: 'index.html', nav: 'Home', title: 'WebGenie: an AI assistant that works in your browser', src: 'src/index.html' },
  { file: 'guide.html', nav: 'Guide', title: 'Guide | WebGenie', src: 'src/guide.html' },
  { file: 'privacy.html', nav: 'Privacy', title: 'Privacy policy | WebGenie', md: 'PRIVACY.md' },
  { file: 'changelog.html', nav: 'Changelog', title: 'Changelog | WebGenie', md: 'CHANGELOG.md' },
];

const slug = text => text.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Markdown from the repo: links to other repo files point at GitHub, and every heading gets an anchor. */
const renderMarkdown = file => {
  let md = fs.readFileSync(path.join(ROOT, file), 'utf8');
  // The changelog's file-format boilerplate ("this file", Keep a Changelog) means nothing on a web page.
  if (file === 'CHANGELOG.md') md = md.replace(/^# Changelog\n[\s\S]*?(?=\n## )/, '# Changelog\n\nWhat changed in each version of WebGenie.\n');
  const html = micromark(md, { extensions: [gfm()], htmlExtensions: [gfmHtml()] });
  return html
    .replace(/href="(?!https?:|#|mailto:)([^"]+)"/g, (_, href) => `href="${REPO}/blob/main/${href.replace(/^\.\//, '')}"`)
    .replace(/<h([23])>(.*?)<\/h\1>/g, (_, level, inner) => `<h${level} id="${slug(inner)}">${inner}</h${level}>`);
};

const layout = (page, body) => {
  const home = page.file === 'index.html';
  const at = id => (home ? `#${id}` : `index.html#${id}`);
  const cur = file => (page.file === file ? ' aria-current="page"' : '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title}</title>
<meta name="description" content="WebGenie is a Chrome side-panel assistant that does tasks on websites while you watch, with your own AI key and no WebGenie server.">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#f8f3fa" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#140a1c" media="(prefers-color-scheme: dark)">
<meta property="og:title" content="${page.title}">
<meta property="og:description" content="A Chrome side panel that does tasks on websites while you watch, with your own AI key and no WebGenie server.">
<meta property="og:image" content="${SITE}/assets/webgenie-logo.png">
<meta property="og:url" content="${SITE}/${home ? '' : page.file}">
<link rel="canonical" href="${SITE}/${home ? '' : page.file}">
<link rel="icon" href="assets/icon-128.png">
<link rel="preload" href="assets/geist-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="style.css">
</head>
<body class="${page.md ? 'is-doc' : home ? 'is-home' : 'is-page'}">
<a class="skip" href="#main">Skip to content</a>
<header class="site-head">
  <div class="bar">
    <a class="brand" href="index.html" aria-label="WebGenie home"><img src="assets/icon-128.png" alt="" width="30" height="30"><span>WebGenie</span></a>
    <nav class="site-nav" aria-label="Site">
      <a href="${at('how')}">How it works</a>
      <a href="${at('modes')}">Modes</a>
      <a href="${at('limits')}">Safety</a>
      <a href="guide.html"${cur('guide.html')}>Guide</a>
      <a href="changelog.html"${cur('changelog.html')}>Changelog</a>
    </nav>
    <div class="head-cta">
      <a class="icon-link" href="${REPO}" aria-label="WebGenie on GitHub"><svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg></a>
      <a class="btn btn-primary btn-sm" href="${STORE}">Add to Chrome</a>
    </div>
  </div>
</header>
<main id="main">
${page.md ? `<article class="prose">\n${body}\n</article>` : body}
</main>
<footer class="site-foot">
  <div class="foot-grid">
    <div class="foot-brand">
      <a class="brand" href="index.html"><img src="assets/icon-128.png" alt="" width="26" height="26"><span>WebGenie</span></a>
      <p>A side panel that does the clicking while you watch. Version ${VERSION}, open source under the Apache 2.0 licence.</p>
    </div>
    <nav aria-label="Product"><h2>Product</h2><a href="${STORE}">Chrome Web Store</a><a href="guide.html">Guide</a><a href="changelog.html">Changelog</a></nav>
    <nav aria-label="Trust"><h2>Trust</h2><a href="privacy.html">Privacy policy</a><a href="${at('limits')}">Where it stops</a><a href="${REPO}/security/advisories/new">Report a security issue</a></nav>
    <nav aria-label="Project"><h2>Project</h2><a href="${REPO}">Source code</a><a href="${REPO}/releases">Releases</a><a href="${REPO}/issues/new">Report a problem</a></nav>
  </div>
  <p class="wordmark" aria-hidden="true">WebGenie</p>
</footer>
<script>
{ const h = document.querySelector('.site-head'); const f = () => h.classList.toggle('stuck', scrollY > 16); addEventListener('scroll', f, { passive: true }); f(); }
</script>
</body>
</html>
`;
};

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.cpSync(path.join(HERE, 'assets'), path.join(OUT, 'assets'), { recursive: true });
fs.copyFileSync(path.join(HERE, 'style.css'), path.join(OUT, 'style.css'));
for (const page of PAGES) {
  const body = page.md
    ? renderMarkdown(page.md)
    : fs.readFileSync(path.join(HERE, page.src), 'utf8').replaceAll('{{REPO}}', REPO).replaceAll('{{STORE}}', STORE).replaceAll('{{VERSION}}', VERSION);
  fs.writeFileSync(path.join(OUT, page.file), layout(page, body));
}

fs.writeFileSync(path.join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);
fs.writeFileSync(path.join(OUT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${PAGES.map(p => `  <url><loc>${SITE}/${p.file === 'index.html' ? '' : p.file}</loc></url>`).join('\n')}\n</urlset>\n`);

// Every internal link and anchor must resolve; external links are left to the browser.
const broken = [];
for (const page of PAGES) {
  const html = fs.readFileSync(path.join(OUT, page.file), 'utf8');
  for (const [, ref] of html.matchAll(/(?:href|src|srcset)="([^"]+)"/g)) {
    if (/^(https?:|mailto:)/.test(ref)) continue;
    const [file, anchor] = ref.split('#');
    const target = file || page.file;
    if (!fs.existsSync(path.join(OUT, target))) broken.push(`${page.file}: ${ref}`);
    else if (anchor && !fs.readFileSync(path.join(OUT, target), 'utf8').includes(`id="${anchor}"`)) broken.push(`${page.file}: #${anchor}`);
  }
}
if (broken.length) {
  console.error(`Broken links:\n  ${broken.join('\n  ')}`);
  process.exit(1);
}
console.log(`Built ${PAGES.length} pages into ${path.relative(ROOT, OUT)}/ (version ${VERSION}), all internal links resolve.`);
