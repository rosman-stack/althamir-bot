// netlify/functions/catalogo-json.js   →   https://althamirgt.com/api/catalogo
//
// Catálogo público (solo lo que ya se ve en la tienda) para que las herramientas y guías muestren perfumes reales:
// precios de decant, botella bajo pedido, foto, enlace y perfiles olfativos. Sale del mismo Sheet que la tienda.

'use strict';
const { cargarCatalogo, SITIO } = require('./lib/catalogo');
const { perfilesDe } = require('./lib/perfiles');

const CABECERAS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'public, max-age=300, s-maxage=300',
  'Access-Control-Allow-Origin': '*',           // datos públicos, los mismos que muestra la tienda
  'Access-Control-Allow-Methods': 'GET, OPTIONS'
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CABECERAS, body: '' };
  if (event.httpMethod !== 'GET') return { statusCode: 405, headers: CABECERAS, body: '{"error":"metodo"}' };
  try {
    const productos = (await cargarCatalogo())
      .filter(p => p.disponible && (p.ml5 || p.ml10))
      .map(p => ({
        slug: p.slug,
        marca: p.marca,
        nombre: p.nombre,
        ml5: p.ml5 || null,
        ml10: p.ml10 || null,
        botella: p.botella || null,            // precio de la botella completa (siempre bajo pedido)
        mlBotella: p.mlBotella || null,
        imagen: (p.imagenes && p.imagenes[0]) || '',
        perfiles: perfilesDe(p),
        url: `${SITIO}/p/${p.slug}`
      }));
    return { statusCode: 200, headers: CABECERAS, body: JSON.stringify({ actualizado: new Date().toISOString(), productos }) };
  } catch (e) {
    console.error('[catalogo-json]', e.message);
    return { statusCode: 502, headers: { ...CABECERAS, 'Cache-Control': 'no-store' }, body: JSON.stringify({ productos: [] }) };
  }
};
