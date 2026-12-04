const path = require("path");
const logger = require("./utils/logger");
const { parseBoolean } = require("./utils/parse");
const { isValidTimeZone } = require("./utils/time");

const ACCOUNT_ASSISTANT_MODES = ["approval", "auto", "dry-run"];
const COMPANION_PERSONAS = ["ideas", "companion", "classic"];
const BOT_TOKEN_PATTERN = /^\d{5,}:[\w-]{20,}$/;
const CHAT_ID_PATTERN = /^-?\d+$/;
const BYTES_PATTERN = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i;
const BYTES_UNITS = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
const PLACEHOLDER_PATTERN =
  /process\.env\.|^\s*(?:your|ваш\p{L}*|твой|example|changeme|change_me|todo|xxx+)[\p{L}\p{N}_\s.-]*$|^<.*>$|^\$\{.*\}$|_here$/iu;

// Values copied from .env.example or docs without being filled in ("process.env.BOT_TOKEN", "your_token", ...).
function isPlaceholder(value) {
  return PLACEHOLDER_PATTERN.test(String(value ?? ""));
}

function clean(env, name) {
  return env[name] == null ? "" : String(env[name]).trim();
}

function readString(env, name, fallback, warn) {
  const value = clean(env, name);

  if (!value) {
    return fallback;
  }

  if (isPlaceholder(value)) {
    warn(`${name}: значение «${value}» похоже на заглушку, используется ${fallback || "пусто"}`);
    return fallback;
  }

  return value;
}

function readNumber(env, name, fallback, warn, { min = 0, max = Infinity, integer = false } = {}) {
  const raw = clean(env, name);

  if (!raw) {
    return fallback;
  }

  const value = Number(raw);
  const valid = Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));

  if (!valid) {
    warn(`${name}: «${raw}» не подходит, используется ${fallback}`);
    return fallback;
  }

  return value;
}

// Accepts plain numbers and suffixes: 26214400, 25MB, 512KB, 1.5GB.
function readBytes(env, name, fallback, warn) {
  const raw = clean(env, name);

  if (!raw) {
    return fallback;
  }

  const match = raw.match(BYTES_PATTERN);
  const value = match ? Math.round(Number(match[1]) * BYTES_UNITS[(match[2] || "b").toLowerCase()]) : NaN;

  if (!Number.isFinite(value) || value <= 0) {
    warn(`${name}: «${raw}» не подходит (ожидается число байт или вид 25MB), используется ${fallback}`);
    return fallback;
  }

  return value;
}

function readBoolean(env, name, fallback, warn) {
  const raw = clean(env, name);

  if (!raw) {
    return fallback;
  }

  const value = parseBoolean(raw);

  if (value === null) {
    warn(`${name}: «${raw}» не распознано как true/false, используется ${fallback}`);
    return fallback;
  }

  return value;
}

