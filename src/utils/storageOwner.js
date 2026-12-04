const fs = require("fs");
const path = require("path");
const os = require("os");
const { randomUUID } = require("crypto");

function storageError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Local-filesystem, cooperative single-writer ownership. Each contender publishes
// its own complete claim before listing existing claims. An existing live owner
// prevents admission; dead claims are ignored, never unlinked as another owner's
// lock. This avoids a stale-lock unlink racing with a newly admitted process.
function acquireStorageOwner(file) {
  const absolute = path.resolve(file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const parent = fs.realpathSync(path.dirname(absolute));
  const directory = path.join(parent, `${path.basename(absolute)}.writer-lock`);
  fs.mkdirSync(directory, { recursive: true });
  const token = randomUUID();
  const claim = path.join(directory, `owner-${process.pid}-${token}.json`);
  const temp = `${claim}.tmp`;
  const record = { version: 1, pid: process.pid, host: os.hostname(), token };
  let closed = false;

  function readClaim(name) {
    const raw = fs.readFileSync(name, "utf8");
    let saved;
    try { saved = JSON.parse(raw); }
    catch { throw storageError("STORAGE_OWNER_INVALID", "Storage ownership metadata is invalid; preserve it and inspect the owning process."); }
    if (saved?.version !== 1 || !Number.isSafeInteger(saved.pid) || saved.pid < 1 ||
        typeof saved.host !== "string" || typeof saved.token !== "string") {
      throw storageError("STORAGE_OWNER_INVALID", "Storage ownership metadata is invalid; preserve it and inspect the owning process.");
    }
    return saved;
  }

  function release() {
    if (closed) { return; }
    closed = true;
    process.removeListener("exit", release);
    try {
      if (readClaim(claim).token === token) { fs.unlinkSync(claim); }
    } catch { /* Keep unverifiable claims; a future process will fail closed. */ }
  }

  try {
    fs.writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, claim);
    for (const name of fs.readdirSync(directory)) {
      if (!name.startsWith("owner-") || !name.endsWith(".json") || path.join(directory, name) === claim) { continue; }
      let other;
      try { other = readClaim(path.join(directory, name)); }
      catch (error) { if (error.code === "ENOENT") { continue; } throw error; }
      if (other.host !== record.host) {
        throw storageError("STORAGE_IN_USE", "Storage has a claim from another host; shared-filesystem writers are not supported.");
      }
      let alive = true;
      try { process.kill(other.pid, 0); }
      catch (error) { if (error.code === "ESRCH") { alive = false; } }
      if (alive) {
        throw storageError("STORAGE_IN_USE", `Storage is owned by process ${other.pid}; stop the other writer before starting this one.`);
      }
    }
  } catch (error) {
    release();
    throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }

  process.once("exit", release);
  return {
    assertOwned() {
      if (closed) { throw storageError("STORAGE_CLOSED", "Storage has been closed; writes are disabled."); }
      let current;
      try { current = readClaim(claim); }
      catch { throw storageError("STORAGE_OWNER_LOST", "Storage ownership was lost; writes are disabled."); }
      if (current.token !== token || current.pid !== record.pid || current.host !== record.host) {
        throw storageError("STORAGE_OWNER_LOST", "Storage ownership changed; writes are disabled.");
      }
    },
    release
  };
}

module.exports = { acquireStorageOwner };
