#!/usr/bin/env node
// Validador WhatsApp v17 — DIGI + Vodafone
"use strict";
// Carga el .env (también acepta "_env" o "env" por si el nombre se cambió al subirlo)
for (const name of [".env", "_env", "env"]) {
  try {
    for (const l of require("fs").readFileSync(require("path").join(__dirname, name), "utf-8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
    break;
  } catch (_) {}
}
process.env.NTBA_FIX_350 = "1";
process.env.NTBA_FIX_319 = "1";

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const TelegramBot = require("node-telegram-bot-api");
const QRCode = require("qrcode");
const pino = require("pino");
const fs = require("fs");
const path = require("path");

// ── CONFIG (todo por variables de entorno) ──
const TOKEN = (process.env.BOT_TOKEN || process.env.TELEGRAM_TOKEN || process.env.TOKEN || "").trim().replace(/^["']|["']$/g, "");
if (!TOKEN || TOKEN.startsWith("PEGA_")) {
  const seen = Object.keys(process.env).filter(k => /TOKEN|BOT|ALLOWED|DATA_DIR|MAX_SCAN/i.test(k));
  console.error("❌ Falta la variable BOT_TOKEN. No se encontró el archivo .env junto a index.js (revisa que se llame exactamente .env y esté en el repo).");
  console.error("Variables recibidas con nombre parecido:", seen.length ? seen.join(", ") : "ninguna");
  setTimeout(() => process.exit(1), 60000); // evita reinicios en bucle y spam de logs
  return;
}
const ALLOWED_USERNAME = (process.env.ALLOWED_USERNAME || "K11000K").toLowerCase();
const RAW_ID = Number(process.env.ALLOWED_ID) || null;
const ALLOWED_ID = RAW_ID > 0 ? RAW_ID : null;                      // ID de persona (positivo)
const ALLOWED_CHAT = Number(process.env.ALLOWED_CHAT_ID) || (RAW_ID < 0 ? RAW_ID : null); // ID de grupo (negativo)
const DATA_DIR = process.env.DATA_DIR || ".";
const AUTH = path.join(DATA_DIR, "auth_session");
const LISTS_DIR = path.join(DATA_DIR, "listas");

const MAX_SCAN = Number(process.env.MAX_SCAN) || 1600;
const BATCH = 20;
const DELAY_MIN = 600, DELAY_MAX = 1400;
const MAX_ERR = 3;            // lotes fallidos seguidos antes de pausar
const MAX_ERR_PAUSES = 3;     // pausas seguidas antes de abortar
const ERR_PAUSE_MS = 15000;
const REST_EVERY = 250, REST_MS_MIN = 25000, REST_MS_MAX = 50000;
const QR_MS = 60000, MAX_RECONN = 5;

const PREFIJOS_DIGI = ["34614", "34624", "34641", "34642", "34643"];
const PREFIJOS_VODAFONE = Array.from({ length: 100 }, (_, i) => `34${600 + i}`).filter(p => !PREFIJOS_DIGI.includes(p));

// Aproximado: con la portabilidad un prefijo no garantiza el operador actual
const PREFIJOS_MOVISTAR = ["608", "609", "618", "619", "628", "629", "638", "639", "648", "649", "658", "659", "668", "669", "678", "679", "688", "689", "698", "699"].map(x => "34" + x);
const PREFIJOS_ORANGE = ["606", "616", "626", "636", "646", "656", "666", "676", "686", "696"].map(x => "34" + x);

const isAllowedUser = u => !!u && (ALLOWED_ID ? u.id === ALLOWED_ID : (u.username || "").toLowerCase() === ALLOWED_USERNAME);
const chatOk = id => !ALLOWED_CHAT || id > 0 || id === ALLOWED_CHAT; // privado siempre; grupos solo el configurado
function authorized(u, chatId) {
  const ok = isAllowedUser(u) && chatOk(chatId);
  if (!ok) console.log(`[ACCESO] ignorado: user=${u?.id} @${u?.username || "-"} chat=${chatId}`);
  return ok;
}

// ── ESTADO ──
const log = pino({ level: "silent" });
let sock = null, connected = false, connecting = false;
let qrTimer = null, qrMsgId = null, qrN = 0, reconnN = 0, reconnTimer = null;
let lastChat = null, liveMsgId = null, liveMsgChat = null, selOp = "digi";
let listCache = [], lastUpd = 0;

const val = {
  on: false, stop: false, scanned: 0, valid: 0, skip: 0, err: 0, errRow: 0,
  start: null, chat: null, mode: "leads", operator: "digi",
  batchCount: 0, currentFile: null, lastErr: "", abort: ""
};
const checked = new Set();
const names = new Map();
const waitName = new Map();
const usedNames = new Set();

fs.mkdirSync(LISTS_DIR, { recursive: true });
try {
  for (const f of fs.readdirSync(LISTS_DIR)) if (f.endsWith(".txt")) usedNames.add(f.replace(/\.txt$/, "").toLowerCase());
} catch (_) {}

// ── TELEGRAM ──
const bot = new TelegramBot(TOKEN, { polling: true });
let warned409 = false;
bot.on("polling_error", e => {
  if (String(e.message).includes("409")) {
    if (!warned409) { warned409 = true; console.error("[TG] 409: hay otra instancia del bot corriendo"); }
    return;
  }
  console.error("[TG]", e.code || e.message);
});
bot.on("error", e => console.error("[TG]", e.message));
bot.setMyCommands([
  { command: "start", description: "Menú" }, { command: "conectar", description: "Vincular WhatsApp" },
  { command: "validar", description: "Iniciar validación" }, { command: "estado", description: "Progreso" },
  { command: "parar", description: "Detener" }, { command: "listas", description: "Mis listas" },
  { command: "desconectar", description: "Cerrar sesión" }
]).catch(() => {});

// ── HELPERS ──
const sleep = ms => new Promise(r => setTimeout(r, ms));
const timeout = (p, ms, fb = null) => { let t; return Promise.race([p, new Promise(r => { t = setTimeout(() => r(fb), ms); })]).finally(() => clearTimeout(t)); };
const fmtTime = ms => { if (!ms || ms < 0) return "—"; const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s % 60}s`; };
const randDelay = () => DELAY_MIN + Math.floor(Math.random() * (DELAY_MAX - DELAY_MIN));
const randRest = () => REST_MS_MIN + Math.floor(Math.random() * (REST_MS_MAX - REST_MS_MIN));
const pct = (a, b) => b > 0 ? ((a / b) * 100).toFixed(1) : "0.0";
const esc = s => String(s).replace(/([_*`\[])/g, "\\$1"); // Markdown de Telegram
const wipeAuth = () => { try { fs.rmSync(AUTH, { recursive: true, force: true }); } catch (_) {} };
const hasCreds = () => { try { return !!JSON.parse(fs.readFileSync(path.join(AUTH, "creds.json"), "utf-8")).me; } catch (_) { return false; } };
const countLines = fp => { try { return fs.readFileSync(fp, "utf-8").split("\n").filter(l => l.trim()).length; } catch (_) { return 0; } };
const modeLabel = () => val.mode === "dedicados" ? "⭐ Dedicado" : "👥 Leads";

function getOperatorLabel(o = val.operator) {
  if (o === "vodafone") return "Vodafone 🔴";
  if (o === "movistar") return "Movistar 🔵";
  if (o === "orange") return "Orange 🟠";
  if (o === "todos") return "Todos 🌐";
  return "DIGI 🟣";
}
function getOperatorPrefixes(o = val.operator) {
  if (o === "vodafone") return PREFIJOS_VODAFONE;
  if (o === "movistar") return PREFIJOS_MOVISTAR;
  if (o === "orange") return PREFIJOS_ORANGE;
  if (o === "todos") return [...new Set([...PREFIJOS_DIGI, ...PREFIJOS_VODAFONE, ...PREFIJOS_MOVISTAR, ...PREFIJOS_ORANGE])];
  return PREFIJOS_DIGI;
}

// ── ENVÍO: edita el mensaje "vivo"; si falla por otra causa, manda uno nuevo ──
const PARSE_ERR = /can't parse entities/i, NOT_MOD = /not modified/i, TOO_MANY = /429|too many requests/i;

async function tgSend(chat, txt, opts = {}) {
  try { return await bot.sendMessage(chat, txt, { parse_mode: "Markdown", ...opts }); }
  catch (e) {
    if (PARSE_ERR.test(e.message)) { try { return await bot.sendMessage(chat, txt, opts); } catch (_) {} }
    console.error("[TG send]", e.message); return null;
  }
}

async function live(chat, txt, ex = {}, fresh = false) {
  if (!chat) return null;
  const rm = ex?.reply_markup;
  const opts = rm ? { reply_markup: rm } : {};
  if (!fresh && liveMsgId && liveMsgChat === chat) {
    const base = { chat_id: chat, message_id: liveMsgId, ...opts };
    try { return await bot.editMessageText(txt, { ...base, parse_mode: "Markdown" }); }
    catch (e) {
      const msg = e.message || "";
      if (NOT_MOD.test(msg)) return true;
      if (TOO_MANY.test(msg)) return null;
      if (PARSE_ERR.test(msg)) { try { return await bot.editMessageText(txt, base); } catch (_) { return null; } }
      // mensaje borrado u otro error → se envía uno nuevo
    }
  }
  const m = await tgSend(chat, txt, opts);
  if (m) { liveMsgId = m.message_id; liveMsgChat = chat; }
  return m;
}

function editCaption(chat, msg, txt, rm) {
  if (!chat) return Promise.resolve();
  if (!msg) return live(chat, txt, rm ? { reply_markup: rm } : kb.main(), true);
  return bot.editMessageCaption(txt, { chat_id: chat, message_id: msg, parse_mode: "Markdown", reply_markup: rm })
    .catch(e => NOT_MOD.test(e.message || "") ? null : live(chat, txt, rm ? { reply_markup: rm } : kb.main(), true));
}

// ── TECLADOS ──
const btn = (text, data) => ({ text, callback_data: data });
const markup = rows => ({ reply_markup: { inline_keyboard: rows } });
const kb = {
  main: () => {
    const r = [];
    if (!connected) {
      if (hasCreds()) r.push([btn("🔄 Reconectar", "reconnect")]);
      r.push([btn("📱 Conectar WhatsApp", "new_session")]);
    }
    r.push([btn("🚀 Validar", "validate"), btn("📊 Estado", "status")]);
    r.push([btn("📂 Listas", "my_lists")]);
    if (connected) r.push([btn("🔌 Desconectar", "disconnect")]);
    return markup(r);
  },
  cancel: () => ({ inline_keyboard: [[btn("❌ Cancelar", "cancel_qr")]] }),
  operator: () => markup([
    [btn("🟣 DIGI", "op_digi"), btn("🔴 Vodafone", "op_vodafone")],
    [btn("🔵 Movistar", "op_movistar"), btn("🟠 Orange", "op_orange")],
    [btn("🌐 Todos", "op_todos")], [btn("🔙 Menú", "main")]
  ]),
  mode: () => markup([
    [btn("👥 Leads (todos)", "go_leads")], [btn("⭐ Dedicado (con nombre)", "go_dedicados")],
    [btn("🔙 Operador", "validate")]
  ]),
  running: () => markup([[btn("📊 Estado", "status"), btn("⛔ Detener", "stop")]]),
  done: () => markup([[btn("🚀 Nueva validación", "validate")], [btn("📂 Listas", "my_lists"), btn("🏠 Menú", "main")]])
};

// ── NÚMEROS ──
function genNum() {
  const p = getOperatorPrefixes();
  return p[Math.floor(Math.random() * p.length)] + String(Math.floor(Math.random() * 1e6)).padStart(6, "0");
}

function saveNum(num, name, mode) {
  if (!val.currentFile) return;
  try {
    const clean = name ? String(name).replace(/[\r\n|]+/g, " ").trim() : "";
    fs.appendFileSync(val.currentFile, mode === "dedicados" && clean ? `+${num} | ${clean}\n` : `+${num}\n`, "utf-8");
  } catch (e) { console.error("[SAVE]", e.message); }
}

function loadChecked() {
  checked.clear();
  try {
    for (const f of fs.readdirSync(LISTS_DIR)) {
      if (!f.endsWith(".txt")) continue;
      try {
        for (const l of fs.readFileSync(path.join(LISTS_DIR, f), "utf-8").split("\n")) {
          const m = l.trim().match(/^\+?(\d{10,})/);
          if (m) checked.add(m[1]);
        }
      } catch (_) {}
    }
  } catch (_) {}
  console.log(`[LOAD] ${checked.size} previos`);
}

// ── WHATSAPP ──
function destroy() {
  clearTimeout(qrTimer); qrTimer = null;
  clearTimeout(reconnTimer); reconnTimer = null;
  qrMsgId = null; qrN = 0;
  if (sock) { try { sock.ev.removeAllListeners(); sock.end(); } catch (_) { try { sock.ws?.close(); } catch (_) {} } sock = null; }
  connected = false; connecting = false;
}

async function connectWA(chat, keepMsg = null) {
  const to = () => chat || lastChat;
  if (connecting) { if (chat) live(chat, "⏳ Conexión en curso..."); return; }
  if (connected && sock) return;
  destroy(); connecting = true; qrMsgId = keepMsg;

  let state, save;
  try { ({ state, saveCreds: save } = await useMultiFileAuthState(AUTH)); }
  catch (e) {
    connecting = false; console.error("[AUTH]", e.message);
    if (to()) live(to(), "❌ Error al leer la sesión", kb.main(), true);
    return;
  }

  let ver;
  try { ver = (await timeout(fetchLatestBaileysVersion(), 10000, null))?.version; } catch (_) {}

  let s;
  try {
    s = sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, log) },
      logger: log, printQRInTerminal: false,
      browser: ["DIGI Bot", "Chrome", "22.0"],
      connectTimeoutMs: 45000, defaultQueryTimeoutMs: 25000, keepAliveIntervalMs: 15000,
      emitOwnEvents: false, markOnlineOnConnect: false, generateHighQualityLinkPreview: false,
      ...(ver ? { version: ver } : {})
    });
  } catch (e) {
    connecting = false; sock = null; console.error("[WA]", e.message);
    if (to()) live(to(), "❌ Error de conexión", kb.main(), true);
    return;
  }

  const onContacts = cc => { for (const c of cc) { const n = c.notify || c.verifiedName || c.name; if (n) names.set(c.id, n); } };
  s.ev.on("contacts.upsert", onContacts);
  s.ev.on("contacts.update", onContacts);
  s.ev.on("creds.update", save);

  s.ev.on("connection.update", up => {
    if (s !== sock) return;
    const { connection, lastDisconnect, qr } = up;

    if (qr) {
      qrN++; clearTimeout(qrTimer);
      qrTimer = setTimeout(() => {
        if (connected) return;
        const m = qrMsgId; destroy();
        const t = "⏰ *QR expirado*\nPulsa 📱 Conectar.";
        if (to() && m) editCaption(to(), m, t, kb.main().reply_markup);
        else if (to()) live(to(), t, kb.main(), true);
      }, QR_MS);

      QRCode.toBuffer(qr, { scale: 8 }).then(async buf => {
        const c = to();
        if (!c || s !== sock || connected) return;
        if (qrMsgId) { bot.deleteMessage(c, qrMsgId).catch(() => {}); qrMsgId = null; }
        const cap = `📱 *Escanea el QR*${qrN > 1 ? ` (${qrN})` : ""}\nWhatsApp → Dispositivos vinculados → Vincular`;
        const m = await bot.sendPhoto(c, buf, { caption: cap, parse_mode: "Markdown", reply_markup: kb.cancel() }, { filename: "qr.png", contentType: "image/png" })
          .catch(e => { console.error("[QR]", e.message); return null; });
        if (m) qrMsgId = m.message_id;
      }).catch(e => console.error("[QR]", e.message));
    }

    if (connection === "open") {
      connected = true; connecting = false; reconnN = 0;
      clearTimeout(qrTimer); qrTimer = null;
      const m = qrMsgId; qrMsgId = null;
      if (val.on) return; // reconexión en medio de una validación: sin ruido
      const ph = (sock?.user?.id || "?").split(":")[0].split("@")[0];
      const t = `✅ *Vinculado* · +${ph}`;
      liveMsgId = null; liveMsgChat = null;
      if (to() && m) editCaption(to(), m, t, kb.main().reply_markup);
      else if (to()) live(to(), t, kb.main());
    }

    if (connection === "close") {
      const was = connected;
      connected = false; connecting = false;
      clearTimeout(qrTimer); qrTimer = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      const savedQr = qrMsgId; qrMsgId = null;
      console.log(`[WA] close code=${code} was=${was} ${lastDisconnect?.error?.message || ""}`);

      const end = (t, wipe) => {
        if (wipe) wipeAuth();
        destroy();
        if (to() && savedQr) editCaption(to(), savedQr, t, kb.main().reply_markup);
        else if (to()) live(to(), t, kb.main(), true);
      };

      if (code === DisconnectReason.loggedOut || code === 403) return end("🔴 *Sesión cerrada*\nPulsa 📱 Conectar.", true);
      if (code === DisconnectReason.badSession || code === DisconnectReason.multideviceMismatch) return end(`🚫 *Sesión inválida* (${code})\nPulsa 📱 Conectar.`, true);
      if (code === DisconnectReason.connectionReplaced) return end("⚠️ *Sesión abierta en otro sitio*\nPulsa 🔄 Reconectar.", false);

      const restart = code === DisconnectReason.restartRequired; // normal tras escanear el QR
      if (!restart && !hasCreds()) return end("🔴 *Sin sesión*\nPulsa 📱 Conectar.", false);

      reconnN++;
      if (reconnN > MAX_RECONN) return end(`⚠️ *No se pudo reconectar* (${MAX_RECONN} intentos)\nPulsa 🔄 Reconectar.`, false);

      const delay = !was ? 2000 : Math.min(5000 * Math.pow(1.5, reconnN - 1), 60000);
      if (!was && savedQr) editCaption(to(), savedQr, "🔄 *Vinculando...*", kb.main().reply_markup);
      else if (was && !val.on && to()) live(to(), `⚠️ *Reconectando* (${reconnN}/${MAX_RECONN})`);

      try { s.ev.removeAllListeners(); } catch (_) {}
      sock = null;
      clearTimeout(reconnTimer);
      reconnTimer = setTimeout(() => { connecting = false; connectWA(chat, savedQr).catch(e => console.error("[WA]", e.message)); }, delay);
    }
  });
}

