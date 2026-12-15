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
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const PAGES = [
  { file: 'index.html', nav: 'Home', title: 'WebGenie: an AI assistant that works in your browser', src: 'src/index.html' },
  { file: 'guide.html', nav: 'Guide', title: 'Guide | WebGenie', src: 'src/guide.html' },
  { file: 'privacy.html', nav: 'Privacy', title: 'Privacy policy | WebGenie', md: 'PRIVACY.md' },
  { file: 'changelog.html', nav: 'Changelog', title: 'Changelog | WebGenie', md: 'CHANGELOG.md' },
];

const slug = text => text.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Markdown from the repo: links to other repo files point at GitHub, and every heading gets an anchor. */
const renderMarkdown = file => {
  const html = micromark(fs.readFileSync(path.join(ROOT, file), 'utf8'), { extensions: [gfm()], htmlExtensions: [gfmHtml()] });
  return html
    .replace(/href="(?!https?:|#|mailto:)([^"]+)"/g, (_, href) => `href="${REPO}/blob/main/${href.replace(/^\.\//, '')}"`)
    .replace(/<h([23])>(.*?)<\/h\1>/g, (_, level, inner) => `<h${level} id="${slug(inner)}">${inner}</h${level}>`);
};

const layout = (page, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title}</title>
<meta name="description" content="WebGenie is a Chrome side-panel assistant that does tasks on websites while you watch, with your own AI key and no WebGenie server.">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#151412" media="(prefers-color-scheme: dark)">
<meta property="og:title" content="${page.title}">
<meta property="og:description" content="A Chrome side panel that does tasks on websites while you watch, with your own AI key and no WebGenie server.">
<meta property="og:image" content="${SITE}/assets/webgenie-logo.png">
<meta property="og:url" content="${SITE}/${page.file === 'index.html' ? '' : page.file}">
<link rel="canonical" href="${SITE}/${page.file === 'index.html' ? '' : page.file}">
<link rel="icon" href="assets/icon-128.png">
<link rel="stylesheet" href="style.css">
</head>
<body class="${page.md ? 'is-doc' : page.file === 'index.html' ? 'is-home' : ''}">
<a class="skip" href="#main">Skip to content</a>
<header class="site-head">
  <div class="bar">
    <a class="brand" href="index.html"><img src="assets/icon-128.png" alt="" width="28" height="28">WebGenie</a>
    <nav aria-label="Site">
    ${PAGES.filter(p => p.file !== 'index.html').map(p => `<a href="${p.file}"${p === page ? ' aria-current="page"' : ''}>${p.nav}</a>`).join('')}
    </nav>
    <div class="head-cta"><a class="btn btn-sm btn-ghost" href="${REPO}">GitHub</a><a class="btn btn-sm btn-primary" href="index.html#install">Install</a></div>
  </div>
</header>
<main id="main">
${page.md ? `<article class="prose">\n${body}\n</article>` : body}
</main>
<footer class="site-foot">
  <div>
    <a class="brand" href="index.html"><img src="assets/icon-128.png" alt="" width="22" height="22">WebGenie</a>
    <p>Version ${VERSION}. Open source under the Apache 2.0 licence.</p>
  </div>
  <nav aria-label="Footer">
    <a href="guide.html">Guide</a>
    <a href="privacy.html">Privacy</a>
    <a href="changelog.html">Changelog</a>
    <a href="${REPO}">Source code</a>
    <a href="${REPO}/issues/new">Report a problem</a>
    <a href="${REPO}/security/advisories/new">Report a security issue</a>
  </nav>
</footer>
<script>addEventListener('scroll',()=>document.querySelector('.site-head').classList.toggle('stuck',scrollY>24),{passive:true})</script>
</body>
</html>
`;

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.cpSync(path.join(HERE, 'assets'), path.join(OUT, 'assets'), { recursive: true });
fs.copyFileSync(path.join(HERE, 'style.css'), path.join(OUT, 'style.css'));
for (const page of PAGES) {
  const body = page.md
    ? renderMarkdown(page.md)
    : fs.readFileSync(path.join(HERE, page.src), 'utf8').replaceAll('{{REPO}}', REPO).replaceAll('{{VERSION}}', VERSION);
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
