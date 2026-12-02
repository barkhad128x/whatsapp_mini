/**
 * WhatsApp Mini Bot — Pairing Page Script
 *
 * Clean, frontend-only pairing UI with a dedicated `generatePairCode(phone, server)`
 * hook ready to be connected to a real backend endpoint in the future.
 */

const pairingForm = document.getElementById("pairingForm");
const serverSelect = document.getElementById("serverSelect");
const phoneInput = document.getElementById("phoneInput");
const phoneError = document.getElementById("phoneError");
const generateBtn = document.getElementById("generateBtn");
const generateBtnText = document.getElementById("generateBtnText");
const pairCodeValue = document.getElementById("pairCodeValue");
const copyCodeBtn = document.getElementById("copyCodeBtn");
const copiedBadge = document.getElementById("copiedBadge");

const robotMascot = document.getElementById("robotMascot");
const robotGreeting = document.getElementById("robotGreeting");
const greetingSoundBtn = document.getElementById("greetingSoundBtn");
const greetingCloseBtn = document.getElementById("greetingCloseBtn");

let copiedTimeoutId = null;

// Reads backend URL from `js/config.js` (e.g. "https://<app-name>.fly.dev").
// Falls back to "" (same-origin) when hosted directly on the Node.js server.
function getApiBaseUrl(server) {
  const cfg = window.BOT_CONFIG || {};
  const perServer = cfg.SERVER_ENDPOINTS && cfg.SERVER_ENDPOINTS[server];
  const raw = perServer || cfg.API_BASE_URL || "";
  return raw.replace(/\/+$/, "");
}

/**
 * Calls the Node.js Express backend (`POST /api/pair`) to generate
 * a real WhatsApp pairing code via Baileys.
 *
 * @param {string} phone - Sanitized phone number with country code (digits only).
 * @param {string} server - Selected server identifier ("server1".."server4").
 * @returns {Promise<string>} Formatted 8-character pairing code (e.g., "ABCD-1234").
 */
async function generatePairCode(phone, server) {
  const baseUrl = getApiBaseUrl(server);
  const response = await fetch(`${baseUrl}/api/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone, server }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) {
    throw new Error(data.error || "Could not generate pairing code. Try another server.");
  }

  return data.code;
}

/**
 * Validates and normalizes the WhatsApp phone number.
 * Ensures digits only (country code without + or spaces).
 */
function validatePhone(value) {
  const cleaned = value.replace(/\D/g, "");
  if (!cleaned) {
    return { valid: false, message: "Please enter your WhatsApp number." };
  }
  if (cleaned.length < 7 || cleaned.length > 15) {
    return {
      valid: false,
      message: "Enter a valid number with country code (7-15 digits, no + or spaces).",
    };
  }
  return { valid: true, phone: cleaned };
}

function showPhoneError(message) {
  phoneError.textContent = message;
  phoneError.classList.add("is-visible");
}

function clearPhoneError() {
  phoneError.textContent = "";
  phoneError.classList.remove("is-visible");
}

function setLoadingState(isLoading) {
  generateBtn.disabled = isLoading;
  generateBtn.classList.toggle("is-loading", isLoading);
  generateBtnText.textContent = isLoading ? "Generating..." : "Generate Pair Code";
}

/**
 * Shows the "Copied!" badge temporarily below the pairing code box.
 */
function showCopiedFeedback() {
  copiedBadge.classList.add("is-visible");
  if (copiedTimeoutId) {
    clearTimeout(copiedTimeoutId);
  }
  copiedTimeoutId = setTimeout(() => {
    copiedBadge.classList.remove("is-visible");
  }, 2200);
}

/**
 * Copies the pairing code using the Clipboard API with an execCommand fallback.
 */
async function copyPairingCode() {
  const code = pairCodeValue.textContent.trim();
  if (!code) return;

  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(code);
    } else {
      const tempInput = document.createElement("textarea");
      tempInput.value = code;
      tempInput.setAttribute("readonly", "");
      tempInput.style.position = "absolute";
      tempInput.style.left = "-9999px";
      document.body.appendChild(tempInput);
      tempInput.select();
      document.execCommand("copy");
      document.body.removeChild(tempInput);
    }
    showCopiedFeedback();
  } catch (err) {
    console.error("Could not copy pairing code:", err);
  }
}

/**
 * Plays a soft, non-intrusive chime and speaks the robot greeting on user click.
 */
function playFriendlyGreeting() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const notes = [523.25, 659.25]; // C5 -> E5 soft chime
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.11);
        gain.gain.setValueAtTime(0.001, now + idx * 0.11);
        gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.11 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.11 + 0.25);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.11);
        osc.stop(now + idx * 0.11 + 0.26);
      });
    }

    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(
        "Hello! Welcome to WhatsApp Mini Bot."
      );
      utterance.rate = 1.02;
      utterance.pitch = 1.1;
      window.speechSynthesis.speak(utterance);
    }
  } catch (err) {
    console.debug("Audio greeting unavailable:", err);
  }
}

// Capture selected server cleanly whenever the user changes it
let currentServer = serverSelect.value;

serverSelect.addEventListener("change", () => {
  currentServer = serverSelect.value;
  triggerRobotWave();
});

// Keep phone input clean (strip + and spaces automatically while typing)
phoneInput.addEventListener("input", () => {
  const sanitized = phoneInput.value.replace(/[^\d]/g, "");
  if (phoneInput.value !== sanitized) {
    phoneInput.value = sanitized;
  }
  clearPhoneError();
});

// Handle form submission
pairingForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearPhoneError();

  const check = validatePhone(phoneInput.value);
  if (!check.valid) {
    showPhoneError(check.message);
    phoneInput.focus();
    return;
  }

  currentServer = serverSelect.value;
  setLoadingState(true);
  try {
    const code = await generatePairCode(check.phone, currentServer);
    pairCodeValue.textContent = code;
    copiedBadge.classList.remove("is-visible");
    triggerRobotWave();
  } catch (err) {
    showPhoneError(err.message || "Could not generate pairing code.");
  } finally {
    setLoadingState(false);
  }
});

// Handle Copy Code button
copyCodeBtn.addEventListener("click", copyPairingCode);

// Robot greeting & waving interactions
function triggerRobotWave() {
  robotMascot.classList.remove("is-waving");
  void robotMascot.offsetWidth; // restart wave animation cleanly
  robotMascot.classList.add("is-waving");
}

function showGreeting() {
  robotGreeting.classList.remove("is-hidden");
  robotGreeting.classList.add("is-visible");
}

function toggleGreeting() {
  triggerRobotWave();
  if (robotGreeting.classList.contains("is-hidden")) {
    showGreeting();
  } else {
    robotGreeting.classList.toggle("is-visible");
  }
}

robotMascot.addEventListener("click", toggleGreeting);
robotMascot.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    toggleGreeting();
  }
});

greetingCloseBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  robotGreeting.classList.remove("is-visible");
  robotGreeting.classList.add("is-hidden");
});

greetingSoundBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  triggerRobotWave();
  playFriendlyGreeting();
});

// Show friendly robot greeting and wave shortly after page load
window.addEventListener("DOMContentLoaded", () => {
  setTimeout(() => {
    showGreeting();
    triggerRobotWave();
  }, 300);
});
