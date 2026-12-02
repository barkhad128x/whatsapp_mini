/**
 * PM2 Production Configuration
 * Run with: pm2 start ecosystem.config.js
 */
module.exports = {
  apps: [
    {
      name: "whatsapp-mini-bot",
      script: "./server.js",
      instances: 1, // Single instance required for in-memory Baileys socket map
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "500M",
      restart_delay: 3000,
      env: {
        NODE_ENV: "production",
        PORT: 3000,
        BAILEYS_LOG_LEVEL: "silent",
      },
    },
  ],
};
