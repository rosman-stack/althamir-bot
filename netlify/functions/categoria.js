// netlify/functions/categoria.js
//
// Página de categoría: https://althamirgt.com/perfumes-arabes/mujer  ·  /perfumes-arabes/lattafa
// Se arma en el momento con el inventario del Sheet y enlaza a la ficha de cada perfume.

'use strict';
const { cargarCatalogo, SITIO } = require('./lib/catalogo');
const { snippet, gaIdPorDefecto } = require('./lib/analitica-snippet');
const { RUTA, construir, precioDesde } = require('./lib/categorias');

const WHATSAPP = '50252547623';
const GA_ID = process.env.GA_ID || gaIdPorDefecto;
const IMAGEN_SOCIAL = 'https://res.cloudinary.com/dwnqasp3x/image/upload/w_1200,h_630,c_fill,f_auto,q_auto/imagen_001_q9ncz3.png';

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const jsonSeguro = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
const dinero = (n) => 'Q' + (Number.isInteger(n) ? n : n.toFixed(2));
const recortar = (t, max) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length <= max ? t : t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…'; };
const wa = (texto) => `https://wa.me/${WHATSAPP}?text=${encodeURIComponent(texto)}`;

// Misma idea que cldThumb() de la tienda: fotos livianas para la lista
function miniatura(url, w) {
  const m = String(url || '').match(/^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.*)$/);
  if (!m) return url;
  const segs = m[2].split('/');
  const keep = segs.filter((seg, i) => i === segs.length - 1 || /^v\d+$/.test(seg) || !/^[a-z]{1,3}_[^/]*$/.test(seg));
  return m[1] + 'w_' + w + ',c_limit,f_auto,q_auto/' + keep.join('/');
}

function obtenerSlug(event) {
  const crudo = (event.queryStringParameters && event.queryStringParameters.slug) || String(event.path || '').split(RUTA)[1] || '';
  return decodeURIComponent(String(crudo)).split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase().replace(/[^a-z0-9-]/g, '');
}

