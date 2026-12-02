#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
for (const name of [".env", "_env", "env"]) {
  try {
    for (const line of fs.readFileSync(path.join(__dirname, name), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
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
const crypto = require("crypto");

const TOKEN = (process.env.BOT_TOKEN || process.env.TELEGRAM_TOKEN || process.env.TOKEN || "").trim();
const ALLOWED_USERNAME = (process.env.ALLOWED_USERNAME || "K11000K").toLowerCase();
const RAW_ID = Number(process.env.ALLOWED_ID) || null;
const ALLOWED_ID = RAW_ID > 0 ? RAW_ID : null;
const ALLOWED_CHAT = Number(process.env.ALLOWED_CHAT_ID) || (RAW_ID < 0 ? RAW_ID : null);
const DATA = path.resolve(process.env.DATA_DIR || ".");
const AUTH_ROOT = path.join(DATA, "cuentas");
const REGISTRY = path.join(AUTH_ROOT, "cuentas.json");
const LISTS = path.join(DATA, "contactos_guardados");
const MAX_CONTACTS = Math.min(5000, Math.max(1, Number(process.env.MAX_CONTACTS) || 1600));
const MAX_BYTES = 1024 * 1024;
const log = pino({ level: "silent" });
const accounts = new Map();
const users = new Map();
const linking = new Map();
const imports = new Map();
const jobs = new Map();
let activeId = null;
let bot;
let shuttingDown = false;
let writeQueue = Promise.resolve();

const allowed = (u, chat) => !!u && (ALLOWED_ID ? u.id === ALLOWED_ID : (u.username || "").toLowerCase() === ALLOWED_USERNAME) && (!ALLOWED_CHAT || chat > 0 || chat === ALLOWED_CHAT);
const html = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const button = (text, callback_data) => ({ text, callback_data });
const keyboard = rows => ({ inline_keyboard: rows });
const back = () => keyboard([[button("🏠 Menú", "main")]]);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = (p, ms) => { let timer; return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Tiempo de espera agotado")), ms); })]).finally(() => clearTimeout(timer)); };
const isAdded = a => a.registered;
const added = () => [...accounts.values()].filter(isAdded);
const active = () => accounts.get(activeId);
const busyAccount = id => [...jobs.values()].some(j => j.accountId === id);

function saveRegistry() {
  const data = JSON.stringify({ activeId, accounts: [...accounts.values()].filter(isAdded).map(a => ({ id: a.id, phone: a.phone || "", registered: true })) }, null, 2);
  // Las escrituras se serializan y el renombrado evita archivos a medias.
  writeQueue = writeQueue.catch(() => {}).then(() => {
    fs.writeFileSync(REGISTRY + ".tmp", data, { mode: 0o600 });
    fs.renameSync(REGISTRY + ".tmp", REGISTRY);
  });
  return writeQueue;
}
function accountState(id, meta = {}) {
  return { id, phone: meta.phone || "", registered: !!meta.registered, sock: null, connected: false, connecting: false, attempt: 0, reconnects: 0, timer: null, qrTimer: null, qrMessage: null, chat: null, persist: Promise.resolve(), lastQR: null };
}
function loadAccounts() {
  fs.mkdirSync(AUTH_ROOT, { recursive: true });
  fs.mkdirSync(LISTS, { recursive: true });
  if (fs.existsSync(REGISTRY)) {
    // Si el registro está dañado, no se sobrescribe ni se borran sesiones.
    const data = JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
    if (!Array.isArray(data.accounts)) throw new Error("Registro de cuentas inválido");
    for (const meta of data.accounts) {
      if (!/^[a-zA-Z0-9_-]{1,48}$/.test(meta.id)) throw new Error("Identificador de cuenta inválido");
      accounts.set(meta.id, accountState(meta.id, meta));
    }
    activeId = accounts.has(data.activeId) ? data.activeId : added()[0]?.id || null;
  } else {
    const legacy = path.join(DATA, "auth_session");
    if (fs.existsSync(path.join(legacy, "creds.json"))) {
      const creds = JSON.parse(fs.readFileSync(path.join(legacy, "creds.json"), "utf8"));
      if (creds.me) {
        fs.cpSync(legacy, path.join(AUTH_ROOT, "legacy"), { recursive: true, force: false, errorOnExist: true });
        accounts.set("legacy", accountState("legacy", { registered: true, phone: (creds.me.id || "").split(":")[0].split("@")[0] }));
        activeId = "legacy";
      }
    }
  }
}

async function send(chat, text, reply_markup = back()) {
  try { return await bot.sendMessage(chat, text, { parse_mode: "HTML", reply_markup }); }
  catch (e) { console.error("[Telegram]", e.message); return null; }
}
async function page(chat, text, reply_markup = back(), message) {
  if (message?.message_id && !message.photo) {
    try { return await bot.editMessageText(text, { chat_id: chat, message_id: message.message_id, parse_mode: "HTML", reply_markup }); }
    catch (e) { if (/not modified/i.test(e.message)) return; }
  }
  return send(chat, text, reply_markup);
}
function welcome(chat) {
  const u = users.get(chat);
  return `Bienvenido ${html(u?.username || u?.first_name || "usuario")} 🏧\n\n¿Qué deseas hacer?`;
}
function mainKeys() {
  return added().length
    ? keyboard([[button("Multicuenta", "multi"), button("Cuentas", "accounts"), button("Leads", "leads")]])
    : keyboard([[button("Conectar", "add"), button("Leads", "leads")]]);
}
const showMenu = (chat, msg) => page(chat, welcome(chat), mainKeys(), msg);
function showMulti(chat, msg) {
  return page(chat, `👥 <b>Multicuenta</b>\n\nCuentas añadidas: ${added().length}\nCada cuenta conserva su propia sesión. Solo la cuenta activa se utiliza para comprobar tus contactos.`, keyboard([[button("➕ Añadir cuenta (QR)", "add")], [button("📱 Cuentas", "accounts"), button("🏠 Menú", "main")]]), msg);
}
function showAccounts(chat, msg) {
  const rows = added().map(a => [button(`${a.id === activeId ? "⭐ " : ""}${a.connected ? "🟢" : "🔴"} ${a.phone ? "+" + a.phone : a.id}`, `account:${a.id}`)]);
  rows.push([button("➕ Añadir cuenta", "add"), button("🏠 Menú", "main")]);
  return page(chat, "📱 <b>Cuentas</b>\n\nSelecciona una cuenta para activarla, reconectarla o desvincularla.\n⭐ = activa · 🟢 = conectada · 🔴 = desconectada", keyboard(rows), msg);
}
function showAccount(chat, id, msg) {
  const a = accounts.get(id);
  if (!a?.registered) return showAccounts(chat, msg);
  const rows = [];
  if (activeId !== id) rows.push([button("⭐ Usar esta cuenta", `use:${id}`)]);
  if (!a.connected) rows.push([button("🔄 Reconectar", `retry:${id}`)]);
  rows.push([button("🔌 Desvincular esta cuenta", `remove:${id}`)], [button("🔙 Cuentas", "accounts")]);
  return page(chat, `📱 <b>${html(a.phone ? "+" + a.phone : id)}</b>\n${a.connected ? "🟢 Conectada" : "🔴 Desconectada"}${activeId === id ? "\n⭐ Cuenta activa" : ""}`, keyboard(rows), msg);
}
function stopSocket(a) {
  a.attempt++;
  clearTimeout(a.timer); clearTimeout(a.qrTimer);
  a.timer = a.qrTimer = null;
  const s = a.sock;
  a.sock = null; a.connected = false; a.connecting = false;
  if (s) { try { s.ev.removeAllListeners(); s.end(); } catch (_) { try { s.ws?.close(); } catch (_) {} } }
}
async function deleteQR(a) {
  const id = a.qrMessage; a.qrMessage = null;
  if (id && a.chat) await bot.deleteMessage(a.chat, id).catch(() => {});
}
async function discardPending(a) {
  stopSocket(a);
  await deleteQR(a);
  if (linking.get(a.chat) === a.id) linking.delete(a.chat);
  if (!a.registered) {
    accounts.delete(a.id);
    await a.persist.catch(() => {});
    fs.rmSync(path.join(AUTH_ROOT, a.id), { recursive: true, force: true });
  }
}
async function connectAccount(a, chat) {
  if (a.connected || a.connecting || shuttingDown) return;
  stopSocket(a);
  a.connecting = true;
  if (chat) a.chat = chat;
  const attempt = a.attempt;
  const current = () => a.attempt === attempt && accounts.get(a.id) === a && !shuttingDown;
  try {
    const { state, saveCreds } = await useMultiFileAuthState(path.join(AUTH_ROOT, a.id));
    if (!current()) return;
    let version;
    try { version = (await deadline(fetchLatestBaileysVersion(), 10000))?.version; } catch (_) {}
    if (!current()) return;
    const s = a.sock = makeWASocket({ auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, log) }, logger: log, printQRInTerminal: false, browser: ["Contactos", "Chrome", "22.0"], markOnlineOnConnect: false, connectTimeoutMs: 45000, ...(version ? { version } : {}) });
    s.ev.on("creds.update", () => {
      if (!current()) return;
      a.persist = a.persist.catch(() => {}).then(saveCreds);
      a.persist.catch(e => console.error("[Sesión]", a.id, e.message));
    });
    s.ev.on("connection.update", update => {
      handleConnection(a, s, update, current).catch(e => console.error("[Conexión]", a.id, e.message));
    });
  } catch (e) {
    if (!current()) return;
    stopSocket(a);
    if (a.chat) await send(a.chat, `❌ No se pudo conectar la cuenta: ${html(e.message)}`);
    if (!a.registered) await discardPending(a);
  }
}
async function handleConnection(a, s, update, current) {
  if (!current() || s !== a.sock) return;
  if (update.qr) {
    a.lastQR = update.qr;
    clearTimeout(a.qrTimer);
    a.qrTimer = setTimeout(async () => {
      if (!current() || a.connected) return;
      await discardPending(a);
      if (a.chat) await send(a.chat, "⏰ QR expirado. Puedes volver a intentarlo.", mainKeys());
    }, 60000);
    if (a.chat) {
      const qr = update.qr;
      const buffer = await QRCode.toBuffer(qr, { scale: 8 });
      if (!current() || a.connected || a.lastQR !== qr) return;
      await deleteQR(a);
      const m = await bot.sendPhoto(a.chat, buffer, { caption: "📱 Escanea el QR\nWhatsApp → Dispositivos vinculados → Vincular", reply_markup: keyboard([[button("❌ Cancelar", `cancel:${a.id}`)]]) }, { filename: "qr.png", contentType: "image/png" });
      if (!current() || a.connected || a.lastQR !== qr) { await bot.deleteMessage(a.chat, m.message_id).catch(() => {}); return; }
      a.qrMessage = m.message_id;
    }
  }
  if (update.connection === "open") {
    a.connected = true; a.connecting = false; a.reconnects = 0;
    clearTimeout(a.qrTimer);
    a.phone = (s.user?.id || "").split(":")[0].split("@")[0];
    const duplicate = added().find(other => other.id !== a.id && other.phone && other.phone === a.phone);
    if (duplicate) {
      // No cerrar sesión en WhatsApp: podría invalidar la cuenta ya registrada.
      await discardPending(a);
      if (a.chat) await send(a.chat, "ℹ️ Esta cuenta ya estaba añadida. No se ha duplicado.", mainKeys());
      return;
    }
    a.registered = true;
    if (!activeId) activeId = a.id;
    if (linking.get(a.chat) === a.id) linking.delete(a.chat);
    await saveRegistry();
    await deleteQR(a);
    if (a.chat) await showMenu(a.chat);
  }
  if (update.connection === "close") {
    a.connected = false; a.connecting = false;
    clearTimeout(a.qrTimer);
    const code = update.lastDisconnect?.error?.output?.statusCode;
    const fatal = [DisconnectReason.loggedOut, DisconnectReason.badSession, DisconnectReason.multideviceMismatch, DisconnectReason.connectionReplaced, 403].includes(code);
    if (fatal || ++a.reconnects > 5) {
      stopSocket(a);
      await deleteQR(a);
      if (a.chat) await send(a.chat, `⚠️ Cuenta ${html(a.phone ? "+" + a.phone : a.id)} desconectada. Revísala en Cuentas.`, mainKeys());
      if (!a.registered) await discardPending(a);
      return;
    }
    try { s.ev.removeAllListeners(); } catch (_) {}
    a.sock = null;
    a.timer = setTimeout(() => { connectAccount(a, a.chat).catch(console.error); }, 2000 * a.reconnects);
  }
}
async function addAccount(chat) {
  const previous = accounts.get(linking.get(chat));
  if (previous) return send(chat, "⏳ Ya hay una vinculación en curso.", keyboard([[button("❌ Cancelar", `cancel:${previous.id}`)]]));
  const id = crypto.randomBytes(8).toString("hex");
  const a = accountState(id); a.chat = chat;
  accounts.set(id, a); linking.set(chat, id);
  await send(chat, "🔄 Generando QR…", keyboard([[button("❌ Cancelar", `cancel:${id}`)]]));
  if (accounts.get(id) === a) await connectAccount(a, chat);
}
async function removeAccount(chat, id) {
  const a = accounts.get(id);
  if (!a) return showAccounts(chat);
  if (busyAccount(id)) return send(chat, "⚠️ Detén primero la comprobación que está usando esta cuenta.");
  const s = a.sock;
  // Primero se solicita el cierre remoto con el socket aún abierto.
  a.attempt++;
  clearTimeout(a.timer); clearTimeout(a.qrTimer);
  let remoteClosed = false;
  if (s) {
    try { s.ev.removeAllListeners(); } catch (_) {}
    try { await deadline(s.logout(), 8000); remoteClosed = true; } catch (_) {}
  }
  stopSocket(a);
  await deleteQR(a);
  accounts.delete(id);
  if (linking.get(a.chat) === id) linking.delete(a.chat);
  if (activeId === id) activeId = added()[0]?.id || null;
  await a.persist.catch(() => {});
  fs.rmSync(path.join(AUTH_ROOT, id), { recursive: true, force: true });
  await saveRegistry();
  if (!remoteClosed) await send(chat, "ℹ️ La sesión se ha eliminado de este bot, pero no se pudo confirmar el cierre remoto. Revisa WhatsApp → Dispositivos vinculados para cerrarla también allí.");
  return showAccounts(chat);
}

// Solo se aceptan números aportados por el usuario. No se generan números,
// no se consultan perfiles ni se extraen nombres de terceros.
function parseContacts(text) {
  const numbers = new Set();
  let rejected = 0;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!raw.trim()) continue;
    // TXT: un número por línea. CSV: primera columna, separada por ; , o tab.
    let value = raw.trim().match(/^"((?:[^"]|"")*)"(?:[;,\t]|$)/)?.[1] ?? raw.split(/[;,\t]/)[0].trim();
    value = value.replace(/""/g, '"').trim();
    if (/^(tel[eé]fono|phone|mobile|m[oó]vil|numero|n[uú]mero)$/i.test(value)) continue;
    value = value.replace(/[\s().-]/g, "").replace(/^00/, "+");
    if (!/^\+?[1-9]\d{7,14}$/.test(value)) { rejected++; continue; }
    numbers.add(value.replace(/^\+/, ""));
    if (numbers.size > MAX_CONTACTS) throw new Error(`Máximo ${MAX_CONTACTS} contactos por importación.`);
  }
  return { numbers: [...numbers], rejected };
}
function showLeads(chat, msg) {
  return page(chat, "👥 <b>Leads · contactos propios</b>\n\nImporta un TXT (un número por línea) o un CSV (teléfono en la primera columna). Incluye el prefijo internacional, por ejemplo +34612345678.\n\nSolo contactos propios o con consentimiento. No se generan números ni se recopilan nombres o perfiles.", keyboard([[button("📤 Importar contactos", "import")], [button("📂 Listas guardadas", "lists")], [button("🏠 Menú", "main")]]), msg);
}
async function receiveContacts(chat, text) {
  if (jobs.has(chat)) return send(chat, "⚠️ Hay una comprobación en curso.");
  const parsed = parseContacts(text);
  if (!parsed.numbers.length) return send(chat, "❌ No se encontraron números válidos. Incluye el prefijo internacional y un teléfono por línea.");
  const token = crypto.randomBytes(6).toString("hex");
  imports.set(chat, { ...parsed, token, expires: Date.now() + 15 * 60000 });
  return send(chat, `📥 <b>${parsed.numbers.length} contactos únicos importados</b>\n${parsed.rejected} líneas descartadas.\n\nConfirma que son contactos propios o que tienes consentimiento para comprobar si utilizan WhatsApp. Se utilizará la cuenta activa y no se consultarán nombres ni perfiles.\n\nLa importación caduca en 15 minutos.`, keyboard([[button("✅ Tengo permiso · comprobar", `check:${token}`)], [button("❌ Descartar", `discard:${token}`)]]));
}
async function checkContacts(chat, token) {
  if (jobs.has(chat)) return send(chat, "⏳ Ya hay una comprobación en curso.");
  const input = imports.get(chat);
  if (!input?.numbers || input.token !== token || Date.now() > input.expires) return send(chat, "⌛ Importación caducada. Vuelve a importar los contactos.");
  const a = active();
  if (!a?.connected || !a.sock) return send(chat, "❌ Conecta y activa una cuenta en Cuentas antes de comprobar los contactos.");
  imports.delete(chat);
  const job = { accountId: a.id, stop: false, checked: 0, found: [], absent: 0, unknown: 0 };
  jobs.set(chat, job);
  const m = await send(chat, `⏳ Comprobando ${input.numbers.length} contactos con +${html(a.phone)}…`, keyboard([[button("⛔ Detener", "stop")]]));
  let error = "";
  try {
    for (let i = 0; i < input.numbers.length && !job.stop; i += 10) {
      if (!a.connected || !a.sock) throw new Error("Cuenta desconectada; no se cambia a otra cuenta automáticamente.");
      const batch = input.numbers.slice(i, i + 10);
      const result = await deadline(a.sock.onWhatsApp(...batch), 25000);
      if (!Array.isArray(result)) throw new Error("WhatsApp no devolvió un resultado válido.");
      const found = new Map(result.map(r => [String(r.jid || "").split("@")[0].split(":")[0], r.exists]));
      for (const n of batch) {
        if (found.get(n) === true) job.found.push(n);
        else if (found.get(n) === false) job.absent++;
        else job.unknown++;
      }
      job.checked += batch.length;
      if (i + 10 < input.numbers.length && !job.stop) await wait(1000);
    }
  } catch (e) { error = e.message; }
  finally { jobs.delete(chat); }
  const unprocessed = input.numbers.length - job.checked;
  const title = error ? "⚠️ Comprobación interrumpida" : job.stop ? "⛔ Comprobación detenida" : "✅ Comprobación terminada";
  await page(chat, `${title}\n\nProcesados: ${job.checked}/${input.numbers.length}\nCon WhatsApp: ${job.found.length}\nSin WhatsApp confirmado: ${job.absent}\nSin resultado concluyente: ${job.unknown}\nPendientes: ${unprocessed}${error ? `\n\n${html(error)}` : ""}`, keyboard([[button("👥 Leads", "leads"), button("🏠 Menú", "main")]]), m);
  if (job.found.length) {
    const name = `contactos-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}.txt`;
    const file = path.join(LISTS, name);
    fs.writeFileSync(file, job.found.map(n => "+" + n).join("\n") + "\n", { mode: 0o600 });
    await bot.sendDocument(chat, file, { caption: `${job.found.length} contactos importados con WhatsApp. Cuenta utilizada: +${a.phone}` }, { filename: name, contentType: "text/plain" });
  }
}
function listFiles() { return fs.readdirSync(LISTS).filter(f => /^contactos-[a-zA-Z0-9.-]+\.txt$/.test(f)).sort().reverse(); }
function showLists(chat, msg) {
  const rows = listFiles().slice(0, 30).map(f => [button(`📥 ${f.slice(0, 36)}`, `file:${f}`)]);
  rows.push([button("🔙 Leads", "leads"), button("🏠 Menú", "main")]);
  return page(chat, "📂 <b>Listas guardadas</b>\nLas 30 más recientes procedentes de contactos importados con confirmación de permiso.", keyboard(rows), msg);
}
async function callback(q) {
  const chat = q.message?.chat?.id;
  if (!chat || !allowed(q.from, chat)) return;
  users.set(chat, q.from);
  const d = q.data || "";
  const [action, id] = d.split(":");
  if (action === "main") return showMenu(chat, q.message);
  if (action === "multi") return showMulti(chat, q.message);
  if (action === "accounts") return showAccounts(chat, q.message);
  if (action === "account") return showAccount(chat, id, q.message);
  if (action === "add") return addAccount(chat);
  if (action === "cancel") {
    const a = accounts.get(id);
    if (a && a.chat === chat && !a.connected) await discardPending(a);
    return showMenu(chat, q.message?.photo ? undefined : q.message);
  }
  if (action === "use") {
    if (accounts.get(id)?.registered) { activeId = id; await saveRegistry(); }
    return showAccount(chat, id, q.message);
  }
  if (action === "retry") {
    const a = accounts.get(id);
    if (a?.registered) { a.reconnects = 0; await connectAccount(a, chat); }
    return showAccount(chat, id, q.message);
  }
  if (action === "remove") return page(chat, "¿Desvincular esta cuenta? Las demás cuentas no se modificarán.", keyboard([[button("Sí, desvincular", `confirmremove:${id}`)], [button("Cancelar", `account:${id}`)]]), q.message);
  if (action === "confirmremove") return removeAccount(chat, id);
  if (action === "leads") return showLeads(chat, q.message);
  if (action === "import") {
    if (jobs.has(chat)) return send(chat, "⚠️ Detén primero la comprobación en curso.");
    imports.set(chat, { awaiting: true });
    return page(chat, `📤 Envía un archivo TXT o CSV (máximo 1 MB y ${MAX_CONTACTS} contactos), o pega un teléfono por línea con prefijo internacional.`, keyboard([[button("❌ Cancelar importación", "cancelimport")]]), q.message);
  }
  if (action === "cancelimport") { imports.delete(chat); return showLeads(chat, q.message); }
  if (action === "discard") { if (imports.get(chat)?.token === id) imports.delete(chat); return showLeads(chat, q.message); }
  if (action === "check") return checkContacts(chat, id);
  if (action === "stop") { const j = jobs.get(chat); if (j) j.stop = true; return send(chat, j ? "⛔ Deteniendo al terminar la consulta en curso…" : "ℹ️ No hay una comprobación en curso."); }
  if (action === "lists") return showLists(chat, q.message);
  if (action === "file") {
    const name = d.slice(5);
    if (!listFiles().includes(name)) return send(chat, "❌ Lista no encontrada.");
    return bot.sendDocument(chat, path.join(LISTS, name));
  }
}
async function incoming(m) {
  const chat = m.chat.id;
  if (!allowed(m.from, chat)) return;
  users.set(chat, m.from);
  const command = m.text?.match(/^\/(\w+)(?:@\w+)?(?:\s|$)/)?.[1];
  if (command === "start") return showMenu(chat);
  if (command === "conectar") return addAccount(chat);
  if (command === "cuentas") return showAccounts(chat);
  if (command === "validar" || command === "leads") return showLeads(chat);
  if (command === "listas") return showLists(chat);
  if (command === "parar") { const j = jobs.get(chat); if (j) j.stop = true; return send(chat, j ? "⛔ Deteniendo…" : "ℹ️ No hay una comprobación en curso."); }
  if (command === "estado") { const j = jobs.get(chat); return send(chat, j ? `Procesados: ${j.checked}\nCon WhatsApp: ${j.found.length}` : "ℹ️ No hay una comprobación en curso."); }
  if (command === "desconectar") return showAccounts(chat);
  if (command === "id") return send(chat, `Tu ID: ${m.from.id}\nChat: ${chat}`);
  if (command) return;
  if (m.document) {
    if (!imports.get(chat)?.awaiting) return send(chat, "Abre Leads → Importar contactos antes de enviar un archivo.");
    if (!/\.(txt|csv)$/i.test(m.document.file_name || "") || m.document.file_size > MAX_BYTES) return send(chat, "❌ Usa un TXT o CSV de hasta 1 MB.");
    const temporary = path.join(DATA, "importaciones_temporales");
    fs.mkdirSync(temporary, { recursive: true });
    let file;
    try {
      file = await bot.downloadFile(m.document.file_id, temporary);
      if (fs.statSync(file).size > MAX_BYTES) throw new Error("El archivo supera 1 MB.");
      return await receiveContacts(chat, fs.readFileSync(file, "utf8"));
    } finally { if (file) fs.rmSync(file, { force: true }); }
  }
  if (m.text && imports.get(chat)?.awaiting) {
    if (Buffer.byteLength(m.text) > MAX_BYTES) throw new Error("El texto supera 1 MB.");
    return receiveContacts(chat, m.text);
  }
}
async function start() {
  if (!TOKEN || TOKEN.startsWith("PEGA_")) throw new Error("Falta BOT_TOKEN en .env o en las variables de entorno.");
  loadAccounts();
  await saveRegistry();
  bot = new TelegramBot(TOKEN, { polling: true });
  bot.on("polling_error", e => console.error("[Telegram]", /409/.test(e.message) ? "Otra instancia está usando el mismo bot." : e.message));
  bot.on("error", e => console.error("[Telegram]", e.message));
  bot.on("callback_query", q => {
    bot.answerCallbackQuery(q.id).catch(() => {});
    callback(q).catch(e => { console.error(e); if (q.message?.chat?.id && allowed(q.from, q.message.chat.id)) send(q.message.chat.id, `❌ ${html(e.message)}`).catch(console.error); });
  });
  bot.on("message", m => incoming(m).catch(e => { console.error(e); if (allowed(m.from, m.chat.id)) send(m.chat.id, `❌ ${html(e.message)}`).catch(console.error); }));
  await bot.setMyCommands([{ command: "start", description: "Menú" }, { command: "conectar", description: "Añadir cuenta por QR" }, { command: "cuentas", description: "Gestionar cuentas" }, { command: "leads", description: "Importar contactos con permiso" }, { command: "estado", description: "Progreso" }, { command: "parar", description: "Detener comprobación" }, { command: "listas", description: "Listas guardadas" }]).catch(() => {});
  for (const a of added()) connectAccount(a).catch(console.error);
  console.log(`Multicuenta v19 · ${added().length} cuentas · datos en ${DATA}`);
}
async function shutdown() {
  shuttingDown = true;
  for (const j of jobs.values()) j.stop = true;
  for (const a of accounts.values()) stopSocket(a);
  await Promise.all([...accounts.values()].map(a => a.persist.catch(() => {})));
  await writeQueue.catch(() => {});
  if (bot) await bot.stopPolling().catch(() => {});
  process.exit(0);
}
if (require.main === module) {
  start().catch(e => { console.error("[Inicio]", e.message); process.exitCode = 1; });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
module.exports = { parseContacts, html };
