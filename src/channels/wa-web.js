// WhatsApp con un chip aparte, conectado como "dispositivo vinculado" (igual que WhatsApp Web).
// - Se vincula una vez escaneando un QR desde el panel. La sesión queda en data/whatsapp-sesion.
// - Envía los mensajes de prospección aprobados, con límites y pausas para cuidar el número.
// - Cuando alguien escribe, el agente conversa, resuelve dudas y agenda la cita.
// Nota: esto no usa la API oficial de Meta. Para no arriesgar el chip: pocos mensajes al día,
// espaciados, solo en horario laboral, personalizados y respetando a quien pide "BAJA".
import fs from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import pino from "pino";
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } from "baileys";
import { settings, ROOT } from "../config.js";
import { getDb, now, logEvent, getOrCreateConversation, loadHistory, upsertLead, setBotActive, addTranscript } from "../db.js";
import { handleIncoming, recordOutgoing, MENSAJE_ERROR } from "../agent/agent.js";
import { notifyOwner } from "../services/notify.js";
import { getProspeccion } from "../prospeccion/config.js";
import { dentroDeHorarioEnvio } from "../prospeccion/servicio.js";
import { redactarPlantilla } from "../prospeccion/redactar.js";
import { iaDisponible } from "../ia/proveedor.js";
import { videoDeProspecto, borrarVideoDeProspecto } from "../prospeccion/videos.js";
import { baseBocetos } from "../prospeccion/boceto.js";
import { asegurarPublicada, publicada, publicarBocetos } from "../prospeccion/publicar.js";

const CARPETA = path.join(path.dirname(settings.dbPath === ":memory:" ? path.join(ROOT, "data", "x") : settings.dbPath), "whatsapp-sesion");
const db = () => getDb();
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const azar = (a, b) => a + Math.random() * (b - a);

let sock = null;
let estado = "apagado"; // apagado | conectando | esperando_qr | conectado
let qrActual = null;
let numero = null;
let reintentos = 0;

export const waActivo = () => !/^(0|false|no)$/i.test(process.env.WHATSAPP_CHIP ?? "true");
export const waConectado = () => estado === "conectado" && !!sock;

function asegurarTablas() {
  db().exec(`CREATE TABLE IF NOT EXISTS wa_contactos (id TEXT PRIMARY KEY, jid TEXT NOT NULL, actualizado TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wa_vistos (id TEXT PRIMARY KEY, creado TEXT NOT NULL);`);
  db().prepare("DELETE FROM wa_vistos WHERE creado < ?").run(new Date(Date.now() - 30 * 86400_000).toISOString());
}

/** Últimos 10 dígitos (número mexicano sin lada de país). */
export const diezDigitos = (s) => String(s || "").replace(/\D/g, "").slice(-10);

export const esBaja = (t) => {
  const s = String(t || "").trim();
  return (
    /^\s*(baja|alto|stop|no me (vuelvas a |vuelvan a )?escrib|ya no me (escribas|manden))/i.test(s) ||
    // "No me interesa", "No, gracias", "No nos interesa por ahora, gracias"... solo si es TODO el mensaje.
    /^(no,?\s*gracias|no (me|nos) interesa)(\s*(por (ahora|el momento)))?[\s,.!]*((muchas\s+)?gracias)?[\s.!]*$/i.test(s)
  );
};

// ---------- Conexión ----------

export async function startWaWeb() {
  if (!waActivo()) return;
  asegurarTablas();
  fs.mkdirSync(CARPETA, { recursive: true });
  await conectar();
  // Cola de envío de prospección: revisa cada minuto si toca mandar el siguiente.
  setInterval(() => enviarSiguienteWa().catch((e) => console.error("[whatsapp] cola:", e.message)), 60_000);
}

async function conectar() {
  estado = "conectando";
  const { state, saveCreds } = await useMultiFileAuthState(CARPETA);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {}
  sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: pino({ level: "silent" }),
    browser: Browsers.macOS("Agente Sebax"),
    markOnlineOnConnect: false, // para que tu celular siga recibiendo notificaciones
    syncFullHistory: false,
  });
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("connection.update", async (u) => {
    if (u.qr) {
      estado = "esperando_qr";
      qrActual = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
    }
    if (u.connection === "open") {
      estado = "conectado";
      qrActual = null;
      reintentos = 0;
      numero = diezDigitos(sock.user?.id?.split(":")[0]);
      console.log(`[whatsapp] conectado como ${numero}`);
      logEvent("whatsapp_conectado", null, { numero });
    }
    if (u.connection === "close") {
      const codigo = u.lastDisconnect?.error?.output?.statusCode;
      sock = null;
      if (apagandoWa) return; // se está apagando a propósito: no se reconecta
      if (codigo === DisconnectReason.loggedOut) {
        // Se desvinculó desde el celular: se borra la sesión y se pide un QR nuevo.
        estado = "apagado";
        numero = null;
        fs.rmSync(CARPETA, { recursive: true, force: true });
        fs.mkdirSync(CARPETA, { recursive: true });
        notifyOwner("error", "El chip de WhatsApp se desvinculó. Entra al panel y escanea el QR otra vez.");
      }
      reintentos++;
      const pausa = Math.min(60_000, 3000 * reintentos);
      setTimeout(() => conectar().catch((e) => console.error("[whatsapp] reconexión:", e.message)), pausa);
    }
  });
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    // "append" trae lo que llegó mientras el chip estaba desconectado (antes se descartaba y se perdía).
    if (type !== "notify" && type !== "append") return;
    for (const m of messages) recibir(m, { atrasado: type === "append" }).catch((e) => console.error("[whatsapp] mensaje:", e.message));
  });
}

export const numeroChip = () => diezDigitos(process.env.WA_NUMERO || "");

