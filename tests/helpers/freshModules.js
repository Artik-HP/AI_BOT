const fs = require("fs");
const os = require("os");
const path = require("path");
const { after } = require("node:test");

const SRC = path.join(__dirname, "..", "..", "src");
const MEMORY_MODULE = path.join(SRC, "services", "memory.js");
let storage;

function closeLoadedMemory() {
  const memory = require.cache[MEMORY_MODULE]?.exports;

  if (memory) {
    memory.flushMemory?.();
    memory.closeMemory?.();
    process.removeListener("beforeExit", memory.flushMemory);
  }
}

function testMemoryFile() {
  if (!storage) {
    const temp = fs.realpathSync(os.tmpdir());
    storage = fs.mkdtempSync(path.join(temp, "aibot-fresh-modules-"));
    after(() => {
      closeLoadedMemory();
      fs.rmSync(storage, { recursive: true, force: true });
    });
  }

  return path.join(storage, "memory.json");
}

// Config is read once when a module is first required, so tests that need different environment
// variables load the modules from scratch with the variables set (and restore them afterwards).
function loadFresh(relativePath, env = {}) {
  const saved = {};
  const overrides = { ...env, MEMORY_FILE: env.MEMORY_FILE || testMemoryFile() };

  for (const [name, value] of Object.entries(overrides)) {
    saved[name] = process.env[name];

    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  closeLoadedMemory();

  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(SRC + path.sep)) {
      delete require.cache[key];
    }
  }

  try {
    return require(path.join(SRC, relativePath));
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

async function waitFor(predicate, timeoutMs = 3000, label = "condition") {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    if (await predicate()) {
      return true;
    }

    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  throw new Error(`timeout waiting for ${label}`);
}

module.exports = {
  loadFresh,
  waitFor
};
