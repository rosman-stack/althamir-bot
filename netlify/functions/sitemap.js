// netlify/functions/sitemap.js — https://althamirgt.com/sitemap.xml
// Lista la tienda, las páginas de categoría y todas las páginas de producto, siempre al día con el inventario.
// No lleva <lastmod>: no sabemos cuándo cambió cada perfume y una fecha inventada (la de hoy) hace que Google deje de confiar en ella.
'use strict';
const { cargarCatalogo, SITIO } = require('./lib/catalogo');
const { RUTA, construir } = require('./lib/categorias');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

exports.handler = async () => {
  try {
    const productos = await cargarCatalogo();
    const categorias = Array.from(construir(productos).keys());
    const urls = [
      { loc: SITIO + '/', prio: '1.0' },
      ...categorias.map(s => ({ loc: `${SITIO}${RUTA}${s}`, prio: '0.8' })),
      ...productos.map(p => ({ loc: `${SITIO}/p/${p.slug}`, prio: '0.7' }))
    ];
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      urls.map(u => `  <url><loc>${esc(u.loc)}</loc><priority>${u.prio}</priority></url>`).join('\n') + '\n</urlset>\n';
    return { statusCode: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=900, s-maxage=3600' }, body: xml };
  } catch (e) {
    console.error('[Sitemap] Error:', e.message);
    return { statusCode: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Sitemap no disponible' };
  }
};