// ── CHECK ──
async function checkNums(nums) {
  if (!sock || !connected) return nums.map(() => null);
  try {
    const FAIL = {};
    const r = await timeout(sock.onWhatsApp(...nums), 25000, FAIL);
    if (r === FAIL) throw new Error("timeout");
    const found = new Map((Array.isArray(r) ? r : []).map(x => [String(x.jid).split("@")[0].split(":")[0], x.exists === true]));
    val.lastErr = "";
    return nums.map(n => found.get(n) === true);
  } catch (e) { val.lastErr = e.message; return nums.map(() => null); }
}

async function getName(num) {
  const jid = `${num}@s.whatsapp.net`;
  const c = names.get(jid); if (c) return c;
  try {
    const b = await timeout(sock.getBusinessProfile(jid), 5000, null);
    const d = b?.description?.split("\n")[0].slice(0, 40).trim();
    if (d) return d;
  } catch (_) {}
  return null;
}

// ── PROGRESO ──
function progressText(title) {
  const el = val.start ? Date.now() - val.start : 0;
  const spd = el > 0 ? (val.scanned / (el / 1000)).toFixed(2) : "0";
  const n = Math.min(10, Math.round(val.scanned / MAX_SCAN * 10));
  return `${title}\n${modeLabel()} · ${getOperatorLabel()}\n[${"█".repeat(n)}${"░".repeat(10 - n)}] ${val.scanned}/${MAX_SCAN}\n` +
    `✅ ${val.valid} · 📈 ${pct(val.valid, val.scanned)}%` + (val.skip ? ` · ⏭️ ${val.skip}` : "") + (val.err ? ` · ❌ ${val.err}` : "") +
    `\n⚡ ${spd}/s · ⏱️ ${fmtTime(el)}`;
}

