/**
 * vvCommand.js
 * ------------
 * Handles bot commands on incoming WhatsApp messages (`messages.upsert`):
 *  - `.vv` / `.VV` : Opens & saves View Once (image, video, audio/voice note)
 *  - `.menu` / `.help` : Lists available bot commands
 *  - `.ping` : Measures and replies with bot response speed
 *  - `.status` : Shows active bot & server status
 */

const { downloadContentFromMessage } = require("@whiskeysockets/baileys");

const VIEW_ONCE_CAPTION = "🔓 View Once opened";
const VV_USAGE_HINT =
  "⚠️ Fadlan reply sii sawir, video, ama cod (voice) View Once ah ka dibna qor .vv";

const SERVER_TIERS = {
  server1: { label: "Free", allowVideo: false },
  server2: { label: "Trial", allowVideo: true },
  server3: { label: "Trial", allowVideo: true },
  server4: { label: "Standard", allowVideo: true },
};

/**
 * Checks whether the Baileys socket is currently open and ready to send messages.
 */
function isSocketOpen(sock) {
  if (!sock) return false;
  if (typeof sock.__isConnected === "boolean") {
    return sock.__isConnected && Boolean(sock.user?.id);
  }
  if (sock.ws && typeof sock.ws.isOpen === "boolean") {
    return sock.ws.isOpen && Boolean(sock.user?.id);
  }
  return Boolean(sock.user?.id);
}

/**
 * Recursively unwraps nested WhatsApp message containers
 * (ephemeralMessage, viewOnceMessage, viewOnceMessageV2,
 * viewOnceMessageV2Extension, deviceSentMessage, documentWithCaptionMessage).
 */
function unwrapMessage(message, maxDepth = 6) {
  let current = message;
  let depth = 0;
  let wasViewOnceWrapper = false;

  while (current && typeof current === "object" && depth < maxDepth) {
    if (current.viewOnceMessage?.message) {
      wasViewOnceWrapper = true;
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      wasViewOnceWrapper = true;
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      wasViewOnceWrapper = true;
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
    depth++;
  }

  return { message: current, wasViewOnceWrapper };
}

/**
 * Extracts plain text from common WhatsApp message wrappers.
 */
function extractMessageText(rawMessage) {
  const { message } = unwrapMessage(rawMessage);
  if (!message) return "";
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    ""
  ).trim();
}

/**
 * Extracts the quoted contextInfo from any message type that can carry a reply.
 */
function getQuotedContext(rawMessage) {
  const { message } = unwrapMessage(rawMessage);
  if (!message) return null;
  return (
    message.extendedTextMessage?.contextInfo ||
    message.imageMessage?.contextInfo ||
    message.videoMessage?.contextInfo ||
    message.audioMessage?.contextInfo ||
    null
  );
}

/**
 * Unwraps View Once media (imageMessage, videoMessage, audioMessage/voice note)
 * from viewOnceMessage, viewOnceMessageV2, viewOnceMessageV2Extension,
 * ephemeralMessage, or direct media with `viewOnce: true`.
 *
 * @returns {{ type: "image"|"video"|"audio", content: object } | null}
 */
function unwrapViewOnceMedia(quotedMessage) {
  if (!quotedMessage) return null;

  const { message: inner, wasViewOnceWrapper } = unwrapMessage(quotedMessage);
  if (!inner) return null;

  if (inner.imageMessage && (wasViewOnceWrapper || inner.imageMessage.viewOnce)) {
    return { type: "image", content: inner.imageMessage };
  }
  if (inner.videoMessage && (wasViewOnceWrapper || inner.videoMessage.viewOnce)) {
    return { type: "video", content: inner.videoMessage };
  }
  if (inner.audioMessage && (wasViewOnceWrapper || inner.audioMessage.viewOnce)) {
    return { type: "audio", content: inner.audioMessage };
  }

  return null;
}

/**
 * Downloads Baileys media stream into a single Buffer.
 */