function readList(env, name) {
  return clean(env, name)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

const MODEL_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/;

function readModelList(env, name, warn) {
  const models = [];

  for (const value of readList(env, name)) {
    if (!MODEL_SLUG.test(value)) {
      warn(`${name}: «${value}» не похоже на модель OpenRouter (вид автор/модель), пропущено`);
    } else if (!models.includes(value)) {
      models.push(value);
    }
  }

  if (models.length > 3) {
    warn(`${name}: больше трёх резервных моделей, используются первые три`);
  }

  return models.slice(0, 3);
}

function readIdList(env, name, warn) {
  return readList(env, name).filter((value) => {
    if (CHAT_ID_PATTERN.test(value)) {
      return true;
    }

    warn(`${name}: «${value}» не числовой ID и пропущен`);
    return false;
  });
}

function readChatId(env, names, warn) {
  for (const name of names) {
    const value = clean(env, name);

    if (!value) {
      continue;
    }

    if (CHAT_ID_PATTERN.test(value)) {
      return value;
    }

    warn(`${name}: «${value}» не числовой ID, пропущен`);
  }

  return undefined;
}

function readEnum(env, name, allowed, fallback, warn) {
  const value = clean(env, name).toLowerCase();

  if (!value) {
    return fallback;
  }

  if (!allowed.includes(value)) {
    warn(`${name}: «${value}» не из списка (${allowed.join(", ")}), используется ${fallback}`);
    return fallback;
  }

  return value;
}

function readUrl(env, name, fallback, warn) {
  const raw = clean(env, name);

  if (!raw) {
    return fallback;
  }

  try {
    const url = new URL(raw);

    if (!/^https?:$/.test(url.protocol)) {
      throw new Error("unsupported protocol");
    }

    return raw.replace(/\/+$/, "");
  } catch {
    warn(`${name}: «${raw}» не URL (нужен http:// или https://), используется ${fallback || "пусто"}`);
    return fallback;
  }
}

// An IANA zone name (Europe/Kyiv). Empty means UTC, exactly as before the setting existed.
function readTimeZone(env, name, warn) {
  const raw = clean(env, name);

  if (!raw) {
    return "";
  }

  if (isValidTimeZone(raw)) {
    return raw;
  }

  warn(`${name}: «${raw}» не часовой пояс IANA (например, Europe/Kyiv), время показывается в UTC`);
  return "";
}

function buildConfig(env = process.env, warn = logger.warn) {
  const memoryFile = clean(env, "MEMORY_FILE")
    ? path.resolve(clean(env, "MEMORY_FILE"))
    : path.join(__dirname, "..", "memory.json");
  const owner = {
    botToBot: readChatId(env, ["BOT_TO_BOT_OWNER_CHAT_ID"], warn),
    accountAssistant: readChatId(env, ["ACCOUNT_ASSISTANT_OWNER_CHAT_ID"], warn),
    generic: readChatId(env, ["BOT_OWNER_CHAT_ID"], warn),
    legacy: readChatId(env, ["OWNER_CHAT_ID"], warn)
  };
  const defaultAudioModel = "google/gemini-2.5-flash";
  let audioModel = readString(env, "OPENROUTER_AUDIO_MODEL", defaultAudioModel, warn);
  if (audioModel === "thedrummer/cydonia-24b-v4.1") {
    warn(`OPENROUTER_AUDIO_MODEL: прежняя модель поддерживает только текст; используется ${defaultAudioModel}.`);
    audioModel = defaultAudioModel;
  }

  const productName = readString(env, "PRODUCT_NAME", "Генератор идей", warn);

  return {
    MODEL: readString(env, "OPENROUTER_MODEL", "openai/gpt-4o-mini", warn),
    STT_MODEL: readString(env, "OPENROUTER_STT_MODEL", "openai/whisper-large-v3-turbo", warn),
    AUDIO_FALLBACK_MODEL: audioModel,
    VISION_MODEL: readString(env, "OPENROUTER_VISION_MODEL", "openai/gpt-4o-mini", warn),
    OPENROUTER_BASE_URL: readUrl(env, "OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1", warn),
    OPENROUTER_MAX_TOKENS: readNumber(env, "OPENROUTER_MAX_TOKENS", 1500, warn, { min: 16, integer: true }),
    // Chat models OpenRouter falls back to when the main one is down or refuses (its `models` routing). Only
    // "автор/модель" slugs are kept; at most three.
    OPENROUTER_FALLBACK_MODELS: readModelList(env, "OPENROUTER_FALLBACK_MODELS", warn),
    // Retries of a failed chat request (network, 429, 5xx), with exponential backoff: 800 ms, 1.6 s, 3.2 s…
    OPENROUTER_RETRIES: readNumber(env, "OPENROUTER_RETRIES", 1, warn, { min: 0, max: 4, integer: true }),
    // Tokens the bot may spend on chat requests per UTC day; 0 = no limit. Counted in process memory (src/services/usage.js).
    AI_DAILY_TOKEN_BUDGET: readNumber(env, "AI_DAILY_TOKEN_BUDGET", 0, warn, { min: 0, integer: true }),
    // Requests per minute from one address to the website's /api/* (0 = no limit).
    SITE_RATE_LIMIT_PER_MIN: readNumber(env, "SITE_RATE_LIMIT_PER_MIN", 60, warn, { min: 0, max: 100000, integer: true }),
    APP_URL: readString(env, "APP_URL", "http://localhost", warn),
    TELEGRAM_API_BASE_URL: readUrl(env, "TELEGRAM_API_BASE_URL", "https://api.telegram.org", warn),

    BOT_TOKEN: clean(env, "BOT_TOKEN"),
    BOT_PASSWORD_HASH: clean(env, "BOT_PASSWORD_HASH"),
    BOT_AUTH_SESSION_MS: readNumber(env, "BOT_AUTH_SESSION_MS", 8 * 60 * 60 * 1000, warn, { min: 100, max: 7 * 86400000, integer: true }),
    BOT_AUTH_MAX_FAILURES: readNumber(env, "BOT_AUTH_MAX_FAILURES", 5, warn, { min: 1, max: 10, integer: true }),
    BOT_AUTH_LOCK_MS: readNumber(env, "BOT_AUTH_LOCK_MS", 15 * 60000, warn, { min: 1000, max: 86400000, integer: true }),
    DATABASE_URL: clean(env, "DATABASE_URL"),
    OPENROUTER_API_KEY: clean(env, "OPENROUTER_API_KEY"),
    PORT: readNumber(env, "PORT", 12722, warn, { min: 0, max: 65535, integer: true }),
    HOST: readEnum(env, "HOST", ["127.0.0.1", "0.0.0.0", "::1", "::"], "127.0.0.1", warn),
    PRODUCT_NAME: productName,
    PUBLIC_BOT_URL: readUrl(env, "PUBLIC_BOT_URL", "", warn),
    BOT_TIMEZONE: readTimeZone(env, "BOT_TIMEZONE", warn),
    HEALTH_TOKEN: clean(env, "HEALTH_TOKEN"),
    STT_LANGUAGE: readString(env, "OPENROUTER_STT_LANGUAGE", undefined, warn),
    STT_TOTAL_TIMEOUT_MS: readNumber(env, "STT_TOTAL_TIMEOUT_MS", 60000, warn, { min: 1000, max: 300000, integer: true }),
    MAX_AUDIO_BYTES: readBytes(env, "MAX_AUDIO_BYTES", 25 * 1024 * 1024, warn),
    MAX_IMAGE_BYTES: readBytes(env, "MAX_IMAGE_BYTES", 10 * 1024 * 1024, warn),
    MEMORY_FILE: memoryFile,

    MAX_HISTORY_MESSAGES: readNumber(env, "MAX_HISTORY_MESSAGES", 60, warn, { min: 1, integer: true }),
    MAX_STORED_MESSAGES: readNumber(env, "MAX_STORED_MESSAGES", 300, warn, { min: 1, integer: true }),
    MAX_MEMORY_SUMMARY_CHARS: readNumber(env, "MAX_MEMORY_SUMMARY_CHARS", 6000, warn, { min: 100, integer: true }),
    MAX_MESSAGE_CONTENT_CHARS: readNumber(env, "MAX_MESSAGE_CONTENT_CHARS", 4000, warn, { min: 100, integer: true }),
    MAX_PERSONAL_NOTES: 12,
    MEMORY_SAVE_DEBOUNCE_MS: readNumber(env, "MEMORY_SAVE_DEBOUNCE_MS", 1000, warn, { min: 0, integer: true }),
    MEMORY_BACKUP_INTERVAL_MS: readNumber(env, "MEMORY_BACKUP_INTERVAL_MS", 5 * 60 * 1000, warn, { min: 0, integer: true }),
    PROCESSED_MESSAGE_TTL_MS: 10 * 60 * 1000,
    DUPLICATE_REPLY_TTL_MS: 15 * 1000,
    MAX_REPLY_PARTS: readNumber(env, "MAX_REPLY_PARTS", 6, warn, { min: 1, integer: true }),

    AI_LAB_ENABLED: readBoolean(env, "AI_LAB_ENABLED", true, warn),
    AI_LAB_FILE: path.resolve(clean(env, "AI_LAB_FILE") || `${env.MEMORY_FILE || path.join(__dirname, "..", "memory.json")}.lab.json`),
    AI_LAB_MODEL: readString(env, "AI_LAB_MODEL", "", warn),
    AI_LAB_MAX_TOKENS: readNumber(env, "AI_LAB_MAX_TOKENS", 4000, warn, { min: 64, max: 16000, integer: true }),
    AI_LAB_TIMEOUT_MS: readNumber(env, "AI_LAB_TIMEOUT_MS", 60000, warn, { min: 100, max: 120000, integer: true }),
    AI_LAB_DAILY_REQUESTS: readNumber(env, "AI_LAB_DAILY_REQUESTS", 30, warn, { min: 2, max: 200, integer: true }),
    AI_LAB_MAX_BYTES: readBytes(env, "AI_LAB_MAX_BYTES", 10 * 1024 * 1024, warn),

    COMPANION_DEFAULT_PERSONA: readEnum(env, "COMPANION_DEFAULT_PERSONA", COMPANION_PERSONAS, "ideas", warn),
    COMPANION_NAME: readString(env, "COMPANION_NAME", productName, warn),
    COMPANION_TOOLS_ENABLED: readBoolean(env, "COMPANION_TOOLS_ENABLED", true, warn),
    COMPANION_MAX_TOOL_ROUNDS: readNumber(env, "COMPANION_MAX_TOOL_ROUNDS", 4, warn, { min: 1, max: 8, integer: true }),
    COMPANION_FILE: path.resolve(clean(env, "COMPANION_FILE") || `${memoryFile}.rpg.json`),
    COMPANION_MAX_BYTES: readBytes(env, "COMPANION_MAX_BYTES", 5 * 1024 * 1024, warn),
    COMPANION_REMINDER_TICK_MS: readNumber(env, "COMPANION_REMINDER_TICK_MS", 10000, warn, { min: 100, max: 60000, integer: true }),

    OWNER_CHAT_IDS: [...new Set(Object.values(owner).filter(Boolean))],
    BOT_ALLOWED_USER_IDS: readIdList(env, "BOT_ALLOWED_USER_IDS", warn),
    BOT_ACCESS_RESTRICTED: Boolean(clean(env, "BOT_ALLOWED_USER_IDS")),
    RATE_LIMIT_MESSAGES: readNumber(env, "RATE_LIMIT_MESSAGES", 20, warn, { min: 1, integer: true }),
    RATE_LIMIT_WINDOW_MS: readNumber(env, "RATE_LIMIT_WINDOW_MS", 60 * 1000, warn, { min: 1000, integer: true }),

    BOT_TO_BOT_ENABLED: readBoolean(env, "BOT_TO_BOT_ENABLED", false, warn),
    BOT_TO_BOT_OWNER_CHAT_ID: owner.botToBot || owner.generic || owner.legacy || owner.accountAssistant,
    BOT_TO_BOT_CHAT_ID: readChatId(env, ["BOT_TO_BOT_CHAT_ID", "CHAT_ID"], warn),
    BOT_TO_BOT_TARGET_BOT_USERNAME:
      readString(env, "BOT_TO_BOT_TARGET_BOT_USERNAME", "", warn) ||
      readString(env, "BOT_TO_BOT_TARGET_USERNAME", "", warn),
    BOT_TO_BOT_ALLOW_BOTS: readList(env, "BOT_TO_BOT_ALLOW_BOTS"),
    BOT_TO_BOT_MAX_TURNS: readNumber(env, "BOT_TO_BOT_MAX_TURNS", 6, warn, { min: 1, integer: true }),
    BOT_TO_BOT_WINDOW_MS: readNumber(env, "BOT_TO_BOT_WINDOW_MS", 2 * 60 * 1000, warn, { min: 1, integer: true }),
    BOT_TO_BOT_MIN_INTERVAL_MS: readNumber(env, "BOT_TO_BOT_MIN_INTERVAL_MS", 2000, warn, { min: 0, integer: true }),

    // Parse once and inject below: the logger never independently reads environment settings.
    LOG_LEVEL: readEnum(env, "LOG_LEVEL", logger.LEVEL_NAMES, "info", warn),
    LOG_MESSAGES: readBoolean(env, "LOG_MESSAGES", false, warn),

    ACCOUNT_ASSISTANT_ENABLED: readBoolean(env, "ACCOUNT_ASSISTANT_ENABLED", false, warn),
    ACCOUNT_ASSISTANT_STATE_FILE: path.resolve(clean(env, "ACCOUNT_ASSISTANT_STATE_FILE") || `${memoryFile}.account.json`),
    ACCOUNT_ASSISTANT_MODE: readEnum(env, "ACCOUNT_ASSISTANT_MODE", ACCOUNT_ASSISTANT_MODES, "approval", warn),
    ACCOUNT_ASSISTANT_AUTO_ALLOW_ANY: readBoolean(env, "ACCOUNT_ASSISTANT_AUTO_ALLOW_ANY", false, warn),
    ACCOUNT_ASSISTANT_OWNER_CHAT_ID: owner.accountAssistant || owner.generic || owner.legacy,
    ACCOUNT_ASSISTANT_PRIVATE_ONLY: readBoolean(env, "ACCOUNT_ASSISTANT_PRIVATE_ONLY", true, warn),
    ACCOUNT_ASSISTANT_ALLOW_CHATS: readList(env, "ACCOUNT_ASSISTANT_ALLOW_CHATS"),
    ACCOUNT_ASSISTANT_BLOCK_CHATS: readList(env, "ACCOUNT_ASSISTANT_BLOCK_CHATS"),
    ACCOUNT_ASSISTANT_REPLY_DELAY_MS: readNumber(env, "ACCOUNT_ASSISTANT_REPLY_DELAY_MS", 1200, warn, { min: 0, integer: true }),
    ACCOUNT_ASSISTANT_MIN_INTERVAL_MS: readNumber(env, "ACCOUNT_ASSISTANT_MIN_INTERVAL_MS", 30000, warn, { min: 0, integer: true }),
    ACCOUNT_ASSISTANT_DRAFT_TTL_MS: readNumber(env, "ACCOUNT_ASSISTANT_DRAFT_TTL_MS", 30 * 60 * 1000, warn, { min: 1000, integer: true }),
    ACCOUNT_ASSISTANT_MAX_TEXT_CHARS: readNumber(env, "ACCOUNT_ASSISTANT_MAX_TEXT_CHARS", 1200, warn, { min: 50, integer: true }),
    ACCOUNT_ASSISTANT_PROMPT: clean(env, "ACCOUNT_ASSISTANT_PROMPT"),

    TELEGRAM_API_ID: readNumber(env, "TELEGRAM_API_ID", 0, warn, { min: 1, integer: true }),
    TELEGRAM_API_HASH: clean(env, "TELEGRAM_API_HASH"),
    TELEGRAM_STRING_SESSION: clean(env, "TELEGRAM_STRING_SESSION"),
    USERBOT_ALLOWED_USER_IDS: readIdList(env, "USERBOT_ALLOWED_USER_IDS", warn)
  };
}

const CONFIG = buildConfig();
logger.configure(CONFIG);

function validateConfig(config = CONFIG) {
  const problems = [];
  if (config.ACCOUNT_ASSISTANT_STATE_FILE && config.MEMORY_FILE) {
    const canonical = (file) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
    if ([config.MEMORY_FILE, `${config.MEMORY_FILE}.bak`].some((file) => canonical(file) === canonical(config.ACCOUNT_ASSISTANT_STATE_FILE))) {
      problems.push("ACCOUNT_ASSISTANT_STATE_FILE должен отличаться от MEMORY_FILE и его резервной копии");
    }
  }

  if (!config.BOT_TOKEN) {
    problems.push("BOT_TOKEN не задан (токен выдаёт @BotFather)");
  } else if (isPlaceholder(config.BOT_TOKEN)) {
    problems.push(`BOT_TOKEN содержит заглушку «${config.BOT_TOKEN}», а не токен`);
  } else if (!BOT_TOKEN_PATTERN.test(config.BOT_TOKEN)) {
    problems.push("BOT_TOKEN имеет неверный формат (ожидается вид 123456789:AAH...)");
  }

  if (!config.OPENROUTER_API_KEY) {
    problems.push("OPENROUTER_API_KEY не задан (ключ создаётся на openrouter.ai/keys)");
  } else if (isPlaceholder(config.OPENROUTER_API_KEY)) {
    problems.push(`OPENROUTER_API_KEY содержит заглушку «${config.OPENROUTER_API_KEY}», а не ключ`);
  } else if (/\s/.test(config.OPENROUTER_API_KEY)) {
    problems.push("OPENROUTER_API_KEY содержит пробелы или переводы строк");
  }

  if (problems.length) {
    throw new Error(`Некорректная конфигурация (.env):\n- ${problems.join("\n- ")}`);
  }
}

module.exports = {
  ...CONFIG,
  validateConfig,
  buildConfig,
  isPlaceholder,
  parseBoolean
};
