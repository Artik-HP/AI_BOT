const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const { once } = require("events");
const { loadFresh } = require("../helpers/freshModules");

async function owner(kind, file) {
  const modulePath = require.resolve(`../../src/services/${kind === "journal" ? "accountState" : "memory"}`);
  const script = `
    const kind=process.argv[1],file=process.argv[3];
    process.env.MEMORY_FILE=file;process.env.LOG_LEVEL='silent';process.env.MEMORY_SAVE_DEBOUNCE_MS='60000';
    const mod=require(process.argv[2]);
    const store=kind==='journal'?mod.createAccountState(file):mod;
    if(kind==='journal')store.update(s=>{s.incoming.first={incomingText:'synthetic first owner'};});
    else {store.remember('first',{role:'user',content:'synthetic first owner'});store.flushMemory();}
    process.send('ready');process.on('message',()=>{store.close?.();store.closeMemory?.();process.exit(0);});
  `;
  const child = spawn(process.execPath, ["-e", script, kind, modulePath, file], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let output = "";
  child.stderr.on("data", (data) => { output += data; });
  await Promise.race([once(child, "message"), once(child, "exit").then(() => { throw new Error(`owner failed: ${output}`); })]);
  return child;
}

for (const kind of ["journal", "memory"]) {
  test(`storage ownership: a second ${kind} writer is refused and crash restart retains committed data`, async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aibot-owner-test-")), "state.json");
    const child = await owner(kind, file);
    const open = () => kind === "journal"
      ? require("../../src/services/accountState").createAccountState(file)
      : loadFresh("services/memory", { MEMORY_FILE: file, LOG_LEVEL: "silent", MEMORY_SAVE_DEBOUNCE_MS: "60000" });
    let second;
    try {
      assert.throws(() => { second = open(); }, (error) => error.code === "STORAGE_IN_USE");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      second = open();
      if (kind === "journal") {
        assert.equal(second.snapshot().incoming.first.incomingText, "synthetic first owner");
        second.update((state) => { state.incoming.second = { incomingText: "synthetic second owner" }; });
      } else {
        assert.equal(second.getUserMemory("first").messages[0].content, "synthetic first owner");
        second.remember("second", { role: "user", content: "synthetic second owner" });
        assert.equal(second.flushMemory(), true);
      }
    } finally {
      second?.close?.();
      second?.closeMemory?.();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
      }
    }
  });
}

test("storage ownership: simultaneous process admission never grants two live journal writers", async () => {
  const modulePath = require.resolve("../../src/services/accountState");
  const script = `
    const {createAccountState}=require(process.argv[1]);let store;
    process.on('message',message=>{
      if(message==='go'){try{store=createAccountState(process.argv[2]);store.update(s=>{s.incoming.owned={pid:process.pid};});process.send({admitted:true});}
        catch(error){process.send({admitted:false,code:error.code});}}
      else {store?.close();process.exit(0);}
    });process.send('ready');
  `;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aibot-admission-race-")), "state.json");
    const children = [];
    try {
      for (let i = 0; i < 2; i += 1) {
        const child = spawn(process.execPath, ["-e", script, modulePath, file], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
        children.push(child);
        await once(child, "message");
      }
      const responses = children.map((child) => once(child, "message"));
      children.forEach((child) => child.send("go"));
      const results = (await Promise.all(responses)).map(([result]) => result);
      assert.ok(results.filter((result) => result.admitted).length <= 1, "two live writers were admitted");
      assert.ok(results.every((result) => result.admitted || result.code === "STORAGE_IN_USE"));
    } finally {
      await Promise.all(children.map(async (child) => {
        const exited = once(child, "exit"); child.send("close"); await exited;
      }));
    }
  }
});