async function streamToBuffer(mediaContent, mediaType) {
  const stream = await downloadContentFromMessage(mediaContent, mediaType);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Formats process uptime into a human-readable string.
 */
function formatUptime(seconds) {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  return `${hrs}h ${mins}m ${secs}s`;
}

/**
 * Attaches `.vv`, `.menu` / `.help`, `.ping`, and `.status` listeners
 * to an active Baileys WhatsApp socket.
 *
 * @param {import("@whiskeysockets/baileys").WASocket} sock
 * @param {object} [options]
 * @param {string} [options.serverId]
 * @param {object} [options.logger]
 * @param {Map<string, object>} [options.messageStore]
 */
function registerVVCommand(sock, options = {}) {
  const {
    serverId = "server1",
    logger = console,
    messageStore = null,
  } = typeof options === "object" && options !== null && !options.error
    ? options
    : { logger: options || console };

  // Bounded sets to prevent duplicate processing or bot-reply loops
  const processedIds = new Set();
  const botSentIds = new Set();

  function rememberId(set, id, max = 500) {
    if (!id) return;
    set.add(id);
    if (set.size > max) {
      const oldest = set.values().next().value;
      set.delete(oldest);
    }
  }

  async function safeSendMessage(targetJid, content, sendOptions = {}) {
    if (!isSocketOpen(sock)) {
      logger.warn(`[${serverId}] Socket not open; skipping sendMessage.`);
      return null;
    }
    try {
      const sent = await sock.sendMessage(targetJid, content, sendOptions);
      if (sent?.key?.id) {
        rememberId(botSentIds, sent.key.id);
        if (messageStore && sent.message) {
          messageStore.set(sent.key.id, sent);
          if (messageStore.size > 500) {
            const oldestKey = messageStore.keys().next().value;
            messageStore.delete(oldestKey);
          }
        }
      }
      return sent;
    } catch (sendErr) {
      logger.error(
        `[${serverId}] sendMessage failed:`,
        sendErr?.message || sendErr
      );
      return null;
    }
  }

  async function handleViewOnceCommand(msg, targetJid) {
    try {
      const contextInfo = getQuotedContext(msg.message);
      const quotedMessage = contextInfo?.quotedMessage;
      const media = unwrapViewOnceMedia(quotedMessage);

      if (!media) {
        await safeSendMessage(
          targetJid,
          { text: VV_USAGE_HINT },
          { quoted: msg }
        );
        return;
      }

      const tier = SERVER_TIERS[serverId] || SERVER_TIERS.server1;
      if (media.type === "video" && !tier.allowVideo) {
        await safeSendMessage(
          targetJid,
          {
            text: "ℹ️ Server 1 (Free) wuxuu furaa codka (voice) iyo sawirka View Once ah oo keliya. Video-ga u isticmaal Server 2 ama Server 3 (Trial).",
          },
          { quoted: msg }
        );
        return;
      }

      const buffer = await streamToBuffer(media.content, media.type);
      if (!buffer || buffer.length === 0) {
        await safeSendMessage(
          targetJid,
          { text: "❌ Media-ga View Once waa madhan yahay ama lama soo dejin karin." },
          { quoted: msg }
        );
        return;
      }

      if (media.type === "image") {
        await safeSendMessage(
          targetJid,
          {
            image: buffer,
            caption: VIEW_ONCE_CAPTION,
          },
          { quoted: msg }
        );
      } else if (media.type === "video") {
        await safeSendMessage(
          targetJid,
          {
            video: buffer,
            caption: VIEW_ONCE_CAPTION,
          },
          { quoted: msg }
        );
      } else if (media.type === "audio") {
        await safeSendMessage(
          targetJid,
          {
            audio: buffer,
            mimetype: media.content.mimetype || "audio/ogg; codecs=opus",
            ptt: true,
          },
          { quoted: msg }
        );
        await safeSendMessage(
          targetJid,
          { text: VIEW_ONCE_CAPTION },
          { quoted: msg }
        );
      }
    } catch (vvErr) {
      logger.error(`[${serverId}] .vv error:`, vvErr?.message || vvErr);
      await safeSendMessage(
        targetJid,
        {
          text: `❌ Cilad ayaa ka dhacday furidda View Once: ${vvErr?.message || "Isku day mar kale."}`,
        },
        { quoted: msg }
      );
    }
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    try {
      if (type !== "notify" || !Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          const msgId = msg.key?.id;
          if (!msg.message || !msg.key?.remoteJid) continue;

          // Allow `fromMe: true` (user typing commands from their own WhatsApp),
          // and only skip messages that were sent by the bot itself (`botSentIds`).
          if (msgId && (processedIds.has(msgId) || botSentIds.has(msgId))) {
            continue;
          }
          if (msgId) rememberId(processedIds, msgId);

          if (msg.key.remoteJid === "status@broadcast") continue;

          const startTime = Date.now();
          const text = extractMessageText(msg.message);
          if (!text) continue;

          const command = text.split(/\s+/)[0].toLowerCase();
          const targetJid = msg.key.remoteJid;

          if (command === ".vv" || command === ".menu" || command === ".help" || command === ".ping" || command === ".status") {
            logger.log(
              `[${serverId}] Command "${command}" from ${targetJid} (fromMe=${Boolean(msg.key.fromMe)})`
            );
          }

          if (command === ".vv") {
            await handleViewOnceCommand(msg, targetJid);
          } else if (command === ".menu" || command === ".help") {
            const menuText = [
              "🤖 *WhatsApp Mini Bot — Menu*",
              "",
              "• *.vv* — Fur oo kaydi sawir, video, ama cod View Once ah (reply u samee).",
              "• *.ping* — Hubi xawaaraha iyo jawaabta bot-ka.",
              "• *.status* — Arag xaaladda server-ka iyo muddada uu shaqaynayo.",
              "• *.menu* / *.help* — Soo bandhig liiskan amarrada.",
            ].join("\n");
            await safeSendMessage(targetJid, { text: menuText }, { quoted: msg });
          } else if (command === ".ping") {
            const latency = Math.max(1, Date.now() - startTime);
            await safeSendMessage(
              targetJid,
              { text: `🏓 Pong! Bot-ku wuu shaqaynayaa (${latency}ms)` },
              { quoted: msg }
            );
          } else if (command === ".status") {
            const tier = SERVER_TIERS[serverId] || SERVER_TIERS.server1;
            const statusText = [
              "📊 *WhatsApp Mini Bot — Status*",
              `• Server: *${serverId}* (${tier.label})`,
              `• Xaaladda: *Online ✅*`,
              `• Socket: *${isSocketOpen(sock) ? "Connected" : "Reconnecting"}*`,
              `• Uptime: *${formatUptime(process.uptime())}*`,
            ].join("\n");
            await safeSendMessage(
              targetJid,
              { text: statusText },
              { quoted: msg }
            );
          }
        } catch (msgErr) {
          logger.error(
            `[${serverId}] Error handling message:`,
            msgErr?.message || msgErr
          );
          if (msg?.key?.remoteJid) {
            await safeSendMessage(
              msg.key.remoteJid,
              { text: "❌ Cilad farsamo ayaa dhacday. Fadlan isku day mar kale." },
              { quoted: msg }
            );
          }
        }
      }
    } catch (upsertErr) {
      logger.error(
        `[${serverId}] Error in messages.upsert:`,
        upsertErr?.message || upsertErr
      );
    }
  });
}

module.exports = {
  registerVVCommand,
  unwrapMessage,
  unwrapViewOnceMedia,
  isSocketOpen,
};
