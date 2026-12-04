const fs = require("fs");
const path = require("path");
const { acquireStorageOwner } = require("../utils/storageOwner");
const PEER_FIELDS = {
  InputPeerUser: ["userId", "accessHash"], InputPeerChat: ["chatId"],
  InputPeerChannel: ["channelId", "accessHash"], InputPeerSelf: [],
  InputPeerUserFromMessage: ["userId"], InputPeerChannelFromMessage: ["channelId"]
};

function serializePeer(peer, depth = 0) {
  const type = peer?.className;
  if (depth > 4 || !Object.hasOwn(PEER_FIELDS, type)) { return null; }
  const saved = { type };
  for (const field of PEER_FIELDS[type]) { saved[field] = String(peer[field]); }
  if (type.endsWith("FromMessage")) {
    saved.peer = serializePeer(peer.peer, depth + 1);
    saved.msgId = peer.msgId;
  }
  return saved;
}

function restorePeer(saved, depth = 0) {
  if (!saved) { return null; }
  if (depth > 4 || !Object.hasOwn(PEER_FIELDS, saved.type)) { throw new Error("Invalid saved Telegram peer type"); }
  const args = {};
  for (const field of PEER_FIELDS[saved.type]) {
    if (!/^-?\d{1,20}$/.test(saved[field])) { throw new Error("Invalid saved Telegram peer identifier"); }
    args[field] = BigInt(saved[field]);
  }
  if (saved.type.endsWith("FromMessage")) {
    if (!Number.isSafeInteger(saved.msgId) || saved.msgId <= 0) { throw new Error("Invalid saved Telegram message identifier"); }
    args.peer = restorePeer(saved.peer, depth + 1);
    args.msgId = saved.msgId;
  }
  const { Api } = require("telegram");
  return new Api[saved.type](args);
}

// One process owns this journal, just as one process owns a Telegram polling token.
// Persist before acknowledging an input or exposing a draft; never replace unreadable state.
function createAccountState(file) {
  const owner = acquireStorageOwner(file);
  let state = { version: 1, incoming: {}, drafts: {}, processed: {} };
  try {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, "utf8");
      let loaded;
      try { loaded = JSON.parse(raw); }
      catch { throw Object.assign(new SyntaxError("Account state JSON is invalid; preserve the file and restore a verified copy"), { code: "ACCOUNT_STATE_INVALID" }); }
      if (loaded?.version !== 1 || !loaded.incoming || !loaded.drafts ||
          Array.isArray(loaded.incoming) || Array.isArray(loaded.drafts) ||
          typeof loaded.incoming !== "object" || typeof loaded.drafts !== "object" ||
          (loaded.processed !== undefined && (!loaded.processed || Array.isArray(loaded.processed) || typeof loaded.processed !== "object"))) {
        throw new Error("Account state is unreadable; preserve the file and restore a verified copy");
      }
      state = loaded;
      state.processed ||= {};
    }
  } catch (error) { owner.release(); throw error; }

  function update(change) {
    owner.assertOwned();
    const next = structuredClone(state);
    change(next);
    commit(next);
  }

  // Clone only replaced entries. Unchanged records remain private and are never
  // passed to callers; commit still writes/fsyncs/renames the complete v1 journal.
  function patch(changes) {
    owner.assertOwned();
    const next = { ...state };
    for (const [section, entries] of Object.entries(changes)) {
      if (!["incoming", "drafts", "processed"].includes(section)) { throw new Error("Invalid journal section"); }
      next[section] = { ...state[section] };
      for (const [key, value] of Object.entries(entries)) {
        if (value === undefined) { delete next[section][key]; }
        else { Object.defineProperty(next[section], key, { value: structuredClone(value), enumerable: true, writable: true, configurable: true }); }
      }
    }
    commit(next);
  }

  function commit(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temp, "w", 0o600);
      fs.writeFileSync(fd, JSON.stringify(next), "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      owner.assertOwned();
      fs.renameSync(temp, file);
      state = next;
    } finally {
      if (fd !== undefined) { fs.closeSync(fd); }
      fs.rmSync(temp, { force: true });
    }
  }

  function health() {
    try { owner.assertOwned(); return { ready: true, state: "owned" }; }
    catch { return { ready: false, state: "unavailable" }; }
  }
  return { snapshot: () => structuredClone(state), update, patch, close: owner.release, health };
}

module.exports = { createAccountState, serializePeer, restorePeer };