// máx. 1 edición cada 3s para evitar el límite de Telegram
async function updateLive(txt, rm, force = false) {
  if (!val.chat) return;
  const now = Date.now();
  if (!force && now - lastUpd < (val.chat < 0 ? 5000 : 3000)) return;
  lastUpd = now;
  await live(val.chat, txt, { reply_markup: rm });
}

// ── VALIDACIÓN ──
async function runValidation() {
  Object.assign(val, { start: Date.now(), scanned: 0, valid: 0, skip: 0, err: 0, errRow: 0, stop: false, batchCount: 0, lastErr: "", abort: "" });
  val.currentFile = path.join(LISTS_DIR, `_temp_session_${Date.now()}.txt`);
  loadChecked();
  const chat = val.chat;
  let dcWait = 0, errPauses = 0, lastRest = -1;
  lastUpd = 0;

  await updateLive(`⚡ *Validando*\n${modeLabel()} · ${getOperatorLabel()}\n🎯 ${MAX_SCAN} escaneos`, kb.running().reply_markup, true);

  try {
    while (!val.stop && val.scanned < MAX_SCAN) {
      if (!connected) {
        if (++dcWait > 3) { val.abort = "WhatsApp desconectado"; break; }
        await updateLive(`⚠️ Reconectando (${dcWait}/3)...`, kb.running().reply_markup, true);
        for (let w = 0; !connected && w < 30000 && !val.stop; w += 3000) await sleep(3000);
        continue;
      }
      if (dcWait) { dcWait = 0; val.errRow = 0; }

      if (val.errRow >= MAX_ERR) {
        if (++errPauses > MAX_ERR_PAUSES) { val.abort = `Errores repetidos${val.lastErr ? ` (${val.lastErr})` : ""}`; break; }
        await updateLive(`⚠️ Errores seguidos · pausa ${fmtTime(ERR_PAUSE_MS)}`, kb.running().reply_markup, true);
        await sleep(ERR_PAUSE_MS);
        val.errRow = 0;
        continue;
      }

      if (val.batchCount > 0 && val.batchCount % REST_EVERY === 0 && lastRest !== val.batchCount) {
        lastRest = val.batchCount;
        const ms = randRest();
        await updateLive(`🛡️ Pausa anti-ban ${fmtTime(ms)} · ${val.scanned}/${MAX_SCAN}`, kb.running().reply_markup, true);
        await sleep(ms);
        continue;
      }

      const size = Math.min(BATCH, MAX_SCAN - val.scanned);
      const batch = [];
      for (let att = 0; batch.length < size && att < size * 30; att++) {
        const n = genNum();
        if (!checked.has(n)) { batch.push(n); checked.add(n); }
      }
      if (!batch.length) { val.abort = "Sin números nuevos"; break; }

      const res = await checkNums(batch);
      val.batchCount++;

      if (res[0] === null) {
        val.err += batch.length; val.errRow++;
        batch.forEach(n => checked.delete(n));
      } else {
        val.errRow = 0; errPauses = 0;
        for (let i = 0; i < batch.length && !val.stop; i++) {
          val.scanned++;
          if (!res[i]) continue;
          const name = await timeout(getName(batch[i]), 8000, null).catch(() => null);
          if (val.mode === "dedicados" && !name) { val.skip++; continue; }
          val.valid++;
          saveNum(batch[i], name, val.mode);
        }
      }

      await updateLive(progressText("⚡ *Validando*"), kb.running().reply_markup);
      await sleep(randDelay());
    }
  } catch (e) {
    console.error("[VAL]", e);
    val.abort = `Error: ${String(e.message || e).slice(0, 100)}`;
  }

  val.on = false;
  const el = Date.now() - val.start;
  const head = val.abort ? `⚠️ *Detenido:* ${esc(val.abort)}` : val.scanned >= MAX_SCAN ? "🏁 *Objetivo alcanzado*" : "⛔ *Detenido*";
  const body = `${modeLabel()} · ${getOperatorLabel()}\n✅ ${val.valid} válidos · 🔍 ${val.scanned} escaneados · 📈 ${pct(val.valid, val.scanned)}%` +
    (val.skip ? ` · ⏭️ ${val.skip} sin nombre` : "") + `\n⏱️ ${fmtTime(el)}`;

  if (val.valid > 0 && val.currentFile && fs.existsSync(val.currentFile)) {
    await live(chat, `${head}\n${body}\n\n📝 *Escribe el nombre de la lista* (2 min)`, {}, true);
    clearTimeout(waitName.get(chat));
    waitName.set(chat, setTimeout(() => finalizarLista(chat, `lista-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-")}`), 120000));
  } else {
    await live(chat, `${head}\n${body}\n_Sin números válidos._`, kb.done(), true);
    if (val.currentFile) { try { fs.unlinkSync(val.currentFile); } catch (_) {} }
    val.currentFile = null;
  }
}