function paginaNoEncontrada() {
  const html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Categoría no encontrada | Althamir GT</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/styles.css">
<style>body{display:grid;place-items:center;min-height:100vh;text-align:center;padding:24px}a{color:var(--gold)}</style></head>
<body><main><h1 style="font-family:'Playfair Display',serif;font-weight:400">Esa categoría no existe</h1>
<p style="color:var(--text-dim);margin:14px 0 24px">Puede que el enlace tenga un error.</p>
<p><a href="/">Ver todo el catálogo</a> · <a href="${esc(wa('Hola Althamir 👋 Busco un perfume y no lo encuentro en la tienda. ¿Me ayudan?'))}">Escribirnos por WhatsApp</a></p></main></body></html>`;
  return { statusCode: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' }, body: html };
}

function paginaCategoria(cat, cats) {
  const url = `${SITIO}${RUTA}${cat.slug}`;
  const items = cat.items.slice().sort((a, b) => Number(!!b.disponible) - Number(!!a.disponible));   // primero los disponibles
  const n = items.length;
  const disp = items.filter(p => p.disponible).length;
  const precios = items.map(precioDesde).filter(Boolean);
  const minimo = precios.length ? Math.min(...precios) : null;
  const desdeTxt = minimo ? ` desde ${dinero(minimo)}` : '';

  const esGenero = cat.tipo === 'genero';
  const h1 = esGenero ? `${cat.nombre} en Guatemala` : `Perfumes ${cat.marca} en Guatemala`;
  const titulo = recortar(esGenero ? `${cat.nombre} en Guatemala | Althamir GT` : `Perfumes ${cat.marca} en Guatemala | Decants | Althamir GT`, 64);
  const metaDesc = recortar(esGenero
    ? `Perfumes y lociones árabes ${cat.corto} en Guatemala: ${n} fragancias en decants de 5 y 10 ml${desdeTxt} y botellas completas. Envíos a todo el país.`
    : `Perfumes ${cat.marca} en Guatemala: ${n} fragancias en decants de 5 y 10 ml${desdeTxt} y botellas completas. Envíos a todo el país.`, 158);
  const dispTxt = disp === n ? `Todos están disponibles ahora.` : disp ? `${disp} están disponibles ahora y el resto se pide bajo pedido.` : `Se piden bajo pedido: escríbenos y te confirmamos el tiempo de entrega.`;
  const intro = esGenero
    ? `${n} ${n === 1 ? 'fragancia árabe' : 'fragancias árabes'} ${cat.corto}, originales, en decants de 5 y 10 ml${desdeTxt}. Si buscas perfumes y lociones árabes ${cat.corto} en Guatemala, aquí puedes probarlos antes de comprar la botella completa, que cotizamos por WhatsApp. ${dispTxt}`
    : `${n} ${n === 1 ? 'perfume' : 'perfumes'} de ${cat.marca} en Guatemala, en decants de 5 y 10 ml${desdeTxt} y botellas completas por WhatsApp. ${dispTxt}`;
  const imagen = (items.find(p => p.imagenes && p.imagenes[0]) || { imagenes: [] }).imagenes[0] || IMAGEN_SOCIAL;

  const tarjeta = (p) => {
    const d = precioDesde(p);
    return `<a class="ct-card" href="/p/${esc(p.slug)}"><span class="ct-img"><img src="${esc(miniatura(p.imagenes[0] || IMAGEN_SOCIAL, 500))}" alt="${esc(p.nombre)} de ${esc(p.marca)}, decant" loading="lazy"></span><small>${esc(p.marca)}</small><strong>${esc(p.nombre)}</strong><em>${d ? 'Decant desde ' + dinero(d) : 'Consultar precio'}</em>${p.disponible ? '' : '<span class="ct-tag">Bajo pedido</span>'}</a>`;
  };
  const otras = Array.from(cats.values()).filter(c => c.slug !== cat.slug)
    .map(c => `<a href="${RUTA}${esc(c.slug)}">${esc(c.tipo === 'genero' ? c.nombre : c.nombre)}</a>`).join('');

  const migas = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
    { '@type': 'ListItem', position: 1, name: 'Inicio', item: SITIO + '/' },
    { '@type': 'ListItem', position: 2, name: cat.nombre, item: url } ] };
  const coleccion = { '@context': 'https://schema.org', '@type': 'CollectionPage', name: h1, url, description: metaDesc,
    mainEntity: { '@type': 'ItemList', numberOfItems: n,
      itemListElement: items.slice(0, 60).map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: `${SITIO}/p/${p.slug}`, name: p.nombre })) } };
  const msg = `Hola Althamir 👋 Quiero ayuda para elegir entre los ${cat.nombre.toLowerCase()}. ¿Me asesoran?`;
  const utm = `utm_source=tienda&utm_medium=referral&utm_term=categoria&utm_campaign=${encodeURIComponent(cat.slug)}`;

  return `<!DOCTYPE html>
<html lang="es"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(titulo)}</title>
<meta name="description" content="${esc(metaDesc)}">
<link rel="canonical" href="${esc(url)}">
<meta name="robots" content="index,follow,max-image-preview:large">
<meta name="theme-color" content="#060d08">
<meta property="og:type" content="website"><meta property="og:site_name" content="Althamir GT"><meta property="og:locale" content="es_LA">
<meta property="og:title" content="${esc(titulo)}"><meta property="og:description" content="${esc(metaDesc)}">
<meta property="og:url" content="${esc(url)}"><meta property="og:image" content="${esc(imagen)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(titulo)}"><meta name="twitter:description" content="${esc(metaDesc)}"><meta name="twitter:image" content="${esc(imagen)}">
<link rel="icon" type="image/png" href="https://res.cloudinary.com/dwnqasp3x/image/upload/w_32,h_32,c_fill,f_auto/imagen_001_q9ncz3.png">
<link rel="apple-touch-icon" href="https://res.cloudinary.com/dwnqasp3x/image/upload/w_180,h_180,c_fill,f_auto/imagen_001_q9ncz3.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400&family=Jost:wght@200;300;400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/styles.css">
<style>
.ct{max-width:1040px;margin:0 auto;padding:24px 20px 60px;position:relative;z-index:1}
.ct-top{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:26px;font-size:13px}
.ct-top a{color:var(--gold);text-decoration:none}
.ct-crumbs{color:var(--text-muted);font-size:12px;letter-spacing:1px}
.ct h1{font-family:'Playfair Display',serif;font-weight:400;font-size:clamp(30px,6vw,50px);line-height:1.1;margin:0 0 16px}
.ct-intro{color:var(--text-dim);line-height:1.75;font-size:15px;max-width:720px;margin:0 0 30px}
.ct-grid{display:grid;gap:16px;grid-template-columns:repeat(2,minmax(0,1fr))}
@media(min-width:720px){.ct-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}
.ct-card{position:relative;display:block;border:1px solid var(--gold-border);border-radius:14px;padding:12px;text-decoration:none;color:var(--text);background:var(--bg2)}
.ct-img{display:block;aspect-ratio:1/1;border-radius:10px;overflow:hidden;background:rgba(255,255,255,.04);margin-bottom:10px}
.ct-img img{width:100%;height:100%;object-fit:contain;display:block}
.ct-card small{display:block;color:var(--gold);letter-spacing:3px;text-transform:uppercase;font-size:10px;margin-bottom:4px}
.ct-card strong{display:block;font-family:'Playfair Display',serif;font-weight:400;font-size:17px;line-height:1.25;margin-bottom:6px}
.ct-card em{display:block;font-style:normal;color:var(--text-dim);font-size:13px}
.ct-tag{position:absolute;top:18px;left:18px;background:rgba(6,13,8,.85);border:1px solid var(--gold-border);color:var(--gold);font-size:10px;letter-spacing:1px;padding:3px 8px;border-radius:999px}
.ct-btn{display:inline-block;margin-top:34px;padding:15px 26px;border-radius:999px;text-decoration:none;font-size:14px;letter-spacing:1px;background:var(--gold);color:#17110f;font-weight:500}
.ct-nota{color:var(--text-muted);font-size:12px;margin-top:22px;line-height:1.6;max-width:720px}
.ct h2{font-family:'Playfair Display',serif;font-weight:400;font-size:24px;margin:46px 0 14px}
.ct-otras{display:flex;flex-wrap:wrap;gap:10px}
.ct-otras a{border:1px solid var(--gold-border);border-radius:999px;padding:9px 16px;color:var(--text);text-decoration:none;font-size:13px;background:var(--bg2)}
.ct-links{margin-top:34px;color:var(--text-muted);font-size:13px;line-height:2}.ct-links a{color:var(--gold)}
.ct-pie{margin-top:50px;padding-top:22px;border-top:1px solid var(--gold-border);color:var(--text-muted);font-size:12px;display:flex;flex-wrap:wrap;gap:6px 14px}
.ct-pie a{color:inherit}
</style>
<script type="application/ld+json">${jsonSeguro(migas)}</script>
<script type="application/ld+json">${jsonSeguro(coleccion)}</script>
${snippet.replace('__GA_ID__', GA_ID)}
</head>
<body>
<div class="ct">
  <div class="ct-top"><a href="/">← Volver a la tienda</a><span class="ct-crumbs">Inicio › ${esc(cat.nombre)}</span></div>
  <main>
    <h1>${esc(h1)}</h1>
    <p class="ct-intro">${esc(intro)}</p>
    <div class="ct-grid">${items.map(tarjeta).join('')}</div>
    <a class="ct-btn btn-wa" href="${esc(wa(msg))}" target="_blank" rel="noopener">Pedir ayuda por WhatsApp</a>
    <p class="ct-nota">Un decant es una porción del perfume original en un atomizador de 5 o 10 ml: el mismo aroma, para probarlo antes de comprar el frasco. Envíos solo dentro de Guatemala (Q30 capital, Q40 interior), con entrega en 1 a 2 días una vez despachado. Precios y disponibilidad pueden cambiar.</p>
  </main>
  ${otras ? `<section><h2 style="margin-top:46px">Más perfumes árabes</h2><nav class="ct-otras" aria-label="Otras categorías">${otras}</nav></section>` : ''}
  <p class="ct-links">¿Primera vez con decants? Lee <a href="https://herramientas.althamirgt.com/guias/que-es-un-decant/?${utm}">qué es un decant</a>, calcula <a href="https://herramientas.althamirgt.com/costo-por-spray/?${utm}">cuánto te cuesta cada spray</a> o haz el <a href="https://herramientas.althamirgt.com/test-de-perfumes/?${utm}">test de perfumes</a>.</p>
  <div class="ct-pie"><span>Althamir GT · Perfumería árabe en Guatemala</span><a href="/">Tienda</a><a href="https://herramientas.althamirgt.com/guias/?${utm}">Guías</a><a href="https://herramientas.althamirgt.com/privacidad/">Privacidad</a><span id="altCookiesWrap"><a href="#cookies" id="altCookiesLink">Cookies</a></span></div>
</div>
<script>
try { altTrack('view_item_list', { item_list_name: ${jsonSeguro(cat.nombre)} }); } catch (e) {}
</script>
</body></html>`;
}

exports.handler = async (event) => {
  const slug = obtenerSlug(event);
  try {
    const productos = await cargarCatalogo();
    const cats = construir(productos);
    const cat = cats.get(slug);
    if (!cat) return paginaNoEncontrada();
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300, s-maxage=900, stale-while-revalidate=86400' },
      body: paginaCategoria(cat, cats)
    };
  } catch (e) {
    console.error('[Categoria] Error:', e.message);
    return { statusCode: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'No pudimos cargar esta categoría en este momento. Intenta de nuevo en un minuto.' };
  }
};
