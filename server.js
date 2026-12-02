/**
 * server.js
 * ---------
 * Express.js API server for WhatsApp Mini Bot Pairing Page.
 * Exposes `POST /api/pair`, `GET /api/servers`, and `GET /api/health`,
 * and serves the static frontend files for local testing.
 */

require("dotenv").config();

const path = require("path");
const express = require("express");
const cors = require("cors");
const { createPairingCode, listServers, restoreExistingSessions } = require("./pair");

const app = express();
const HOST = "0.0.0.0";
const PORT = Number(process.env.PORT || 8080);

// Configure CORS so external frontends (e.g. Vercel or localhost) can call this API
const corsOrigin = process.env.CORS_ORIGIN || "*";
app.use(
  cors({
    origin: corsOrigin === "*" ? "*" : corsOrigin.split(",").map((o) => o.trim()),
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
  })
);

app.use(express.json());

// Serve static frontend assets (index.html, css/, js/)
app.use(express.static(path.join(__dirname)));

/**
 * Health check endpoint
 */
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "whatsapp-mini-bot-backend" });
});

/**
 * Lists the 4 servers and their current load/availability
 */
app.get("/api/servers", (_req, res) => {
  res.json({ servers: listServers() });
});

/**
 * POST /api/pair
 * Body: { "phone": "25263xxxxxxx", "server": "server1" }
 * Returns: { "success": true, "code": "XXXX-XXXX", "server": "server1" }
 */
app.post("/api/pair", async (req, res) => {
  try {
    const { phone, server } = req.body || {};
    const result = await createPairingCode(phone, server);
    return res.status(200).json(result);
  } catch (err) {
    const status = err.statusCode || 500;
    const message =
      status >= 500
        ? "Cilad ayaa ka dhacday server-ka. Fadlan isku day server kale."
        : err.message;
    console.error("[POST /api/pair]", err?.message || err);
    return res.status(status).json({ error: message });
  }
});

app.listen(PORT, HOST, () => {
  const publicUrl = process.env.SERVER_URL || `http://${HOST}:${PORT}`;
  console.log(`WhatsApp Mini Bot backend running on ${publicUrl}`);
  restoreExistingSessions().catch((err) => {
    console.error("[startup] Failed to restore sessions:", err?.message || err);
  });
});
