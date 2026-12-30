// pedidos.js
// Maneja el registro y consulta de pedidos en un Google Sheet PRIVADO
// (separado del inventario, que es público). Requiere que el correo de
// servicio (client_email dentro de GOOGLE_CREDENTIALS_JSON) tenga acceso
// de Editor en este Sheet.

const { google } = require('googleapis');
const crypto = require('crypto');

// Evita la "inyección de fórmulas": como los datos del pedido los escribe el público,
// una celda que empiece con = + - @ se interpretaría como fórmula en Google Sheets
// (por ejemplo =IMPORTDATA(...) puede enviar el contenido de la hoja a un tercero).
// Le anteponemos una comilla para que se guarde siempre como texto.
function celda(valor, max = 500) {
  let t = valor === undefined || valor === null ? '' : String(valor);
  t = t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return t;
}
const CANALES = ['WhatsApp', 'Tarjeta'];
const ESTADOS_INICIALES = ['Procesando', 'Pendiente de pago'];

const PEDIDOS_SHEET_ID = '1Wpr9WlQaqe93_mdpAsGkzklN026NSzRySPkj4g0yyh4';
const HOJA = 'Sheet1'; // Nombre real de la pestaña en el Sheet de Pedidos
const RANGO = `'${HOJA}'!A:K`; // order_id, fecha, cliente, telefono, direccion, productos, total, canal, estado, guia, origen

async function getSheetsWriteClient() {
  const credencialesJSON = process.env.GOOGLE_CREDENTIALS_JSON;
  if (!credencialesJSON) throw new Error('Falta GOOGLE_CREDENTIALS_JSON en variables de entorno');
  const credenciales = JSON.parse(credencialesJSON);
  const auth = new google.auth.GoogleAuth({
    credentials: credenciales,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'], // lectura Y escritura
  });
  return google.sheets({ version: 'v4', auth });
}

function generarOrderId() {
  const yymmdd = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const sufijo = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `ALT-${yymmdd}-${sufijo}`;
}

async function _leerTodasLasFilas(sheets) {
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: RANGO });
  return res.data.values || [];
}

async function crearPedido({ cliente, telefono, direccion, productos, total, canal, estado, origen }) {
  const sheets = await getSheetsWriteClient();
  const orderId = generarOrderId();
  const fecha = new Date().toISOString();
  const totalNum = Number(total);
  const fila = [
    orderId, fecha, celda(cliente, 120), celda(telefono, 30), celda(direccion, 400), celda(productos, 1500),
    Number.isFinite(totalNum) ? totalNum : '',
    CANALES.includes(canal) ? canal : 'WhatsApp',
    ESTADOS_INICIALES.includes(estado) ? estado : 'Procesando',
    '',
    celda(origen, 60) // columna K "Origen": de dónde llegó el cliente (tiktok, instagram...)
  ];

  await sheets.spreadsheets.values.append({
    spreadsheetId: PEDIDOS_SHEET_ID,
    range: RANGO,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [fila] }
  });

  console.log(`[Pedidos] Nuevo pedido ${orderId} (${canal})`);
  return orderId;
}