function finalizarLista(chat, nombre) {
  if (!val.currentFile || !fs.existsSync(val.currentFile)) {
    clearTimeout(waitName.get(chat)); waitName.delete(chat);
    val.currentFile = null;
    live(chat, "❌ No hay datos para guardar", kb.done(), true);
    return;
  }
  const safe = nombre.replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ _-]/g, "").trim().replace(/^[_\s]+/, "").slice(0, 40);
  if (!safe) { live(chat, "❌ Nombre no válido. Escribe otro:", {}, true); return; }
  const finalPath = path.join(LISTS_DIR, `${safe}.txt`);
  if (usedNames.has(safe.toLowerCase()) || fs.existsSync(finalPath)) { live(chat, `❌ Ya existe *${esc(safe)}*. Escribe otro:`, {}, true); return; }

  clearTimeout(waitName.get(chat)); waitName.delete(chat);
  try { fs.renameSync(val.currentFile, finalPath); }
  catch (_) {
    try { fs.copyFileSync(val.currentFile, finalPath); fs.unlinkSync(val.currentFile); }
    catch (e) { val.currentFile = null; live(chat, `❌ Error al guardar: ${esc(e.message)}`, kb.done(), true); return; }
  }
  usedNames.add(safe.toLowerCase());
  val.currentFile = null;
  const count = countLines(finalPath);
  live(chat, `✅ *Guardada:* ${esc(safe)}.txt · ${count} números`, kb.done(), true);
  bot.sendDocument(chat, finalPath, { caption: `📄 ${safe} — ${count} números · ${getOperatorLabel()}` }, { filename: `${safe}.txt`, contentType: "text/plain" })
    .catch(e => console.error("[DOC]", e.message));
}

