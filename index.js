import makeWASocket, { 
  useMultiFileAuthState, 
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} from "@whiskeysockets/baileys";
import express from "express";
import QRCode from "qrcode";
import pino from "pino";
import { rmSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { readdir, readFile } from "fs/promises";
import { join, basename } from "path";

// ===================================================================
// KONFIGURASI BOT HUNGREENS CLOUD 24 JAM (ABSENSI & PENGELUARAN)
// ===================================================================

const DEFAULT_ATTENDANCE_WEBHOOK = "https://script.google.com/macros/s/AKfycbxfdvKrhrPfcj0W6_5i1d3jptnEw7eh00sBWbdLFbeIMYNWSlA3CpsPde8-sgoosyyn/exec";

let ATTENDANCE_WEBHOOK_URL = process.env.WEBHOOK_URL || DEFAULT_ATTENDANCE_WEBHOOK;
if (!ATTENDANCE_WEBHOOK_URL || ATTENDANCE_WEBHOOK_URL.includes("docs.google.com")) {
  ATTENDANCE_WEBHOOK_URL = DEFAULT_ATTENDANCE_WEBHOOK;
}

const EXPENSE_WEBHOOK_URL = process.env.EXPENSE_WEBHOOK_URL || "https://script.google.com/macros/s/AKfycbzNhCMjos71iHB3tkt-67vmPXJE1-oCyZkmb2cgJJLZsURoJjPl7H1KaTTsvQ9IctOr/exec";
const SESSION_BACKUP_URL = process.env.SESSION_BACKUP_URL || "";
const SESSION_BACKUP_TOKEN = process.env.SESSION_BACKUP_TOKEN || "hungreens-wa-session-2026";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const PORT = process.env.PORT || 3000;
const AUTH_DIR = "auth_session";

const EMPLOYEE_MAP = {
  // Nomor HP resmi
  "6285819727906": "IFA",
  "6285708752712": "ISNA",
  "6285746582094": "AMEL",
  "6288805150800": "CINTA",
  "6287850296928": "NEGA",
  "628888397518":  "RISNA",
  "6285536859369": "VISKA",

  // WhatsApp LID (Linked Identity jika nomor HP disamarkan oleh WhatsApp)
  "237189652824291": "CINTA"
};

// Pemetaan Nama / Username WA (Case-Insensitive) agar nama di spreadsheet selalu sesuai
const USERNAME_MAP = {
  "crsqply": "CINTA",
  "cinta": "CINTA",
  "riss": "RISNA",
  "risna": "RISNA",
  "vis": "VISKA",
  "viska": "VISKA",
  "isnaa": "ISNA",
  "isna": "ISNA",
  "amel": "AMEL",
  "amelia": "AMEL",
  "nega": "NEGA",
  "ifa": "IFA"
};

function resolveEmployeeName(phone, pushName) {
  if (phone && EMPLOYEE_MAP[phone]) return EMPLOYEE_MAP[phone];
  if (pushName) {
    const cleanLower = pushName.trim().toLowerCase();
    for (const [key, standardName] of Object.entries(USERNAME_MAP)) {
      if (cleanLower === key || cleanLower.includes(key)) {
        return standardName;
      }
    }
  }
  return pushName || "Karyawan";
}

// Penyimpanan Log Aktivitas (Maksimal 30 pesan terakhir untuk live monitoring)
const activityLogs = [];
function addLog(action, detail) {
  const time = new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" });
  activityLogs.unshift(`[${time}] ${action}: ${detail}`);
  if (activityLogs.length > 30) activityLogs.pop();
  console.log(`[${time}] ${action}: ${detail}`);
}

// ===================================================================
// WEB SERVER (Untuk Tampilan QR Code, Anti-Sleep, & Live Logs)
// ===================================================================

const app = express();
let currentQRDataURL = null;
let isConnected = false;
let lastMessageAt = null;
let lastBackupAt = null;
let rawWsMessages = 0;
let lastWsMsgInfo = null;
let totalUpserts = 0;
let lastRawUpsert = null;
let decryptErrorCount = 0;

app.get("/", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>Bot Hungreens 24 Jam</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 30px 15px; background: #f8fafc; color: #1e293b; }
          .card { max-width: 580px; margin: 0 auto; background: white; padding: 25px; border-radius: 16px; box-shadow: 0 4px 25px rgba(0,0,0,0.07); text-align: left; }
          .badge { display: inline-block; padding: 6px 16px; border-radius: 20px; font-weight: bold; font-size: 14px; margin-bottom: 15px; }
          .badge-online { background: #dcfce7; color: #15803d; }
          .badge-wait { background: #fef3c7; color: #b45309; }
          .btn { display: inline-block; padding: 8px 16px; background: #0284c7; color: white; text-decoration: none; border-radius: 8px; font-weight: 500; font-size: 13px; }
          .feature { background: #f1f5f9; padding: 14px 16px; border-radius: 10px; margin-top: 15px; font-size: 13px; line-height: 1.6; }
          .log-box { background: #0f172a; color: #38bdf8; padding: 12px; border-radius: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; max-height: 260px; overflow-y: auto; margin-top: 15px; line-height: 1.5; }
        </style>
      </head>
      <body>
        <div class="card">
          <div style="text-align:center;">
            <h2 style="margin: 0 0 10px 0;">🥗 Hungreens All-in-One Bot</h2>
            ${isConnected 
              ? `<div class="badge badge-online">● Bot Aktif & Terhubung ke WhatsApp</div>` 
              : `<div class="badge badge-wait">⏳ Perlu Scan WhatsApp</div><p><a class="btn" href="/qr">Buka Halaman Scan QR Code</a></p>`
            }
            ${(decryptErrorCount >= 50 || (decryptErrorCount >= 5 && totalUpserts === 0))
              ? `<p style="color:#dc2626; font-size:13px; font-weight:600;">⚠️ Sesi enkripsi WA tidak sinkron (${decryptErrorCount}x gagal dekripsi). Klik <a href="/reset">Reset Sesi &amp; Scan Ulang QR</a>.</p>`
              : ""
            }
          </div>

          <div class="feature">
            <strong>⚙️ Status Konfigurasi & Grup:</strong><br>
            • 📍 <strong>Grup Absensi:</strong> "absensi hungreens"<br>
            • 💸 <strong>Grup Pengeluaran:</strong> "pengeluaran salad"<br>
            • 🧠 <strong>Gemini AI Key:</strong> ${GEMINI_API_KEY 
                ? `<span style='color:#15803d; font-weight:bold;'>✅ Aktif (${GEMINI_API_KEY.substring(0, 6)}...)</span>` 
                : "<span style='color:#dc2626; font-weight:bold;'>⚠️ Belum Terpasang (GEMINI_API_KEY)</span>"}<br>
            • ☁️ <strong>Backup Sesi Drive:</strong> ${SESSION_BACKUP_URL 
                ? `<span style='color:#15803d; font-weight:bold;'>✅ Aktif</span>${lastBackupAt ? ` (Terakhir: ${lastBackupAt})` : ""}` 
                : "<span style='color:#b45309; font-weight:bold;'>⚠️ Belum Dipasang (SESSION_BACKUP_URL)</span>"}
          </div>

          <h4 style="margin: 20px 0 5px 0;">📋 Log Aktivitas Terakhir (Live):</h4>
          <div class="log-box">
            ${activityLogs.length > 0 
              ? activityLogs.map(l => `<div>${l}</div>`).join("") 
              : "<div>Menunggu pesan masuk di grup WhatsApp...</div>"
            }
          </div>
          <p style="font-size:11px; color:#64748b; text-align:center; margin-top:12px;">Refresh browser ini untuk melihat aktivitas terbaru.</p>
        </div>
      </body>
    </html>
  `);
});

app.get("/qr", (req, res) => {
  if (isConnected) return res.redirect("/");
  res.send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>Scan QR WhatsApp - Hungreens</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="refresh" content="5">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 30px 15px; background: #f8fafc; }
          .card { max-width: 380px; margin: 0 auto; background: white; padding: 25px; border-radius: 16px; box-shadow: 0 4px 20px rgba(0,0,0,0.06); }
          img { border-radius: 12px; border: 1px solid #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="card">
          <h3>📱 Scan QR Code WhatsApp</h3>
          <p style="font-size: 13px; color: #64748b;">Buka WhatsApp di HP &rarr; Perangkat Tertaut &rarr; Tautkan Perangkat</p>
          ${currentQRDataURL 
            ? `<img src="${currentQRDataURL}" width="260" height="260" alt="QR Code WhatsApp" />` 
            : `<p>Sedang membuat QR Code baru... (halaman refresh otomatis)</p>`
          }
        </div>
      </body>
    </html>
  `);
});

app.get("/ping", (req, res) => res.send("PONG - Bot Awake!"));

app.get("/reset", async (req, res) => {
  try {
    addLog("RESET", "⚠️ Manual session reset dipicu via /reset endpoint");
    decryptErrorCount = 0;
    isConnected = false;
    currentQRDataURL = null;
    const oldSock = activeSock;
    activeSock = null;
    try { oldSock?.end(undefined); } catch {}
    if (existsSync(AUTH_DIR)) {
      rmSync(AUTH_DIR, { recursive: true, force: true });
      addLog("RESET", "🗑️ Folder auth_session berhasil dihapus");
    }
    await clearCloudSession();
    res.send("✅ Session reset berhasil! Silakan buka <a href='/qr'>/qr</a> untuk scan QR Code baru. Bot akan restart otomatis.");
    // Restart bot untuk generate QR baru
    scheduleReconnect(1000);
  } catch (err) {
    addLog("RESET ERROR", err.message);
    res.status(500).send("❌ Gagal reset: " + err.message);
  }
});

app.get("/logs", (req, res) => {
  const targetGroups = Array.from(groupNameCache.values()).filter(
    name => name.includes("absen") || name.includes("pengeluaran") || name.includes("salad")
  );
  res.json({
    isConnected,
    groupsLoaded: groupNameCache.size,
    targetGroups,
    lastMessageAt,
    lastBackupAt,
    debug: {
      rawWsMessages,
      lastWsMsgInfo,
      totalUpserts,
      lastRawUpsert,
      decryptErrorCount
    },
    config: {
      attendanceUrl: ATTENDANCE_WEBHOOK_URL,
      expenseUrl: EXPENSE_WEBHOOK_URL,
      hasExpenseWebhook: !!EXPENSE_WEBHOOK_URL,
      hasSessionBackup: !!SESSION_BACKUP_URL,
      hasGeminiApiKey: !!GEMINI_API_KEY
    },
    logs: activityLogs
  });
});

app.listen(PORT, () => {
  console.log(`🌐 Web server berjalan di port ${PORT}`);
});

// ===================================================================
// BAILEYS WHATSAPP CLIENT
// ===================================================================

const groupNameCache = new Map();

async function refreshAllGroupNames(sock) {
  try {
    const groups = await sock.groupFetchAllParticipating();
    for (const [id, meta] of Object.entries(groups)) {
      if (meta && meta.subject) {
        groupNameCache.set(id, meta.subject.toLowerCase());
      }
    }
    console.log(`Berhasil memuat ${groupNameCache.size} daftar nama grup WhatsApp.`);
  } catch (e) {
    console.error("Gagal refresh groupFetchAllParticipating:", e.message);
  }
}

async function getGroupName(sock, jid) {
  if (groupNameCache.has(jid)) return groupNameCache.get(jid);
  try {
    const meta = await sock.groupMetadata(jid);
    if (meta && meta.subject) {
      const s = meta.subject.toLowerCase();
      groupNameCache.set(jid, s);
      return s;
    }
  } catch (e) {}
  return "";
}

function unwrapMessage(msg) {
  let m = msg.message;
  if (!m) return {};
  while (
    m.ephemeralMessage ||
    m.viewOnceMessage ||
    m.viewOnceMessageV2 ||
    m.viewOnceMessageV2Extension ||
    m.documentWithCaptionMessage ||
    m.deviceSentMessage ||
    m.editedMessage?.message?.protocolMessage?.editedMessage
  ) {
    m = m.ephemeralMessage?.message
      || m.viewOnceMessage?.message
      || m.viewOnceMessageV2?.message
      || m.viewOnceMessageV2Extension?.message
      || m.documentWithCaptionMessage?.message
      || m.deviceSentMessage?.message
      || m.editedMessage?.message?.protocolMessage?.editedMessage;
  }
  return m || {};
}

function cleanAndParseJSON(str) {
  if (!str) return null;
  let cleaned = str.replace(/```json/gi, "").replace(/```/g, "").trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1) {
    cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned);
}

let isStarting = false;
let reconnectTimer = null;
let consecutive405Count = 0;
let activeSock = null;
let backupTimer = null;
let isBackingUp = false;
let sessionDirty = false;
let lastBackupTimestamp = 0;
const MIN_BACKUP_INTERVAL_MS = 2 * 60 * 1000;

// ===================================================================
// CLOUD SESSION BACKUP & RESTORE (GOOGLE DRIVE VIA APPS SCRIPT)
// ===================================================================

async function restoreSessionFromCloud() {
  if (!SESSION_BACKUP_URL || SESSION_BACKUP_URL.includes("docs.google.com")) return false;
  if (existsSync(join(AUTH_DIR, "creds.json"))) return true;

  try {
    addLog("BACKUP", "☁️ Memeriksa cadangan sesi WA di Google Drive...");
    const url = `${SESSION_BACKUP_URL}?action=restore&token=${encodeURIComponent(SESSION_BACKUP_TOKEN)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const data = await res.json();

    if (data?.status === "success" && data?.exists && data?.files && data.files["creds.json"]) {
      mkdirSync(AUTH_DIR, { recursive: true });
      let restoredCount = 0;
      for (const [name, content] of Object.entries(data.files)) {
        const safeName = basename(name);
        if (!safeName || safeName !== name || typeof content !== "string") continue;
        writeFileSync(join(AUTH_DIR, safeName), content, "utf8");
        restoredCount++;
      }
      addLog("BACKUP", `✅ Berhasil memulihkan ${restoredCount} file sesi WA dari Google Drive!`);
      return true;
    }
    addLog("BACKUP", "ℹ️ Belum ada sesi WA tersimpan di Google Drive (silakan scan QR).");
  } catch (err) {
    addLog("BACKUP ERROR", `Gagal restore sesi: ${err.message}`);
  }
  return false;
}

async function backupSessionToCloud(force = false) {
  if (!SESSION_BACKUP_URL || SESSION_BACKUP_URL.includes("docs.google.com")) return;
  if (!isConnected || isBackingUp) return;
  if (!force && !sessionDirty) return;
  if (!force && Date.now() - lastBackupTimestamp < MIN_BACKUP_INTERVAL_MS) return;
  if (!existsSync(join(AUTH_DIR, "creds.json"))) return;

  isBackingUp = true;
  sessionDirty = false;
  try {
    const files = {};
    const entries = await readdir(AUTH_DIR);
    for (const file of entries) {
      if (!file.endsWith(".json")) continue;
      files[file] = await readFile(join(AUTH_DIR, file), "utf8");
    }
    if (!files["creds.json"]) return;

    const res = await fetch(SESSION_BACKUP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: SESSION_BACKUP_TOKEN,
        action: "backup",
        files
      }),
      signal: AbortSignal.timeout(25000)
    });
    const data = await res.json();
    if (data?.status === "success") {
      lastBackupTimestamp = Date.now();
      lastBackupAt = new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" });
      addLog("BACKUP", `☁️ Sesi WA (${data.fileCount} file) tersimpan aman ke Google Drive.`);
    } else {
      sessionDirty = true;
      addLog("BACKUP ERROR", `Respon backup: ${JSON.stringify(data)}`);
    }
  } catch (err) {
    sessionDirty = true;
    addLog("BACKUP ERROR", `Gagal backup sesi: ${err.message}`);
  } finally {
    isBackingUp = false;
  }
}

function scheduleSessionBackup(delayMs = 30000) {
  if (!SESSION_BACKUP_URL || !isConnected) return;
  sessionDirty = true;
  if (backupTimer) return;
  const elapsed = Date.now() - lastBackupTimestamp;
  const waitMs = Math.max(delayMs, MIN_BACKUP_INTERVAL_MS - elapsed);
  backupTimer = setTimeout(() => {
    backupTimer = null;
    backupSessionToCloud();
  }, waitMs);
}

async function clearCloudSession() {
  if (!SESSION_BACKUP_URL || SESSION_BACKUP_URL.includes("docs.google.com")) return;
  try {
    await fetch(SESSION_BACKUP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: SESSION_BACKUP_TOKEN,
        action: "clear"
      }),
      signal: AbortSignal.timeout(10000)
    });
    addLog("BACKUP", "🗑️ Cadangan sesi lama di Google Drive dibersihkan.");
  } catch (err) {
    addLog("BACKUP ERROR", `Gagal hapus backup cloud: ${err.message}`);
  }
}

setInterval(() => {
  if (isConnected && sessionDirty) backupSessionToCloud();
}, 5 * 60 * 1000);

function scheduleReconnect(delayMs = 5000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsAppBot();
  }, delayMs);
}

async function getLatestWAVersion() {
  try {
    const waInfo = await fetchLatestWaWebVersion();
    if (waInfo?.isLatest && Array.isArray(waInfo.version)) {
      addLog("VERSI WA", `WA Web terbaru v${waInfo.version.join(".")}`);
      return waInfo.version;
    }
  } catch (err) {}

  try {
    const baileysInfo = await fetchLatestBaileysVersion();
    if (baileysInfo?.isLatest && Array.isArray(baileysInfo.version)) {
      addLog("VERSI WA", `Baileys JSON terbaru v${baileysInfo.version.join(".")}`);
      return baileysInfo.version;
    }
  } catch (err) {}

  const fallbackVersion = [2, 3000, 1058311707];
  addLog("VERSI WA", `Fallback versi terbaru v${fallbackVersion.join(".")}`);
  return fallbackVersion;
}

async function startWhatsAppBot() {
  if (isStarting) return;
  isStarting = true;

  try {
    await restoreSessionFromCloud();
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    // Pastikan setiap perubahan Signal key (session, sender-key, pre-key) ikut ter-backup ke Google Drive
    if (state?.keys?.set) {
      const originalKeysSet = state.keys.set.bind(state.keys);
      state.keys.set = async (data) => {
        await originalKeysSet(data);
        scheduleSessionBackup(30000);
      };
    }

    // Ambil versi WhatsApp Web terbaru agar tidak ditolak server WA (error 405)
    const version = await getLatestWAVersion();

    const baileysLogger = pino(
      { level: "warn" },
      {
        write(chunk) {
          try {
            const obj = JSON.parse(chunk);
            const rawMsg = obj.msg || chunk.trim();
            const errMsg = obj.err?.message || obj.error?.message || "";
            const combined = errMsg && !String(rawMsg).includes(errMsg) ? `${rawMsg}: ${errMsg}` : String(rawMsg);
            if (/failed to decrypt/i.test(combined)) {
              decryptErrorCount++;
              if (decryptErrorCount === 1 || decryptErrorCount % 10 === 0) {
                addLog("BAILEYS", `${combined} (${decryptErrorCount}x)`);
              }
              return;
            }
            if (/error in sending keep alive/i.test(combined) && activeSock) {
              addLog("BAILEYS", "Keep-alive gagal, memicu reconnect otomatis...");
              try { activeSock.end(undefined); } catch {}
              return;
            }
            if (combined && !/pre-key|closing open session|using old/i.test(combined)) {
              addLog("BAILEYS", combined.substring(0, 140));
            }
          } catch {}
        }
      }
    );

    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger)
      },
      version,
      logger: baileysLogger,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });
    activeSock = sock;

    sock.ws.on("CB:message", (node) => {
      rawWsMessages++;
      lastWsMsgInfo = {
        at: new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" }),
        from: node?.attrs?.from || null,
        participant: node?.attrs?.participant || null,
        type: node?.attrs?.type || null
      };
    });

    sock.ev.on("creds.update", async () => {
      await saveCreds();
      scheduleSessionBackup(30000);
    });

    sock.ev.on("connection.update", async (update) => {
      if (sock !== activeSock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        currentQRDataURL = await QRCode.toDataURL(qr);
      }

      if (connection === "close") {
        isConnected = false;
        currentQRDataURL = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        addLog("KONEKSI", `Koneksi terputus (status: ${statusCode}). LoggedOut: ${isLoggedOut}`);

        if (statusCode === 405) {
          consecutive405Count++;
        } else {
          consecutive405Count = 0;
        }

        if (isLoggedOut || consecutive405Count >= 5) {
          // Session expired/logout atau 405 berulang — hapus auth lama & generate QR baru
          addLog("KONEKSI", "🔄 Session tidak valid. Menghapus auth lama & memulai ulang dengan QR baru...");
          consecutive405Count = 0;
          decryptErrorCount = 0;
          try {
            if (existsSync(AUTH_DIR)) {
              rmSync(AUTH_DIR, { recursive: true, force: true });
              addLog("KONEKSI", "🗑️ auth_session lama berhasil dihapus");
            }
          } catch (e) {
            addLog("KONEKSI ERROR", `Gagal hapus auth_session: ${e.message}`);
          }
          await clearCloudSession();
          scheduleReconnect(3000);
        } else {
          // Koneksi terputus biasa (sinyal, timeout) — beri jeda 5 detik sebelum reconnect
          scheduleReconnect(5000);
        }
      } else if (connection === "open") {
        isConnected = true;
        currentQRDataURL = null;
        consecutive405Count = 0;
        addLog("KONEKSI", "✅ Berhasil terhubung ke WhatsApp Hungreens!");
        // Pra-muat seluruh nama grup saat koneksi terbuka & backup sesi ke Google Drive
        await refreshAllGroupNames(sock);
        scheduleSessionBackup(10000);
      }
    });

    sock.ev.on("messages.upsert", async (m) => {
    totalUpserts++;
    const firstMsg = m.messages?.[0];
    lastRawUpsert = {
      at: new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" }),
      type: m.type,
      count: m.messages?.length || 0,
      remoteJid: firstMsg?.key?.remoteJid || null,
      fromMe: !!firstMsg?.key?.fromMe,
      hasMessage: !!firstMsg?.message,
      stubType: firstMsg?.messageStubType || null
    };
    for (const msg of (m.messages || [])) {
    try {
      if (!msg || !msg.key || !msg.key.remoteJid) continue;

      // Hanya proses pesan di grup
      const isGroup = msg.key.remoteJid.endsWith("@g.us");
      if (!isGroup) continue;

      // Ambil nama grup terlebih dahulu agar bisa mendeteksi pesan stub/gagal dekripsi di grup target
      const groupName = await getGroupName(sock, msg.key.remoteJid);
      const isAttendanceGroup = groupName && groupName.includes("absen");
      const isExpenseGroup = groupName && (groupName.includes("pengeluaran") || groupName.includes("salad"));

      // HANYA proses jika pesan berasal dari grup Absensi atau Pengeluaran Salad!
      if (!isAttendanceGroup && !isExpenseGroup) {
        continue;
      }

      if (!msg.message) {
        addLog("DECRYPT INFO", `Pesan di [${groupName}] belum terdekripsi (stub=${msg.messageStubType || "unknown"}, fromMe=${!!msg.key.fromMe})`);
        continue;
      }

      // Buka bungkusan pesan (mendukung pesan sementara / ephemeral / view once / deviceSent)
      const content = unwrapMessage(msg);

      let text = content.conversation 
        || content.extendedTextMessage?.text 
        || content.imageMessage?.caption 
        || "";

      // 1. PENGAMAN LOOP BOT:
      // Abaikan HANYA pesan yang diawali format konfirmasi bot
      if (text.startsWith("✅") || text.startsWith("ℹ️") || text.startsWith("⚠️") || text.includes("*Tercatat ke [")) {
        continue;
      }

      const rawSenderJid = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
      const cleanPhone = rawSenderJid.replace(/@.+/, "").replace(/\D/g, "");
      const pushName = msg.pushName || (msg.key.fromMe ? "Owner (Dimmy)" : "Karyawan");
      const senderName = msg.key.fromMe ? "Owner (Dimmy)" : resolveEmployeeName(cleanPhone, pushName);

      // Cek tipe pesan
      const isLocation = !!(content.locationMessage || content.liveLocationMessage);
      const hasImage = !!content.imageMessage;

      // Waktu Pesan
      const timestampSeconds = msg.messageTimestamp;
      const dateObj = new Date(Number(timestampSeconds) * 1000);
      const timeStr = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", hour12: false }).format(dateObj).replace(".", ":");
      const dayName = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", weekday: "long" }).format(dateObj).toUpperCase();
      const dateNum = parseInt(new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", day: "numeric" }).format(dateObj), 10);
      const monthName = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", month: "long" }).format(dateObj);
      const fullDateStr = `${dateNum} ${monthName} 2026`;

      // Log pesan yang masuk langsung ke monitor
      const tipeMsg = isLocation ? "SHARELOC" : (hasImage ? "FOTO" : "TEKS");
      lastMessageAt = new Date().toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta" });
      addLog("CHAT MASUK", `Dari ${senderName} [${tipeMsg}] di grup [${groupName}]`);

      // ==============================================================
      // MODUL 1: ABSENSI (HANYA AKTIF DI GRUP ABSENSI)
      // ==============================================================
      if (isAttendanceGroup) {
        if (!isLocation) return; // Grup absensi hanya menerima shareloc

        addLog("ABSENSI", `📍 Shareloc dari ${senderName} (${timeStr} WIB, tgl ${dateNum})`);

        const payload = {
          name: senderName,
          phone: cleanPhone,
          time: timeStr,
          dayName: dayName,
          dateNum: dateNum
        };

        const response = await fetch(ATTENDANCE_WEBHOOK_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        const result = await response.json();
        addLog("SHEET ABSEN", `Respon: ${JSON.stringify(result)}`);
        continue;
      }

      // ==============================================================
      // MODUL 2: PENGELUARAN (HANYA AKTIF DI GRUP PENGELUARAN SALAD)
      // ==============================================================
      if (isExpenseGroup) {
        let imageBase64 = null;
        let imageMime = "image/jpeg";

        if (hasImage) {
          imageMime = (content.imageMessage.mimetype || "image/jpeg").split(";")[0].trim();
          addLog("GAMBAR", `Mendownload foto dari ${senderName}...`);
          try {
            const unwrappedMsg = { key: msg.key, message: content };
            const buffer = await downloadMediaMessage(unwrappedMsg, "buffer", {});
            imageBase64 = buffer.toString("base64");
            addLog("GAMBAR", `📸 Foto berhasil diunduh (${(buffer.length / 1024).toFixed(1)} KB)`);
          } catch (e) {
            addLog("ERROR GAMBAR", `Gagal download foto: ${e.message}`);
          }
        }

        if (!text && !imageBase64) continue;

        if (text) {
          addLog("TEKS", `"${text}" dari ${senderName}`);
        }

        // Analisis menggunakan AI / Smart Multi-Item Parser
        const expenseData = await parseExpenseWithAI(text, imageBase64, imageMime, GEMINI_API_KEY);

        if (expenseData && expenseData.isExpense && Array.isArray(expenseData.items) && expenseData.items.length > 0) {
          const items = expenseData.items;
          const grandTotal = items.reduce((sum, it) => sum + (Number(it.total) || 0), 0);
          const formatGrandTotal = `Rp ${grandTotal.toLocaleString("id-ID")}`;
          const weekTab = getWeekTabName(dateNum);

          addLog("PENGELUARAN", `💸 ${items.length} item dicatat: Total ${formatGrandTotal} [${weekTab}]`);

          if (!EXPENSE_WEBHOOK_URL || EXPENSE_WEBHOOK_URL.includes("docs.google.com")) {
            addLog("PERINGATAN", "EXPENSE_WEBHOOK_URL belum disetel di Render!");
            continue;
          }

          const payload = {
            items: items,
            dateNum: dateNum,
            dateStr: fullDateStr,
            ket: `Dilaporkan oleh ${senderName}`
          };

          const res = await fetch(EXPENSE_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
          const result = await res.json();
          addLog("SHEET PENGELUARAN", `Respon: ${JSON.stringify(result)}`);

          // Balas langsung di grup WhatsApp (Reply)
          let replyText = "";
          if (items.length === 1) {
            const it = items[0];
            const itemTotalStr = `Rp ${Number(it.total).toLocaleString("id-ID")}`;
            replyText = `✅ *Tercatat ke [${weekTab} - ${it.category}]*\n`
              + `• *Item:* ${it.item} ${it.qty ? `(${it.qty})` : ""}\n`
              + `• *Total:* ${itemTotalStr}\n`
              + (it.ket ? `• *Keterangan:* ${it.ket}\n` : "")
              + `• *Pelapor:* ${senderName}`;
          } else {
            replyText = `✅ *Tercatat ke [${weekTab}] (${items.length} item terpisah):*\n`;
            items.forEach((it, idx) => {
              const itPrice = `Rp ${Number(it.total).toLocaleString("id-ID")}`;
              const qtyStr = it.qty ? `(${it.qty}) ` : "";
              replyText += `${idx + 1}. *${it.item}* ${qtyStr}— ${itPrice} [${it.category}]\n`;
            });
            replyText += `\n💰 *Total Keseluruhan:* ${formatGrandTotal}\n`;
            replyText += `👤 *Pelapor:* ${senderName}`;
          }

          await sock.sendMessage(msg.key.remoteJid, { text: replyText }, { quoted: msg });
        } else {
          if (imageBase64) {
            addLog("INFO", "Foto belum terdeteksi rincian biayanya");
            const fallbackReply = `ℹ️ Foto struk/transfer diterima, namun rincian item/nominal belum terdeteksi otomatis.\n\nSilakan ketik rinciannya di grup ya (contoh:\n*Alpukat 0,740kg 16rb*\n*Mangga 0,850kg 10rb*).`;
            await sock.sendMessage(msg.key.remoteJid, { text: fallbackReply }, { quoted: msg });
          }
        }
      }

    } catch (err) {
      addLog("ERROR", err.message);
      console.error("Error memproses pesan:", err);
    }
    }
  });
  } catch (err) {
    addLog("STARTUP ERROR", err.message);
    console.error("Gagal menjalankan WhatsApp bot:", err);
    scheduleReconnect(5000);
  } finally {
    isStarting = false;
  }
}

async function parseExpenseWithAI(text, imageBase64, imageMime, apiKey) {
  if (apiKey) {
    const parts = [];
    if (imageBase64) {
      parts.push({
        inline_data: {
          mime_type: imageMime || "image/jpeg",
          data: imageBase64
        }
      });
    }
    if (text) {
      parts.push({ text: `Pesan chat pengeluaran: "${text}"` });
    } else {
      parts.push({ text: "Analisis foto bukti transfer, struk nota belanja pasar/supermarket, atau screenshot pesanan Shopee/Tokopedia ini. Baca semua rincian barang yang dibeli (nama barang, qty, dan nominal rupiah masing-masing item)." });
    }

    const prompt = `Kamu adalah asisten keuangan untuk outlet makanan sehat bernama 'Hungreens' di Indonesia.
Tugasmu: Analisis apakah pesan/foto ini merupakan laporan pengeluaran, nota belanja (pasar/toko), screenshot pesanan Shopee/Tokopedia, atau bukti transfer operasional.

Aturan Kategori:
- OPEX: Bahan baku makanan/minuman (buah, sayur, ayam, daging, ikan, bumbu/saus, minyak, beras, rice paper, keju, chia seed, susu) dan kemasan makanan (plastik kresek, lunch box, cup salad, tutup, paper bag, sedotan).
- CAPEX: Kebutuhan operasional outlet non-makanan (listrik/token PLN, air/PDAM, gas elpiji, galon air minum, wifi/internet, sabun pel, pembersih dapur, tisu, cetak stiker logo, spanduk, perlengkapan toko/alat dapur).
- Jika HANYA obrolan biasa, pertanyaan, sapaan, atau diskusi yang bukan biaya -> set isExpense: false.

PENTING - CATAT PER ITEM TERPISAH:
- Jika di nota/chat/screenshot Shopee terdapat beberapa barang berbeda (misalnya: Alpukat, Mangga, Anggur, Semangka), CATAT SETIAP BARANG SEBAGAI OBJEK TERPISAH dalam array "items". JANGAN DIGABUNG menjadi satu total.
- Jika ada ongkos kirim atau biaya admin di Shopee, masukkan sebagai item tersendiri (misal: item "Ongkir Shopee", total: nominal ongkir).
- Pastikan setiap nominal adalah angka murni rupiah tanpa titik atau koma (misal: 16000, 10000, 20000).

Kembalikan format JSON persis seperti ini (hanya JSON murni, tanpa markdown backtick):
{
  "isExpense": true,
  "items": [
    {
      "category": "OPEX" atau "CAPEX",
      "item": "nama barang",
      "qty": "jumlah jika ada (contoh: 0,740 kg 3 pc, 2 kg, 1 pak)",
      "total": 16000,
      "ket": "keterangan toko / supplier (contoh: BB Buah, Shopee, Toko Plastik)"
    }
  ]
}`;

    parts.unshift({ text: prompt });

    // Helper pemanggil 1 model Gemini dengan timeout ketat (12 detik) agar tidak macet
    async function callGeminiModel(mName) {
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${mName}:generateContent?key=${apiKey}`;
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { 
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey 
          },
          body: JSON.stringify({
            contents: [{ parts: parts }],
            generationConfig: { responseMimeType: "application/json" }
          }),
          signal: AbortSignal.timeout(12000)
        });
        const data = await res.json();

        if (res.ok && !data.error) {
          const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (rawText) {
            const parsed = cleanAndParseJSON(rawText);
            if (parsed && parsed.isExpense) {
              let items = [];
              if (Array.isArray(parsed.items) && parsed.items.length > 0) {
                items = parsed.items.filter(it => it && typeof it.total === "number" && it.total > 0);
              } else if (typeof parsed.total === "number" && parsed.total > 0) {
                items = [{
                  category: parsed.category || "OPEX",
                  item: parsed.item || "Pengeluaran",
                  qty: parsed.qty || "",
                  total: parsed.total,
                  ket: parsed.ket || ""
                }];
              }
              if (items.length > 0) {
                addLog("AI SUCCESS", `Berhasil dianalisis oleh [${mName}]: ${items.length} item terdeteksi`);
                return { isExpense: true, items: items };
              }
            } else if (parsed && parsed.isExpense === false) {
              return { isExpense: false, items: [] };
            }
          }
        } else {
          addLog("AI RETRY", `Model ${mName} (${res?.status}): ${data?.error?.message?.substring(0, 80) || "error"}`);
        }
      } catch (err) {
        addLog("AI RETRY", `Model ${mName} err: ${err.message}`);
      }
      return null;
    }

    // Model aktif Google Gemini Flash / Flash-Lite
    const candidateModels = [
      "gemini-3.8-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-4-hydrogen"
    ];

    for (const mName of candidateModels) {
      const result = await callGeminiModel(mName);
      if (result !== null) return result;
    }

    // Fallback dinamis: cek daftar model aktif dari API jika semua model di atas gagal
    try {
      const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`, {
        signal: AbortSignal.timeout(8000)
      });
      const listData = await listRes.json();
      if (Array.isArray(listData?.models)) {
        const dynamicModels = listData.models
          .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
          .map(m => m.name.replace(/^models\//, ""))
          .filter(name => /flash|gemini/i.test(name) && !/embedding|tts|image|live|thinking/i.test(name) && !candidateModels.includes(name))
          .slice(0, 2);

        for (const dynName of dynamicModels) {
          const result = await callGeminiModel(dynName);
          if (result !== null) return result;
        }
      }
    } catch (e) {
      addLog("AI RETRY", `Gagal ambil daftar model: ${e.message}`);
    }
  }

  // Fallback cerdas jika AI offline atau jika teks manual
  return parseExpenseFallback(text);
}

function parseSingleLine(line) {
  if (!line) return null;
  const clean = line.trim();
  if (clean.length < 3) return null;

  // Cari nominal harga:
  // 1) Rp / rp. 50.000 atau Rp50000
  // 2) Angka bertitik ribuan: 50.000, 697.440
  // 3) Angka + rb / k / ribu: 16ribu, 50rb, 28k
  // 4) Angka murni 4-8 digit (1000 - 99999999): 12000, 25000
  const priceRegex = /(?:rp\.?\s*(\d{1,3}(?:[.,]\d{3})*|\d+)|\b(\d{1,3}(?:[.,]\d{3})+)\b|\b(\d+)\s*(rb|k|ribu)\b(?!\w)|\b(\d{4,8})\b)/i;
  const priceMatch = clean.match(priceRegex);
  if (!priceMatch) return null;

  const fullPriceStr = priceMatch[0];
  let rawNum = priceMatch[1] || priceMatch[2] || priceMatch[3] || priceMatch[5];
  const unit = (priceMatch[4] || "").toLowerCase();

  rawNum = (rawNum || "").replace(/[.,]/g, "");
  let total = parseInt(rawNum, 10);
  if (unit === "rb" || unit === "k" || unit === "ribu") {
    total *= 1000;
  }

  if (isNaN(total) || total < 1000) return null;

  let rem = clean.replace(fullPriceStr, "").trim();

  // Cari Quantity (contoh: 0,740kg, 1/4kg, 1kg, 5pcs, 2 pak, 3pc, 1 pc, 2L, 500gr)
  const qtyRegex = /\b\d+(?:[.,/]\d+)?\s*(?:kg|g|gram|ons|pcs|pc|pak|dus|btl|botol|ikat|iket|sisir|kaleng|butir|sak|roll|lembar|l|liter)\b/gi;
  const qtyMatches = rem.match(qtyRegex);
  const qtyStr = qtyMatches ? qtyMatches.join(" ") : "";

  let item = rem;
  if (qtyMatches) {
    for (const q of qtyMatches) {
      item = item.replace(q, "");
    }
  }
  item = item.replace(/\b(beli|bayar|tadi|untuk)\b/gi, "").replace(/^[,\s.-]+|[,\s.-]+$/g, "").trim();
  if (!item || item.length > 50) item = "Belanja Bahan";

  const capexKeywords = ["gas", "elpiji", "galon", "token", "pln", "listrik", "air", "pdam", "wifi", "indosat", "sabun", "pel", "tisu", "stiker", "sarung tangan", "kresek"];
  const capexRegex = new RegExp(`\\b(${capexKeywords.join("|")})\\b`, "i");
  const isCapex = capexRegex.test(item);

  return {
    category: isCapex ? "CAPEX" : "OPEX",
    item: item.charAt(0).toUpperCase() + item.slice(1),
    qty: qtyStr,
    total: total,
    ket: ""
  };
}

function parseExpenseFallback(text) {
  if (!text) return { isExpense: false, items: [] };

  if (text.startsWith("✅") || text.startsWith("ℹ️") || text.startsWith("⚠️") || text.includes("*Tercatat ke [") || text.includes("contoh:")) {
    return { isExpense: false, items: [] };
  }

  // Pisahkan baris baru atau koma pemisah item (hindari memecah koma desimal seperti 0,740kg)
  const lines = text.split(/(?:\r?\n|,(?!\d))/).map(s => s.trim()).filter(Boolean);
  const items = [];

  for (const line of lines) {
    const parsed = parseSingleLine(line);
    if (parsed) items.push(parsed);
  }

  if (items.length === 0) return { isExpense: false, items: [] };

  return {
    isExpense: true,
    items: items
  };
}

function getWeekTabName(dateNum) {
  if (dateNum >= 1 && dateNum <= 7) return "MINGGU 1";
  if (dateNum >= 8 && dateNum <= 14) return "MINGGU 2";
  if (dateNum >= 15 && dateNum <= 21) return "MINGGU 3";
  if (dateNum >= 22 && dateNum <= 28) return "MINGGU 4";
  return "MINGGU 5";
}

process.on("unhandledRejection", (reason) => {
  addLog("UNHANDLED ERROR", reason?.message || String(reason));
});

process.on("uncaughtException", (err) => {
  addLog("UNCAUGHT ERROR", err?.message || String(err));
});

startWhatsAppBot();