async function actualizarEstadoPedido(orderId, { estado, guia } = {}) {
  const sheets = await getSheetsWriteClient();
  const filas = await _leerTodasLasFilas(sheets);
  const rowIndex = filas.findIndex(f => f[0] === orderId);
  if (rowIndex === -1) {
    console.warn(`[Pedidos] No se encontró el pedido ${orderId}`);
    return false;
  }

  const filaActual = filas[rowIndex];
  const nuevoEstado = estado !== undefined ? estado : (filaActual[8] || '');
  const nuevaGuia = guia !== undefined ? guia : (filaActual[9] || '');

  await sheets.spreadsheets.values.update({
    spreadsheetId: PEDIDOS_SHEET_ID,
    range: `'${HOJA}'!I${rowIndex + 1}:J${rowIndex + 1}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[celda(nuevoEstado, 60), celda(nuevaGuia, 120)]] }
  });

  console.log(`[Pedidos] ${orderId} → estado: ${nuevoEstado}${nuevaGuia ? ', guía: ' + nuevaGuia : ''}`);
  return true;
}

// Usado por la página "Buscar mi pedido" — solo devuelve los pedidos de ESE teléfono
// Filtra las filas del Sheet: solo devuelve pedidos si el teléfono Y el número de orden
// corresponden a la misma persona; entonces muestra todo su historial. Si no, [].
function filtrarPedidosPorTelefonoYOrden(filas, telefono, orden) {
  if (!filas || filas.length < 2) return [];
  const limpio = (telefono || '').replace(/\D/g, '');
  if (limpio.length < 8) return []; // evita búsquedas demasiado cortas/ambiguas
  const ordenBuscada = String(orden || '').trim().toUpperCase();
  if (!/^ALT-[A-Z0-9-]{4,24}$/.test(ordenBuscada)) return [];

  const resultados = [];
  let ordenCoincide = false;
  for (let i = 1; i < filas.length; i++) {
    const f = filas[i];
    if (!f || !f[3]) continue;
    const filaTelefono = f[3].toString().replace(/\D/g, '');
    if (filaTelefono.length >= 8 && (filaTelefono.endsWith(limpio) || limpio.endsWith(filaTelefono))) {
      if (String(f[0] || '').trim().toUpperCase() === ordenBuscada) ordenCoincide = true;
      resultados.push({
        orderId: f[0], fecha: f[1], productos: f[5], total: f[6],
        canal: f[7], estado: f[8] || 'Procesando', guia: f[9] || ''
      });
    }
  }
  if (!ordenCoincide) return [];
  return resultados.sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
}

async function buscarPorTelefono(telefono, orden) {
  const sheets = await getSheetsWriteClient();
  const filas = await _leerTodasLasFilas(sheets);
  return filtrarPedidosPorTelefonoYOrden(filas, telefono, orden);
}

// Usado por el webhook de Recurrente para encontrar a qué pedido corresponde
// un pago exitoso (Recurrente no siempre nos devuelve nuestro order_id propio,
// así que emparejamos por teléfono + monto + ventana de tiempo reciente).
async function buscarPendienteParaConfirmar(telefono, monto, ventanaMinutos = 45) {
  const sheets = await getSheetsWriteClient();
  const filas = await _leerTodasLasFilas(sheets);
  const limpio = (telefono || '').replace(/\D/g, '');
  const ahora = Date.now();

  for (let i = filas.length - 1; i >= 1; i--) { // de más reciente a más antiguo
    const f = filas[i];
    if (!f || f[7] !== 'Tarjeta' || f[8] !== 'Pendiente de pago') continue;
    const totalFila = parseFloat(f[6]);
    if (isNaN(totalFila) || Math.abs(totalFila - monto) > 0.5) continue;
    const fechaFila = new Date(f[1]).getTime();
    if (isNaN(fechaFila) || (ahora - fechaFila) > ventanaMinutos * 60 * 1000) continue;
    if (limpio && f[3]) {
      const filaTelefono = f[3].toString().replace(/\D/g, '');
      if (!filaTelefono.endsWith(limpio) && !limpio.endsWith(filaTelefono)) continue;
    }
    return f[0]; // order_id
  }
  return null;
}

// Chequeo liviano de conectividad, usado por el monitor de salud — solo lee
// el encabezado, no escribe nada. Si el nombre de la pestaña (HOJA) está mal,
// esto falla igual que fallaría un guardado real, pero sin crear un pedido falso.
// Errores pasajeros de Google (500/503, límite de velocidad, cortes de red): conviene reintentar, no alertar.
function _errorTransitorio(e) {
  const c = Number(e && (e.code || (e.response && e.response.status)));
  return c === 429 || (c >= 500 && c < 600) ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED'].includes(e && e.code) ||
    /Internal error|backend error|timed? ?out|socket hang up/i.test((e && e.message) || '');
}

async function verificarConexion() {
  let ultimo;
  for (let intento = 0; intento < 3; intento++) {
    try {
      const sheets = await getSheetsWriteClient();
      await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA}'!A1:A1` });
      return true;
    } catch (e) {
      ultimo = e;
      if (!_errorTransitorio(e) || intento === 2) break;
      await new Promise(r => setTimeout(r, 700 * (intento + 1))); // 0.7 s y 1.4 s de espera entre intentos
    }
  }
  throw ultimo;
}