// ── ACCIONES ──
function showMenu(chat, fresh) {
  live(chat, `🤖 *Validator v17*\n📱 ${connected ? "🟢 Vinculado" : "🔴 Sin cuenta"} · 🎯 ${MAX_SCAN} escaneos`, kb.main(), fresh);
}

function askOperator(chat, fresh) {
  if (!connected) return live(chat, "❌ WhatsApp no vinculado", kb.main(), fresh);
  if (val.on) return live(chat, "⚠️ Validación en curso", kb.running(), fresh);
  if (waitName.size) return live(chat, "📝 Primero escribe el nombre de la lista anterior.", {}, true);
  live(chat, "📡 *Operador:*", kb.operator(), fresh);
}

function startVal(chat, mode) {
  if (!connected) return live(chat, "❌ WhatsApp no vinculado", kb.main());
  if (val.on) return live(chat, "⚠️ Validación en curso", kb.running());
  if (waitName.size) return live(chat, "📝 Primero escribe el nombre de la lista anterior.", {}, true);
  val.on = true; val.chat = chat; val.mode = mode; val.operator = selOp;
  runValidation().catch(e => { val.on = false; console.error(e); live(chat, `💥 ${esc(e.message)}`, kb.done(), true); });
}

function sendStatus(chat, fresh) {
  if (!val.on) return live(chat, "ℹ️ No hay validación en curso", kb.main(), fresh);
  live(chat, progressText("📊 *Estado*"), kb.running(), fresh);
}

