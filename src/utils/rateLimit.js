// A fixed-window request counter per key (an IP address): at most `limit` requests per `windowMs`. Memory is bounded:
// expired windows are dropped as new keys arrive, and at `maxKeys` the oldest windows go first. limit 0 = no limit.

function createRateLimiter({ limit = 60, windowMs = 60 * 1000, maxKeys = 10000, now = Date.now } = {}) {
  const windows = new Map();

  function prune(at) {
    for (const [key, entry] of windows) {
      if (entry.resetAt <= at) {
        windows.delete(key);
      }
    }

    while (windows.size > maxKeys) {
      windows.delete(windows.keys().next().value);
    }
  }

  return {
    take(key) {
      if (!limit) {
        return { ok: true };
      }

      const at = now();
      let entry = windows.get(key);

      if (!entry || entry.resetAt <= at) {
        if (windows.size >= maxKeys) {
          prune(at);
        }

        entry = { count: 0, resetAt: at + windowMs };
        windows.delete(key);
        windows.set(key, entry);
      }

      entry.count += 1;

      return entry.count <= limit ? { ok: true } : { ok: false, retryAfterMs: entry.resetAt - at };
    },
    get size() {
      return windows.size;
    }
  };
}

module.exports = { createRateLimiter };