// ─── Clientes esperando asesor ───────────────────────────────────────────────
// Se guardan en la pestaña "Asesor" del MISMO archivo de pedidos (el bot la crea sola si no
// existe), para que un reinicio o un deploy de Render no libere por error a quien espera.
// Columnas: telefono | desde | ultima_actividad | estado (Esperando / Liberado)
const HOJA_ASESOR = 'Asesor';
const DIAS_CONSERVAR_LIBERADOS = 30;
const _filaAsesor = new Map();   // teléfono → número de fila en la pestaña
let _pestanaAsesor = null;       // promesa: la pestaña ya existe
let _colaAsesor = Promise.resolve();

// Todas las operaciones sobre la pestaña van una tras otra, para que los números de fila no se crucen
function _enCola(fn) {
  const p = _colaAsesor.then(fn);
  _colaAsesor = p.catch(() => {}); // un fallo no bloquea las siguientes
  return p;
}

async function _asegurarPestanaAsesor(sheets) {
  if (_pestanaAsesor) return _pestanaAsesor;
  _pestanaAsesor = (async () => {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: PEDIDOS_SHEET_ID, fields: 'sheets.properties.title' });
    const existe = (meta.data.sheets || []).some(s => s.properties && s.properties.title === HOJA_ASESOR);
    if (!existe) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PEDIDOS_SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: HOJA_ASESOR } } }] }
      });
      console.log(`[Asesor] Pestaña "${HOJA_ASESOR}" creada en el Sheet de pedidos`);
    }
    const enc = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A1:D1` });
    if (!(enc.data.values && enc.data.values[0] && enc.data.values[0][0])) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A1:D1`, valueInputOption: 'RAW',
        requestBody: { values: [['telefono', 'desde', 'ultima_actividad', 'estado']] }
      });
    }
    return true;
  })().catch(e => { _pestanaAsesor = null; throw e; });
  return _pestanaAsesor;
}

