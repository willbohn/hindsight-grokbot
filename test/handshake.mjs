#!/usr/bin/env node
// Stdio MCP handshake against the plugin server. Does not call a live Hindsight instance.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const child = spawn(process.execPath, [path.join(ROOT, "server/index.mjs")], {
  env: { ...process.env, HINDSIGHT_API_URL: "http://127.0.0.1:9", HINDSIGHT_BANK_ID: "ci-handshake" },
  stdio: ["pipe", "pipe", "pipe"],
});

const messages = [];
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) messages.push(JSON.parse(line));
  }
});

function waitFor(id, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = messages.find((m) => m.id === id);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > timeoutMs) return reject(new Error("timeout waiting for id " + id));
      setTimeout(tick, 15);
    };
    tick();
  });
}

child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "ci", version: "1" }, capabilities: {} } }) + "\n");
const init = await waitFor(1);
assert.equal(init.result.serverInfo.name, "hindsight-memory");
assert.equal(init.result.serverInfo.version, "0.3.3");
assert.equal(init.result.protocolVersion, "2025-06-18");

child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
const list = await waitFor(2);
assert.equal(list.result.tools.length, 22);
for (const tool of list.result.tools) {
  assert.ok(tool.annotations, tool.name + " missing annotations");
}

child.stdin.end();
await new Promise((resolve) => child.once("exit", resolve));
console.log("PASS handshake: hindsight-memory 0.3.3, 22 annotated tools");
