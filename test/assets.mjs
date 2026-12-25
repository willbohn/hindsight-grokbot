#!/usr/bin/env node
// Validate declared logo paths and exact PNG dimensions.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function pngSize(file) {
  const buf = fs.readFileSync(file);
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", file + " is not a PNG");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const cursor = JSON.parse(fs.readFileSync(path.join(ROOT, ".cursor-plugin/plugin.json"), "utf8"));
assert.equal(cursor.logo, "assets/logo.png");
assert.ok(!path.isAbsolute(cursor.logo) && !cursor.logo.includes(".."));
assert.ok(fs.existsSync(path.join(ROOT, cursor.logo)));

const logo = pngSize(path.join(ROOT, "assets/logo.png"));
assert.deepEqual(logo, { width: 512, height: 512 });

const card = pngSize(path.join(ROOT, "assets/social-card.png"));
assert.deepEqual(card, { width: 1280, height: 640 });

assert.ok(fs.existsSync(path.join(ROOT, "assets/logo.svg")));
assert.ok(fs.readFileSync(path.join(ROOT, "assets/logo.svg"), "utf8").includes("<svg"));

const rootManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
assert.equal(rootManifest.logo, undefined, "root plugin.json follows the Agent Plugins schema, which rejects unknown logo fields");

const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
assert.ok(readme.includes("assets/social-card.png"));
assert.ok(readme.includes("assets/logo.png"));
assert.ok(readme.includes("not an official Hindsight"));

console.log("PASS assets: logo.png 512x512, social-card.png 1280x640, cursor logo path relative");
