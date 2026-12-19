// ofertas-lista.js
// Lista de personas que pidieron recibir ofertas por WhatsApp.
// Se guarda en la pestaña "OfertasLista" del Sheet PRIVADO de pedidos (el bot la crea sola):
// telefono | nombre | fecha | origen | estado (Activo / Baja)
// Todo se escribe con RAW: lo que escriba el público nunca se interpreta como fórmula.

const { PEDIDOS_SHEET_ID, getSheetsWriteClient } = require('./pedidos');

const HOJA = 'OfertasLista';
const ENCABEZADO = ['telefono', 'nombre', 'fecha', 'origen', 'estado'];

let _pestana = null;
let _cola = Promise.resolve();
function _enCola(fn) {                       // una operación a la vez: evita duplicados si dos personas se suscriben juntas
  const p = _cola.then(fn);
  _cola = p.catch(() => {});
  return p;
}

function limpiar(valor, max) {
  return String(valor === undefined || valor === null ? '' : valor)
    .replace(/[\u0000-\u001F]/g, ' ').trim().slice(0, max);
}

// Devuelve '502XXXXXXXX' (celular o fijo de Guatemala) o '' si no es válido.
function normalizarTelefono(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('502')) d = d.slice(3);
  return /^[2-7]\d{7}$/.test(d) ? '502' + d : '';
}

async function _asegurarPestana(sheets) {
  if (_pestana) return _pestana;
  _pestana = (async () => {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: PEDIDOS_SHEET_ID, fields: 'sheets.properties.title' });
    const existe = (meta.data.sheets || []).some(s => s.properties && s.properties.title === HOJA);
    if (!existe) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PEDIDOS_SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: HOJA } } }] }
      });
      console.log(`[OfertasLista] Pestaña "${HOJA}" creada en el Sheet de pedidos`);
    }
    const enc = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA}'!A1:E1` });
    if (!(enc.data.values && enc.data.values[0] && enc.data.values[0][0])) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA}'!A1:E1`, valueInputOption: 'RAW',
        requestBody: { values: [ENCABEZADO] }
      });
    }
    return true;
  })().catch(e => { _pestana = null; throw e; });
  return _pestana;
}

async function _leer(sheets) {
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA}'!A2:E` });
  return (r.data.values || []).map((f, i) => ({
    fila: i + 2, telefono: String(f[0] || '').trim(), nombre: String(f[1] || '').trim(),
    estado: String(f[4] || 'Activo').trim().toLowerCase() === 'baja' ? 'Baja' : 'Activo'
  }));
}

async function _marcarEstado(sheets, fila, estado) {
  await sheets.spreadsheets.values.update({
    spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA}'!E${fila}`, valueInputOption: 'RAW',
    requestBody: { values: [[estado]] }
  });
}

// → { ok:true, estado:'nuevo'|'reactivado'|'ya', telefono } | { ok:false, motivo:'telefono' }
function suscribir({ telefono, nombre, origen }) {
  return _enCola(async () => {
    const tel = normalizarTelefono(telefono);
    if (!tel) return { ok: false, motivo: 'telefono' };
    const sheets = await getSheetsWriteClient();
    await _asegurarPestana(sheets);
    const filas = await _leer(sheets);
    const previa = filas.find(f => f.telefono === tel);
    if (previa) {
      if (previa.estado === 'Baja') { await _marcarEstado(sheets, previa.fila, 'Activo'); return { ok: true, estado: 'reactivado', telefono: tel }; }
      return { ok: true, estado: 'ya', telefono: tel };
    }
    await sheets.spreadsheets.values.append({
      spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA}'!A:E`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [[tel, limpiar(nombre, 60), new Date().toISOString(), limpiar(origen, 60), 'Activo']] }
    });
    console.log('[OfertasLista] Nuevo suscriptor');
    return { ok: true, estado: 'nuevo', telefono: tel };
  });
}

// true si ese número estaba en la lista (y queda en "Baja")
function darDeBaja(telefono) {
  return _enCola(async () => {
    const tel = normalizarTelefono(telefono);
    if (!tel) return false;
    const sheets = await getSheetsWriteClient();
    await _asegurarPestana(sheets);
    const previa = (await _leer(sheets)).find(f => f.telefono === tel);
    if (!previa) return false;
    if (previa.estado !== 'Baja') await _marcarEstado(sheets, previa.fila, 'Baja');
    return true;
  });
}

// [{ telefono, nombre }] de quienes siguen activos
function activos() {
  return _enCola(async () => {
    const sheets = await getSheetsWriteClient();
    await _asegurarPestana(sheets);
    return (await _leer(sheets)).filter(f => f.estado === 'Activo' && f.telefono).map(f => ({ telefono: f.telefono, nombre: f.nombre }));
  });
}

module.exports = { normalizarTelefono, suscribir, darDeBaja, activos };