function doStop(chat, fresh) {
  if (!val.on) return live(chat, "ℹ️ No hay validación en curso", kb.main(), fresh);
  val.stop = true;
  live(chat, "⛔ Deteniendo...", {}, fresh);
}

function doConnect(chat, fresh, resume = false) {
  if (val.on) return live(chat, "⚠️ Detén la validación primero", kb.running(), fresh);
  if (connected) return live(chat, "✅ Ya hay una cuenta vinculada. Desconecta primero.", kb.main(), fresh);
  destroy(); reconnN = 0;
  if (!resume) wipeAuth();
  live(chat, resume ? "🔄 Reconectando..." : "🔄 Generando QR...", {}, fresh);
  connectWA(chat).catch(e => { connecting = false; live(chat, `❌ ${esc(e.message)}`, kb.main(), true); });
}

async function doDisconnect(chat, fresh) {
  if (!connected && !sock && !connecting) return live(chat, "ℹ️ No hay cuenta vinculada", kb.main(), fresh);
  if (val.on) return live(chat, "⚠️ Detén la validación primero", kb.running(), fresh);
  const s = sock;
  if (s) {
    try { s.ev.removeAllListeners(); } catch (_) {}
    if (connected) { try { await timeout(s.logout(), 8000); } catch (_) {} }
  }
  destroy(); wipeAuth();
  live(chat, "🔴 Cuenta desvinculada", kb.main(), fresh);
}

