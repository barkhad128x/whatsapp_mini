/**
 * pair.js
 * -------
 * Manages the 4-server configuration, phone validation, Baileys WhatsApp
 * socket lifecycle, pairing code generation, and session persistence.
 */

const fs = require("fs");
const path = require("path");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  jidNormalizedUser,
} = require("@whiskeysockets/baileys");

const { registerVVCommand, isSocketOpen } = require("./vvCommand");

const SESSIONS_ROOT = path.resolve(
  process.env.SESSION_DIR || process.env.SESSIONS_DIR || "./sessions"
);

// Four supported server nodes with configurable capacity and status
const SERVERS = {
  server1: {
    id: "server1",
    name: "Server 1 (Recommended)",
    region: "Global",
    endpoint: process.env.SERVER1_ENDPOINT || "local://server1",
    enabled: process.env.SERVER1_ENABLED !== "false",
    maxSessions: Number(process.env.SERVER1_MAX_SESSIONS || 25),
  },
  server2: {
    id: "server2",
    name: "Server 2 (Europe)",
    region: "Europe",
    endpoint: process.env.SERVER2_ENDPOINT || "local://server2",
    enabled: process.env.SERVER2_ENABLED !== "false",
    maxSessions: Number(process.env.SERVER2_MAX_SESSIONS || 25),
  },
  server3: {
    id: "server3",
    name: "Server 3 (Middle East)",
    region: "Middle East",
    endpoint: process.env.SERVER3_ENDPOINT || "local://server3",
    enabled: process.env.SERVER3_ENABLED !== "false",
    maxSessions: Number(process.env.SERVER3_MAX_SESSIONS || 25),
  },
  server4: {
    id: "server4",
    name: "Server 4 (US East)",
    region: "US East",
    endpoint: process.env.SERVER4_ENDPOINT || "local://server4",
    enabled: process.env.SERVER4_ENABLED !== "false",
    maxSessions: Number(process.env.SERVER4_MAX_SESSIONS || 25),
  },
};

// Tracks active Baileys sockets keyed by `${serverId}:${phone}`
const activeSockets = new Map();
// Prevents duplicate concurrent reconnects for the same sessionKey
const reconnectingSessions = new Set();
// Tracks sessions that already received the initial connection welcome message
const welcomeSentSessions = new Set();
// Per-session recent sent-message store used by Baileys `getMessage` for Signal retries
const sessionMessageStores = new Map();

// Cached WhatsApp Web version so 515 reconnects happen instantly without extra HTTP delay
let cachedWaVersion = null;

async function getWaVersion() {
  if (cachedWaVersion) return cachedWaVersion;
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedWaVersion = version;
  } catch (err) {
    console.warn("[baileys] Could not fetch latest WA version, using default:", err?.message || err);
  }
  return cachedWaVersion;
}

function getSessionMessageStore(sessionKey, reset = false) {
  if (reset || !sessionMessageStores.has(sessionKey)) {
    sessionMessageStores.set(sessionKey, new Map());
  }
  return sessionMessageStores.get(sessionKey);
}

const WELCOME_DM_TEXT =
  "✅ WhatsApp Mini Bot si guul ah ayuu ugu xirmay! Qor .menu si aad u aragto amarrada diyaarka ah.";

/**
 * Normalizes server IDs (accepts both "server1" and "server-1").
 */
function normalizeServerId(serverId) {
  if (typeof serverId !== "string") return "";
  return serverId.trim().toLowerCase().replace(/^server-/, "server");
}

/**
 * Validates a WhatsApp phone number (digits only, country code, 7-15 digits).
 */
function validatePhoneNumber(phone) {
  if (typeof phone !== "string" && typeof phone !== "number") {
    return { valid: false, cleanPhone: "" };
  }
  const raw = String(phone).trim();
  // Must be digits only (no +, spaces, or dashes)
  if (!/^\d{7,15}$/.test(raw)) {
    return { valid: false, cleanPhone: "" };
  }
  return { valid: true, cleanPhone: raw };
}

/**
 * Counts currently active sessions assigned to a given server.
 */
function getServerActiveCount(serverId) {
  let count = 0;
  for (const key of activeSockets.keys()) {
    if (key.startsWith(`${serverId}:`)) count++;
  }
  return count;
}

/**
 * Returns public status & load info for all 4 servers.
 */
function listServers() {
  return Object.values(SERVERS).map((srv) => {
    const activeSessions = getServerActiveCount(srv.id);
    const loadPercent =
      srv.maxSessions > 0
        ? Math.min(100, Math.round((activeSessions / srv.maxSessions) * 100))
        : 100;
    return {
      id: srv.id,
      name: srv.name,
      region: srv.region,
      enabled: srv.enabled,
      activeSessions,
      maxSessions: srv.maxSessions,
      loadPercent,
    };
  });
}