// Lee la pestaña al iniciar. Devuelve [{ telefono, desde, ultima, estado }] (fechas en ms).
// De paso limpia los "Liberado" de más de 30 días y las filas vacías.
function cargarEsperasAsesor() {
  return _enCola(async () => {
    const sheets = await getSheetsWriteClient();
    await _asegurarPestanaAsesor(sheets);
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A2:D` });
    const crudas = res.data.values || [];
    const limite = Date.now() - DIAS_CONSERVAR_LIBERADOS * 24 * 60 * 60 * 1000;
    const porTelefono = new Map(); // si un teléfono apareciera dos veces, gana la última fila
    for (const f of crudas) {
      const telefono = String((f && f[0]) || '').replace(/\D/g, '');
      if (!telefono) continue;
      const desde = Date.parse(f[1]) || Date.now();
      const ultima = Date.parse(f[2]) || desde;
      const estado = f[3] === 'Esperando' ? 'Esperando' : 'Liberado';
      if (estado === 'Esperando' || ultima >= limite) porTelefono.set(telefono, { telefono, desde, ultima, estado });
    }
    const finales = [...porTelefono.values()];
    if (finales.length !== crudas.length) {
      // Compactar: primero se escriben las filas que se conservan y DESPUÉS se borra lo que sobra,
      // así un corte a mitad de camino nunca pierde a un cliente que espera.
      if (finales.length > 0) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A2:D${finales.length + 1}`, valueInputOption: 'RAW',
          requestBody: { values: finales.map(f => [f.telefono, new Date(f.desde).toISOString(), new Date(f.ultima).toISOString(), f.estado]) }
        });
      }
      if (crudas.length > finales.length) {
        await sheets.spreadsheets.values.clear({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A${finales.length + 2}:D${crudas.length + 1}` });
      }
      console.log(`[Asesor] Pestaña ordenada: ${crudas.length - finales.length} fila(s) vieja(s) o vacía(s) eliminadas`);
    }
    _filaAsesor.clear();
    finales.forEach((f, i) => _filaAsesor.set(f.telefono, i + 2));
    return finales;
  });
}

// Guarda (o actualiza) a un cliente. estado: 'Esperando' | 'Liberado'. Fechas en ISO.
function guardarEsperaAsesor(telefono, { desde, ultima, estado }) {
  const tel = String(telefono || '').replace(/\D/g, '');
  if (!tel) return Promise.resolve(false);
  return _enCola(async () => {
    const sheets = await getSheetsWriteClient();
    await _asegurarPestanaAsesor(sheets);
    const fila = [tel, desde, ultima, estado === 'Esperando' ? 'Esperando' : 'Liberado'];
    let row = _filaAsesor.get(tel);
    if (row) {
      // Por si alguien borró o movió filas a mano: comprobamos que esa fila siga siendo de este cliente
      const chk = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A${row}:A${row}` });
      const actual = String((chk.data.values && chk.data.values[0] && chk.data.values[0][0]) || '').replace(/\D/g, '');
      if (actual !== tel) { _filaAsesor.delete(tel); row = null; }
    }
    if (row) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A${row}:D${row}`, valueInputOption: 'RAW',
        requestBody: { values: [fila] }
      });
    } else {
      const r = await sheets.spreadsheets.values.append({
        spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_ASESOR}'!A:D`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
        requestBody: { values: [fila] }
      });
      const m = /!A(\d+):/.exec((r.data && r.data.updates && r.data.updates.updatedRange) || '');
      if (m) _filaAsesor.set(tel, parseInt(m[1], 10));
    }
    return true;
  });
}

// ─── Lectura de pedidos para el resumen diario y los avisos ───────────────────
// Devuelve todos los pedidos del Sheet ya ordenados en campos (fecha en ms, total numérico, teléfono solo dígitos).
async function listarPedidos() {
  const sheets = await getSheetsWriteClient();
  const filas = await _leerTodasLasFilas(sheets);
  const lista = [];
  for (let i = 1; i < filas.length; i++) {
    const f = filas[i];
    if (!f || !f[0]) continue;
    const fecha = Date.parse(f[1]);
    lista.push({
      fila: i + 1, orderId: String(f[0]), fecha: Number.isFinite(fecha) ? fecha : null,
      cliente: String(f[2] || ''), telefono: String(f[3] || '').replace(/\D/g, ''),
      productos: String(f[5] || ''), total: parseFloat(String(f[6] || '').replace(/[^0-9.]/g, '')) || 0,
      canal: String(f[7] || ''), estado: String(f[8] || '').trim(), guia: String(f[9] || ''), origen: String(f[10] || '')
    });
  }
  return lista;
}

// ─── Avisos ya enviados ──────────────────────────────────────────────────────
// Pestaña "Avisos" del mismo archivo (el bot la crea sola): clave | tipo | enviado.
// Sirve para no repetir un recordatorio ni el resumen del día aunque Render se reinicie.
const HOJA_AVISOS = 'Avisos';
const _avisosHechos = new Set(); // "clave|tipo"
let _pestanaAvisos = null;

async function _asegurarPestanaAvisos(sheets) {
  if (_pestanaAvisos) return _pestanaAvisos;
  _pestanaAvisos = (async () => {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: PEDIDOS_SHEET_ID, fields: 'sheets.properties.title' });
    const existe = (meta.data.sheets || []).some(s => s.properties && s.properties.title === HOJA_AVISOS);
    if (!existe) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PEDIDOS_SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: HOJA_AVISOS } } }] }
      });
      console.log(`[Avisos] Pestaña "${HOJA_AVISOS}" creada en el Sheet de pedidos`);
    }
    const enc = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_AVISOS}'!A1:C1` });
    if (!(enc.data.values && enc.data.values[0] && enc.data.values[0][0])) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_AVISOS}'!A1:C1`, valueInputOption: 'RAW',
        requestBody: { values: [['clave', 'tipo', 'enviado']] }
      });
    }
    return true;
  })().catch(e => { _pestanaAvisos = null; throw e; });
  return _pestanaAvisos;
}