function getLists() {
  return fs.readdirSync(LISTS_DIR)
    .filter(f => f.endsWith(".txt") && !f.startsWith("_temp_"))
    .map(f => ({ f, t: fs.statSync(path.join(LISTS_DIR, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t).map(x => x.f);
}

function sendMyLists(chat, fresh) {
  try {
    listCache = getLists().slice(0, 20);
    if (!listCache.length) return live(chat, "📂 Sin listas guardadas", kb.main(), fresh);
    const txt = "📂 *Listas*\n" + listCache.map(f => `📄 ${esc(f.replace(/\.txt$/, ""))} — ${countLines(path.join(LISTS_DIR, f))}`).join("\n");
    const rows = listCache.map((f, i) => [btn(`📥 ${f.replace(/\.txt$/, "").slice(0, 30)}`, `dl_${i}`)]);
    rows.push([btn("🏠 Menú", "main")]);
    live(chat, txt, markup(rows), fresh);
  } catch (e) { console.error("[LISTS]", e.message); live(chat, "❌ Error al listar", kb.main(), fresh); }
}

// ── CALLBACKS ──
bot.on("callback_query", async q => {
  bot.answerCallbackQuery(q.id).catch(() => {});
  const chat = q.message?.chat?.id, d = q.data || "";
  if (!chat || !authorized(q.from, chat)) return;
  lastChat = chat;

  if (d === "main") return showMenu(chat);
  if (d === "new_session") return doConnect(chat, false, false);
  if (d === "reconnect") return doConnect(chat, false, true);
  if (d === "validate") return askOperator(chat);
  if (d === "status") return sendStatus(chat);
  if (d === "stop") return doStop(chat);
  if (d === "my_lists") return sendMyLists(chat);
  if (d === "disconnect") return doDisconnect(chat);

  if (d === "cancel_qr") {
    const m = qrMsgId; destroy();
    return m ? editCaption(chat, m, "❌ Conexión cancelada", kb.main().reply_markup) : live(chat, "❌ Conexión cancelada", kb.main());
  }

  if (["op_digi", "op_vodafone", "op_movistar", "op_orange", "op_todos"].includes(d)) {
    if (val.on) return live(chat, "⚠️ Validación en curso", kb.running());
    selOp = d.slice(3);
    return live(chat, `${getOperatorLabel(selOp)}\n\n🎯 *Modo:*\n👥 Leads = todos los válidos\n⭐ Dedicado = solo con nombre`, kb.mode());
  }

  if (d === "go_leads") return startVal(chat, "leads");
  if (d === "go_dedicados") return startVal(chat, "dedicados");

  if (d.startsWith("dl_")) {
    const f = listCache[Number(d.slice(3))];
    const fp = f && path.join(LISTS_DIR, f);
    if (!fp || !fs.existsSync(fp)) return live(chat, "❌ Lista no encontrada. Abre 📂 otra vez.", kb.main());
    const nm = f.replace(/\.txt$/, "");
    bot.sendDocument(chat, fp, { caption: `📄 ${nm} — ${countLines(fp)} números` }, { filename: f, contentType: "text/plain" })
      .catch(e => live(chat, `❌ ${esc(e.message)}`, {}, true));
  }
});

// ── COMANDOS ──
const cmd = (name, fn) => bot.onText(new RegExp(`^/${name}(?:@\\w+)?(?:\\s|$)`), m => {
  if (!authorized(m.from, m.chat.id)) return;
  lastChat = m.chat.id;
  fn(m.chat.id, true);
});
cmd("start", showMenu);
cmd("conectar", (c, f) => doConnect(c, f, false));
cmd("validar", askOperator);
cmd("estado", sendStatus);
cmd("parar", doStop);
cmd("listas", sendMyLists);
cmd("desconectar", doDisconnect);

// /id: te dice tu ID y el del chat (para configurar ALLOWED_ID / ALLOWED_CHAT_ID)
bot.onText(/^\/id(?:@\w+)?(?:\s|$)/, m =>
  bot.sendMessage(m.chat.id, `🆔 Tu ID: ${m.from?.id}\n💬 Chat: ${m.chat.id}\n👤 @${m.from?.username || "-"}`).catch(() => {}));

// ── TEXTO: nombre de lista ──
bot.on("message", m => {
  if (!m.text || m.text.startsWith("/") || !isAllowedUser(m.from) || !chatOk(m.chat.id)) return;
  lastChat = m.chat.id;
  if (waitName.has(m.chat.id)) finalizarLista(m.chat.id, m.text.trim());
});

// ── SHUTDOWN ──
function shutdown(sig) {
  console.log(`[${sig}] Cerrando...`);
  if (val.on) val.stop = true;
  destroy();
  try { bot.stopPolling(); } catch (_) {}
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", e => console.error("[FATAL]", e.stack || e.message));
process.on("unhandledRejection", r => console.error("[FATAL]", r));

// ── MAIN ──
console.log(`═══ Validator v17 · objetivo ${MAX_SCAN} escaneos · datos en ${path.resolve(DATA_DIR)} ═══`);
if (hasCreds()) { console.log("Reconectando..."); connectWA(null).catch(e => { connecting = false; console.error("[WA]", e.message); }); }
else console.log("Sin sesión. Esperando /conectar...");
console.log(`Acceso: ${ALLOWED_ID ? "ID " + ALLOWED_ID : "@" + ALLOWED_USERNAME}${ALLOWED_CHAT ? " · grupo " + ALLOWED_CHAT : ""}`);
