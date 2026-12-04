const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createAccountState } = require("../../src/services/accountState");

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aibot-state-test-")), "state.json");
}

test("account journal: commit, restart, interrupted input and draft are durable", () => {
  const file = tempFile();
  const store = createAccountState(file);
  store.update((state) => { state.incoming.accepted = { incomingText: "synthetic accepted input" }; });
  assert.equal(store.snapshot().incoming.accepted.incomingText, "synthetic accepted input");
  store.update((state) => { state.drafts.d1 = { id: "d1" }; delete state.incoming.accepted; });
  store.close();
  const reopened = createAccountState(file);
  assert.deepEqual(reopened.snapshot(), { version: 1, incoming: {}, drafts: { d1: { id: "d1" } }, processed: {} });
  reopened.close();
});

test("account journal: failed atomic rename preserves last committed state", () => {
  const file = tempFile();
  const store = createAccountState(file);
  store.update((state) => { state.drafts.old = { id: "old" }; });
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { throw Object.assign(new Error("synthetic disk failure"), { code: "EIO" }); };
    assert.throws(() => store.update((state) => { state.drafts.new = { id: "new" }; }), /synthetic disk failure/);
  } finally { fs.renameSync = rename; }
  assert.equal(store.snapshot().drafts.new, undefined);
  store.close();
  const reopened = createAccountState(file);
  assert.deepEqual(reopened.snapshot().drafts, { old: { id: "old" } });
  reopened.close();
  assert.equal(fs.existsSync(`${file}.${process.pid}.tmp`), false);
});

test("account journal: corrupt state is preserved and never silently reset", () => {
  const file = tempFile();
  fs.writeFileSync(file, "{broken");
  assert.throws(() => createAccountState(file), SyntaxError);
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
});

test("storage privacy: malformed journal diagnostics never include private file contents", () => {
  const file = tempFile();
  const privateText = "PRIVJRN";
  fs.writeFileSync(file, privateText);
  assert.throws(() => createAccountState(file), (error) => {
    assert.ok(!String(error).includes(privateText));
    assert.equal(error.code, "ACCOUNT_STATE_INVALID");
    return true;
  });
});

test("account journal: real GramJS peer descriptors retain exact IDs and access hashes", () => {
  const { serializePeer, restorePeer } = require("../../src/services/accountState");
  const { Api } = require("telegram");
  const user = new Api.InputPeerUser({ userId: 123456789n, accessHash: -9223372036854775000n });
  const peers = [user, new Api.InputPeerChannel({ channelId: 1234567n, accessHash: 9007199254740999n }),
    new Api.InputPeerChat({ chatId: 12345n }), new Api.InputPeerSelf(),
    new Api.InputPeerUserFromMessage({ peer: user, msgId: 123, userId: 456n })];
  for (const peer of peers) {
    const restored = restorePeer(JSON.parse(JSON.stringify(serializePeer(peer))));
    assert.deepEqual(restored.getBytes(), peer.getBytes());
  }
  assert.throws(() => restorePeer({ type: "unexpected-constructor" }), /Invalid saved/);
});

test("account journal: committed input survives an abrupt child-process kill", () => {
  const { spawnSync } = require("child_process");
  const file = tempFile();
  const script = 'const {createAccountState}=require(process.argv[1]);createAccountState(process.argv[2]).update(s=>{s.incoming.accepted={incomingText:"synthetic crash input"};});process.kill(process.pid,"SIGKILL");';
  const child = spawnSync(process.execPath, ["-e", script, require.resolve("../../src/services/accountState"), file], { encoding: "utf8", timeout: 5000 });
  assert.ok(child.signal || child.status !== 0);
  assert.equal(createAccountState(file).snapshot().incoming.accepted.incomingText, "synthetic crash input");
});

for (const operation of ["writeFileSync", "fsyncSync"]) {
  test(`storage safety: journal ${operation} failure retains the last committed state`, () => {
    const file = tempFile();
    const store = createAccountState(file);
    store.update((state) => { state.incoming.first = { incomingText: "synthetic first input" }; });
    const original = fs[operation];
    try {
      fs[operation] = () => { throw Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" }); };
      assert.throws(() => store.update((state) => { state.incoming.second = { incomingText: "must not be acknowledged" }; }), /synthetic disk full/);
    } finally { fs[operation] = original; }
    assert.equal(store.snapshot().incoming.second, undefined);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).incoming.second, undefined);
    store.close();
  });
}

test("journal entry patches isolate caller objects and retain unchanged entries", () => {
  const store = createAccountState(tempFile());
  try {
    const entry = { nested: { text: "original" } };
    store.patch({ drafts: { first: entry } });
    entry.nested.text = "mutated outside";
    store.patch({ incoming: { second: { text: "accepted" } } });
    assert.equal(store.snapshot().drafts.first.nested.text, "original");
    const snap = store.snapshot(); snap.drafts.first.nested.text = "mutated snapshot";
    assert.equal(store.snapshot().drafts.first.nested.text, "original");
    store.patch({ drafts: { first: undefined } });
    assert.equal(store.snapshot().drafts.first, undefined);
    assert.equal(store.snapshot().incoming.second.text, "accepted");
  } finally { store.close(); }
});

for (const operation of ["writeFileSync", "fsyncSync", "renameSync"]) {
  test(`journal patch: ${operation} failure preserves the committed state`, () => {
    const file = tempFile(), store = createAccountState(file);
    store.patch({ drafts: { first: { text: "committed" } } });
    const original = fs[operation];
    try {
      fs[operation] = () => { throw new Error("synthetic patch failure"); };
      assert.throws(() => store.patch({ drafts: { first: undefined, second: { text: "uncommitted" } } }), /synthetic patch failure/);
    } finally { fs[operation] = original; }
    assert.deepEqual(store.snapshot().drafts, { first: { text: "committed" } });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).drafts, { first: { text: "committed" } });
    store.close();
  });
}
