import type { APIRoute } from 'astro';

export const GET: APIRoute = ({ site }) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${['', 'guide.html', 'privacy.html', 'changelog.html'].map(p => `  <url><loc>${new URL(p, site)}</loc></url>`).join('\n')}\n</urlset>\n`);