function cargarAvisos() {
  return _enCola(async () => {
    const sheets = await getSheetsWriteClient();
    await _asegurarPestanaAvisos(sheets);
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_AVISOS}'!A2:C` });
    for (const f of (res.data.values || [])) if (f && f[0] && f[1]) _avisosHechos.add(`${f[0]}|${f[1]}`);
    return _avisosHechos.size;
  });
}

function yaAvisado(clave, tipo) { return _avisosHechos.has(`${clave}|${tipo}`); }

// Primero se anota en memoria (así nunca se repite dentro de la misma sesión) y luego en el Sheet.
function registrarAviso(clave, tipo) {
  _avisosHechos.add(`${clave}|${tipo}`);
  return _enCola(async () => {
    const sheets = await getSheetsWriteClient();
    await _asegurarPestanaAvisos(sheets);
    await sheets.spreadsheets.values.append({
      spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_AVISOS}'!A:C`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [[celda(clave, 60), celda(tipo, 20), new Date().toISOString()]] }
    });
    return true;
  });
}

// ─── Historial de mensajes ───────────────────────────────────────────────────
// Pestaña "Mensajes" del mismo archivo (el bot la crea sola): fecha_gt | telefono | quien | mensaje.
// quien = Cliente / Noor / Asesor. Se escribe por lotes (una sola llamada a Google cada pocos segundos)
// para no gastar la cuota de Sheets, y si Google falla el lote se reintenta después.
const HOJA_MENSAJES = 'Mensajes';
const MAX_MENSAJES_PENDIENTES = 500;
const VACIAR_MENSAJES_CADA_MS = 20 * 1000;
let _pestanaMensajes = null;
let _bufferMensajes = [];
let _vaciandoMensajes = false;
let _timerMensajes = null;

async function _asegurarPestanaMensajes(sheets) {
  if (_pestanaMensajes) return _pestanaMensajes;
  _pestanaMensajes = (async () => {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: PEDIDOS_SHEET_ID, fields: 'sheets.properties.title' });
    const existe = (meta.data.sheets || []).some(s => s.properties && s.properties.title === HOJA_MENSAJES);
    if (!existe) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PEDIDOS_SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: HOJA_MENSAJES } } }] }
      });
      console.log(`[Mensajes] Pestaña "${HOJA_MENSAJES}" creada en el Sheet de pedidos`);
    }
    const enc = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_MENSAJES}'!A1:D1` });
    if (!(enc.data.values && enc.data.values[0] && enc.data.values[0][0])) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_MENSAJES}'!A1:D1`, valueInputOption: 'RAW',
        requestBody: { values: [['fecha_gt', 'telefono', 'quien', 'mensaje']] }
      });
    }
    return true;
  })().catch(e => { _pestanaMensajes = null; throw e; });
  return _pestanaMensajes;
}

function _programarVaciado(ms) {
  if (_timerMensajes) return;
  _timerMensajes = setTimeout(() => { _timerMensajes = null; vaciarMensajes(); }, ms);
  _timerMensajes.unref();
}

// Anota un mensaje (síncrono, nunca lanza error ni hace esperar al bot).
function registrarMensaje(telefono, quien, texto) {
  try {
    const tel = String(telefono || '').replace(/\D/g, '');
    const t = String(texto === undefined || texto === null ? '' : texto);
    if (!tel || !t.trim()) return;
    const fechaGT = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' '); // Guatemala = UTC-6
    if (_bufferMensajes.length >= MAX_MENSAJES_PENDIENTES) _bufferMensajes.shift(); // si Google lleva rato caído, se descarta lo más viejo
    _bufferMensajes.push([fechaGT, tel, celda(quien, 20), celda(t, 2000)]);
    if (_bufferMensajes.length >= 20) vaciarMensajes(); else _programarVaciado(VACIAR_MENSAJES_CADA_MS);
  } catch (e) {
    console.error('[Mensajes] No se pudo anotar el mensaje:', e.message);
  }
}

