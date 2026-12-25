#!/usr/bin/env node
// Skill and manifest integrity checks.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  assert.ok(m, "skill missing frontmatter");
  const out = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function listTools() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, "server/index.mjs")], {
      env: { ...process.env, HOME: fs.mkdtempSync("/tmp/hs-int-") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    child.stdout.on("data", (c) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        child.stdin.end();
        resolve(msg.result.tools);
      }
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  });
}

const tools = await listTools();
const names = new Set(tools.map((t) => t.name));
assert.equal(names.size, 22);

const skillDirs = fs.readdirSync(path.join(ROOT, "skills"));
const skillTexts = [];
for (const dir of skillDirs) {
  const rel = "skills/" + dir + "/SKILL.md";
  const text = read(rel);
  const fm = frontmatter(text);
  assert.ok(fm.name, rel + " missing name");
  assert.ok(fm.description, rel + " missing description");
  assert.match(fm.description, /^Use\b.*\bwhen\b/i, rel + " description should say when to use it");
  assert.equal(fm.name, dir);
  skillTexts.push(text);
  for (const mentioned of text.match(/hindsight_[a-z_]+/g) || []) {
    assert.ok(names.has(mentioned), rel + " names unknown tool " + mentioned);
  }
  assert.ok(!text.includes("vectorize-io/hindsight"), rel + " uses stale upstream URL");
}

const joined = skillTexts.join("\n");
for (const bank of ["grok-bot::<bot-name>", "grok-bot::shared", "cursor::<project-name>"]) {
  assert.ok(joined.includes(bank), "skills missing bank convention " + bank);
}
assert.ok(joined.includes("facts about the user"), "prompt-injection stance missing");
assert.ok(joined.includes("Correction: <topic>"));
assert.ok(joined.includes("out of credits"));

for (const text of skillTexts) {
  for (const line of text.split("\n")) {
    if (/hindsight_invalidate_memories|action="delete"|action='delete'/.test(line)) {
      assert.match(line, /Never|never|confirm/i, "destructive mention not gated: " + line);
    }
  }
}

for (const manifestPath of ["plugin.json", ".cursor-plugin/plugin.json"]) {
  const m = JSON.parse(read(manifestPath));
  assert.equal(m.name, "hindsight-memory");
  assert.match(m.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.equal(m.version, "0.3.0");
  assert.equal(m.license, "MIT");
  assert.equal(m.author.name, "Will Bohn");
  assert.ok(m.description);
}
assert.equal(JSON.parse(read("package.json")).version, "0.3.0");

const mcp = JSON.parse(read("mcp.json"));
const server = mcp.mcpServers["hindsight-memory"];
assert.equal(server.command, "node");
for (const arg of server.args) {
  assert.ok(!arg.includes(".."), "parent path in " + arg);
  assert.ok(arg.startsWith("$" + "{PLUGIN_ROOT}/"), "plugin arg should be relative to plugin root: " + arg);
}
assert.ok(fs.existsSync(path.join(ROOT, "server/index.mjs")));
const cursor = JSON.parse(read(".cursor-plugin/plugin.json"));
for (const key of ["skills", "mcpServers"]) {
  const v = cursor[key];
  assert.ok(typeof v === "string" && !path.isAbsolute(v) && !v.includes(".."));
  assert.ok(fs.existsSync(path.join(ROOT, v)));
}
assert.ok(!read("README.md").includes("vectorize-io/hindsight"));
assert.ok(read("README.md").includes("https://github.com/hindsightai/hindsight"));
assert.ok(read("README.md").includes("not an official Hindsight"));

console.log("PASS integrity: skills name only registered tools, banks agree, manifests valid");

for (const manifestPath of ["plugin.json", ".cursor-plugin/plugin.json"]) {
  const m = JSON.parse(read(manifestPath));
  if (m.logo !== undefined) {
    assert.equal(typeof m.logo, "string", manifestPath + " logo must be a string");
    assert.ok(!path.isAbsolute(m.logo) && !m.logo.includes(".."), manifestPath + " logo must be a relative path");
    assert.ok(fs.existsSync(path.join(ROOT, m.logo)), manifestPath + " logo path does not exist: " + m.logo);
  }
}
assert.equal(JSON.parse(read(".cursor-plugin/plugin.json")).logo, "assets/logo.png");
