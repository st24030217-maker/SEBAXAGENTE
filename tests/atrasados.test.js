// Mensajes que llegan mientras el chip está desconectado (no se conecta a WhatsApp ni a ninguna IA).
import { test, before } from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";
process.env.ANTHROPIC_API_KEY = "";
process.env.GEMINI_API_KEY = "";
process.env.SMTP_USER = "";
process.env.OWNER_WEBHOOK_URL = "";
process.env.WA_ESPERA_MS = "30";

const { openDb, getDb } = await import("../src/db.js");
const { recibir, queHacerConAtrasado } = await import("../src/channels/wa-web.js");

const seg = (horasAtras = 0) => Math.floor(Date.now() / 1000 - horasAtras * 3600);
const msg = (tel, id, texto, horas = 0, extra = {}) => ({
  key: { remoteJid: `521${tel}@s.whatsapp.net`, id, fromMe: false },
  messageTimestamp: seg(horas),
  message: { conversation: texto },
  ...extra,
});
const textos = (tel) => getDb().prepare("SELECT texto FROM mensajes WHERE conversacion_id = ? AND rol = 'cliente'").all(`wa:${tel}`).map((m) => m.texto);
const eventos = (tel) => getDb().prepare("SELECT tipo FROM eventos WHERE conversacion_id = ?").all(`wa:${tel}`).map((e) => e.tipo);
const esperar = () => new Promise((r) => setTimeout(r, 120));

before(() => {
  openDb(":memory:");
  getDb().exec("CREATE TABLE IF NOT EXISTS wa_vistos (id TEXT PRIMARY KEY, creado TEXT NOT NULL);");
});

test("un mensaje atrasado de hace horas se procesa una sola vez", async () => {
  await recibir(msg("8710000101", "A1", "Cuánto cuesta?", 5), { atrasado: true });
  await recibir(msg("8710000101", "A1", "Cuánto cuesta?", 5), { atrasado: true });
  await esperar();
  await recibir(msg("8710000101", "A1", "Cuánto cuesta?", 5));
  await esperar();
  assert.deepEqual(textos("8710000101"), ["Cuánto cuesta?"]);
  assert.ok(!eventos("8710000101").includes("atrasado_ya_contestado"));
});

test("un mensaje sin descifrar no se marca como visto: cuando llega bien, se procesa", async () => {
  await recibir(msg("8710000102", "B1", "", 1, { message: undefined }), { atrasado: true });
  await recibir(msg("8710000102", "B1", "Hola", 1));
  await esperar();
  assert.deepEqual(textos("8710000102"), ["Hola"]);
});

test("muy viejo solo avisa; avisos de sistema y reacciones se ignoran", async () => {
  assert.equal(queHacerConAtrasado(msg("8710000103", "C1", "Hola", 100)), "avisar");
  assert.equal(queHacerConAtrasado(msg("8710000103", "C2", "", 0, { message: { reactionMessage: { text: "x" } } })), "ignorar");
  assert.equal(queHacerConAtrasado(msg("8710000103", "C3", "", 0, { message: { protocolMessage: {} } })), "ignorar");
  assert.equal(queHacerConAtrasado(msg("8710000103", "C4", "", 0, { message: { stickerMessage: {} } })), "contestar");
  await recibir(msg("8710000103", "C5", "Hola", 100), { atrasado: true });
  await esperar();
  assert.deepEqual(textos("8710000103"), []);
});

test("si Sebastián ya le contestó desde el celular, se guarda pero no se contesta", async () => {
  await recibir(msg("8710000104", "D1", "Precio?", 3), { atrasado: true });
  await recibir({ ...msg("8710000104", "D2", "Son $4,000", 2), key: { remoteJid: "5218710000104@s.whatsapp.net", id: "D2", fromMe: true } }, { atrasado: true });
  await esperar();
  assert.deepEqual(textos("8710000104"), ["Precio?"]);
  assert.ok(eventos("8710000104").includes("atrasado_ya_contestado"));
});