async function vaciarMensajes() {
  if (_timerMensajes) { clearTimeout(_timerMensajes); _timerMensajes = null; }
  if (_vaciandoMensajes || !_bufferMensajes.length) return;
  _vaciandoMensajes = true;
  const lote = _bufferMensajes.splice(0, _bufferMensajes.length);
  try {
    const sheets = await getSheetsWriteClient();
    await _asegurarPestanaMensajes(sheets);
    await sheets.spreadsheets.values.append({
      spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_MENSAJES}'!A:D`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
      requestBody: { values: lote }
    });
  } catch (e) {
    console.error('[Mensajes] No se pudo guardar el historial (se reintenta en 1 min):', e.message);
    _bufferMensajes = lote.concat(_bufferMensajes).slice(-MAX_MENSAJES_PENDIENTES);
    _programarVaciado(60 * 1000);
  } finally {
    _vaciandoMensajes = false;
    if (_bufferMensajes.length) _programarVaciado(VACIAR_MENSAJES_CADA_MS);
  }
}

// ─── Lectura del historial (para que Noor retome una conversación después de un reinicio) ───
// Lee SOLO el final de la pestaña "Mensajes" (últimas ~600 filas) y lo guarda 30 s para no gastar cuota de Google
// cuando varios clientes escriben a la vez justo después de un deploy.
let _cacheLecturaMensajes = null; // { t, filas }
const CACHE_LECTURA_MENSAJES_MS = 30 * 1000;
const FILAS_A_LEER_MENSAJES = 600;

async function _ultimasFilasMensajes() {
  const ahora = Date.now();
  if (_cacheLecturaMensajes && ahora - _cacheLecturaMensajes.t < CACHE_LECTURA_MENSAJES_MS) return _cacheLecturaMensajes.filas;
  const sheets = await getSheetsWriteClient();
  await _asegurarPestanaMensajes(sheets);
  const col = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_MENSAJES}'!A:A` });
  const ultima = (col.data.values || []).length;                       // última fila con datos
  let filas = [];
  if (ultima >= 2) {
    const desde = Math.max(2, ultima - FILAS_A_LEER_MENSAJES + 1);
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: PEDIDOS_SHEET_ID, range: `'${HOJA_MENSAJES}'!A${desde}:D${ultima}` });
    filas = r.data.values || [];
  }
  _cacheLecturaMensajes = { t: ahora, filas };
  return filas;
}

// → [{ quien: 'Cliente'|'Noor'|'Asesor', texto }] de ese teléfono, de las últimas `horas`, del más viejo al más nuevo (máx. `max`)
async function mensajesRecientes(telefono, { horas = 48, max = 12 } = {}) {
  const tel = String(telefono || '').replace(/\D/g, '');
  if (!tel) return [];
  const limite = Date.now() - horas * 3600 * 1000;
  const res = [];
  for (const f of await _ultimasFilasMensajes()) {
    if (String(f[1] || '').replace(/\D/g, '') !== tel) continue;
    const ms = Date.parse(String(f[0] || '').replace(' ', 'T') + '-06:00');   // la hoja guarda hora de Guatemala (UTC-6)
    if (!Number.isFinite(ms) || ms < limite) continue;
    res.push({ quien: String(f[2] || '').trim(), texto: String(f[3] || '') });
  }
  return res.slice(-max);
}

module.exports = { PEDIDOS_SHEET_ID, getSheetsWriteClient, mensajesRecientes, listarPedidos, cargarAvisos, yaAvisado, registrarAviso, crearPedido, actualizarEstadoPedido, buscarPorTelefono, filtrarPedidosPorTelefonoYOrden, buscarPendienteParaConfirmar, generarOrderId, verificarConexion, cargarEsperasAsesor, guardarEsperaAsesor, registrarMensaje, vaciarMensajes};
