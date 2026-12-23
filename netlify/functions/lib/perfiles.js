// netlify/functions/lib/perfiles.js
//
// A qué perfiles olfativos del test de herramientas (herramientas.althamirgt.com) corresponde cada perfume.
// Prioridad: 1) la columna "Perfil" del Sheet (ids separados por coma, p. ej.  gourmand, ambar)  2) esta lista base.
// Un perfume nuevo sin perfil simplemente no aparece en las recomendaciones del test (no rompe nada).
// Los ids son los de SIGNATURES en el test: marino, aromatico, especiado-versatil, especiado-nocturno, gourmand, ambar, oud,
// floral-blanco, frutal-vibrante, cuero-tabaco, lavanda-fougere, musk-limpio, sandalo-cremoso, rosa-oud, te-verde.

'use strict';
const { normalizar } = require('./catalogo');

const VALIDOS = new Set(['marino', 'aromatico', 'especiado-versatil', 'especiado-nocturno', 'gourmand', 'ambar', 'oud', 'floral-blanco',
  'frutal-vibrante', 'cuero-tabaco', 'lavanda-fougere', 'musk-limpio', 'sandalo-cremoso', 'rosa-oud', 'te-verde']);

// nombre del perfume → perfiles (sugerido a partir de la familia y las notas de cada descripción; edítalo o usa la columna "Perfil")
const BASE = new Map(Object.entries({
  'Yara Moi': ['gourmand', 'ambar'],
  'Yara Rosa': ['gourmand', 'ambar'],
  'Yara Tous': ['frutal-vibrante'],
  'Asad': ['especiado-nocturno', 'cuero-tabaco'],
  "Ra'ed Luxe": ['frutal-vibrante', 'aromatico'],
  'Emeer': ['aromatico'],
  "Bade'e Al Oud Amethyst": ['rosa-oud'],
  'Nebras': ['gourmand'],
  'Fakhar Black': ['aromatico', 'lavanda-fougere'],
  'Fakhar Gold': ['floral-blanco'],
  'Fakhar Rose': ['floral-blanco'],
  'Najdia Intense': ['marino', 'frutal-vibrante'],
  'Ejaazi': ['especiado-versatil'],
  'Ajwad': ['ambar', 'floral-blanco'],
  'Qimmah': ['gourmand'],
  'Mandarin Sky': ['marino', 'especiado-versatil'],
  'Odyssey Limoni': ['marino'],
  'Odyssey Homme White': ['lavanda-fougere'],
  'Amber Oud Gold Edition': ['oud', 'ambar'],
  'Avant': ['aromatico'],
  '9am Dive': ['marino'],
  'King': ['oud', 'cuero-tabaco'],
  'Liquid Brun': ['ambar', 'especiado-nocturno'],
  'Phantom My Hero': ['aromatico', 'especiado-versatil'],
  'Rayhaan Elixir': ['oud'],
  'Hawas for Him': ['marino', 'aromatico']
}).map(([nombre, ids]) => [normalizar(nombre), ids]));

function perfilesDe(p) {
  const deSheet = String(p.perfil || '').split(/[,;|]/)
    .map(t => normalizar(t).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(id => VALIDOS.has(id));
  if (deSheet.length) return [...new Set(deSheet)];
  return (BASE.get(normalizar(p.nombre)) || []).slice();
}

module.exports = { perfilesDe, VALIDOS, BASE };