/**
 * Formats an 8-character pairing code as XXXX-XXXX for readability.
 */
function formatPairCode(code) {
  const clean = String(code || "").trim().toUpperCase();
  if (/^[A-Z0-9]{8}$/.test(clean)) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

/**
 * Creates (or reconnects) a Baileys WhatsApp socket for `<server>/<phone>`.
 * Returns the socket once initialized.
 */
async function startWhatsAppSession(serverId, cleanPhone, { freshPairing = false } = {}) {
  const sessionKey = `${serverId}:${cleanPhone}`;
  const sessionDir = path.join(SESSIONS_ROOT, serverId, cleanPhone);

  if (freshPairing) {
    welcomeSentSessions.delete(sessionKey);
    reconnectingSessions.delete(sessionKey);
    if (activeSockets.has(sessionKey)) {
      try {
        const oldSock = activeSockets.get(sessionKey);
        oldSock.ev.removeAllListeners();
        oldSock.end(undefined);
      } catch (_) {
        // Ignore cleanup errors on stale socket
      }
      activeSockets.delete(sessionKey);
    }
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  }

  const messageStore = getSessionMessageStore(sessionKey, freshPairing);
  fs.mkdirSync(sessionDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const version = await getWaVersion();

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || "silent" }),
    printQRInTerminal: false,
    browser: Browsers.macOS("Chrome"),
    markOnlineOnConnect: true,
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    retryRequestDelayMs: 250,
    getMessage: async (key) => {
      if (!key?.id) return undefined;
      return messageStore.get(key.id)?.message || undefined;
    },
  });

  sock.__isConnected = false;
  activeSockets.set(sessionKey, sock);

  // Serialize creds saves so 515 reconnect never races with disk writes
  let credsSaveQueue = Promise.resolve();
  sock.ev.on("creds.update", () => {
    credsSaveQueue = credsSaveQueue
      .then(() => saveCreds())
      .catch((credsErr) => {
        console.error(
          `[${serverId}] Failed to save creds for ${cleanPhone}:`,
          credsErr?.message || credsErr
        );
      });
  });

  // Attach the bot commands (.vv, .menu, .ping, .status)
  registerVVCommand(sock, { serverId, logger: console, messageStore });

  // Handle connection lifecycle (reconnecting, open, logged out)
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      sock.__isConnected = true;
      reconnectingSessions.delete(sessionKey);
      console.log(`[${serverId}] WhatsApp connected for ${cleanPhone}`);

      if (!welcomeSentSessions.has(sessionKey) && isSocketOpen(sock)) {
        welcomeSentSessions.add(sessionKey);
        try {
          const selfJid = jidNormalizedUser(sock.user.id);
          const sent = await sock.sendMessage(selfJid, { text: WELCOME_DM_TEXT });
          if (sent?.key?.id && sent.message) {
            messageStore.set(sent.key.id, sent);
          }
        } catch (welcomeErr) {
          console.error(
            `[${serverId}] Failed to send welcome DM to ${cleanPhone}:`,
            welcomeErr?.message || welcomeErr
          );
        }
      }
    } else if (connection === "close") {
      sock.__isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reasonMsg = lastDisconnect?.error?.message || "unknown";
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;

      // Ensure any pending creds write finishes before reconnecting or cleaning up
      await credsSaveQueue;

      if (isLoggedOut) {
        console.log(`[${serverId}] Session logged out for ${cleanPhone}. Cleaning up.`);
        sock.ev.removeAllListeners();
        activeSockets.delete(sessionKey);
        reconnectingSessions.delete(sessionKey);
        welcomeSentSessions.delete(sessionKey);
        sessionMessageStores.delete(sessionKey);
        fs.rmSync(sessionDir, { recursive: true, force: true });
      } else if (
        sock.authState?.creds?.registered ||
        statusCode === DisconnectReason.restartRequired ||
        statusCode === DisconnectReason.timedOut ||
        statusCode === DisconnectReason.connectionClosed
      ) {
        if (reconnectingSessions.has(sessionKey)) return;
        reconnectingSessions.add(sessionKey);
        sock.ev.removeAllListeners();

        const delayMs = statusCode === DisconnectReason.restartRequired ? 400 : 2000;
        console.log(
          `[${serverId}] Connection closed for ${cleanPhone} (code ${statusCode}: ${reasonMsg}). Reconnecting in ${delayMs}ms...`
        );

        setTimeout(() => {
          reconnectingSessions.delete(sessionKey);
          startWhatsAppSession(serverId, cleanPhone).catch((err) => {
            console.error(`[${serverId}] Reconnect failed for ${cleanPhone}:`, err?.message || err);
          });
        }, delayMs);
      } else {
        console.log(
          `[${serverId}] Unpaired socket closed for ${cleanPhone} (code ${statusCode}: ${reasonMsg}).`
        );
        sock.ev.removeAllListeners();
        activeSockets.delete(sessionKey);
      }
    }
  });

  return sock;
}