export async function estadoWa() {
  return { activo: waActivo(), estado, qr: qrActual, numero, numeroChip: numeroChip() || null };
}

/**
 * Vinculación con código de 8 caracteres (alternativa al QR): en el celular del chip se elige
 * "Vincular con número de teléfono" y se escribe el código.
 */
export async function pedirCodigoVinculacion(tel10 = numeroChip()) {
  const tel = diezDigitos(tel10);
  if (!/^\d{10}$/.test(tel)) throw new Error("Escribe el número del chip a 10 dígitos (WA_NUMERO en .env).");
  if (estado === "conectado") throw new Error("El chip ya está vinculado.");
  if (!sock) throw new Error("Todavía se está preparando la conexión; intenta en unos segundos.");
  const codigo = await sock.requestPairingCode(`52${tel}`);
  return { codigo: String(codigo).replace(/^(.{4})(.{4})$/, "$1-$2"), numero: tel };
}

let apagandoWa = false;
/**
 * Apagado limpio (al publicar una versión nueva o reiniciar): deja de enviar y cierra la conexión
 * SIN desvincular, para que la instancia nueva use la misma sesión y nunca haya dos mandando a la vez.
 */
export function detenerWa() {
  apagandoWa = true;
  estado = "apagado";
  try {
    sock?.end?.(new Error("apagando"));
  } catch {}
  sock = null;
}

export async function desconectarWa() {
  try {
    await sock?.logout();
  } catch {}
}

// ---------- Recibir y conversar ----------

/** Identidad del contacto: su número (10 dígitos) si WhatsApp lo da; si no, su id interno. */
export function contactoDe(m) {
  const k = m.key || {};
  const candidatos = [k.remoteJid, k.remoteJidAlt, k.senderPn, k.participant].filter(Boolean);
  const pn = candidatos.find((j) => j.endsWith("@s.whatsapp.net"));
  const jid = k.remoteJid;
  return { id: pn ? diezDigitos(pn) : jid, jid };
}

export const textoDe = (m) =>
  m.message?.conversation ||
  m.message?.extendedTextMessage?.text ||
  m.message?.imageMessage?.caption ||
  m.message?.videoMessage?.caption ||
  m.message?.ephemeralMessage?.message?.conversation ||
  m.message?.ephemeralMessage?.message?.extendedTextMessage?.text ||
  "";

// Si el cliente manda varios mensajes seguidos, se espera a que termine y se responde una vez.
const pendientes = new Map();

// Respuestas automáticas de WhatsApp Business (bienvenida, fuera de horario, "en breve te atendemos").
// No las escribió una persona: el bot no les contesta (si no, platica con un robot) y el prospecto
// sigue contando como "no respondió", así le llega su seguimiento normal.
const PATRONES_AUTOMATICOS = [
  /gracias por (comunicarte|comunicarse|contactarnos|contactar(te|se)? (a|con)|escribirnos|tu mensaje|su mensaje)/i,
  /nuestro horario (de (servicio|atenci[oó]n)|es)/i,
  /en (breve|cuanto (retomemos|podamos|estemos))[^.]{0,40}(atender|responder|contestar)/i,
  /(mensaje|respuesta) autom[aá]tic/i,
  /(estamos|nos encontramos) fuera (de|del) horario/i,
  /(haznos|h[aá]ganos|d[ée]janos) saber (c[oó]mo|en qu[eé]) (podemos|te podemos) ayudar/i,
  /agradecemos su preferencia/i,
  /no (realizamos|damos|brindamos|atendemos) (consultas|informes|atenci[oó]n)[^.]{0,30}(v[ií]a|por) (whats|redes|este medio)/i,
  /(est[aá]|la) cuenta (es|est[aá]) (manejada|atendida|administrada) por/i,
  /bienvenid[oa]s?(\s*\(a\))? a /i,
];
export const esRespuestaAutomatica = (texto) => PATRONES_AUTOMATICOS.some((r) => r.test(String(texto || "")));

// Nadie lee nuestro mensaje y escribe un texto largo en segundos: si llega así justo después de que
// le escribimos (y la persona no venía platicando), es la respuesta automática de su WhatsApp Business.
const SEGUNDOS_INSTANTANEA = 20;
const LARGO_INSTANTANEA = 60;
export function esRespuestaInstantanea(texto, segundosDesdeNuestro, platicandoReciente = false) {
  if (platicandoReciente || segundosDesdeNuestro == null) return false;
  return segundosDesdeNuestro >= 0 && segundosDesdeNuestro < SEGUNDOS_INSTANTANEA && String(texto || "").trim().length >= LARGO_INSTANTANEA;
}

/** Segundos entre nuestro último mensaje y `llegada`, y si el cliente escribió (de verdad) en los últimos 10 minutos. */
function contextoLlegada(id, llegada) {
  const conv = `wa:${id}`;
  const nuestro = db().prepare("SELECT creado FROM mensajes WHERE conversacion_id = ? AND rol = 'agente' ORDER BY id DESC LIMIT 1").get(conv);
  const hace10 = new Date(llegada - 10 * 60_000).toISOString();
  const platicando = !!db()
    .prepare("SELECT 1 FROM mensajes WHERE conversacion_id = ? AND rol = 'cliente' AND creado >= ? AND texto NOT LIKE '[Respuesta automática]%'")
    .get(conv, hace10);
  return { segundos: nuestro ? (llegada - Date.parse(nuestro.creado)) / 1000 : null, platicando };
}

/** Guarda la respuesta automática en la conversación (para verla en el panel) sin que cuente como respuesta del cliente. */
function guardarRespuestaAutomatica(id, nombre, texto) {
  const c = getOrCreateConversation("wa", id, nombre);
  db().prepare("INSERT INTO mensajes (conversacion_id, rol, texto, creado) VALUES (?, 'cliente', ?, ?)").run(c.id, `[Respuesta automática] ${texto}`, now());
  logEvent("respuesta_automatica", c.id, { id });
}

