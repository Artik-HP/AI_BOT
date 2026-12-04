const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { acquireStorageOwner } = require("../../src/utils/storageOwner");

function tempFile() { return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aibot-owner-unit-")), "state.json"); }

test("storage ownership: same-process duplicate owner is refused, close releases only its claim", () => {
  const file = tempFile();
  const first = acquireStorageOwner(file);
  assert.throws(() => acquireStorageOwner(file), (error) => error.code === "STORAGE_IN_USE");
  first.release();
  const next = acquireStorageOwner(file);
  next.assertOwned(); next.release();
  assert.throws(() => next.assertOwned(), (error) => error.code === "STORAGE_CLOSED");
});

test("storage ownership: unverifiable metadata is preserved and blocks admission", () => {
  const file = tempFile();
  const dir = `${file}.writer-lock`;
  fs.mkdirSync(dir);
  const claim = path.join(dir, "owner-synthetic.json");
  fs.writeFileSync(claim, "{synthetic incomplete claim");
  assert.throws(() => acquireStorageOwner(file), (error) => error.code === "STORAGE_OWNER_INVALID");
  assert.equal(fs.readFileSync(claim, "utf8"), "{synthetic incomplete claim");
});

test("storage ownership: losing a verified claim disables further writes", () => {
  const file = tempFile();
  const owner = acquireStorageOwner(file);
  const dir = `${file}.writer-lock`;
  fs.unlinkSync(path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith(".json"))));
  assert.throws(() => owner.assertOwned(), (error) => error.code === "STORAGE_OWNER_LOST");
  owner.release();
});

test("storage ownership: an inconclusive process probe never means a dead owner", () => {
  const file = tempFile();
  const first = acquireStorageOwner(file);
  const probe = process.kill;
  try {
    process.kill = () => { throw Object.assign(new Error("synthetic probe denied"), { code: "EPERM" }); };
    assert.throws(() => acquireStorageOwner(file), (error) => error.code === "STORAGE_IN_USE");
  } finally { process.kill = probe; first.release(); }
});