/**
 * Waits until Baileys' WebSocket handshake is ready for pairing (emits `qr` or `open`),
 * or rejects if the socket closes or times out.
 */
function waitForSocketReadyForPairing(sock, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.ev.off("connection.update", onUpdate);
      reject(new Error("WhatsApp server timeout. Fadlan isku day mar kale."));
    }, timeoutMs);

    function onUpdate(update) {
      if (settled) return;
      if (update.qr || update.connection === "open") {
        settled = true;
        clearTimeout(timer);
        sock.ev.off("connection.update", onUpdate);
        resolve();
      } else if (update.connection === "close") {
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        // 515 (restartRequired) triggers an automatic reconnect; only fail on real errors
        if (statusCode !== DisconnectReason.restartRequired) {
          settled = true;
          clearTimeout(timer);
          sock.ev.off("connection.update", onUpdate);
          reject(
            new Error(
              `WhatsApp connection closed (code ${statusCode || "unknown"}).`
            )
          );
        }
      }
    }

    sock.ev.on("connection.update", onUpdate);
  });
}

/**
 * Generates a WhatsApp pairing code for the given phone and server.
 *
 * @param {string} phone - Digits-only phone number with country code.
 * @param {string} serverInput - One of server1..server4.
 * @returns {Promise<{ success: true, code: string, server: string }>}
 */
async function createPairingCode(phone, serverInput) {
  const { valid, cleanPhone } = validatePhoneNumber(phone);
  if (!valid) {
    const err = new Error("Lambar sax ah geli");
    err.statusCode = 400;
    throw err;
  }

  const serverId = normalizeServerId(serverInput || "server1");
  const serverConfig = SERVERS[serverId];

  if (!serverConfig || !serverConfig.enabled) {
    const err = new Error(
      "Server-kan hadda ma shaqaynayo. Fadlan dooro server kale."
    );
    err.statusCode = 503;
    throw err;
  }

  const sessionKey = `${serverId}:${cleanPhone}`;
  const alreadyActive = activeSockets.has(sessionKey);
  if (!alreadyActive && getServerActiveCount(serverId) >= serverConfig.maxSessions) {
    const err = new Error(
      `${serverConfig.name} wuu buuxaa hadda. Fadlan isku day server kale.`
    );
    err.statusCode = 503;
    throw err;
  }

  // Start a fresh session folder if the user is requesting a new pairing code
  const sessionDir = path.join(SESSIONS_ROOT, serverId, cleanPhone);
  if (fs.existsSync(sessionDir)) {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }

  const sock = await startWhatsAppSession(serverId, cleanPhone, { freshPairing: true });

  // Wait for the WebSocket handshake to be ready (qr/open) before requesting pairing code
  await waitForSocketReadyForPairing(sock, 15000);

  const rawCode = await sock.requestPairingCode(cleanPhone);
  const formattedCode = formatPairCode(rawCode);

  return {
    success: true,
    code: formattedCode,
    server: serverId,
  };
}

/**
 * Restores all previously paired sessions from `./sessions/<server>/<phone>`
 * when the Node.js/PM2 server starts up.
 */
async function restoreExistingSessions() {
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

  const serverDirs = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true });
  for (const srvEntry of serverDirs) {
    if (!srvEntry.isDirectory()) continue;
    const serverId = normalizeServerId(srvEntry.name);
    if (!SERVERS[serverId]?.enabled) continue;

    const srvPath = path.join(SESSIONS_ROOT, srvEntry.name);
    const phoneDirs = fs.readdirSync(srvPath, { withFileTypes: true });
    for (const phoneEntry of phoneDirs) {
      if (!phoneEntry.isDirectory()) continue;
      const cleanPhone = phoneEntry.name;
      const credsPath = path.join(srvPath, cleanPhone, "creds.json");
      if (!fs.existsSync(credsPath)) continue;

      try {
        const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
        if (!creds?.registered) continue;

        const sessionKey = `${serverId}:${cleanPhone}`;
        welcomeSentSessions.add(sessionKey);
        console.log(`[${serverId}] Restoring saved session for ${cleanPhone}...`);
        startWhatsAppSession(serverId, cleanPhone).catch((err) => {
          console.error(`[${serverId}] Failed to restore ${cleanPhone}:`, err?.message || err);
        });
      } catch (err) {
        console.error(`[${serverId}] Skipping unreadable creds for ${cleanPhone}:`, err?.message || err);
      }
    }
  }
}

module.exports = {
  SERVERS,
  createPairingCode,
  listServers,
  validatePhoneNumber,
  normalizeServerId,
  restoreExistingSessions,
};
