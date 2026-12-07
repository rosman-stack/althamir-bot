// netlify/functions/lib/categorias.js
//
// Páginas de categoría de la tienda, por género y por marca:
//   https://althamirgt.com/perfumes-arabes/mujer · /hombre · /unisex · /lattafa · /armaf …
// Salen solas del inventario (Sheet + respaldo): si un perfume cambia o aparece uno nuevo, las páginas se actualizan.

'use strict';
const { slugify } = require('./catalogo');

const RUTA = '/perfumes-arabes/';
const MIN_GENERO = 2;   // una categoría de género solo existe si tiene al menos tantos perfumes
const MIN_MARCA = 2;    // lo mismo para las marcas (una página con un solo perfume sería contenido pobre)

const GENEROS = {
  mujer:  { g: 'f', nombre: 'Perfumes árabes para mujer',  corto: 'para mujer' },
  hombre: { g: 'm', nombre: 'Perfumes árabes para hombre', corto: 'para hombre' },
  unisex: { g: 'u', nombre: 'Perfumes árabes unisex',      corto: 'unisex' }
};

// El género sale de la primera frase de la descripción del Sheet ("Floral oriental femenino. ...")
function generoDe(p) {
  const frase = String(p.descripcion || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split('.')[0];
  if (/unisex/.test(frase)) return 'u';
  if (/femenin/.test(frase)) return 'f';
  if (/masculin/.test(frase)) return 'm';
  return '';
}

// "AL HARAMAIN" → "Al Haramain" (si el Sheet trae la marca toda en mayúsculas)
function marcaBonita(m) {
  m = String(m || '').trim();
  return m && m === m.toUpperCase() ? m.toLowerCase().replace(/(^|\s)(\S)/g, (x, a, b) => a + b.toUpperCase()) : m;
}

// La marca "de familia" ("Armaf"), no la sub-línea con que se muestra ("Armaf · Odyssey")
function familiaDe(p) { return p.categoria || p.marca; }

function precioDesde(p) {
  const v = [p.ml5, p.ml10].filter(n => n > 0);
  return v.length ? Math.min(...v) : null;
}

function construir(productos) {
  const cats = new Map();
  for (const [slug, def] of Object.entries(GENEROS)) {
    const items = productos.filter(p => generoDe(p) === def.g);
    if (items.length >= MIN_GENERO) cats.set(slug, { slug, tipo: 'genero', nombre: def.nombre, corto: def.corto, items });
  }
  const porMarca = new Map();
  for (const p of productos) {
    const s = slugify(familiaDe(p));
    if (!s) continue;
    if (!porMarca.has(s)) porMarca.set(s, { marca: marcaBonita(familiaDe(p)), items: [] });
    porMarca.get(s).items.push(p);
  }
  for (const [slug, m] of porMarca) {
    if (m.items.length >= MIN_MARCA && !cats.has(slug)) cats.set(slug, { slug, tipo: 'marca', nombre: 'Perfumes ' + m.marca, marca: m.marca, items: m.items });
  }
  return cats;
}

// Las categorías a las que pertenece un perfume (para enlazarlas desde su ficha)
function categoriasDe(p, productos) {
  const cats = construir(productos);
  const g = Object.keys(GENEROS).find(s => GENEROS[s].g === generoDe(p));
  return { genero: (g && cats.get(g)) || null, marca: cats.get(slugify(familiaDe(p))) || null };
}

module.exports = { RUTA, GENEROS, generoDe, familiaDe, marcaBonita, precioDesde, construir, categoriasDe };