export const SOLO_IMAGEN ="[El cliente mandó una imagen, sticker o archivo sin texto. Pídele que te lo describa por escrito.]";
/** ¿En los últimos 7 días el cliente ya mandó una imagen sola y el bot ya le contestó pidiendo texto? */
export function yaPidioTexto(id) {
  const desde = new Date(Date.now() - 7 * 86400_000).toISOString();
  const ult = db()
    .prepare("SELECT id FROM mensajes WHERE conversacion_id = ? AND rol = 'cliente' AND texto LIKE '%imagen, sticker o archivo sin texto%' AND creado >= ? ORDER BY id DESC LIMIT 1")
    .get(`wa:${id}`, desde);
  if (!ult) return false;
  return !!db().prepare("SELECT 1 FROM mensajes WHERE conversacion_id = ? AND rol = 'agente' AND id > ?").get(`wa:${id}`, ult.id);
}
const avisoImagenReciente = (id) =>
  !!db()
    .prepare("SELECT 1 FROM eventos WHERE tipo = 'imagenes_sin_texto' AND conversacion_id = ? AND creado >= ?")
    .get(`wa:${id}`, new Date(Date.now() - 6 * 3600_000).toISOString());

// ---------- Mensajes atrasados ----------
// Lo que los clientes escriben con el chip desconectado llega al reconectar. Se contesta si es reciente;
// si es más viejo, solo se le avisa a Sebastián para que lo vea él.
const HORAS_ATRASADO = 72;
const TIPOS_CON_CONTENIDO = ["imageMessage", "videoMessage", "audioMessage", "stickerMessage", "documentMessage", "documentWithCaptionMessage", "locationMessage", "contactMessage", "viewOnceMessage", "viewOnceMessageV2", "ephemeralMessage"];

/** Hora (ms) en que se escribió el mensaje, según WhatsApp. */
export const horaDe = (m, siNo = Date.now()) => {
  const t = Number(m.messageTimestamp?.toNumber?.() ?? m.messageTimestamp ?? 0);
  return t > 0 ? t * 1000 : siNo;
};

/** "contestar" | "avisar" (muy viejo) | "ignorar" (avisos de sistema, reacciones, llaves...) */
export function queHacerConAtrasado(m, ahora = Date.now()) {
  if (!m.message || m.messageStubType) return "ignorar";
  if (!textoDe(m).trim() && !TIPOS_CON_CONTENIDO.some((t) => m.message[t])) return "ignorar";
  return ahora - horaDe(m, ahora) <= HORAS_ATRASADO * 3600_000 ? "contestar" : "avisar";
}

/** Marca el mensaje como visto. Devuelve false si ya se había procesado (para no contestar dos veces). */
export function marcarVisto(m) {
  if (!m.key?.id) return true;
  return db().prepare("INSERT OR IGNORE INTO wa_vistos (id, creado) VALUES (?, ?)").run(`${m.key.remoteJid}|${m.key.id}`, now()).changes > 0;
}

// Última vez (ms) que se le escribió a cada contacto desde el chip o su celular.
const ultimoNuestro = new Map();

/** ¿Alguien del equipo ya le contestó después de ese momento (en el panel o desde el celular)? */
export function yaContestado(id, hora) {
  if ((ultimoNuestro.get(id) || 0) > hora) return true;
  return !!db()
    .prepare("SELECT 1 FROM mensajes WHERE conversacion_id = ? AND rol = 'humano' AND creado > ?")
    .get(`wa:${id}`, new Date(hora).toISOString());
}

