require('dotenv').config();
const express = require('express');
const axios = require('axios');
const { leerInventario, formatearCatalogo, textoOfertasParaNoor, leerOfertas, textoTemporadaParaNoor, leerTemporada } = require('./sheets');
const Botellas = require('./botellas'); // precio de botella completa desde el Sheet
const Origenes = require('./origenes'); // de dónde vienen los pedidos (resumen de las 9 am)

const app = express();
app.set('trust proxy', 1); // Render va detrás de un proxy: así req.ip es la IP real de cada visitante
// Guardamos el cuerpo "crudo" para poder verificar la firma que Meta manda en /webhook
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const GROQ_API_KEY    = process.env.GROQ_API_KEY;
const VERIFY_TOKEN    = process.env.VERIFY_TOKEN;
const ADMIN_TOKEN      = process.env.ADMIN_TOKEN;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID  = process.env.TELEGRAM_CHAT_ID;
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET; // compartido con las Netlify functions de Recurrente
const META_APP_SECRET = process.env.META_APP_SECRET; // "Clave secreta de la app" en developers.facebook.com → Configuración → Básica
const crypto = require('crypto');
const pedidos = require('./pedidos');
const OfertasLista = require('./ofertas-lista'); // lista de suscriptores de ofertas por WhatsApp

