const { describeError } = require("./errors");
const { redact } = require("./redact");

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99
};

let output = {
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line)
};
let settings = { LOG_LEVEL: "info", LOG_MESSAGES: false };

function configure(config) {
  const level = config?.LOG_LEVEL;
  settings = {
    LOG_LEVEL: Object.hasOwn(LEVELS, level) ? level : "info",
    LOG_MESSAGES: config?.LOG_MESSAGES === true
  };
}

function currentLevel() {
  return LEVELS[settings.LOG_LEVEL];
}

function messageLoggingEnabled() {
  return settings.LOG_MESSAGES;
}

function formatArg(arg) {
  if (arg instanceof Error) {
    return describeError(arg);
  }

  if (typeof arg === "string") {
    return arg;
  }

  if (arg !== null && typeof arg === "object") {
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }

  return String(arg);
}

function write(level, channel, args) {
  if (LEVELS[level] < currentLevel()) {
    return;
  }

  const text = redact(args.map(formatArg).join(" "));
  output[channel](`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${text}`);
}

function debug(...args) {
  write("debug", "info", args);
}

function info(...args) {
  write("info", "info", args);
}

function warn(...args) {
  write("warn", "warn", args);
}

function error(...args) {
  write("error", "error", args);
}

// Optional message events include metadata only.
function message(direction, details) {
  if (!messageLoggingEnabled()) {
    return;
  }

  info(`[${direction}]`, details);
}

function setOutput(replacement) {
  output = { ...output, ...replacement };
}

module.exports = {
  LEVEL_NAMES: Object.keys(LEVELS),
  configure,
  debug,
  info,
  warn,
  error,
  message,
  setOutput
};
