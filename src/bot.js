const crypto = require("crypto");
const express = require("express");
const CONFIG = require("./config");
const logger = require("./utils/logger");
const { registerSite } = require("./site");

const SHUTDOWN_TIMEOUT_MS = 15000;
const CHAT_TASKS_GRACE_MS = 8000;
const POLLING_ERROR_LOG_INTERVAL_MS = 60000;
const SIGNAL_EXIT_CODES = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129
};

let processHandlersRegistered = false;

function digest(value) {
  return crypto.createHash("sha256").update(String(value ?? "")).digest();
}

// Constant-time comparison, so the token cannot be guessed byte by byte from response times.
function tokensMatch(supplied, expected) {
  return Boolean(expected) && crypto.timingSafeEqual(digest(supplied), digest(expected));
}

function readHealthToken(req) {
  const bearer = String(req.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  return req.get("x-health-token") || (bearer ? bearer[1] : "");
}

// Public routes reveal nothing about people or configuration. Details are opt-in (HEALTH_TOKEN).
function createWebApp({ getDetails }) {
  const app = express();

  app.disable("x-powered-by");

  registerSite(app);

  app.get("/health", (req, res) => {
    res.json({ ok: true, uptimeSec: Math.round(process.uptime()) });
  });

  app.get("/health/details", (req, res) => {
    if (!CONFIG.HEALTH_TOKEN) {
      res.status(404).json({ ok: false });
      return;
    }

    if (!tokensMatch(readHealthToken(req), CONFIG.HEALTH_TOKEN)) {
      res.status(401).json({ ok: false });
      return;
    }

    res.json(getDetails());
  });

  return app;
}

// When Telegram or the network is down the library retries about once a second; logging every failure
// would bury the log (and hide the real cause), so equal failures are summarised once per interval.
function createPollingErrorLogger(now = Date.now) {
  let lastLoggedAt = 0;
  let lastSignature = "";
  let suppressed = 0;

  return function logPollingError(error) {
    const current = now();
    const message = String(error?.message || "");
    const status = String(error?.response?.statusCode || error?.response?.body?.error_code || message.match(/\b([45]\d\d)\b/)?.[1] || "");
    const networkCode = error?.cause?.code || message.match(/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNABORTED)\b/)?.[0] || "";
    const signature = `${error?.code || ""}|${status}|${networkCode}`;
    const repeat = signature === lastSignature;

    // Only a repeat of the same failure is summarised; a different one (say, 409 after network errors) is logged at once.
    if (repeat && current - lastLoggedAt < POLLING_ERROR_LOG_INTERVAL_MS) {
      suppressed += 1;
      return;
    }

    let hint = "";

    if (status === "409") {
      hint = " Подсказка: этим токеном уже работает другой экземпляр бота (409 Conflict) - остановите лишний.";
    } else if (status === "401") {
      hint = " Подсказка: Telegram отклонил BOT_TOKEN (401) - проверьте токен у @BotFather.";
    }

    let skipped = "";

    if (suppressed) {
      skipped = repeat
        ? ` (и ещё ${suppressed} таких же с прошлой записи)`
        : ` (до этого пропущено ${suppressed} повторов предыдущей ошибки)`;
    }

    logger.error(`Telegram polling error${skipped}:${hint}`, error);
    lastLoggedAt = current;
    lastSignature = signature;
    suppressed = 0;
  };
}

function registerProcessHandlers(shutdown) {
  if (processHandlersRegistered) {
    return;
  }

  processHandlersRegistered = true;

  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled rejection:", reason);
  });

  process.on("uncaughtException", (error) => {
    logger.error("Uncaught exception:", error);
    shutdown(1, "uncaught exception");
  });

  for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
    process.on(signal, () => shutdown(exitCode, signal));
  }
}

// Every module with data of a person or a chat says here what /reset, any logout or block, /status and /export do to
// it (src/lifecycle.js). Explicit and in one place, so that a new module cannot be forgotten in five others. The order
// is the order of the /status lines.
function registerLifecycle({ commands, lab }) {
  const lifecycle = require("./lifecycle");

  lifecycle.registerModule("chatMemory", require("./services/memory").lifecycleHooks);
  lifecycle.registerModule("sparkHistory", require("./ideas/recent").lifecycleHooks);
  lifecycle.registerModule("wordIdea", require("./ideas/word").lifecycleHooks);

  if (CONFIG.COMPANION_TOOLS_ENABLED) {
    lifecycle.registerModule("facts", require("./companion/tools").lifecycleHooks);
    lifecycle.registerModule("ideaBank", require("./handlers/ideas").lifecycleHooks);
    lifecycle.registerModule("reminders", require("./companion/reminders").lifecycleHooks);
    lifecycle.registerModule("dailySpark", require("./companion/reminders").dailyHooks);
  }

  if (lab) {
    lifecycle.registerModule("lab", lab.lifecycleHooks());
  }

  lifecycle.registerModule("accountAssistant", require("./services/accountAssistant").lifecycleHooks);
  lifecycle.registerModule("menu", commands.lifecycleHooks);
  lifecycle.registerModule("actions", require("./handlers/actions").lifecycleHooks);
  // Any logout (/logout, /login, a block through /access) goes through auth.logout(), and it calls this.
  require("./services/auth").setRevokeHandler((userId) => lifecycle.revokeUser(userId));
}