export async function recibir(m, { atrasado = false } = {}) {
  const jid = m.key?.remoteJid || "";
  if (m.key?.fromMe && (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid"))) {
    const { id: de } = contactoDe(m);
    ultimoNuestro.set(de, Math.max(ultimoNuestro.get(de) || 0, horaDe(m)));
  }
  if (m.key?.fromMe || !jid || jid.endsWith("@g.us") || jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
  if (atrasado) {
    const accion = queHacerConAtrasado(m);
    if (accion === "ignorar") return;
    if (accion === "avisar") {
      const quien = contactoDe(m).id;
      if (marcarVisto(m)) notifyOwner("derivacion", `${m.pushName || quien} (${quien}) escribió hace más de ${HORAS_ATRASADO} horas, mientras el chip estaba desconectado: "${textoDe(m).slice(0, 200) || "imagen, audio o archivo"}". El agente no le contestó; míralo tú.`, { id: quien });
      return;
    }
  }
  const { id } = contactoDe(m);
  db().prepare("INSERT INTO wa_contactos (id, jid, actualizado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET jid = excluded.jid, actualizado = excluded.actualizado").run(id, jid, now());
  let texto = textoDe(m).trim();
  if (!texto) {
    if (m.message?.audioMessage) texto = "[El cliente mandó un audio que no puedes escuchar. Pídele amablemente que lo escriba.]";
    else if (m.message) texto = SOLO_IMAGEN;
    else return;
  }
  if (!marcarVisto(m)) return;
  const p = pendientes.get(id) || { textos: [], instantaneas: new Set(), nombre: m.pushName || null, timer: null, atrasado: false, hora: 0 };
  const llegada = atrasado ? horaDe(m) : Date.now();
  if (atrasado) p.atrasado = true;
  else p.enVivo = true;
  p.hora = Math.max(p.hora, llegada);
  const ctx = contextoLlegada(id, llegada);
  if (esRespuestaInstantanea(texto, ctx.segundos, ctx.platicando)) p.instantaneas.add(texto);
  p.textos.push(texto);
  clearTimeout(p.timer);
  p.timer = setTimeout(() => {
    pendientes.delete(id);
    // Las respuestas automáticas se guardan aparte; si la persona escribió algo más, se responde solo eso.
    const esAuto = (t) => esRespuestaAutomatica(t) || p.instantaneas.has(t);
    const automaticas = p.textos.filter(esAuto);
    if (automaticas.length) {
      for (const t of automaticas) guardarRespuestaAutomatica(id, p.nombre, t);
      p.textos = p.textos.filter((t) => !esAuto(t));
      if (!p.textos.length) return;
    }
    // Solo imágenes otra vez (ya se le pidió una vez que lo escribiera): el bot no repite lo mismo;
    // se guarda el mensaje y se le avisa a Sebastián para que las vea en el chip.
    if (p.textos.every((t) => t === SOLO_IMAGEN) && yaPidioTexto(id)) {
      db().prepare("INSERT INTO mensajes (conversacion_id, rol, texto, creado) VALUES (?, 'cliente', ?, ?)").run(`wa:${id}`, SOLO_IMAGEN, now());
      if (!avisoImagenReciente(id)) {
        logEvent("imagenes_sin_texto", `wa:${id}`, { id });
        notifyOwner("derivacion", `${p.nombre || id} (${id}) sigue mandando imágenes sin texto. El bot ya le pidió una vez que lo escribiera; míralas tú en el WhatsApp del chip.`);
      }
      return;
    }
    // Atrasado y ya contestado por Sebastián mientras tanto: solo se guarda.
    if (p.atrasado && !p.enVivo && yaContestado(id, p.hora)) {
      const c = getOrCreateConversation("wa", id, p.nombre);
      addTranscript(c.id, "cliente", p.textos.join("\n"));
      logEvent("atrasado_ya_contestado", c.id, { id });
      return;
    }
    if (p.atrasado) console.log(`[whatsapp] mensaje atrasado de ${id}: se contesta`);
    procesarMensaje({ id, jid, texto: p.textos.join("\n"), nombre: p.nombre }).catch((e) => {
      console.error(`[whatsapp] ${id}:`, e.message);
      notifyOwner("error", `No se pudo responder el WhatsApp de ${p.nombre || id}: ${e.message}`);
    });
  }, Number(process.env.WA_ESPERA_MS || (p.atrasado ? 20_000 : 7000)));
  pendientes.set(id, p);
}

/** WhatsApp personal del dueño (a 10 dígitos): ahí llegan los avisos. OWNER_WHATSAPP o el de la config. */
export function numeroDueno() {
  const crudo = process.env.OWNER_WHATSAPP || getProspeccion().remitente?.whatsapp || "";
  const d = String(crudo).replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
}

let jidDueno = null;
/** Manda un aviso al WhatsApp personal del dueño desde el chip. Devuelve false si no se pudo. */
export async function avisarDueno(texto) {
  const tel = numeroDueno();
  if (!tel || !waConectado() || tel === numero) return false;
  try {
    jidDueno ||= await resolverJid(tel);
    if (!jidDueno) return false;
    await sock.sendMessage(jidDueno, { text: texto });
    return true;
  } catch (e) {
    console.error("[whatsapp] no se pudo avisar al dueño:", e.message);
    return false;
  }
}

/** Manda un video o una imagen al WhatsApp personal del dueño. `media` = { video: Buffer } o { image: Buffer }. */
const esPng = (b) => Buffer.isBuffer(b) && b.length > 8 && b.readUInt32BE(0) === 0x89504e47;

export async function avisarDuenoMedia(media, caption = "") {
  const tel = numeroDueno();
  if (!tel || !waConectado() || tel === numero) return false;
  try {
    jidDueno ||= await resolverJid(tel);
    if (!jidDueno) return false;
    // Las imágenes con su tipo real (los carruseles son PNG): sin eso WhatsApp las supone JPG y en
    // algunos teléfonos llegan como archivo en vez de como foto lista para guardar y publicar.
    const tipo = media.video ? "video/mp4" : media.image ? (esPng(media.image) ? "image/png" : "image/jpeg") : null;
    await sock.sendMessage(jidDueno, { ...media, caption, ...(tipo ? { mimetype: tipo } : {}) });
    return true;
  } catch (e) {
    console.error("[whatsapp] no se pudo mandar el archivo al dueño:", e.message);
    return false;
  }
}

/**
 * Te manda a TI el primer mensaje tal como lo recibiría un negocio (video + texto del siguiente en la
 * fila), para que veas cómo llega. No cuenta en el límite diario ni marca al negocio como contactado.
 */
export async function probarPrimerMensaje() {
  const tel = numeroDueno();
  if (!tel || !waConectado() || tel === numero) throw new Error("El chip no está conectado o tu número es el mismo que el del chip");
  const p =
    db().prepare("SELECT * FROM prospectos WHERE estado = 'aprobado' AND IFNULL(whatsapp_texto,'') != '' ORDER BY puntaje DESC, id LIMIT 1").get() ||
    db().prepare("SELECT * FROM prospectos WHERE estado = 'por_revisar' AND IFNULL(whatsapp_texto,'') != '' ORDER BY puntaje DESC, id LIMIT 1").get();
  if (!p) throw new Error("No hay ningún negocio con mensaje listo");
  jidDueno ||= await resolverJid(tel);
  const video = videoPresentacion();
  const texto = conPortafolio(p.whatsapp_texto);
  if (video) await enviarVideo(jidDueno, video, texto);
  else await enviarTexto(jidDueno, texto);
  return { negocio: p.nombre, video: !!video, numero: tel };
}

/** Lógica de un mensaje entrante (separada de la conexión para poder probarla). */
export async function procesarMensaje({ id, jid, texto, nombre }, enviar = enviarTexto) {
  const tel = /^\d{10}$/.test(id) ? id : null;
  // Si el dueño le escribe al chip (por ejemplo, contestando un aviso), el agente no le responde como a un cliente.
  if (tel && tel === numeroDueno()) {
    console.log(`[whatsapp] mensaje del dueño ignorado: "${texto.slice(0, 60)}"`);
    return "dueno";
  }
  const prospecto = tel ? db().prepare("SELECT * FROM prospectos WHERE telefono = ? ORDER BY id DESC LIMIT 1").get(tel) : null;
  const convId = `wa:${id}`;

  if (esBaja(texto)) {
    if (prospecto) db().prepare("UPDATE prospectos SET estado = 'no_contactar', actualizado = ? WHERE id = ?").run(now(), prospecto.id);
    const c = getOrCreateConversation("wa", id, nombre);
    addTranscript(c.id, "cliente", texto);
    setBotActive(c.id, false);
    await enviar(jid, "Entendido, no te volveremos a escribir. Que tengas excelente día.");
    logEvent("prospecto_baja", c.id, { via: "whatsapp" });
    return "baja";
  }

  const c = getOrCreateConversation("wa", id, nombre || prospecto?.nombre || null);
  const primeraVez = loadHistory(c.id).length === 0;
  if (!prospecto && primeraVez) {
    notifyOwner("lead_nuevo", `Alguien nuevo escribió al chip${nombre ? ` (${nombre})` : ""}${tel ? `, tel. ${tel}` : ""}: "${texto.slice(0, 160)}"`, { id });
  }
  if (prospecto && primeraVez) {
    const razones = (() => { try { return JSON.parse(prospecto.razones || "[]").join(", "); } catch { return ""; } })();
    if (prospecto.envios > 0 && prospecto.whatsapp_texto) {
      const conVideo = !!db()
        .prepare("SELECT 1 FROM eventos WHERE tipo = 'prospecto_whatsapp' AND json_extract(datos, '$.prospecto') = ? AND json_extract(datos, '$.video') = 1")
        .get(prospecto.id);
      await recordOutgoing(
        c.id,
        prospecto.whatsapp_texto,
        "agente",
        `[Prospección] Le escribimos primero a este negocio (${prospecto.nombre}, ${prospecto.giro || prospecto.rubro || ""}, ${[prospecto.colonia, prospecto.ciudad].filter(Boolean).join(", ")}). Situación detectada: ${razones}. Este fue el mensaje de WhatsApp que se le envió${conVideo ? " (junto con un video: ya lo vio, no se lo vuelvas a mandar)" : ""} y ahora está respondiendo`
      );
      if (prospecto.envios > 1) {
        await recordOutgoing(c.id, textoSeguimiento(prospecto), "agente", "[Prospección] Como no respondió, días después se le mandó este seguimiento");
      }
    }
    upsertLead(c.id, { empresa: prospecto.nombre, telefono: tel, email: prospecto.email || undefined, necesidad: `Prospecto ${prospecto.rubro || ""}: ${razones}`.slice(0, 300), etapa: "interesado" });
    if (["enviado", "whatsapp", "aprobado", "por_revisar"].includes(prospecto.estado)) {
      db().prepare("UPDATE prospectos SET estado = 'respondio', actualizado = ? WHERE id = ?").run(now(), prospecto.id);
    }
    notifyOwner("lead_nuevo", `${prospecto.nombre} (${[prospecto.rubro, prospecto.ciudad].filter(Boolean).join(", ")}) respondió: "${texto.slice(0, 200)}"\nTel. ${tel}. El agente ya le está contestando.`, { prospecto: prospecto.id, telefono: tel });
  }

  if (!iaDisponible()) {
    addTranscript(c.id, "cliente", texto);
    notifyOwner("derivacion", `${nombre || id} te escribió por WhatsApp y no hay IA configurada para responder.`, { id });
    return "sin_ia";
  }
  const { respuesta } = await handleIncoming({ canal: "wa", externoId: id, texto, nombre });
  if (!respuesta) return "pausado";
  if (respuesta === MENSAJE_ERROR) {
    notifyOwner("error", `El agente no pudo responder el WhatsApp de ${nombre || id}. Revisa la conversación en el panel.`, { id });
    return "error_ia";
  }
  // Si el agente repite un link de boceto viejo (del historial), sale con la dirección pública actual.
  await enviar(jid, /^https:\/\//.test(baseBocetos()) ? respuesta.replace(/(?:https?:\/\/)?[a-z0-9.-]+\.(?:onrender\.com|trycloudflare\.com)\/m\//gi, `${baseBocetos()}/m/`) : respuesta);
  return "respondido";
}

/**
 * Todo lo que sale por WhatsApp (respuestas, seguimientos, mensajes del panel, pies de video) lleva
 * el link FIJO de la muestra (GitHub Pages), nunca el del túnel, que cambia al reiniciar la laptop.
 * Si la muestra que se menciona aún no está publicada (por ejemplo, un prospecto por revisar),
 * se marca para publicar y se sube.
 */
export function conLinkFijo(texto) {
  if (!texto || !/^https:\/\//.test(baseBocetos()) || baseBocetos() === settings.publicUrl) return texto;
  const t = String(texto).replace(/(?:https?:\/\/)?(?:[a-z0-9.-]+\.(?:onrender\.com|trycloudflare\.com)|localhost:\d+|127\.0\.0\.1:\d+)\/m\//gi, `${baseBocetos()}/m/`);
  try {
    const claves = [...t.matchAll(/\/m\/[a-z0-9-]*?-?([a-f0-9]{8})\b/gi)].map((m) => m[1].toLowerCase());
    let falta = false;
    for (const clave of new Set(claves)) {
      const p = db().prepare("SELECT * FROM prospectos WHERE boceto = ?").get(clave);
      if (p && !publicada(p)) {
        db().prepare("UPDATE prospectos SET publicado = 1, actualizado = ? WHERE id = ?").run(now(), p.id);
        falta = true;
      }
    }
    if (falta) publicarBocetos();
  } catch (e) {
    console.error("[muestras] no se pudo revisar la muestra del mensaje:", e.message);
  }
  return t;
}

/** Envía texto simulando que se escribe (pausa proporcional al largo). */
async function enviarTexto(jid, texto) {
  if (!waConectado()) throw new Error("El chip de WhatsApp no está conectado");
  texto = conLinkFijo(texto);
  try {
    await sock.presenceSubscribe(jid);
    await sock.sendPresenceUpdate("composing", jid);
  } catch {}
  await espera(Math.min(9000, 1200 + texto.length * 35));
  await sock.sendMessage(jid, { text: texto });
  try {
    await sock.sendPresenceUpdate("paused", jid);
  } catch {}
}

/** Para sendToChannel (mensajes del panel, seguimientos, recordatorios de cita). */
/** Ruta del video de presentación ("quiénes somos"), si está cargado y pesa menos de 16 MB. */
/**
 * Todo primer mensaje a un negocio lleva el link del portafolio (además de su muestra, si la tiene).
 * Va antes de la pregunta final para que el mensaje siga terminando en algo fácil de responder.
 */
export function conPortafolio(texto, url = getProspeccion().remitente?.portafolio) {
  const t = String(texto || "");
  if (!url || !t.trim() || t.includes(url)) return t;
  const linea = `Y aquí pueden ver otros trabajos míos: ${url}`;
  const partes = t.trimEnd().split(/\n\s*\n/);
  if (partes.length > 1 && /\?\s*$/.test(partes.at(-1))) partes.splice(-1, 0, linea);
  else partes.push(linea);
  return partes.join("\n\n");
}

export const videoPresentacion = () => rutaVideo(getProspeccion().envio.video_presentacion);
/** Video "Proyectos reales" (trabajos entregados a clientes): da confianza cuando el cliente duda. */
export const videoProyectos = () => rutaVideo(getProspeccion().envio.video_proyectos);

function rutaVideo(v) {
  if (!v) return null;
  const ruta = path.isAbsolute(v) ? v : path.join(ROOT, v);
  try {
    const st = fs.statSync(ruta);
    return st.isFile() && st.size > 0 && st.size < 16 * 1024 * 1024 ? ruta : null;
  } catch {
    return null;
  }
}

/** Manda el video de presentación con un texto abajo (en la misma burbuja). */
async function enviarVideo(jid, ruta, caption) {
  if (!waConectado()) throw new Error("El chip de WhatsApp no está conectado");
  try {
    await sock.presenceSubscribe(jid);
    await sock.sendPresenceUpdate("composing", jid);
  } catch {}
  await espera(azar(2500, 5000));
  await sock.sendMessage(jid, { video: fs.readFileSync(ruta), caption: conLinkFijo(caption), mimetype: "video/mp4" });
  try {
    await sock.sendPresenceUpdate("paused", jid);
  } catch {}
}

/** Para el agente: manda el video de presentación a un contacto de WhatsApp. */
export async function sendWaVideo(id, caption = "", ruta = videoPresentacion()) {
  if (!ruta) throw new Error("No hay video cargado");
  const fila = db().prepare("SELECT jid FROM wa_contactos WHERE id = ?").get(String(id));
  const jid = fila?.jid || (/^\d{10}$/.test(String(id)) ? await resolverJid(id) : null);
  if (!jid) throw new Error("No se encontró el chat de WhatsApp de este contacto");
  await enviarVideo(jid, ruta, caption);
}

/** Manda un video MP4 (en memoria) a un contacto de WhatsApp, para que se reproduzca en el chat. */
export async function sendWaVideoArchivo(id, video, caption = "") {
  if (!waConectado()) throw new Error("El chip de WhatsApp no está conectado");
  const fila = db().prepare("SELECT jid FROM wa_contactos WHERE id = ?").get(String(id));
  const jid = fila?.jid || (/^\d{10}$/.test(String(id)) ? await resolverJid(id) : null);
  if (!jid) throw new Error("No se encontró el chat de WhatsApp de este contacto");
  await sock.sendMessage(jid, { video, caption: conLinkFijo(caption), mimetype: "video/mp4" });
}

/** Manda un archivo (PDF, por ejemplo una cotización) a un contacto de WhatsApp, con un texto abajo. */
export async function sendWaDocumento(id, archivo, nombre, caption = "", mimetype = "application/pdf") {
  if (!waConectado()) throw new Error("El chip de WhatsApp no está conectado");
  const fila = db().prepare("SELECT jid FROM wa_contactos WHERE id = ?").get(String(id));
  const jid = fila?.jid || (/^\d{10}$/.test(String(id)) ? await resolverJid(id) : null);
  if (!jid) throw new Error("No se encontró el chat de WhatsApp de este contacto");
  try {
    await sock.presenceSubscribe(jid);
    await sock.sendPresenceUpdate("composing", jid);
  } catch {}
  await espera(azar(1500, 3500));
  await sock.sendMessage(jid, { document: archivo, fileName: nombre, mimetype, caption: conLinkFijo(caption) });
  try {
    await sock.sendPresenceUpdate("paused", jid);
  } catch {}
}

export async function sendWaWeb(id, texto) {
  const fila = db().prepare("SELECT jid FROM wa_contactos WHERE id = ?").get(String(id));
  let jid = fila?.jid;
  if (!jid && /^\d{10}$/.test(String(id))) jid = await resolverJid(id);
  if (!jid) throw new Error("No se encontró el chat de WhatsApp de este contacto");
  await enviarTexto(jid, texto);
}

/** Busca si el número tiene WhatsApp y devuelve su id (o null si es fijo / no usa WhatsApp). */
async function resolverJid(tel10) {
  const [r] = (await sock.onWhatsApp(`52${tel10}`)) || [];
  return r?.exists ? r.jid : null;
}

// ---------- Cola de prospección ----------

export function enviadosWaHoy(ahora = new Date()) {
  const desde = new Date(ahora.getTime() - 24 * 3600_000).toISOString();
  return db().prepare("SELECT COUNT(*) n FROM eventos WHERE tipo = 'prospecto_whatsapp' AND creado >= ?").get(desde).n;
}

/**
 * Límite de hoy con calentamiento: arranca en whatsapp_limite_diario y sube whatsapp_subir_por_semana
 * cada semana desde el primer envío, hasta whatsapp_limite_maximo. Si en los últimos 7 días al menos
 * el 15 % de los contactados pidió BAJA, se frena en el límite inicial (señal de que molesta).
 */
export function limiteWaHoy(ahora = new Date()) {
  const e = getProspeccion().envio;
  const base = Number(e.whatsapp_limite_diario) || 0;
  const paso = Number(e.whatsapp_subir_por_semana) || 0;
  const maximo = Math.max(base, Number(e.whatsapp_limite_maximo) || base);
  const primero = db().prepare("SELECT MIN(creado) t FROM eventos WHERE tipo = 'prospecto_whatsapp'").get().t;
  const semanas = primero ? Math.max(0, Math.floor((ahora - new Date(primero)) / (7 * 86400_000))) : 0;
  const hace7 = new Date(ahora.getTime() - 7 * 86400_000).toISOString();
  const enviados7 = db().prepare("SELECT COUNT(*) n FROM eventos WHERE tipo = 'prospecto_whatsapp' AND creado >= ?").get(hace7).n;
  const bajas7 = db().prepare("SELECT COUNT(*) n FROM eventos WHERE tipo = 'prospecto_baja' AND creado >= ?").get(hace7).n;
  const frenado = enviados7 >= 10 && bajas7 / enviados7 >= 0.15;
  const limite = frenado ? base : Math.min(maximo, base + semanas * paso);
  return { limite, base, maximo, paso, semanas, frenado, bajas7, enviados7 };
}

let enviando = false;
let proximoEnvio = 0;

/** Texto del seguimiento por WhatsApp (sale de la plantilla: siempre el mismo para el mismo negocio). */
export const textoSeguimiento = (p) => redactarPlantilla(p, getProspeccion(), { seguimiento: true }).whatsapp;

/** Prospectos contactados por WhatsApp que no han contestado en N días y aún no reciben seguimiento. */
export function seguimientosPendientesWa(ahora = new Date()) {
  const dias = Number(getProspeccion().envio.dias_para_seguimiento || 0);
  if (!dias) return [];
  const limite = new Date(ahora.getTime() - dias * 86400_000).toISOString();
  return db()
    .prepare(
      `SELECT p.* FROM prospectos p
       WHERE p.estado = 'enviado' AND p.envios = 1 AND p.ultimo_envio <= ? AND IFNULL(p.telefono,'') != '' AND p.fuente != 'ejemplo'
         AND EXISTS (SELECT 1 FROM eventos e WHERE e.tipo = 'prospecto_whatsapp' AND json_extract(e.datos, '$.prospecto') = p.id)
       ORDER BY p.ultimo_envio LIMIT 20`
    )
    .all(limite);
}

/** Manda UN seguimiento si hay pendientes y no se ha usado la mitad del límite del día en seguimientos. */
async function enviarSeguimientoWa(cfg, ahora) {
  const tope = Math.ceil(limiteWaHoy(ahora).limite / 2);
  const desde = new Date(ahora.getTime() - 24 * 3600_000).toISOString();
  const hechos = db()
    .prepare("SELECT COUNT(*) n FROM eventos WHERE tipo = 'prospecto_whatsapp' AND creado >= ? AND json_extract(datos, '$.seguimiento') = 1")
    .get(desde).n;
  if (hechos >= tope) return null;
  const [p] = seguimientosPendientesWa(ahora);
  if (!p) return null;
  const nota = `Seguimiento por WhatsApp el ${ahora.toISOString().slice(0, 10)} (no respondió al primer mensaje)`;
  // Se marca antes de enviar: aunque algo falle a medias, nunca se le manda dos veces el seguimiento.
  const r = db()
    .prepare("UPDATE prospectos SET envios = 2, ultimo_envio = ?, notas = TRIM(COALESCE(notas,'') || char(10) || ?), actualizado = ? WHERE id = ? AND envios = 1")
    .run(now(), nota, now(), p.id);
  if (!r.changes) return null;
  const jid = db().prepare("SELECT jid FROM wa_contactos WHERE id = ?").get(p.telefono)?.jid || (await resolverJid(p.telefono));
  if (!jid) return null;
  try {
    await enviarTexto(jid, textoSeguimiento(p));
    logEvent("prospecto_whatsapp", null, { prospecto: p.id, telefono: p.telefono, seguimiento: true });
    console.log(`[whatsapp] seguimiento enviado a ${p.nombre}`);
  } catch (err) {
    db().prepare("UPDATE prospectos SET error = ? WHERE id = ?").run(`Seguimiento no enviado: ${err.message}`, p.id);
  }
  return p.id;
}

/** Manda UN mensaje de prospección si toca (horario, límite diario y pausa al azar entre mensajes). */
export async function enviarSiguienteWa(ahora = new Date()) {
  if (enviando || apagandoWa || !waConectado()) return null;
  // Con túnel, no se manda nada hasta tener la dirección pública (si no, el link del boceto saldría roto).
  if ((process.env.TUNEL || "").toLowerCase() === "cloudflare" && !/^https:\/\//.test(settings.publicUrl)) return null;
  const cfg = getProspeccion();
  const e = cfg.envio;
  if (!dentroDeHorarioEnvio(cfg, ahora) || Date.now() < proximoEnvio) return null;
  // La pausa mínima se respeta aunque el agente se haya reiniciado (se mide desde el último envío guardado).
  const ultimo = db().prepare("SELECT MAX(creado) t FROM eventos WHERE tipo = 'prospecto_whatsapp'").get().t;
  if (ultimo && Date.now() - new Date(ultimo).getTime() < e.whatsapp_minutos_min * 60_000) return null;
  if (enviadosWaHoy(ahora) >= limiteWaHoy(ahora).limite) return null;
  enviando = true;
  try {
    // Primero los seguimientos (a quien no contestó en N días), hasta la mitad del límite del día.
    const seg = await enviarSeguimientoWa(cfg, ahora);
    if (seg) {
      proximoEnvio = Date.now() + azar(e.whatsapp_minutos_min, e.whatsapp_minutos_max) * 60_000;
      return seg;
    }
    // Hasta 3 intentos por vuelta: los teléfonos fijos sin WhatsApp se saltan sin gastar el turno.
    for (let i = 0; i < 3; i++) {
      // envio.ciudad_prioritaria: los aprobados de esa ciudad salen antes que los demás, aunque tengan menos puntaje.
      let p = db()
        .prepare("SELECT * FROM prospectos WHERE estado = 'aprobado' AND IFNULL(telefono,'') != '' AND fuente != 'ejemplo' ORDER BY (IFNULL(ciudad,'') = ?) DESC, puntaje DESC, id LIMIT 1")
        .get(String(e.ciudad_prioritaria || ""));
      // Modo automático: si no hay nada aprobado, el agente elige solo al mejor prospecto pendiente.
      const umbral = Number(cfg.automatico.aprobar_solos_desde_puntaje || 0);
      if (!p && umbral > 0) {
        // Va alternando rubros: primero el rubro al que hace más tiempo no se le escribe (o nunca),
        // y dentro de él, el de mejor puntaje. Así no le escribe solo a restaurantes.
        p = db()
          .prepare(
            `SELECT p.* FROM prospectos p
             LEFT JOIN (SELECT rubro, MAX(ultimo_envio) u FROM prospectos WHERE envios > 0 GROUP BY rubro) s ON s.rubro = p.rubro
             WHERE p.estado = 'por_revisar' AND p.puntaje >= ? AND IFNULL(p.telefono,'') != '' AND IFNULL(p.whatsapp_texto,'') != '' AND p.fuente != 'ejemplo'
             ORDER BY IFNULL(s.u, '') ASC, p.puntaje DESC, p.id LIMIT 1`
          )
          .get(umbral);
        if (p) {
          db().prepare("UPDATE prospectos SET estado = 'aprobado', notas = TRIM(COALESCE(notas,'') || char(10) || 'Aprobado automáticamente por puntaje') WHERE id = ?").run(p.id);
          logEvent("prospecto_autoaprobado", null, { prospecto: p.id, puntaje: p.puntaje });
        }
      }
      if (!p) return null;
      // Su muestra tiene que abrir antes de mandarle el link (GitHub Pages tarda ~1 min en publicarla).
      if (!(await asegurarPublicada(p))) return null;
      const jid = await resolverJid(p.telefono);
      if (!jid) {
        db().prepare("UPDATE prospectos SET estado = 'fallido', error = ?, actualizado = ? WHERE id = ?").run("Ese número no tiene WhatsApp (puede ser teléfono fijo)", now(), p.id);
        await espera(azar(4000, 9000));
        continue;
      }
      db().prepare("UPDATE prospectos SET estado = 'enviado', envios = envios + 1, ultimo_envio = ?, actualizado = ? WHERE id = ?").run(now(), now(), p.id);
      try {
        // Si hay video, el primer mensaje va como video con el texto abajo (más confianza): el personalizado
        // de ese negocio (su nombre y su boceto, hecho en la noche) o, si no está listo, el de presentación.
        const propio = e.video_en_primer_mensaje !== false ? videoDeProspecto(p.id) : null;
        const video = propio || (e.video_en_primer_mensaje !== false ? videoPresentacion() : null);
        // El link del boceto siempre sale con la dirección pública actual (Render o túnel pudieron cambiar).
        if (/^https:\/\//.test(baseBocetos())) p.whatsapp_texto = p.whatsapp_texto.replace(/https?:\/\/[^\s/]+\/m\//g, `${baseBocetos()}/m/`);
        p.whatsapp_texto = conPortafolio(p.whatsapp_texto);
        db().prepare("UPDATE prospectos SET whatsapp_texto = ? WHERE id = ?").run(p.whatsapp_texto, p.id);
        if (video) await enviarVideo(jid, video, p.whatsapp_texto);
        else await enviarTexto(jid, p.whatsapp_texto);
        db().prepare("INSERT INTO wa_contactos (id, jid, actualizado) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET jid = excluded.jid").run(p.telefono, jid, now());
        logEvent("prospecto_whatsapp", null, { prospecto: p.id, telefono: p.telefono, video: !!video, personalizado: !!propio });
        if (propio) borrarVideoDeProspecto(p.id);
        console.log(`[whatsapp] prospección enviada a ${p.nombre}`);
      } catch (err) {
        db().prepare("UPDATE prospectos SET estado = 'fallido', envios = envios - 1, error = ? WHERE id = ?").run(err.message, p.id);
      }
      proximoEnvio = Date.now() + azar(e.whatsapp_minutos_min, e.whatsapp_minutos_max) * 60_000;
      return p.id;
    }
    return null;
  } finally {
    enviando = false;
  }
}