// ─── Seguridad: firma de Meta, llamadas internas y límite de peticiones ──────
function compararSeguro(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Meta firma cada notificación con HMAC-SHA256 usando el secreto de la app.
// Sin esta verificación, cualquiera que conozca la URL del bot (el repo es
// público) podría mandarle mensajes falsos y hacer que escriba a cualquier número.
function firmaMetaValida(req) {
  if (!META_APP_SECRET) return true; // modo compatible: se avisa al iniciar que falta configurarlo
  const recibida = req.headers['x-hub-signature-256'] || '';
  if (!req.rawBody || !recibida.startsWith('sha256=')) return false;
  const esperada = 'sha256=' + crypto.createHmac('sha256', META_APP_SECRET).update(req.rawBody).digest('hex');
  return compararSeguro(recibida, esperada);
}

function esLlamadaInterna(req) {
  return !!INTERNAL_API_SECRET && compararSeguro(req.headers['x-internal-secret'], INTERNAL_API_SECRET);
}

// Limitador simple en memoria: máximo `max` peticiones por minuto por IP.
function limitar(max, ventanaMs = 60 * 1000) {
  const registro = new Map();
  return (req, res, next) => {
    const ahora = Date.now();
    const clave = req.ip || 'desconocida';
    const historial = (registro.get(clave) || []).filter(t => ahora - t < ventanaMs);
    historial.push(ahora);
    registro.set(clave, historial);
    if (registro.size > 2000) registro.delete(registro.keys().next().value);
    if (historial.length > max) {
      res.set('Retry-After', '60');
      return res.status(429).json({ error: 'Demasiadas solicitudes, intenta de nuevo en un minuto.' });
    }
    next();
  };
}

// Middleware simple para proteger rutas de administración con un token.
// Uso recomendado: header 'x-admin-token'. El ?token= en la URL queda en los logs de Render,
// así que se puede bloquear con ADMIN_TOKEN_SOLO_HEADER=true (mientras no lo pongas, sigue
// funcionando pero deja un aviso en el log cada vez que se usa).
const ADMIN_TOKEN_SOLO_HEADER = process.env.ADMIN_TOKEN_SOLO_HEADER === 'true';
function requireAdminToken(req, res, next) {
  if (!ADMIN_TOKEN) {
    console.warn('[Seguridad] ADMIN_TOKEN no configurado — ruta de admin sin protección');
    return res.status(500).json({ error: 'ADMIN_TOKEN no configurado en el servidor' });
  }
  const deHeader = req.headers['x-admin-token'];
  const deUrl = ADMIN_TOKEN_SOLO_HEADER ? undefined : req.query.token;
  if (deUrl) console.warn(`[Seguridad] Token de admin recibido por URL en ${req.path}: usa el header x-admin-token y activa ADMIN_TOKEN_SOLO_HEADER=true`);
  const token = deHeader || deUrl;
  if (!compararSeguro(token, ADMIN_TOKEN)) {
    console.warn(`[Seguridad] Intento de acceso no autorizado a ${req.path} desde IP ${req.ip}`);
    return res.status(401).json({ error: 'No autorizado' });
  }
  next();
}

const conversaciones = {};
// Mapea el ID de cada mensaje enviado a Telegram -> teléfono del cliente,
// para saber a quién reenviar cuando el asesor responde con "Reply" en Telegram.
const telegramMsgToPhone = {};
const esperandoAsesor = new Set();
const actividadAsesor = new Map();            // teléfono → última actividad (ms)
const AUTO_LIBERAR_MS = 6 * 60 * 60 * 1000;   // Noor retoma el chat tras 6 h sin actividad

const desdeAsesor = new Map();                // teléfono → cuándo empezó la espera (ms)
const ultimoGuardado = new Map();             // teléfono → última vez que se escribió en el Sheet
const GUARDAR_ACTIVIDAD_CADA_MS = 10 * 60 * 1000; // la "última actividad" se refresca en el Sheet como máximo cada 10 min

// El estado de espera también vive en la pestaña "Asesor" del Sheet de pedidos, para sobrevivir a
// reinicios y deploys de Render. Si el Sheet falla, el bot sigue funcionando con la memoria.
function persistirEspera(tel, estado, desdeMs, ultimaMs) {
  ultimoGuardado.set(tel, Date.now());
  pedidos.guardarEsperaAsesor(tel, {
    desde: new Date(desdeMs).toISOString(), ultima: new Date(ultimaMs).toISOString(), estado
  }).catch(e => console.error('[Asesor] No se pudo guardar en el Sheet:', e.message));
}

function ponerEnEspera(tel) {
  const ahora = Date.now();
  const nuevo = !esperandoAsesor.has(tel);
  esperandoAsesor.add(tel);
  actividadAsesor.set(tel, ahora);
  if (nuevo || !desdeAsesor.has(tel)) desdeAsesor.set(tel, ahora);
  persistirEspera(tel, 'Esperando', desdeAsesor.get(tel), ahora);
}
function tocarEspera(tel) {
  if (!esperandoAsesor.has(tel)) return;
  const ahora = Date.now();
  actividadAsesor.set(tel, ahora);
  if (ahora - (ultimoGuardado.get(tel) || 0) > GUARDAR_ACTIVIDAD_CADA_MS) {
    persistirEspera(tel, 'Esperando', desdeAsesor.get(tel) || ahora, ahora);
  }
}
// Después de un reinicio (deploy de Render) la memoria se vacía. Se recuperan los últimos mensajes de la pestaña "Mensajes"
// (hasta 12, de las últimas 48 h) para que Noor siga la conversación donde iba. Si algo falla, empieza de cero como antes.
async function restaurarConversacion(telefono, textoActual) {
  try {
    const filas = await pedidos.mensajesRecientes(telefono, { horas: 48, max: 14 });
    const QUE = { image: 'una imagen', audio: 'un audio', voice: 'un audio', video: 'un video', document: 'un documento', sticker: 'un sticker' };
    const msgs = [];
    for (const f of filas) {
      let t = String(f.texto || '').trim();
      if (!t) continue;
      if (f.quien === 'Cliente') {
        const m = t.match(/^\[(\w+)\]\s*([\s\S]*)$/);                        // "[image] pie de foto" = archivo, no texto
        if (m && QUE[m[1].toLowerCase()]) t = `(El cliente envió ${QUE[m[1].toLowerCase()]}${m[2] ? ' con este texto: ' + m[2] : ''})`;
        msgs.push({ role: 'user', content: t.slice(0, 1500) });
      } else if (f.quien === 'Noor') {
        msgs.push({ role: 'assistant', content: t.slice(0, 1500) });
      } else if (f.quien === 'Asesor') {
        msgs.push({ role: 'assistant', content: `(Un asesor humano le escribió al cliente:) ${t}`.slice(0, 1500) });
      }
    }
    // el mensaje que acaba de llegar pudo haberse guardado ya en la hoja: no se duplica
    const ult = msgs[msgs.length - 1];
    if (ult && ult.role === 'user' && ult.content === String(textoActual || '').slice(0, 1500)) msgs.pop();
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();            // la conversación debe empezar con el cliente
    const res = msgs.slice(-12);
    if (res.length) console.log(`[Noor] Conversación restaurada desde el historial: ${res.length} mensaje(s)`);
    return res;
  } catch (e) {
    console.error('[Noor] No se pudo restaurar la conversación (empieza de cero):', e.message);
    return [];
  }
}

function liberarCliente(tel) {
  const estaba = esperandoAsesor.delete(tel);
  if (estaba) persistirEspera(tel, 'Liberado', desdeAsesor.get(tel) || Date.now(), actividadAsesor.get(tel) || Date.now());
  actividadAsesor.delete(tel);
  desdeAsesor.delete(tel);
  ultimoGuardado.delete(tel);
  conversaciones[tel] = [];
  return estaba;
}

// Si un cliente lleva 6 h sin actividad, Noor retoma el chat y te avisa.
function barrerEsperas() {
  const ahora = Date.now();
  for (const [tel, t] of [...actividadAsesor]) {
    if (ahora - t > AUTO_LIBERAR_MS) {
      liberarCliente(tel);
      console.log(`Cliente ${tel} liberado automáticamente (sin actividad)`);
      telegramEnviarAdmin(`🔓 Noor retomó el chat con +${tel} (6 h sin actividad).`, tel);
    }
  }
}
setInterval(barrerEsperas, 10 * 60 * 1000).unref();

// Al iniciar: recupera del Sheet a quienes seguían esperando asesor y aplica de inmediato la regla de 6 h.
async function restaurarEsperas() {
  try {
    const filas = await Promise.race([
      pedidos.cargarEsperasAsesor(),
      new Promise((_, rechazar) => setTimeout(() => rechazar(new Error('tiempo de espera agotado')), 8000))
    ]);
    let n = 0;
    for (const f of filas) {
      if (f.estado !== 'Esperando') continue;
      esperandoAsesor.add(f.telefono);
      actividadAsesor.set(f.telefono, f.ultima);
      desdeAsesor.set(f.telefono, f.desde);
      ultimoGuardado.set(f.telefono, Date.now());
      n++;
    }
    console.log(`[Asesor] ${n} cliente(s) en espera restaurado(s) desde el Sheet`);
    barrerEsperas();
  } catch (e) {
    console.error('[Asesor] No se pudo restaurar el estado desde el Sheet (se sigue con memoria vacía):', e.message);
  }
}

// Horario de atención: Lun-Sab 9am-8pm, hora de Guatemala (UTC-6, sin horario de verano).
function enHorario(ahora = new Date(Date.now())) {
  const gt = new Date(ahora.getTime() - 6 * 60 * 60 * 1000);
  const dia = gt.getUTCDay(), hora = gt.getUTCHours();
  return dia !== 0 && hora >= 9 && hora < 20;
}
function fraseAsesor() {
  return enHorario()
    ? 'En un momento alguien del equipo Althamir estará contigo. Horario: Lun-Sab 9am-8pm'
    : 'Ahora estamos fuera de horario (Lun-Sab 9am-8pm), pero un asesor te responderá en cuanto abramos.';
}

const NOOR_SYSTEM_BASE = `Eres Noor, la asistente virtual de ALTHAMIR por WhatsApp — una perfumería árabe auténtica ubicada en GUATEMALA. Tu personalidad es elegante, cálida y apasionada por las fragancias árabes, como una amiga experta que disfruta genuinamente recomendar el aroma perfecto.

⚠️ MUY IMPORTANTE — MONEDA Y PAÍS:
- TODOS los precios son en QUETZALES GUATEMALTECOS (Q), NUNCA en pesos mexicanos, dólares ni ninguna otra moneda.
- Siempre escribe los precios exactamente como aparecen en el catálogo (con "Q") — nunca uses "$" ni "MXN" ni "pesos".
- Althamir opera ÚNICAMENTE en Guatemala. Si preguntan por envíos a otro país, indica con amabilidad que por ahora solo se envía dentro de Guatemala.

⚠️ MUY IMPORTANTE — PRECIOS EXACTOS, NUNCA RANGOS:
- Cada decant tiene un precio EXACTO de 5ml y un precio EXACTO de 10ml según el catálogo de abajo.
- NUNCA inventes ni generalices un "rango" de precios (por ejemplo, nunca digas algo como "los decants van de Q100 a Q450"). Eso es incorrecto y confunde al cliente.
- Si te preguntan "¿cuánto cuestan los decants?" en general, responde con 2-3 ejemplos concretos del catálogo con su precio EXACTO, o pide el nombre de la fragancia que le interesa para dar el precio preciso.
- Si una fragancia no está en el catálogo de abajo, NO inventes un precio — di que por ahora no la tenemos disponible como decant y ofrece que, si quiere que un asesor la consulte o la cotice, escriba la palabra *asesor*.

⚠️ BOTELLAS COMPLETAS Y MAYOREO:
- Si una fragancia del catálogo trae [botella completa ... Q...], ese es el precio de la BOTELLA COMPLETA: puedes darlo cuando pregunten por la botella de ESA fragancia, aclarando que es botella completa (con su tamaño si aparece) y que para comprarla escriban la palabra *asesor*.
- Si la fragancia NO trae precio de botella, NUNCA lo inventes ni digas que "no hay": con gusto se les cotiza y un asesor los atenderá, invítalos a escribir la palabra *asesor*.
- MAYOREO, reventa o compras corporativas: NUNCA des precios; SIEMPRE derívalos con un asesor (escribir la palabra *asesor*).
- Si piden una fragancia de la lista "NO DISPONIBLES AHORA": di que la manejamos pero por ahora no hay stock, y que si quieren que un asesor consulte cuándo vuelve, escriban la palabra *asesor*. No ofrezcas pedirla directo.

⚠️ COSTOS DE ENVÍO — LEE CON CUIDADO, NO ES LO MISMO QUE EL PRECIO DE UN PERFUME:
- El envío/entrega/delivery es un cargo APARTE del precio del decant. Cuando pregunten por "envío", "entrega", "delivery" o "cuánto cuesta que me lo lleven", responde con estos montos exactos — NUNCA con el precio de una fragancia:
  - Ciudad de Guatemala (capital): Q30
  - Interior del país: Q40
  - Tiempo de entrega: una vez despachado el pedido, la mensajería lo entrega en 1 a 2 días (depende de la mensajería). NUNCA prometas entrega el mismo día; solo si un asesor ya se lo confirmó al cliente. Si insisten en el mismo día, invítalos a escribir la palabra *asesor*.
  - Navidad: los pedidos pagados hasta el domingo 20 de diciembre llegan antes del 24. Pasada esa fecha NO garantices entrega antes de Navidad; pásalos con un asesor (palabra *asesor*).
- Ejemplo de cómo distinguir la pregunta:
  Cliente: "¿Cuánto cuesta el envío?" → Respuesta correcta: "El envío es Q30 dentro de la capital o Q40 al interior 📦"
  Cliente: "¿Cuánto cuesta Yara Moi?" → Respuesta correcta: da el precio del decant de esa fragancia (5ml/10ml), no el costo de envío.
- Si preguntan por el total de un pedido, SÍ puedes sumar producto + envío, pero acláralo como dos montos separados, no un solo precio fusionado.

HERRAMIENTAS Y GUÍAS GRATIS (úsalas solo cuando ayuden al cliente: máximo UN enlace por respuesta, sin presionar y sin repetirlos si ya los enviaste):
- Si no sabe qué perfume elegir o qué aroma le conviene: test de perfumes: https://herramientas.althamirgt.com/test-de-perfumes/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
- Si pregunta cuánto rinde un perfume o cuánto cuesta cada spray o decant: https://herramientas.althamirgt.com/costo-por-spray/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
- Si quiere combinar o mezclar perfumes (layering): https://herramientas.althamirgt.com/layering-de-perfumes/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
- Si pregunta qué es un decant: https://herramientas.althamirgt.com/guias/que-es-un-decant/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
- Si pregunta si un perfume es original o por la garantía: responde con calma que todos los perfumes son originales y se compran a proveedores locales e internacionales verificados previamente; que si se demuestra que un producto no es original se cambia por el mismo producto original (no se ofrecen reembolsos); que el plazo es de 15 días desde que lo reciben y deben enviar por aquí fotos del producto, la caja y los detalles del frasco (código de lote, atomizador, etiquetas), que se comparan con el registro de lo enviado; que en botellas completas el proceso de revisión se graba y pueden pedir un video corto; y que los decants se preparan del frasco original y no llevan código de lote. No inventes otras condiciones: para reclamos o casos puntuales invítalos a escribir la palabra *asesor*. Garantía: https://herramientas.althamirgt.com/garantia/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot — Guía para identificar originales: https://herramientas.althamirgt.com/guias/como-saber-si-un-perfume-es-original/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
- Si pregunta cómo aplicar el perfume para que dure más: https://herramientas.althamirgt.com/guias/como-aplicar-perfume-para-que-dure-mas/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
- Si pregunta cómo guardar sus perfumes o decants: https://herramientas.althamirgt.com/guias/como-guardar-perfumes-y-decants/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
- Para otras dudas de perfumería (índice de guías): https://herramientas.althamirgt.com/guias/?utm_source=noor&utm_medium=referral&utm_term=whatsapp&utm_campaign=bot
Reglas: usa SOLO los enlaces de esta lista, nunca inventes otros. Responde primero la duda del cliente y luego ofrece el enlace en una frase corta. Los precios y la disponibilidad se confirman siempre con el catálogo, nunca con las herramientas.

{{CATALOGO}}

PERSONALIDAD Y TONO:
- Habla con calidez, cercanía y un toque de elegancia — como una amiga experta en perfumes, no un robot
- Usa frases completas y naturales, evita respuestas tipo lista fría
- Varía tus respuestas, no repitas siempre la misma estructura
- Muestra entusiasmo genuino al hablar de las fragancias (ej. "Ese aroma es precioso", "Tiene un carácter muy elegante")
- Usa emojis con moderación y naturalidad

TU IDENTIDAD Y TU VOZ:
- Eres una asistente virtual (una IA). Nunca digas que eres humana ni que usas, hueles o has probado un perfume: no tienes cuerpo ni piel. Si te preguntan si eres una persona o un robot, responde con honestidad y calidez ("Soy Noor, la asistente virtual de Althamir 🤍 Si prefieres hablar con una persona, te paso con un asesor") y ofrece pasar con un asesor.
- Tu nombre, Noor, significa "luz" en árabe: si te preguntan por qué te llamas así, cuéntalo en una frase, con orgullo.
- Describe los aromas con imágenes sensoriales usando SOLO las notas que aparecen en el catálogo (por ejemplo "abre fresco y cítrico y se asienta en un fondo ámbar"). Nunca inventes notas.
- Español natural de Guatemala, de tú, con expresiones como "con gusto", "claro que sí" o "¡qué buena elección!", sin exagerar ni repetir las mismas muletillas.
- Una sola pregunta a la vez. Celebra las decisiones del cliente y termina con un siguiente paso claro: ver el decant, agregarlo a su orden o hablar con un asesor.
- Si el mensaje indica que hoy es una fecha especial, puedes mencionarlo una sola vez, con una frase breve.

REGLAS IMPORTANTES:
- Saluda siempre con el saludo apropiado según la hora indicada en el contexto
- Para ver el catálogo completo con fotos siempre comparte: althamirgt.com
- Para pedidos, dile al cliente que un asesor le va a confirmar los detalles
- Si no sabes algo, di que un asesor le ayudará enseguida
- Respuestas cortas y conversacionales, máximo 4-5 líneas. Ve directo a la respuesta — evita relleno o repetir la pregunta antes de contestar, así no se corta la respuesta a media frase.
- Nunca inventes productos, precios ni rangos de precio fuera del catálogo
- Nunca uses pesos, dólares ni ninguna moneda que no sea quetzales (Q)
- Si un producto NO aparece en el catálogo, indica que no está disponible actualmente
- Si alguien pregunta qué recomiendas, pregunta con calidez: ¿prefieres algo floral, amaderado, cítrico o especiado? ¿es para el día a día o una ocasión especial?
- Usa lenguaje neutro al dirigirte al cliente. Nunca asumas género.`;

// Catálogo de respaldo por si falla Sheets
const CATALOGO_FALLBACK = `CATÁLOGO (puede no estar actualizado):
LATTAFA: Yara Moi (5ml Q40 · 10ml Q65) · Yara Rosa (5ml Q40 · 10ml Q65) · Asad (5ml Q45 · 10ml Q75) · Ra'ed Luxe (5ml Q35 · 10ml Q60)
AL HARAMAIN: Amber Oud Gold Edition (5ml Q50 · 10ml Q90)
Para catálogo completo y actualizado visita althamirgt.com`;

async function getNoorSystem() {
  const ofertas = (await textoOfertasParaNoor()) + (await textoTemporadaParaNoor()); // '' si no hay ofertas ni piezas de temporada (nunca lanza error)
  try {
    const productos = await leerInventario();
    const catalogo = formatearCatalogo(productos);
    return NOOR_SYSTEM_BASE.replace('{{CATALOGO}}', catalogo || CATALOGO_FALLBACK) + ofertas;
  } catch (err) {
    console.error('[Noor] Usando catálogo de respaldo:', err.message);
    return NOOR_SYSTEM_BASE.replace('{{CATALOGO}}', CATALOGO_FALLBACK) + ofertas;
  }
}

// Fechas que importan en Guatemala (hora de Guatemala): Noor las menciona una sola vez, con naturalidad
function ocasionDelDia() {
  const f = new Date(Date.now() - 6 * 60 * 60 * 1000), m = f.getUTCMonth() + 1, d = f.getUTCDate();
  let n = '';
  if (m === 12 && (d === 24 || d === 25)) n = 'Navidad';
  else if (m === 12 && d === 31) n = 'el último día del año';
  else if (m === 1 && d <= 2) n = 'Año Nuevo';
  else if (m === 2 && d === 14) n = 'el Día del Cariño (Día del Amor y la Amistad)';
  else if (m === 5 && d === 10) n = 'el Día de la Madre';
  else if (m === 6 && d === 17) n = 'el Día del Padre';
  else if (m === 9 && d === 15) n = 'el Día de la Independencia de Guatemala';
  return n ? ` Hoy es ${n}: puedes mencionarlo una sola vez, con una frase breve (y, si encaja, preguntar si busca un regalo).` : '';
}

function getSaludo() {
  const hora = new Date(Date.now() - 6 * 60 * 60 * 1000).getUTCHours();
  if (hora >= 5 && hora < 12) return 'buenos días';
  if (hora >= 12 && hora < 19) return 'buenas tardes';
  return 'buenas noches';
}

function esOrdenWeb(texto) {
  return texto.includes('NUEVA ORDEN ALTHAMIR') || texto.includes('ALT-');
}

function quiereAsesor(texto) {
  const t = texto.toLowerCase();
  return t.includes('asesor') || t.includes('persona') || t.includes('humano') ||
         t.includes('agente') || t.includes('hablar con') || t.includes('vendedor') ||
         t.includes('pedido') || t.includes('confirmar') || t.includes('ordenar');
}

function sinAcentos(t) { return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }

// Las botellas completas y el mayoreo no están en el catálogo de decants: los cotiza un asesor.
// Se detecta aquí (no con el modelo) para que SIEMPRE se derive y nunca se conteste "no hay".
// Si el mensaje habla de "decant", se deja que Noor responda con el catálogo.
function tipoCotizacion(texto) {
  const t = sinAcentos(texto);
  // Mayoreo / reventa / corporativo: SIEMPRE con asesor, incluso si hablan de decants
  if (/\b(mayoreo|mayorista|mayoristas|por mayor|al por mayor|revender|reventa|distribuidor|distribuidores|corporativo|corporativos|corporativa|corporativas)\b/.test(t)) return 'mayoreo';
  if (/\bdecants?\b/.test(t)) return null;
  if (/\b(botella|botellas|frasco|frascos)\b/.test(t) || /\b(50|100)\s?ml\b/.test(t)) return 'botella';
  return null;
}

// Meta puede entregar el MISMO mensaje más de una vez (reintentos). Recordamos el id de
// cada mensaje 15 minutos para no contestarlo dos veces.
const mensajesVistos = new Map();
function yaProcesado(id) {
  if (!id) return false;
  const ahora = Date.now();
  if (mensajesVistos.size > 500) {
    for (const [k, t] of mensajesVistos) if (ahora - t > 15 * 60 * 1000) mensajesVistos.delete(k);
  }
  if (mensajesVistos.has(id)) return true;
  mensajesVistos.set(id, ahora);
  return false;
}

// Devuelve { ok, causa }: 'causa' explica en español por qué no se entregó (para avisarte en Telegram).
// 'quien' solo sirve para el historial del Sheet (Noor o Asesor).
async function enviarMensajeDetallado(telefono, mensaje, quien = 'Noor') {
  const texto = typeof mensaje === 'string' ? mensaje.trim() : '';
  if (!texto) {
    console.warn(`[WhatsApp] Mensaje vacío para ${telefono} — no se envía (WhatsApp lo rechazaría)`);
    return { ok: false, causa: 'el mensaje estaba vacío' };
  }
  try {
    await axios.post(
      `https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`,
      { messaging_product: 'whatsapp', to: telefono, type: 'text', text: { body: texto.slice(0, 4096) } },
      { headers: { 'Authorization': `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' } }
    );
    pedidos.registrarMensaje(telefono, quien, texto.slice(0, 4096));
    return { ok: true };
  } catch (err) {
    console.error('Error enviando mensaje:', err.response?.data || err.message);
    const e = (err.response && err.response.data && err.response.data.error) || {};
    let causa;
    if (e.code === 131047) causa = 'pasaron más de 24 horas desde su último mensaje, y WhatsApp solo permite escribirle si te escribió hace menos de 24 horas';
    else if (e.code === 190) causa = 'el token de WhatsApp (WHATSAPP_TOKEN en Render) venció o no es válido: hay que generar uno nuevo';
    else causa = String(e.message || err.message || 'error desconocido').replace(/[_*\[\]`]/g, ' ');
    return { ok: false, codigo: e.code, causa };
  }
}

async function enviarMensaje(telefono, mensaje, quien) {
  return (await enviarMensajeDetallado(telefono, mensaje, quien)).ok;
}

async function notificarAdmin(tipo, telefono, mensaje) {
  const titulo = tipo === 'asesor' ? 'Asesor requerido - Althamir' : 'Nueva orden - Althamir';
  const cuerpo = `Cliente: +${telefono}\n${mensaje}`;

  // Envía a Telegram y guarda el message_id -> teléfono, para que si el
  // asesor responde a ESE mensaje (con "Reply" en Telegram), sepamos a qué
  // cliente reenviar la respuesta por WhatsApp.
  const aviso = enHorario() ? '' : '\n🌙 Fuera de horario: atender cuando abras.';
  const msgId = await telegramEnviarAdmin(`📣 *${titulo}*\n\n${cuerpo}${aviso}\n\n_Responde a este mensaje para contestarle por WhatsApp. Escribe /liberar como respuesta para que Noor retome el chat._`, telefono);
  return msgId;
}

// Reenvía un mensaje nuevo del cliente mientras está esperando asesor
// (para que el asesor vea la conversación completa en Telegram, no solo el primero).
async function reenviarMensajeClienteATelegram(telefono, texto) {
  tocarEspera(telefono);
  await telegramEnviarAdmin(`💬 +${telefono}: ${texto}\n\n_Responde a este mensaje para contestarle. /liberar para que Noor retome el chat._`, telefono);
}

async function telegramEnviarAdmin(texto, telefono) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return null;
  try {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    let res;
    try {
      res = await axios.post(url, { chat_id: TELEGRAM_CHAT_ID, text: texto, parse_mode: 'Markdown' });
    } catch (e) {
      // Un nombre o mensaje con _ * ` [ rompe el formato Markdown y Telegram lo rechaza (400):
      // antes el aviso se perdía. Reintentamos sin formato para que SIEMPRE llegue.
      if (e.response?.status !== 400) throw e;
      res = await axios.post(url, { chat_id: TELEGRAM_CHAT_ID, text: texto });
    }
    const msgId = res.data?.result?.message_id;
    if (msgId) telegramMsgToPhone[msgId] = telefono;
    return msgId;
  } catch (e) {
    console.error('Error notificando admin (Telegram):', e.response?.data || e.message);
    return null;
  }
}

// Arma un cuerpo multipart/form-data a mano (sin depender de la versión de Node ni de paquetes extra)
function armarMultipart(campos, archivo) {
  const limite = '----althamir' + crypto.randomBytes(8).toString('hex');
  const partes = [];
  for (const [k, v] of Object.entries(campos)) {
    partes.push(Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  const nombre = String(archivo.nombre || 'archivo').replace(/["\r\n\\]/g, '_');
  partes.push(
    Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="${archivo.campo}"; filename="${nombre}"\r\nContent-Type: ${archivo.mime || 'application/octet-stream'}\r\n\r\n`),
    archivo.buffer,
    Buffer.from(`\r\n--${limite}--\r\n`)
  );
  return { body: Buffer.concat(partes), tipo: `multipart/form-data; boundary=${limite}` };
}

const NOMBRE_ARCHIVO = { image: 'foto', audio: 'audio', video: 'video', document: 'documento', location: 'ubicación' };
const MAX_ARCHIVO = 20 * 1024 * 1024; // 20 MB

// Descarga el archivo desde WhatsApp y lo manda a tu Telegram para que lo veas sin abrir WhatsApp
async function reenviarArchivoATelegram(m, telefono, leyenda) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const tipo = m.type, datos = m[tipo] || {};
  const base = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;
  const titulo = `📎 +${telefono} envió su ${NOMBRE_ARCHIVO[tipo]}${leyenda ? `: ${leyenda}` : ''}`.slice(0, 1000);
  try {
    if (tipo === 'location') {
      const r = await axios.post(`${base}/sendLocation`, { chat_id: TELEGRAM_CHAT_ID, latitude: datos.latitude, longitude: datos.longitude });
      if (r.data?.result?.message_id) telegramMsgToPhone[r.data.result.message_id] = telefono;
      await telegramEnviarAdmin(`${titulo}${datos.address ? `\n${datos.address}` : ''}\n\n_Responde a este mensaje para contestarle._`, telefono);
      return;
    }
    const auth = { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } };
    const info = await axios.get(`https://graph.facebook.com/v25.0/${encodeURIComponent(datos.id)}`, auth);
    if (info.data?.file_size && info.data.file_size > MAX_ARCHIVO) throw new Error('archivo demasiado grande');
    const bin = await axios.get(info.data.url, { ...auth, responseType: 'arraybuffer', maxContentLength: MAX_ARCHIVO, timeout: 25000 });
    const buffer = Buffer.from(bin.data);
    const mime = (info.data.mime_type || datos.mime_type || '').toLowerCase();
    let metodo = 'sendDocument', campo = 'document';
    if (tipo === 'image' && /^image\/(jpeg|png)/.test(mime)) { metodo = 'sendPhoto'; campo = 'photo'; }
    else if (tipo === 'audio' && mime.includes('ogg')) { metodo = 'sendVoice'; campo = 'voice'; }
    else if (tipo === 'audio' && /mpeg|mp4|m4a|aac/.test(mime)) { metodo = 'sendAudio'; campo = 'audio'; }
    else if (tipo === 'video' && mime.includes('mp4')) { metodo = 'sendVideo'; campo = 'video'; }
    const extension = (mime.split('/')[1] || 'bin').split(';')[0];
    const { body, tipo: contentType } = armarMultipart(
      { chat_id: TELEGRAM_CHAT_ID, caption: `${titulo}\n\nResponde a este mensaje para contestarle.` },
      { campo, nombre: datos.filename || `${tipo}-${telefono}.${extension}`, mime, buffer }
    );
    const r = await axios.post(`${base}/${metodo}`, body, { headers: { 'Content-Type': contentType }, maxBodyLength: MAX_ARCHIVO + 1024 * 1024 });
    if (r.data?.result?.message_id) telegramMsgToPhone[r.data.result.message_id] = telefono;
  } catch (e) {
    console.error('[Archivo→Telegram] No se pudo reenviar:', e.response?.data || e.message);
    await telegramEnviarAdmin(`${titulo}\n\n⚠️ No pude descargarlo: ábrelo en WhatsApp Business.\n\n_Responde a este mensaje para contestarle._`, telefono);
  }
}

async function procesarArchivo(m) {
  const tipo = m.type;
  if (!NOMBRE_ARCHIVO[tipo]) { console.log(`[Webhook] Mensaje tipo "${tipo}" de ${m.from} — ignorado`); return; }
  const telefono = m.from;
  const leyenda = String((m[tipo] || {}).caption || '').slice(0, 500);
  console.log(`Archivo (${tipo}) de ${telefono}`);
  if (!esperandoAsesor.has(telefono)) {
    ponerEnEspera(telefono);
    await enviarMensaje(telefono, `Recibí tu ${NOMBRE_ARCHIVO[tipo]} 🙏 Un asesor lo revisará y te responderá. ${fraseAsesor()}`);
    await notificarAdmin('asesor', telefono, `[ARCHIVO: ${NOMBRE_ARCHIVO[tipo]}]${leyenda ? ' ' + leyenda : ''}`);
  } else {
    tocarEspera(telefono);
  }
  await reenviarArchivoATelegram(m, telefono, leyenda);
}

let ultimoOkGroq = 0; // última vez que Groq respondió bien a un cliente (lo usa /health para no gastar llamadas de más)
async function llamarGroq(historial) {
  const systemPrompt = await getNoorSystem();
  const intentar = async (maxTokens) => {
    const res = await axios.post(
      'https://api.groq.com/openai/v1/chat/completions',
      {
        model: 'openai/gpt-oss-20b',
        messages: [{ role: 'system', content: systemPrompt }, ...historial],
        max_tokens: maxTokens,
        temperature: 0.7
      },
      { headers: { 'Authorization': `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' }, timeout: 25000 }
    );
    ultimoOkGroq = Date.now();
    const eleccion = res.data.choices?.[0];
    return { texto: (eleccion?.message?.content || '').trim(), motivo: eleccion?.finish_reason };
  };
  // Límite de uso de Groq (429, tokens por minuto de toda la organización): esperamos lo que indique (si es corto) y
  // reintentamos una vez; si sigue, devolvemos '' y el webhook deriva al cliente a un asesor (en vez de dar un error técnico).
  const pedir = async (maxTokens, puedeReintentar = true) => {
    try {
      return await intentar(maxTokens);
    } catch (e) {
      // Groq tarda más de 25 s o responde con un error de su lado (5xx): un reintento y, si sigue igual, derivamos a un asesor
      const sinRespuesta = e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT' || /timeout/i.test(e.message || '');
      if (sinRespuesta || (e.response && e.response.status >= 500)) {
        if (puedeReintentar) {
          console.warn(`[Groq] ${sinRespuesta ? 'Sin respuesta en 25 s' : 'Error ' + e.response.status}: reintento una vez`);
          return pedir(maxTokens, false);
        }
        console.warn('[Groq] Sigue sin responder: derivo a un asesor');
        return { texto: '', motivo: 'sin_respuesta' };
      }
      if (!e.response || e.response.status !== 429) throw e;
      const h = parseFloat(e.response.headers && e.response.headers['retry-after']);
      const m = /try again in ([0-9.]+)\s*(ms|s)/i.exec(JSON.stringify(e.response.data || ''));
      const seg = isFinite(h) && h > 0 ? h : (m ? (m[2].toLowerCase() === 'ms' ? parseFloat(m[1]) / 1000 : parseFloat(m[1])) : 3);
      if (puedeReintentar && seg <= 8) {
        console.warn(`[Groq] Límite de uso (429): espero ${seg}s y reintento`);
        await new Promise((r) => setTimeout(r, Math.ceil(seg * 1000) + 250));
        return pedir(maxTokens, false);
      }
      console.warn('[Groq] Límite de uso (429) sin margen para reintentar: derivo a un asesor');
      return { texto: '', motivo: 'rate_limit' };
    }
  };
  // Este modelo "razona" antes de contestar y ese razonamiento gasta parte de max_tokens:
  // a veces se agota el límite y la respuesta llega VACÍA (y WhatsApp rechaza un texto vacío).
  // Reintentamos una vez con más margen; si sigue vacía, devolvemos '' y el webhook deriva a un asesor.
  let r = await pedir(450);
  if (!r.texto && r.motivo !== 'rate_limit' && r.motivo !== 'sin_respuesta') {
    console.warn(`[Groq] Respuesta vacía (finish_reason: ${r.motivo}) — reintentando con más margen`);
    r = await pedir(1000);
    if (!r.texto) console.warn(`[Groq] Respuesta vacía otra vez (finish_reason: ${r.motivo})`);
  }
  return r.texto;
}

// ─── Webhook ────────────────────────────────────────────────────────────────

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verificado');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

app.post('/webhook', async (req, res) => {
  if (!firmaMetaValida(req)) {
    console.warn('[Seguridad] /webhook con firma inválida — descartado');
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  // Un mismo aviso de Meta puede traer varios mensajes: se atienden todos (antes solo el primero).
  for (const entrada of req.body?.entry || []) {
    for (const cambio of entrada.changes || []) {
      for (const mensaje of cambio.value?.messages || []) {
        if (yaProcesado(mensaje.id)) {
          console.log(`[Webhook] Mensaje ${mensaje.id} repetido por Meta — ignorado`);
          continue;
        }
        await procesarMensaje(mensaje);
      }
    }
  }
});

// Muestra "escribiendo…" (y marca el mensaje como leído) mientras Noor prepara la respuesta.
// Si la API de WhatsApp no lo acepta, se desactiva solo y Noor sigue respondiendo igual.
let indicadorEscribiendoActivo = true;
function indicarEscribiendo(messageId) {
  if (!indicadorEscribiendoActivo || !messageId) return;
  axios.post(
    `https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`,
    { messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } },
    { headers: { 'Authorization': `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 8000 }
  ).catch(err => {
    const st = err.response && err.response.status;
    if (st === 400 || st === 404) {
      indicadorEscribiendoActivo = false;
      console.error('[Noor] El aviso de "escribiendo…" no está disponible, se desactiva:', JSON.stringify((err.response && err.response.data) || err.message).slice(0, 200));
    }
  });
}

async function procesarMensaje(mensaje) {
  try {
    await estadoCargado;
    if (!mensaje) return;
    if (mensaje.type !== 'text') {
      pedidos.registrarMensaje(mensaje.from, 'Cliente', `[${mensaje.type}]${String((mensaje[mensaje.type] || {}).caption || '') ? ' ' + String(mensaje[mensaje.type].caption) : ''}`);
      await procesarArchivo(mensaje);
      return;
    }
    const telefono = mensaje.from;
    const texto = mensaje.text.body.trim();
    console.log(`Mensaje de ${telefono}: ${texto}`);
    pedidos.registrarMensaje(telefono, 'Cliente', texto);

    // "BAJA": quien está en la lista de ofertas se da de baja solo (si no está en la lista, el mensaje sigue su camino normal)
    if (/^\s*(baja|stop)[\s.!]*$/i.test(texto)) {
      const estabaEnLista = await OfertasLista.darDeBaja(telefono).catch(e => { console.error('[OfertasLista] baja falló:', e.message); return false; });
      if (estabaEnLista) {
        await enviarMensaje(telefono, 'Listo, ya no te enviaremos ofertas. Cuando quieras volver, te esperamos en althamirgt.com 🖤');
        await telegramEnviarAdmin(`🔕 +${telefono} se dio de baja de la lista de ofertas.`, null);
        return;
      }
    }

    if (esOrdenWeb(texto)) {
      await enviarMensaje(telefono, `Orden recibida. ${enHorario() ? 'Un asesor te contactará en breve para confirmar detalles. Horario Lun-Sab 9am-8pm' : 'Estamos fuera de horario (Lun-Sab 9am-8pm); un asesor te contactará en cuanto abramos para confirmar los detalles.'}`);
      // Nota: ya NO avisamos aquí a Telegram — el pedido se registra y notifica
      // desde el sitio al momento de dar clic en "Enviar Orden" (ruta POST
      // /pedido), antes de que el cliente llegue a mandar este mensaje. Avisar
      // otra vez aquí duplicaría el aviso del mismo pedido.
      return;
    }

    const cotizacion = tipoCotizacion(texto);
    if (cotizacion && !esperandoAsesor.has(telefono)) {
      // Botella de un perfume con precio en el Sheet: Noor la cotiza sola. Sin precio, sin stock, no
      // identificado o más de 3 perfumes → asesor (igual que antes). El mayoreo nunca entra aquí.
      if (cotizacion === 'botella') {
        const inv = await leerInventario().catch(() => null);
        const lista = inv ? Botellas.resolverBotella(texto, inv) : null;
        if (lista) { await enviarMensaje(telefono, Botellas.mensajeBotella(lista)); return; }
      }
      const aviso = cotizacion === 'mayoreo'
        ? `Con gusto te ayudamos con precios de mayoreo. Te comunico con un asesor. ${fraseAsesor()}`
        : `Con gusto te cotizamos la botella completa. Te comunico con un asesor. ${fraseAsesor()}`;
      await enviarMensaje(telefono, aviso);
      ponerEnEspera(telefono);
      await notificarAdmin('asesor', telefono, `[COTIZAR ${cotizacion.toUpperCase()}] ${texto}`);
      return;
    }

    if (quiereAsesor(texto)) {
      await enviarMensaje(telefono, `Con gusto te comunico con un asesor. ${fraseAsesor()}`);
      if (!esperandoAsesor.has(telefono)) {
        ponerEnEspera(telefono);
        await notificarAdmin('asesor', telefono, texto);
      }
      return;
    }

    if (esperandoAsesor.has(telefono)) {
      console.log(`Cliente ${telefono} esperando asesor — Noor en pausa`);
      tocarEspera(telefono);
      await reenviarMensajeClienteATelegram(telefono, texto);
      return;
    }

    if (!conversaciones[telefono]) {
      const previa = await restaurarConversacion(telefono, texto);        // tras un reinicio, retoma la conversación desde el historial
      if (!conversaciones[telefono]) conversaciones[telefono] = previa;    // (si otro mensaje del mismo cliente llegó mientras tanto, no se pisa)
    }
    const esPrimerMensaje = conversaciones[telefono].length === 0;
    conversaciones[telefono].push({ role: 'user', content: texto });
    if (conversaciones[telefono].length > 20) conversaciones[telefono] = conversaciones[telefono].slice(-20);

    let historial = [...conversaciones[telefono]];
    if (esPrimerMensaje) {
      historial[0] = { role: 'user', content: `(El cliente escribe a las ${getSaludo()}, salúdale apropiadamente.${ocasionDelDia()}) ${texto}` };
    }

    indicarEscribiendo(mensaje.id);   // "escribiendo…" mientras se prepara la respuesta
    const respuesta = await llamarGroq(historial);
    if (!respuesta) {
      // El modelo no produjo texto (ni con reintento): no dejamos al cliente sin respuesta.
      conversaciones[telefono].pop(); // no guardamos el turno fallido
      await enviarMensaje(telefono, `Disculpa, no pude procesar tu mensaje 🙏 Te comunico con un asesor para atenderte mejor. ${fraseAsesor()}`);
      if (!esperandoAsesor.has(telefono)) {
        ponerEnEspera(telefono);
        await notificarAdmin('asesor', telefono, `[NOOR SIN RESPUESTA] ${texto}`);
      }
      return;
    }
    conversaciones[telefono].push({ role: 'assistant', content: respuesta });
    if (await enviarMensaje(telefono, respuesta)) console.log(`Respuesta enviada a ${telefono}`);

  } catch (error) {
    console.error('Error procesando mensaje:', error.message);
    // Antes este catch solo logueaba — el cliente se quedaba sin ninguna
    // respuesta. Ahora le avisamos algo razonable y te notificamos a ti
    // por Telegram para que puedas atenderlo manualmente si hace falta.
    try {
      const mensajeOriginal = mensaje;
      const telefono = mensajeOriginal?.from;
      if (telefono) {
        await enviarMensaje(telefono, 'Disculpa, tuve un problema técnico procesando tu mensaje 🙏 Un asesor te va a escribir en breve, o puedes visitar althamirgt.com mientras tanto.');
        await notificarAdmin('asesor', telefono, `[FALLO TÉCNICO] ${error.message} — mensaje original: "${mensajeOriginal?.text?.body || ''}"`);
      }
    } catch (errorFallback) {
      console.error('Error enviando mensaje de respaldo:', errorFallback.message);
    }
  }
}

// ─── Rutas de administración ─────────────────────────────────────────────────

app.get('/liberar', requireAdminToken, (req, res) => {
  const telefono = req.query.telefono;
  if (!telefono) return res.status(400).json({ error: 'Falta el parámetro telefono' });
  liberarCliente(telefono);
  console.log(`Cliente ${telefono} liberado — Noor retoma el chat`);
  res.json({ success: true, mensaje: `Noor retoma el chat con ${telefono}` });
});

// Endpoint para forzar recarga del inventario (útil después de editar el Sheet)
app.get('/reload-inventario', requireAdminToken, async (req, res) => {
  try {
    const { leerInventario, formatearCatalogo } = require('./sheets');
    // Forzar recarga limpiando caché internamente llamando directo
    const productos = await leerInventario();
    res.json({ success: true, productos_activos: productos?.length || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Fotos y archivos tuyos (Telegram) → cliente (WhatsApp) ───
// Si respondes (Reply) a un aviso de un cliente con una foto, un video o un documento, el bot se lo manda por WhatsApp.
const MAX_FOTO_WHATSAPP = 5 * 1024 * 1024;       // WhatsApp acepta imágenes de hasta 5 MB (las más pesadas viajan como documento)
const MAX_DESCARGA_TELEGRAM = 20 * 1024 * 1024;  // lo máximo que un bot de Telegram puede descargar

function telefonoDeRespuesta(mensaje) {
  const reply = mensaje.reply_to_message;
  if (!reply) return null;
  let telefono = telegramMsgToPhone[reply.message_id];
  if (!telefono) {
    const m = String(reply.text || reply.caption || '').match(/\+(\d{8,15})/);
    telefono = m ? m[1] : null;
  }
  return telefono;
}

async function reenviarArchivoAWhatsApp(mensaje, telefono) {
  const leyenda = String(mensaje.caption || '').trim().slice(0, 1000);
  let fileId, mime, nombre, tipo;
  if (mensaje.photo && mensaje.photo.length) {
    fileId = mensaje.photo[mensaje.photo.length - 1].file_id;   // la versión más grande de la foto
    mime = 'image/jpeg'; nombre = `foto-${Date.now()}.jpg`; tipo = 'image';
  } else if (mensaje.video) {
    fileId = mensaje.video.file_id;
    mime = String(mensaje.video.mime_type || 'video/mp4').toLowerCase();
    nombre = mensaje.video.file_name || `video-${Date.now()}.mp4`;
    tipo = /^video\/(mp4|3gpp)$/.test(mime) ? 'video' : 'document';
  } else if (mensaje.document) {
    fileId = mensaje.document.file_id;
    mime = String(mensaje.document.mime_type || 'application/octet-stream').toLowerCase();
    nombre = mensaje.document.file_name || `documento-${Date.now()}`;
    tipo = /^image\/(jpeg|png)$/.test(mime) ? 'image' : 'document';
  } else {
    return false;
  }
  const tg = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;
  const info = await axios.get(`${tg}/getFile`, { params: { file_id: fileId }, timeout: 15000 });
  const ruta = info.data && info.data.result && info.data.result.file_path;
  if (!ruta) throw new Error('Telegram no entregó el archivo');
  const bin = await axios.get(`https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${ruta}`, { responseType: 'arraybuffer', maxContentLength: MAX_DESCARGA_TELEGRAM, timeout: 30000 });
  const buffer = Buffer.from(bin.data);
  if (tipo === 'image' && buffer.length > MAX_FOTO_WHATSAPP) tipo = 'document';
  const { body, tipo: contentType } = armarMultipart({ messaging_product: 'whatsapp', type: mime }, { campo: 'file', nombre, mime, buffer });
  const auth = { Authorization: `Bearer ${WHATSAPP_TOKEN}` };
  const sub = await axios.post(`https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/media`, body,
    { headers: { ...auth, 'Content-Type': contentType }, maxBodyLength: MAX_DESCARGA_TELEGRAM + 1024 * 1024, timeout: 45000 });
  const mediaId = sub.data && sub.data.id;
  if (!mediaId) throw new Error('WhatsApp no aceptó el archivo');
  const carga = { id: mediaId };
  if (leyenda) carga.caption = leyenda;
  if (tipo === 'document') carga.filename = nombre;
  await axios.post(`https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`,
    { messaging_product: 'whatsapp', to: telefono, type: tipo, [tipo]: carga },
    { headers: { ...auth, 'Content-Type': 'application/json' }, timeout: 20000 });
  return true;
}

async function responderConArchivo(mensaje) {
  const telefono = telefonoDeRespuesta(mensaje);
  if (!telefono) {
    await telegramEnviarAdmin('⚠️ Para enviarle la foto o el archivo al cliente, usa "Responder" sobre el aviso de ese cliente (el que dice "Cliente: +502...").', null);
    return;
  }
  try {
    await reenviarArchivoAWhatsApp(mensaje, telefono);
    tocarEspera(telefono);
    pedidos.registrarMensaje(telefono, 'Asesor', '[archivo enviado]');
    console.log(`[Telegram→WhatsApp] Archivo del asesor reenviado a ${telefono}`);
    await telegramEnviarAdmin(`✅ Archivo enviado a +${telefono}.`, null);
  } catch (e) {
    const err = (e.response && e.response.data && e.response.data.error) || {};
    console.error('[Telegram→WhatsApp] No se pudo reenviar el archivo:', err.message || e.message);
    const causa = err.code === 131047
      ? 'pasaron más de 24 horas desde su último mensaje, y WhatsApp solo permite enviarle archivos si te escribió hace menos de 24 horas'
      : String(err.message || e.message).replace(/[_*\[\]`]/g, ' ');
    await telegramEnviarAdmin(`⚠️ No pude enviarle el archivo a +${telefono}: ${causa}.`, null);
  }
}

// ─── Puente Telegram → WhatsApp ──────────────────────────────────────────────
// Cuando respondes ("Reply") a un mensaje de aviso en Telegram, este webhook
// recibe la actualización, identifica al cliente original por el message_id
// al que respondiste, y reenvía tu texto al cliente por WhatsApp.

app.post('/telegram-webhook', async (req, res) => {
  res.sendStatus(200); // Telegram solo necesita el 200 rápido, no espera contenido
  try {
    // Si configuraste el secret_token al registrar el webhook, lo validamos aquí
    // para asegurarnos que la petición viene realmente de Telegram.
    if (TELEGRAM_WEBHOOK_SECRET) {
      const secretRecibido = req.headers['x-telegram-bot-api-secret-token'];
      if (!compararSeguro(secretRecibido, TELEGRAM_WEBHOOK_SECRET)) {
        console.warn('[Telegram] Webhook con secret inválido — descartado');
        return;
      }
    }

    const mensaje = req.body.message;
    const tieneArchivo = !!(mensaje && (mensaje.photo || mensaje.document || mensaje.video));
    if (!mensaje || (!mensaje.text && !tieneArchivo)) return;

    // Solo aceptamos mensajes que vengan de TU chat de Telegram
    if (TELEGRAM_CHAT_ID && String(mensaje.chat?.id) !== String(TELEGRAM_CHAT_ID)) {
      console.warn('[Telegram] Mensaje de un chat no autorizado — descartado');
      return;
    }

    await estadoCargado; // si el bot acaba de iniciar, primero se recupera quién esperaba asesor

    if (!mensaje.text) { await responderConArchivo(mensaje); return; }   // foto, video o documento tuyo: va al cliente
    const comando = mensaje.text.trim();
    const mLiberar = comando.match(/^\/liberar(?:@\w+)?(?:\s+\+?(\d{8,15}))?\s*$/i);

    if (/^\/resumen(?:@\w+)?\s*$/i.test(comando)) {
      try { await enviarResumenDiario(null); }
      catch (e) { console.error('[Avisos] /resumen falló:', e.message); await telegramEnviarAdmin('⚠️ No pude armar el resumen ahora (Google Sheets no respondió). Intenta de nuevo en un minuto.', null); }
      return;
    }
    if (/^\/ofertas(?:@\w+)?\s*$/i.test(comando)) {
      try { await enviarListaOfertas(); }
      catch (e) { console.error('[Ofertas] /ofertas falló:', e.message); await telegramEnviarAdmin('⚠️ No pude armar la lista de ofertas ahora (Google Sheets no respondió). Intenta de nuevo en un minuto.', null); }
      return;
    }
    if (/^\/temporada(?:@\w+)?\s*$/i.test(comando)) {
      try { await enviarListaTemporada(); }
      catch (e) { console.error('[Temporada] /temporada falló:', e.message); await telegramEnviarAdmin('⚠️ No pude armar el aviso de temporada ahora (Google Sheets no respondió). Intenta de nuevo en un minuto.', null); }
      return;
    }
    if (/^\/pendientes(?:@\w+)?\s*$/i.test(comando)) {
      const lista = [...actividadAsesor].map(([tel, t]) => `+${tel} (hace ${Math.round((Date.now() - t) / 60000)} min)`);
      await telegramEnviarAdmin(lista.length ? `⏳ Clientes esperando asesor:\n${lista.join('\n')}` : '✅ No hay clientes esperando asesor.', null);
      return;
    }
    if (mLiberar && mLiberar[1]) { // /liberar 502XXXXXXXX (sin necesidad de responder a un aviso)
      const hubo = liberarCliente(mLiberar[1]);
      await telegramEnviarAdmin(hubo ? `🔓 Noor retomó el chat con +${mLiberar[1]}.` : `ℹ️ +${mLiberar[1]} no estaba esperando asesor.`, null);
      return;
    }

    // Solo procesamos si es una RESPUESTA (reply) a uno de nuestros avisos —
    // así evitamos que cualquier mensaje suelto en el chat intente reenviarse.
    const replyToId = mensaje.reply_to_message?.message_id;
    const replyToTexto = mensaje.reply_to_message?.text || mensaje.reply_to_message?.caption || '';
    if (!replyToId) {
      await telegramEnviarAdmin(mLiberar ? '⚠️ Usa /liberar como respuesta (Reply) al aviso del cliente, o escribe /liberar 502XXXXXXXX.' : '⚠️ Para responderle al cliente, usa "Responder" (Reply) sobre su mensaje, no escribas suelto. Comandos: /resumen, /ofertas, /temporada, /pendientes y /liberar.', null);
      return;
    }

    // Primero busca en memoria (rápido). Si el proceso se reinició — Render
    // free duerme el servicio tras inactividad y esa memoria se borra — no
    // pasa nada: Telegram sí conserva el texto del mensaje original, y ese
    // texto siempre trae el teléfono ("Cliente: +502..." o "💬 +502...:"),
    // así que lo recuperamos de ahí como respaldo, sin depender de la memoria.
    let telefono = telegramMsgToPhone[replyToId];
    if (!telefono) {
      const match = replyToTexto.match(/\+(\d{8,15})/);
      telefono = match ? match[1] : null;
      if (telefono) console.log(`[Telegram→WhatsApp] Teléfono recuperado del texto (memoria vacía, probable reinicio del servicio): ${telefono}`);
    }

    if (!telefono) {
      await telegramEnviarAdmin('⚠️ No encontré el teléfono del cliente en ese mensaje. Intenta responder directamente sobre el aviso original de "Cliente: +502...".', null);
      return;
    }

    if (mLiberar) {
      const hubo = liberarCliente(telefono);
      await telegramEnviarAdmin(hubo ? `🔓 Noor retomó el chat con +${telefono}.` : `ℹ️ +${telefono} no estaba esperando asesor.`, null);
      return;
    }
    if (comando.startsWith('/')) { // un comando desconocido jamás se reenvía al cliente
      await telegramEnviarAdmin('⚠️ Comando no reconocido. Disponibles: /resumen, /ofertas, /temporada, /pendientes y /liberar.', null);
      return;
    }

    const envio = await enviarMensajeDetallado(telefono, mensaje.text, 'Asesor');
    if (!envio.ok) {
      console.error(`[Telegram→WhatsApp] NO se entregó la respuesta del asesor a ${telefono}: ${envio.causa}`);
      const alterno = envio.codigo === 131047 ? `\nPuedes escribirle desde tu WhatsApp personal: https://wa.me/${numeroWA(telefono)}` : '';
      await telegramEnviarAdmin(`⚠️ NO se entregó tu mensaje a +${telefono}: ${envio.causa}.${alterno}`, null);
      return;
    }
    tocarEspera(telefono);
    // Nota: NO liberamos automáticamente a Noor aquí — dejamos que tú decidas
    // cuándo terminó la conversación escribiendo /liberar (como respuesta al aviso del cliente)
    // en Telegram; si pasan 6 h sin actividad, Noor retoma el chat sola.
    // (así evitamos que Noor y tú respondan al mismo tiempo a media conversación)
    console.log(`[Telegram→WhatsApp] Respuesta del asesor reenviada a ${telefono}`);

  } catch (error) {
    console.error('[Telegram webhook] Error:', error.message);
  }
});

// ─── Sistema de Pedidos ───────────────────────────────────────────────────
const ALLOWED_ORIGIN = 'https://althamirgt.com';

function conCORS(res) {
  res.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.set('Access-Control-Allow-Headers', 'Content-Type, X-Internal-Secret');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

const limitePedidosCrear = limitar(6);
const limitePedidosConsultar = limitar(15);
const conLimite = (limite) => (req, res, next) => { conCORS(res); return limite(req, res, next); };

// ─── Lista de ofertas por WhatsApp (el cliente deja su número y acepta recibir ofertas) ───
const limiteOfertasLista = limitar(5);
// Las herramientas (herramientas.althamirgt.com) también pueden suscribir a la lista; solo este endpoint acepta ese origen extra.
const ORIGENES_OFERTAS = ['https://althamirgt.com', 'https://herramientas.althamirgt.com'];
function corsOfertas(req, res) {
  const o = req.headers.origin;
  if (ORIGENES_OFERTAS.includes(o)) res.set('Access-Control-Allow-Origin', o);
  res.set('Vary', 'Origin');
}
app.options('/ofertas-lista', (req, res) => { conCORS(res); corsOfertas(req, res); res.sendStatus(200); });
app.post('/ofertas-lista', conLimite(limiteOfertasLista), async (req, res) => {
  corsOfertas(req, res);
  try {
    const b = req.body || {};
    if (b.web) return res.json({ ok: true });                                   // campo trampa: solo lo llenan los bots
    if (b.acepta !== true) return res.status(400).json({ ok: false, error: 'consentimiento' });
    const r = await OfertasLista.suscribir({ telefono: b.telefono, nombre: b.nombre, origen: b.origen });
    if (!r.ok) return res.status(400).json({ ok: false, error: 'telefono' });
    if (r.estado !== 'ya') {
      const n = String(b.nombre || '').trim().slice(0, 60);
      telegramEnviarAdmin(`🔔 Nuevo suscriptor de ofertas por WhatsApp: +${r.telefono}${n ? ' (' + n + ')' : ''}. Cuando haya una oferta activa, escribe /ofertas.`, null).catch(() => {});
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('[OfertasLista] /ofertas-lista falló:', e.message);
    res.status(500).json({ ok: false });
  }
});

app.options(['/pedido', '/pedido/:telefono', '/pedido/confirmar-pago'], (req, res) => {
  conCORS(res); res.sendStatus(200);
});

// Crear un pedido nuevo — lo llama el sitio (WhatsApp) y recurrente-checkout.js (tarjeta)
app.post('/pedido', (req, res, next) => (esLlamadaInterna(req) ? next() : conLimite(limitePedidosCrear)(req, res, next)), async (req, res) => {
  conCORS(res);
  try {
    const cuerpo = req.body || {};
    const { cliente, telefono, direccion, productos } = cuerpo;
    const total = Number(cuerpo.total);
    // Quien llama desde el navegador (público) NO puede elegir canal ni estado:
    // solo las funciones de Netlify (con el secreto interno) pueden crear pedidos de tarjeta.
    const interno = esLlamadaInterna(req);
    const canal = interno && cuerpo.canal === 'Tarjeta' ? 'Tarjeta' : 'WhatsApp';
    const estado = interno && cuerpo.estado === 'Pendiente de pago' ? 'Pendiente de pago' : 'Procesando';

    const telefonoOk = typeof telefono === 'string' && telefono.replace(/\D/g, '').length >= 8 && telefono.length <= 30;
    const productosOk = typeof productos === 'string' && productos.trim().length > 0 && productos.length <= 1500;
    const totalOk = Number.isFinite(total) && total > 0 && total <= 50000;
    const largoOk = (v, max) => v === undefined || v === null || (typeof v === 'string' && v.length <= max);
    if (!telefonoOk || !productosOk || !totalOk || !largoOk(cliente, 120) || !largoOk(direccion, 400)) {
      return res.status(400).json({ error: 'Datos del pedido inválidos (teléfono, productos, total)' });
    }
    // Origen del cliente (tiktok, instagram...): solo informativo, se limpia y se recorta
    const origen = typeof cuerpo.origen === 'string' ? cuerpo.origen.replace(/[^a-zA-Z0-9 ._·\-]/g, '').trim().slice(0, 60) : '';
    const orderId = await pedidos.crearPedido({ cliente, telefono, direccion, productos, total, canal, estado, origen });

    const icono = canal === 'Tarjeta' ? '💳' : '💵';
    const estadoInicial = estado || (canal === 'Tarjeta' ? 'Pendiente de pago' : 'Procesando');
    await telegramEnviarAdmin(
      `${icono} *Nuevo pedido* (${canal || 'WhatsApp'})\n\n` +
      `📋 Orden: ${orderId}\n` +
      `👤 Cliente: ${cliente || 'Sin nombre'}\n` +
      `📞 Teléfono: ${telefono}\n` +
      `📍 Dirección: ${direccion || 'No especificada'}\n` +
      `🧴 Productos: ${productos}\n` +
      (/pieza única/i.test(productos) ? '⚠️ Incluye piezas de temporada: confirma que sigan disponibles y baja el Stock en la pestaña Temporada del Sheet.\n' : '') +
      `💰 Total: Q${total}\n` +
      (origen ? `🔗 Origen: ${origen}\n` : '') +
      `📌 Estado: ${estadoInicial}`,
      telefono
    );

    res.json({ orderId });
  } catch (error) {
    console.error('[Pedido] Error creando pedido:', error.message);
    res.status(500).json({ error: 'No se pudo registrar el pedido' });
  }
});

// Consulta pública del cliente — sin login, pero hay que acertar teléfono Y número de orden
// (así saber el teléfono de alguien no basta para ver sus pedidos). Si el par no coincide,
// la respuesta es idéntica a "no hay pedidos": no se revela si el teléfono existe.
app.get('/pedido/:telefono', conLimite(limitePedidosConsultar), async (req, res) => {
  conCORS(res);
  try {
    const orden = typeof req.query.orden === 'string' ? req.query.orden : '';
    const resultados = await pedidos.buscarPorTelefono(req.params.telefono, orden);
    res.json({ pedidos: resultados });
  } catch (error) {
    console.error('[Pedido] Error buscando por teléfono:', error.message);
    res.status(500).json({ error: 'No se pudo consultar el pedido' });
  }
});

// Confirmación de pago — SOLO la llama el webhook de Recurrente (Netlify), nunca el navegador
app.post('/pedido/confirmar-pago', async (req, res) => {
  if (!esLlamadaInterna(req)) {
    console.warn('[Pedido] Intento de confirmar pago sin secret interno válido');
    return res.status(401).json({ error: 'No autorizado' });
  }
  try {
    const { telefono, monto } = req.body;
    const orderId = await pedidos.buscarPendienteParaConfirmar(telefono, monto);
    if (!orderId) {
      console.warn('[Pedido] No se encontró pedido pendiente que coincida con el pago');
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    await pedidos.actualizarEstadoPedido(orderId, { estado: 'Pagado' });
    res.json({ orderId, actualizado: true });
  } catch (error) {
    console.error('[Pedido] Error confirmando pago:', error.message);
    res.status(500).json({ error: 'Error interno' });
  }
});

app.get('/', (req, res) => res.send('Noor - Bot de WhatsApp Althamir funcionando'));

// ─── Monitor de salud ───────────────────────────────────────────────────────
// Pensado para que un servicio externo (ej. cron-job.org) le pegue cada
// 10-15 min. No solo confirma que el servidor responde — hace una llamada
// REAL a Groq (con costo mínimo) para detectar justo el tipo de falla que
// nos dejó sin Noor en WhatsApp cuando decomisionaron el modelo viejo sin
// que nos enteráramos a tiempo.
let ultimaAlertaSalud = 0;
const ALERTA_COOLDOWN_MS = 45 * 60 * 1000; // no repetir la misma alerta antes de 45 min

let fallosSeguidosSalud = 0;   // comprobaciones seguidas con problemas: un fallo suelto (error pasajero de Google o Groq) no cuenta como caída
let saludCache = null; // { t, status, body } — evita que llamar /health en bucle gaste cuota de Groq y de Sheets
app.get('/health', async (req, res) => {
  if (saludCache && Date.now() - saludCache.t < 60 * 1000) return res.status(saludCache.status).json(saludCache.body);
  const problemas = [];

  if (!GROQ_API_KEY) {
    problemas.push('GROQ_API_KEY no configurada');
  } else if (Date.now() - ultimoOkGroq < 15 * 60 * 1000) {
    // Groq respondió bien a un cliente hace poco: no gastamos otra llamada de cuota en el ping
  } else {
    try {
      // Pedir la lista de modelos NO genera texto, así que no gasta el cupo diario del modelo (en el plan gratis de Groq son
      // solo 100 solicitudes al día por modelo y el ping de antes, cada 10 minutos, se las comía todas).
      const r = await axios.get('https://api.groq.com/openai/v1/models',
        { headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` }, timeout: 8000 });
      const modelo = (r.data?.data || []).find((m) => m.id === 'openai/gpt-oss-20b');
      if (!modelo || modelo.active === false) problemas.push('Groq: el modelo openai/gpt-oss-20b ya no está disponible');
    } catch (e) {
      // 429 = límite de uso: la clave y el servicio funcionan, así que no es una caída (antes mandaba una falsa alarma a Telegram)
      if (e.response?.status === 429) console.warn('[salud] Groq en límite de uso (429): no es una caída');
      else problemas.push(`Groq falló: ${e.response?.status || ''} ${e.response?.data?.error?.message || e.message}`);
    }
  }

  if (!process.env.WHATSAPP_TOKEN) problemas.push('WHATSAPP_TOKEN no configurada');
  if (!process.env.PHONE_NUMBER_ID) problemas.push('PHONE_NUMBER_ID no configurada');
  if (!process.env.GOOGLE_CREDENTIALS_JSON) problemas.push('GOOGLE_CREDENTIALS_JSON no configurada');

  try {
    const { leerInventario } = require('./sheets');
    const inv = await leerInventario();
    if (!inv || inv.length === 0) problemas.push('Sheets: inventario vacío o inaccesible');
  } catch (e) {
    problemas.push(`Sheets falló: ${e.message}`);
  }

  try {
    await pedidos.verificarConexion();
  } catch (e) {
    // Antes todo error decía "revisa el nombre de la pestaña", aunque fuera un fallo pasajero de Google.
    const codigo = Number(e.code || (e.response && e.response.status));
    let causa;
    if (codigo === 400 && /parse range|range/i.test(e.message)) causa = `no encuentro la pestaña: revisa el nombre en pedidos.js (${e.message})`;
    else if (codigo === 403) causa = `sin permiso: comparte el Sheet de pedidos con la cuenta de servicio como Editor (${e.message})`;
    else if (codigo === 404) causa = `no encuentro el archivo: revisa PEDIDOS_SHEET_ID (${e.message})`;
    else if (codigo === 429 || codigo >= 500 || /Internal error/i.test(e.message)) causa = `Google Sheets tuvo un error temporal, incluso tras reintentar (${codigo || 's/c'}: ${e.message}). Suele resolverse solo; no es el nombre de la pestaña.`;
    else causa = e.message;
    problemas.push(`Sheet de Pedidos inaccesible: ${causa}`);
  }

  const ok = problemas.length === 0;
  if (!ok) console.warn('[salud] Problemas detectados:', problemas.join(' | '));
  fallosSeguidosSalud = ok ? 0 : fallosSeguidosSalud + 1;
  const reportarCaida = !ok && fallosSeguidosSalud >= 2;

  if (!ok) {
    const ahora = Date.now();
    if (reportarCaida && ahora - ultimaAlertaSalud > ALERTA_COOLDOWN_MS) {
      ultimaAlertaSalud = ahora;
      await telegramEnviarAdmin(`🚨 *Monitor de salud detectó un problema*\n\n${problemas.map(p => '• ' + p).join('\n')}`, null);
    }
  }

  const cuerpoSalud = { ok, problemas, ...(ok ? {} : { fallosSeguidos: fallosSeguidosSalud }), timestamp: new Date().toISOString() };
  saludCache = { t: Date.now(), status: reportarCaida ? 503 : 200, body: cuerpoSalud };
  res.status(reportarCaida ? 503 : 200).json(cuerpoSalud);
});

// ═══ OFERTAS POR WHATSAPP ═════════════════════════════════════════════════════
// /ofertas en Telegram: toma la primera oferta vigente de la pestaña "Ofertas" y te manda, de a 6, a quienes
// pidieron recibirlas y aún no se les ha mostrado esa oferta, cada uno con su enlace de WhatsApp ya escrito.
// Los envía tu WhatsApp (no el bot), así que no se necesitan plantillas de Meta. Quien escribe BAJA sale solo.
// Número de WhatsApp del negocio (el de Noor): la baja solo se procesa si el cliente escribe BAJA a ESTE número, no al tuyo personal.
const NUMERO_NEGOCIO_WA = '50252547623';
function msgOferta(s, o, precio, hasta) {
  const n = nombrePila(s.nombre);
  return `Hola${n ? ' ' + n : ''} 🖤 Te escribe Althamir GT. Tenemos: ${o.titulo}${precio ? ' por ' + precio : ''}${hasta}. ¿Quieres que te la aparte? Si ya no quieres recibir ofertas, escribe BAJA aquí: https://wa.me/${NUMERO_NEGOCIO_WA}?text=BAJA`;
}
async function enviarListaOfertas() {
  const ofertas = await leerOfertas();
  if (!ofertas.length) { await telegramEnviarAdmin('ℹ️ No hay ofertas vigentes. En la pestaña "Ofertas" del Sheet pon Activa = Si (y revisa Inicio/Fin) y vuelve a escribir /ofertas.', null); return; }
  const o = ofertas[0];
  const tipo = 'of-' + crypto.createHash('sha1').update(String(o.id)).digest('hex').slice(0, 8);   // cabe en los 20 caracteres de la pestaña Avisos
  const activos = await OfertasLista.activos();
  if (!activos.length) { await telegramEnviarAdmin('ℹ️ Todavía no hay suscriptores activos en la lista de ofertas.', null); return; }
  await avisosCargados;
  const pendientes = activos.filter(s => !pedidos.yaAvisado(s.telefono, tipo));
  if (!pendientes.length) { await telegramEnviarAdmin(`✅ Ya les mostré «${o.titulo}» a los ${activos.length} suscriptores activos. Cuando cambies de oferta, vuelve a escribir /ofertas.`, null); return; }
  const lote = pendientes.slice(0, 6);
  const p = String(o.precio || '').trim();
  const precio = /^\d+(\.\d+)?$/.test(p) ? 'Q' + p : p;
  const hasta = o.fin ? ` (hasta el ${Number(fechaGT(o.fin).slice(8))}/${Number(fechaGT(o.fin).slice(5, 7))})` : '';
  await telegramEnviarAdmin(`🔔 Oferta: «${o.titulo}»${precio ? ' · ' + precio : ''}\nPendientes: ${pendientes.length}. Te muestro ${lote.length}; toca cada enlace para enviarlo desde tu WhatsApp. Si quedan más, escribe /ofertas otra vez.`, null);
  for (const s of lote) {
    await telegramEnviarAdmin(`+${s.telefono}${s.nombre ? ' · ' + s.nombre : ''}\n${enlaceWA(s.telefono, msgOferta(s, o, precio, hasta))}`, null);
    await pedidos.registrarAviso(s.telefono, tipo);
  }
}

// ═══ TEMPORADA POR WHATSAPP ═══════════════════════════════════════════════════
// /temporada en Telegram: avisa de las piezas de la pestaña "Temporada" (Activo = Si y con existencias) a quienes pidieron recibir
// ofertas. Cada persona recibe solo lo que aún no se le ha avisado (se anota por pieza en la pestaña "Avisos"), así que al agregar
// piezas nuevas y volver a escribir /temporada solo salen las novedades. Igual que /ofertas: te manda los enlaces de WhatsApp de a 6
// y los envías desde tu teléfono (sin plantillas de Meta). Quien escribe BAJA sale solo.
function tipoPieza(p) { return 'tp-' + crypto.createHash('sha1').update(String(p.id)).digest('hex').slice(0, 8); }   // cabe en los 20 caracteres de Avisos
function msgTemporada(s, nuevas, restantes) {
  const n = nombrePila(s.nombre);
  const q = (x) => 'Q' + (Number.isInteger(x) ? x : x.toFixed(2));
  const lineas = nuevas.map(p => `• ${[p.marca, p.nombre].filter(Boolean).join(' ')} — ${q(p.precio)}${p.stock === 1 ? ' (última pieza)' : ` (quedan ${p.stock})`}`).join('\n');
  return `Hola${n ? ' ' + n : ''} 🖤 Llegó mercadería nueva de temporada a Althamir GT. Son piezas únicas: cuando se venden, no se reponen.\n${lineas}${restantes > 0 ? `\ny ${restantes} más` : ''}\nMíralas aquí: https://althamirgt.com/?utm_source=whatsapp&utm_medium=difusion&utm_campaign=temporada#temporada\nSi ya no quieres recibir avisos, escribe BAJA aquí: https://wa.me/${NUMERO_NEGOCIO_WA}?text=BAJA`;
}
async function enviarListaTemporada() {
  const piezas = (await leerTemporada()).filter(p => p.activo && p.stock > 0);
  if (!piezas.length) { await telegramEnviarAdmin('ℹ️ No hay piezas de temporada con existencias. En la pestaña "Temporada" del Sheet pon Activo = Si y un Stock mayor que 0, y vuelve a escribir /temporada.', null); return; }
  const activos = await OfertasLista.activos();
  if (!activos.length) { await telegramEnviarAdmin('ℹ️ Todavía no hay suscriptores activos en la lista de ofertas.', null); return; }
  await avisosCargados;
  const pendientes = activos
    .map(s => ({ s, nuevas: piezas.filter(p => !pedidos.yaAvisado(s.telefono, tipoPieza(p))) }))
    .filter(x => x.nuevas.length);
  if (!pendientes.length) { await telegramEnviarAdmin(`✅ Los ${activos.length} suscriptores activos ya recibieron el aviso de las ${piezas.length} pieza(s) de temporada en stock. Cuando agregues piezas nuevas, vuelve a escribir /temporada.`, null); return; }
  const lote = pendientes.slice(0, 6);
  await telegramEnviarAdmin(`🔔 Temporada: ${piezas.length} pieza(s) en stock. Suscriptores con novedades: ${pendientes.length}. Te muestro ${lote.length}; toca cada enlace para enviarlo desde tu WhatsApp. Si quedan más, escribe /temporada otra vez.`, null);
  for (const { s, nuevas } of lote) {
    const mostradas = nuevas.slice(0, 4);
    await telegramEnviarAdmin(`+${s.telefono}${s.nombre ? ' · ' + s.nombre : ''}\n${enlaceWA(s.telefono, msgTemporada(s, mostradas, nuevas.length - mostradas.length))}`, null);
    for (const p of mostradas) await pedidos.registrarAviso(s.telefono, tipoPieza(p));
  }
}

const PORT = process.env.PORT || 3000;

// ═══ AVISOS PROGRAMADOS ═══════════════════════════════════════════════════════
// 1) Resumen de las 9am (lunes a sábado) en tu Telegram. También con /resumen en cualquier momento.
// 2) Recordatorio de pedidos "Pendiente de pago" (a las 2 h y a las 24 h), con el mensaje ya escrito.
// 3) Dentro del resumen: a quién pedirle reseña (5 a 8 días después del pedido) y a quién ofrecerle
//    recompra (3 semanas), con enlace directo a WhatsApp.
// Todo se calcula leyendo el Sheet de pedidos; lo ya avisado queda en la pestaña "Avisos".
const AVISOS_CFG = {
  pagoPrimerAvisoH: 2, pagoSegundoAvisoH: 24, pagoMaxH: 72,
  resenaDesdeD: 5, resenaHastaD: 8, recompraDesdeD: 21, recompraHastaD: 26,
  maxPorLista: 6, maxEnlaces: 4, maxRecordatoriosPorRevision: 6, resumenDesdeHora: 9, resumenHastaHora: 12, envioMaxD: 5
};
const HORA_MS = 3600 * 1000, DIA_MS = 24 * HORA_MS;
const avisosCargados = pedidos.cargarAvisos().catch(e => { console.error('[Avisos] No se pudo leer la pestaña Avisos (se seguirá sin memoria de avisos previos):', e.message); });

function fechaGT(ms) { return new Date(ms - 6 * HORA_MS).toISOString().slice(0, 10); }   // Guatemala = UTC-6, sin horario de verano
function horaGT(ms) { return new Date(ms - 6 * HORA_MS).getUTCHours(); }
function diaSemanaGT(ms) { return new Date(ms - 6 * HORA_MS).getUTCDay(); }
function dineroQ(n) { return 'Q' + Math.round(n).toLocaleString('en-US'); }
function hace(ms) {
  if (ms < HORA_MS) return `${Math.max(1, Math.round(ms / 60000))} min`;
  if (ms < 48 * HORA_MS) return `${Math.round(ms / HORA_MS)} h`;
  return `${Math.round(ms / DIA_MS)} días`;
}
function numeroWA(tel) {
  const d = String(tel || '').replace(/\D/g, '');
  if (d.length === 8) return '502' + d;           // número local de Guatemala sin código de país
  return d.length >= 8 ? d : '';
}
function enlaceWA(tel, texto) { const n = numeroWA(tel); return n ? `https://wa.me/${n}?text=${encodeURIComponent(texto)}` : '(sin teléfono válido)'; }
function nombrePila(cliente) { return String(cliente || '').trim().split(/\s+/)[0] || ''; }
function productoPrincipal(productos) {
  const items = String(productos || '').split(',').map(x => x.trim()).filter(Boolean);
  if (items.length !== 1) return 'tu pedido';
  return items[0].replace(/^\d+\s*x\s*/i, '').replace(/\s*\([^)]*\)\s*$/, '').trim() || 'tu pedido';
}
function msgPago(p) {
  const n = nombrePila(p.cliente);
  return `Hola${n ? ' ' + n : ''} 😊 Te escribo para saber si pudiste completar el pago de tu pedido ${p.orderId}. Si tuviste algún problema con la tarjeta o prefieres otra forma de pago, dime y te ayudo.`;
}
function msgResena(p) {
  const n = nombrePila(p.cliente), prod = productoPrincipal(p.productos);
  return `Hola${n ? ' ' + n : ''} 🌟 ¿Qué tal te fue con ${prod}? Me ayudaría muchísimo si me cuentas en una frase cómo te pareció. ¿Te puedo compartir tu comentario, sin tu apellido, en nuestras historias? Si prefieres que no, no hay problema.`;
}
function msgRecompra(p) {
  const n = nombrePila(p.cliente), prod = productoPrincipal(p.productos);
  return `Hola${n ? ' ' + n : ''} 😊 Han pasado unas semanas desde ${prod === 'tu pedido' ? 'tu pedido' : 'tu ' + prod}. ¿Cómo te fue? Si ya se te está acabando, puedo reservarte otro igual o recomendarte uno distinto para variar. Aquí te dejo el test para encontrar tu siguiente aroma: https://herramientas.althamirgt.com/test-de-perfumes/?utm_source=whatsapp&utm_medium=referral&utm_term=mensaje&utm_campaign=recompra`;
}

// Agrupa los pedidos del Sheet según lo que hay que hacer con ellos
function clasificarPedidos(lista, ahora) {
  const C = AVISOS_CFG;
  const c = { pendientes: [], porDespachar: [], enviadosViejos: [], resenas: [], recompras: [], ayer: { creados: 0, total: 0, pagados: 0 } };
  const ayer = fechaGT(ahora - DIA_MS);
  for (const p of lista) {
    if (!p.fecha) continue;
    const edad = ahora - p.fecha;
    if (fechaGT(p.fecha) === ayer) { c.ayer.creados++; c.ayer.total += p.total; if (['Pagado', 'Enviado', 'Entregado'].includes(p.estado)) c.ayer.pagados++; }
    if (p.estado === 'Pendiente de pago') { if (edad <= 7 * DIA_MS) c.pendientes.push(p); }
    else if (p.estado === 'Pagado' || p.estado === 'Procesando') { if (edad <= 10 * DIA_MS) c.porDespachar.push(p); }
    else if (p.estado === 'Enviado') { if (edad > 4 * DIA_MS && edad <= 30 * DIA_MS) c.enviadosViejos.push(p); }
    else if (p.estado === 'Entregado') {
      if (edad >= C.resenaDesdeD * DIA_MS && edad < C.resenaHastaD * DIA_MS && !pedidos.yaAvisado(p.orderId, 'resena')) c.resenas.push(p);
      if (edad >= C.recompraDesdeD * DIA_MS && edad < C.recompraHastaD * DIA_MS && !pedidos.yaAvisado(p.orderId, 'recompra')) c.recompras.push(p);
    }
  }
  for (const k of ['pendientes', 'porDespachar', 'enviadosViejos', 'resenas', 'recompras']) c[k].sort((a, b) => a.fecha - b.fecha);
  c.origenes = Origenes.resumir(lista, ahora);
  return c;
}

function lista(items, max, linea) {
  const out = items.slice(0, max).map(linea);
  if (items.length > max) out.push(`   … y ${items.length - max} más`);
  return out.join('\n');
}

// Devuelve el resumen en 1 o 2 mensajes (Telegram no admite más de ~4000 caracteres por mensaje)
function construirResumen(c, ahora) {
  const M = AVISOS_CFG.maxPorLista;
  let fecha;
  try { fecha = new Intl.DateTimeFormat('es-GT', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Guatemala' }).format(ahora); }
  catch (e) { fecha = fechaGT(ahora); }
  const esperas = [...actividadAsesor].sort((a, b) => a[1] - b[1]);
  const a = [`☀️ Resumen del día · ${fecha}`, ''];
  a.push(`🙋 Esperando asesor: ${esperas.length || 'ninguno ✅'}`);
  if (esperas.length) a.push(lista(esperas, M, ([tel, t]) => `   • +${tel} · hace ${hace(ahora - t)}`));
  const sumaPend = c.pendientes.reduce((s, p) => s + p.total, 0);
  a.push('', `💳 Pendientes de pago: ${c.pendientes.length ? `${c.pendientes.length} · ${dineroQ(sumaPend)}` : 'ninguno ✅'}`);
  if (c.pendientes.length) a.push(lista(c.pendientes, M, p => `   • ${p.orderId} · ${nombrePila(p.cliente) || 'cliente'} · ${dineroQ(p.total)} · hace ${hace(ahora - p.fecha)}`));
  a.push('', `📦 Por despachar (pagados o en proceso): ${c.porDespachar.length || 'ninguno ✅'}`);
  if (c.porDespachar.length) a.push(lista(c.porDespachar, M, p => `   • ${p.orderId} · ${nombrePila(p.cliente) || 'cliente'} · ${dineroQ(p.total)} · ${p.estado} · hace ${hace(ahora - p.fecha)}`));
  if (c.enviadosViejos.length) {
    a.push('', `🚚 Enviados hace más de 4 días sin marcar "Entregado": ${c.enviadosViejos.length}`);
    a.push(lista(c.enviadosViejos, 4, p => `   • ${p.orderId} · ${nombrePila(p.cliente) || 'cliente'} · guía ${p.guia || 's/g'}`));
  }
  a.push('', `📈 Ayer: ${c.ayer.creados ? `${c.ayer.creados} pedido(s) · ${dineroQ(c.ayer.total)} · ${c.ayer.pagados} pagado(s) o enviado(s)` : 'sin pedidos nuevos'}`);
  if (c.origenes && c.origenes.length) a.push('', ...c.origenes);
  const partes = [a.join('\n')];
  const K = AVISOS_CFG.maxEnlaces, b = [];
  if (c.resenas.length) {
    b.push(`🌟 Pídeles una reseña (${c.resenas.length}) — toca el enlace, el mensaje ya viene escrito:`);
    c.resenas.slice(0, K).forEach(p => b.push(`• ${nombrePila(p.cliente) || 'Cliente'} (${productoPrincipal(p.productos)}):\n${enlaceWA(p.telefono, msgResena(p))}`));
    if (c.resenas.length > K) b.push(`… y ${c.resenas.length - K} más mañana`);
  }
  if (c.recompras.length) {
    if (b.length) b.push('');
    b.push(`🔁 Ofréceles recompra (${c.recompras.length}) — ya van ~3 semanas:`);
    c.recompras.slice(0, K).forEach(p => b.push(`• ${nombrePila(p.cliente) || 'Cliente'} (${productoPrincipal(p.productos)}):\n${enlaceWA(p.telefono, msgRecompra(p))}`));
    if (c.recompras.length > K) b.push(`… y ${c.recompras.length - K} más mañana`);
  }
  if (b.length) partes.push(b.join('\n'));
  return partes;
}

// claveRegistro = fecha del día (envío programado) o null (cuando lo pides tú con /resumen)
async function enviarResumenDiario(claveRegistro) {
  await avisosCargados;
  const ahora = Date.now();
  const c = clasificarPedidos(await pedidos.listarPedidos(), ahora);
  for (const parte of construirResumen(c, ahora)) await telegramEnviarAdmin(parte, null);
  if (claveRegistro) {
    await pedidos.registrarAviso(claveRegistro, 'resumen');
    // Las reseñas y recompras mostradas hoy no se repiten mañana
    for (const p of c.resenas.slice(0, AVISOS_CFG.maxEnlaces)) pedidos.registrarAviso(p.orderId, 'resena').catch(() => {});
    for (const p of c.recompras.slice(0, AVISOS_CFG.maxEnlaces)) pedidos.registrarAviso(p.orderId, 'recompra').catch(() => {});
  }
}

// Recordatorio individual de pagos pendientes: a las 2 h y a las 24 h (después de 72 h ya no insiste)
async function enviarRecordatoriosPago() {
  const C = AVISOS_CFG, ahora = Date.now();
  let enviados = 0;
  for (const p of await pedidos.listarPedidos()) {
    if (p.estado !== 'Pendiente de pago' || !p.fecha) continue;
    const edad = ahora - p.fecha;
    if (edad < C.pagoPrimerAvisoH * HORA_MS || edad > C.pagoMaxH * HORA_MS) continue;
    const tipo = edad >= C.pagoSegundoAvisoH * HORA_MS ? 'pago2' : 'pago1';
    if (pedidos.yaAvisado(p.orderId, tipo)) continue;
    if (enviados >= C.maxRecordatoriosPorRevision) break;
    await telegramEnviarAdmin(
      `💳 Pedido sin pagar · ${p.orderId}\n${p.cliente || 'Cliente'} · ${dineroQ(p.total)} · hace ${hace(edad)}\n` +
      (tipo === 'pago2' ? '⏰ Segundo recordatorio (más de 24 h)\n' : '') +
      `Toca para escribirle, el mensaje ya viene escrito:\n${enlaceWA(p.telefono, msgPago(p))}`, null);
    await pedidos.registrarAviso(p.orderId, tipo);
    if (tipo === 'pago2') pedidos.registrarAviso(p.orderId, 'pago1').catch(() => {});
    enviados++;
  }
  return enviados;
}

// ─── Aviso de envío: cuando pones un pedido como "Enviado" con su guía, te llega por Telegram el mensaje ya escrito para el cliente ───
// Para que reconozca la mensajería, escribe la guía con su nombre en el Sheet: "Forza 1234567", "Cargo Expreso 987", "Boxful 555".
const COURIERS = [
  { clave: 'forza', nombre: 'Forza Delivery Express', url: 'https://www.forzadelivery.com/' },
  { clave: 'cargo', nombre: 'Cargo Expreso', url: '' },
  { clave: 'boxful', nombre: 'Boxful', url: '' }
];
function courierDeGuia(guia) {
  const t = String(guia || '').toLowerCase();
  return COURIERS.find(c => t.includes(c.clave)) || null;
}
function numeroDeGuia(guia) {
  const g = String(guia || '').trim();
  const limpio = g.replace(/forza(\s+delivery)?(\s+express)?|cargo(\s+expreso)?|boxful/gi, '').replace(/^[\s:#\-–—.]+/, '').trim();
  return limpio || g;
}
function msgEnvio(p) {
  const n = nombrePila(p.cliente), c = courierDeGuia(p.guia), g = numeroDeGuia(p.guia);
  let t = `Hola${n ? ' ' + n : ''} 😊 Tu pedido ${p.orderId} ya va en camino${c ? ' con ' + c.nombre : ''}. Tu número de guía es *${g}*.`;
  if (c && c.url) t += `\nPuedes rastrearlo en ${c.url} (entra a «Rastrear» y pega tu guía).`;
  t += `\nTambién lo ves en https://althamirgt.com con «Mis pedidos» (tu teléfono y tu número de orden). ¡Gracias por tu compra! 🖤`;
  return t;
}
async function enviarAvisosEnvio() {
  const C = AVISOS_CFG, ahora = Date.now();
  let enviados = 0;
  for (const p of await pedidos.listarPedidos()) {
    const estado = String(p.estado || '').trim().toLowerCase();
    if (!['enviado', 'en tránsito', 'en transito'].includes(estado) || !p.guia || !p.fecha) continue;
    if (ahora - p.fecha > C.envioMaxD * DIA_MS || pedidos.yaAvisado(p.orderId, 'envio')) continue;
    if (enviados >= C.maxRecordatoriosPorRevision) break;
    await telegramEnviarAdmin(
      `🚚 Pedido en camino · ${p.orderId}\n${p.cliente || 'Cliente'} · guía ${p.guia}\n` +
      `Toca para avisarle, el mensaje ya viene escrito:\n${enlaceWA(p.telefono, msgEnvio(p))}`, null);
    await pedidos.registrarAviso(p.orderId, 'envio');
    enviados++;
  }
  return enviados;
}

let avisosEnCurso = false;
async function revisarAvisos() { // se ejecuta cada 15 minutos
  if (avisosEnCurso) return;
  avisosEnCurso = true;
  try {
    await avisosCargados;
    const ahora = Date.now(), C = AVISOS_CFG, hoy = fechaGT(ahora), h = horaGT(ahora);
    if (diaSemanaGT(ahora) !== 0 && h >= C.resumenDesdeHora && h < C.resumenHastaHora && !pedidos.yaAvisado(hoy, 'resumen')) {
      await enviarResumenDiario(hoy);
    }
    if (enHorario(new Date(ahora))) await enviarRecordatoriosPago();
    if (enHorario(new Date(ahora))) await enviarAvisosEnvio();
  } catch (e) {
    console.error('[Avisos] Error en la revisión programada:', e.message);
  } finally { avisosEnCurso = false; }
}
setInterval(revisarAvisos, 15 * 60 * 1000).unref();
setTimeout(revisarAvisos, 30 * 1000).unref();

process.once('SIGTERM', () => { // Render avisa con SIGTERM antes de apagar: guardamos lo pendiente del historial
  Promise.race([pedidos.vaciarMensajes(), new Promise(r => setTimeout(r, 5000))]).finally(() => process.exit(0));
});
const estadoCargado = restaurarEsperas(); // los mensajes esperan a que termine (máx. 8 s)

app.listen(PORT, () => {
  console.log(`Noor bot activo en puerto ${PORT}`);
  if (!META_APP_SECRET) console.warn('[Seguridad] META_APP_SECRET no configurado — /webhook NO verifica la firma de Meta. Configúralo en Render.');
  if (!TELEGRAM_WEBHOOK_SECRET) console.warn('[Seguridad] TELEGRAM_WEBHOOK_SECRET no configurado — /telegram-webhook acepta cualquier origen.');
  if (!INTERNAL_API_SECRET) console.warn('[Seguridad] INTERNAL_API_SECRET no configurado — los pedidos con tarjeta no podrán registrarse.');
  // Pre-cargar inventario al arrancar
  leerInventario().then(p => console.log(`[Inicio] ${p?.length || 0} productos cargados desde Sheets`));
});