function start() {
  logger.info("Бот запущен");

  CONFIG.validateConfig();

  const { createTelegramBot, getBotToBotStatus, stopTelegramPolling, waitForChatTasks } = require("./services/telegram");
  const commands = require("./commands");
  const { registerTextHandler } = require("./handlers/text");
  const { registerPhotoHandler } = require("./handlers/photo");
  const { registerVoiceHandler } = require("./handlers/voice");
  const { getSttModels, usageMeter } = require("./services/openrouter");
  const { flushMemory, getUserCount } = require("./services/memory");
  const {
    getAccountAssistantStatus,
    startAccountAssistant,
    stopAccountAssistant
  } = require("./services/accountAssistant");

  if (!require("./services/auth").auth.configured()) {
    logger.warn("BOT_PASSWORD_HASH не настроен: доступ к функциям закрыт.");
  }

  // Without a usable database nobody can log in (the check fails closed), so say it at once and not at the first login.
  const databaseProblem = CONFIG.DATABASE_URL ? require("./database").databaseUrlProblem(CONFIG.DATABASE_URL) : null;
  if (databaseProblem) {
    logger.error(`DATABASE_URL отклонён (${databaseProblem}): вход пользователей невозможен, пока настройка не исправлена.`);
  }

  const bot = createTelegramBot();
  const accounts = require("./accounts").registerAccounts(bot);
  require("./services/auth").auth.accountPolicy = CONFIG.DATABASE_URL ? (userId) => require("./database").getDatabase().checkAccount(userId) : null;
  const lab = CONFIG.AI_LAB_ENABLED ? require("./lab/telegram").registerLab(bot) : null;
  commands.initCommands(bot, { lab });
  registerLifecycle({ commands, lab });
  const reminders = CONFIG.COMPANION_TOOLS_ENABLED
    ? require("./companion/reminders").startReminderScheduler(bot, { deliverDaily: (entry) => commands.deliverDaily(entry) })
    : null;
  require("./services/auth").registerAuth(bot, (msg, payload) => commands.afterLogin(msg, payload));
  registerVoiceHandler(bot);
  registerPhotoHandler(bot);
  registerTextHandler(bot, commands, lab);
  startAccountAssistant(bot).catch((error) => {
    logger.error("Account assistant start error:", error);
  });

  bot.on("polling_error", createPollingErrorLogger());

  const app = createWebApp({
    getDetails: () => {
      const botToBot = getBotToBotStatus();
      const accountAssistant = getAccountAssistantStatus();

      return {
        ok: true,
        uptimeSec: Math.round(process.uptime()),
        model: CONFIG.MODEL,
        visionModel: CONFIG.VISION_MODEL,
        fallbackModels: CONFIG.OPENROUTER_FALLBACK_MODELS,
        aiUsageToday: usageMeter.snapshot(),
        sttModels: getSttModels(),
        audioFallbackModel: CONFIG.AUDIO_FALLBACK_MODEL,
        users: getUserCount(),
        botToBot: {
          enabled: botToBot.enabled,
          identityLoaded: botToBot.identityLoaded,
          chatConfigured: Boolean(botToBot.chatId),
          targetConfigured: Boolean(botToBot.targetBotUsername),
          allowBots: botToBot.allowBots.length
        },
        accountAssistant: {
          enabled: accountAssistant.enabled,
          started: accountAssistant.started,
          connected: accountAssistant.connected,
          mode: accountAssistant.mode,
          effectiveMode: accountAssistant.effectiveMode,
          privateOnly: accountAssistant.privateOnly,
          pendingDrafts: accountAssistant.pendingDrafts,
          allowListSize: accountAssistant.allowListSize,
          blockListSize: accountAssistant.blockListSize
        }
      };
    }
  });

  let shuttingDown = false;

  async function shutdown(exitCode = 0, reason = "") {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    logger.info(`Остановка${reason ? ` (${reason})` : ""}...`);

    // Whatever happens below, the process must end.
    setTimeout(() => process.exit(exitCode || 1), SHUTDOWN_TIMEOUT_MS).unref();

    try {
      await stopTelegramPolling(bot);
      reminders?.stop();
      await waitForChatTasks(CHAT_TASKS_GRACE_MS);
      await lab?.close();
      await accounts.close();
      await stopAccountAssistant();

      if (server?.listening) {
        server.closeIdleConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    } catch (error) {
      logger.error("Shutdown error:", error);
    }

    flushMemory();
    process.exit(exitCode);
  }

  const server = app.listen(CONFIG.PORT, CONFIG.HOST, (error) => {
    if (error) {
      logger.error(`Web server could not start on port ${CONFIG.PORT}:`, error);
      shutdown(1, "web server failed");
      return;
    }

    logger.info(`Web server started on port ${server.address().port}`);
  });

  registerProcessHandlers(shutdown);

  return { app, bot, server, shutdown };
}

module.exports = {
  start,
  createWebApp,
  createPollingErrorLogger,
  tokensMatch
};
