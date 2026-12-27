// netlify/functions/lib/temporada.js
//
// Catálogo TEMPORAL de piezas únicas (Bath & Body Works, Victoria's Secret, etc.), que no son perfumería.
// Se edita SIN tocar código: pestaña "Temporada" del mismo Google Sheet (una fila = una pieza).
// Columnas:  Activo | Marca | Nombre | Categoria | Precio | Stock | Imagen | Descripcion | Nota
//   Activo = Si  → se muestra en la tienda (con Stock 0 aparece como "Agotado"). Cualquier otra cosa → oculta.
//   Stock vacío = 1 pieza. Imagen: una o varias direcciones https separadas con | o una por línea (igual que los perfumes)
// Lo usan: la validación del pago con tarjeta (precio y existencias SIEMPRE del servidor) y Noor.
// La tienda (index.html) trae una copia de esta misma lectura en el navegador.

'use strict';

const norm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
const slug = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’`]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// CSV con comillas, comas y saltos de línea dentro de una celda
function filasCSV(texto) {
  const out = []; let fila = [], c = '', q = false;
  texto = String(texto || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    if (q) { if (ch === '"') { if (texto[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { fila.push(c); c = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && texto[i + 1] === '\n') i++; fila.push(c); c = ''; out.push(fila); fila = []; }
    else c += ch;
  }
  if (c !== '' || fila.length) { fila.push(c); out.push(fila); }
  return out.filter(f => f.some(x => String(x).trim() !== ''));
}

const aNumero = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : null; };

// → [{ id, activo, marca, nombre, categoria, precio, stock, imagenes[], descripcion, nota }]  (todas las filas válidas; el que llama filtra)
function procesarFilas(filas) {
  if (!Array.isArray(filas) || filas.length < 2) return [];
  const cab = filas[0].map(norm);
  const ix = (...nombres) => { for (const n of nombres) { const i = cab.indexOf(n); if (i > -1) return i; } return -1; };
  const I = { act: ix('activo', 'activa', 'publicar'), marca: ix('marca'), nombre: ix('nombre', 'producto'), cat: ix('categoria'),
    precio: ix('precio'), stock: ix('stock', 'cantidad', 'existencias'), img: ix('imagen', 'imagenes', 'foto'), desc: ix('descripcion'), nota: ix('nota') };
  // Protección: si Google devolviera otra pestaña (p. ej. el inventario de perfumes) no se toma nada
  if (I.act < 0 || I.nombre < 0 || I.precio < 0 || I.stock < 0) return [];
  const usados = new Set(); const res = [];
  for (let r = 1; r < filas.length; r++) {
    const f = filas[r]; const v = (i) => (i > -1 && f[i] !== undefined ? String(f[i]).trim() : '');
    const nombre = v(I.nombre).slice(0, 120); const precio = aNumero(v(I.precio));
    if (!nombre || !(precio > 0)) continue;
    const marca = v(I.marca).slice(0, 60);
    let stock = v(I.stock) === '' ? 1 : aNumero(v(I.stock)); stock = stock === null ? 0 : Math.max(0, Math.floor(stock));
    let id = slug(`${marca} ${nombre}`) || 'pieza', n = 2; const base = id;
    while (usados.has(id)) id = `${base}-${n++}`;
    usados.add(id);
    res.push({
      id, activo: ['si', 'yes', 'true', '1'].includes(norm(v(I.act))), marca, nombre, categoria: v(I.cat).slice(0, 40),
      precio, stock, imagenes: v(I.img).split(/[|\n]/).map(u => u.trim()).filter(u => /^https:\/\//i.test(u)).slice(0, 8),
      descripcion: v(I.desc).slice(0, 500), nota: v(I.nota).slice(0, 160)
    });
  }
  return res;
}

const procesarCSV = (texto) => procesarFilas(filasCSV(texto));

// Bloque para el prompt de Noor ('' si no hay nada activo)
function textoParaNoor(lista) {
  const activas = (lista || []).filter(p => p.activo);
  if (!activas.length) return '';
  const q = (n) => 'Q' + (Number.isInteger(n) ? n : n.toFixed(2));
  const hay = activas.filter(p => p.stock > 0), agotadas = activas.filter(p => p.stock <= 0);
  const lineas = hay.map(p => `- ${[p.marca, p.nombre].filter(Boolean).join(' ')}${p.categoria ? ' (' + p.categoria + ')' : ''}: ${q(p.precio)} · ` +
    (p.stock === 1 ? 'última pieza' : `quedan ${p.stock}`) + (p.descripcion ? '. ' + p.descripcion : '') + (p.nota ? ' Nota: ' + p.nota : ''));
  return ['', '', 'EDICIÓN LIMITADA DE TEMPORADA (piezas únicas que NO son perfumería; datos reales de la tienda, todo lo que no esté aquí NO existe):']
    .concat(lineas.length ? lineas : ['- (por ahora todo se agotó)'])
    .concat(agotadas.length ? ['Ya agotadas (se vendieron): ' + agotadas.map(p => [p.marca, p.nombre].filter(Boolean).join(' ')).join(', ')] : [])
    .concat(['',
      'CÓMO HABLAR DE LA EDICIÓN LIMITADA:',
      '- Son piezas muy limitadas: no inventes escasez ni existencias; usa solo lo que dice la lista (precio y cuántas quedan).',
      '- Dónde se compra: en la sección "Edición limitada" de althamirgt.com (carrito y pago con tarjeta) o por aquí por WhatsApp: un asesor confirma que la pieza siga disponible y coordina el pago y la entrega.',
      '- No son perfumes: no los recomiendes dentro del test ni como perfumes árabes. Menciónalos solo si el cliente pregunta por esas marcas o por regalos/cuidado corporal.']).join('\n');
}

module.exports = { procesarCSV, procesarFilas, filasCSV, textoParaNoor };
