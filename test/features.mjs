#!/usr/bin/env node
// Hindsight Coding Agents 0.10 feature tests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { startMockHindsight } from "./mock-hindsight.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.resolve(ROOT, "server/index.mjs");
const passed = [];
const ok = (label) => { passed.push(label); console.log("ok -", label); };

function startClient(env) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, HINDSIGHT_API_KEY: "", HOME: env.HOME || process.env.HOME, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let nextId = 1;
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const send = (method, params) => {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const callTool = async (name, args = {}) => {
    const resp = await send("tools/call", { name, arguments: args });
    assert.ok(resp.result, "Expected result for " + name + ", got " + JSON.stringify(resp));
    const text = resp.result.content[0].text;
    return { isError: resp.result.isError, data: JSON.parse(text), text };
  };
  const close = () => new Promise((resolve) => {
    child.stdin.end();
    child.once("exit", () => resolve({ stderr }));
  });
  return { send, callTool, close };
}

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hs-home-"));
}

function writeGitRepo(dir, remoteUrl, { worktree = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (!worktree) {
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "config"), remoteUrl == null ? "[core]\n\tbare = false\n" : "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = " + remoteUrl + "\n");
  }
  return dir;
}

async function run() {
  const home = tmpHome();

  // Sessions API
  {
    const mock = await startMockHindsight();
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_BANK_ID: "bank" });
    const r = await c.callTool("hindsight_append_session", {
      session_id: "sess-1",
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "hello" },
      ],
      turn_end: true,
      acked_thought: 3,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.via, "sessions_api");
    assert.equal(r.data.checking, true);
    assert.equal(r.data.thoughts[0].id, 7);
    const req = mock.requests.at(-1);
    assert.equal(req.path, "/v1/default/banks/bank/sessions/sess-1");
    assert.equal(req.body.turn_end, true);
    assert.equal(req.body.acked_thought, 3);
    const ids = req.body.messages.map((m) => m.id);
    assert.equal(ids.length, 3);
    assert.match(ids[0], /^t:[0-9a-f]{24}:0$/);
    assert.match(ids[2], /^t:[0-9a-f]{24}:1$/);
    assert.equal(ids[0].slice(0, -1), ids[2].slice(0, -1), "same role+text shares the content key");
    assert.notEqual(ids[0], ids[1]);
    // Re-send (compaction/re-read) yields the same ids.
    const again = await c.callTool("hindsight_append_session", {
      session_id: "sess-1",
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "hello" },
      ],
    });
    assert.deepEqual(again.data.message_ids, ids);
    await c.close();
    await mock.close();
    ok("sessions payload, deterministic ids, thoughts/checking, acked_thought");
  }

  // Batch cap 200
  {
    const mock = await startMockHindsight();
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url });
    const messages = Array.from({ length: 201 }, (_, i) => ({ role: "user", content: "m" + i }));
    const r = await c.callTool("hindsight_append_session", { session_id: "big", messages, turn_end: true });
    assert.equal(r.data.batches, 2);
    const sess = mock.requests.filter((q) => q.path.includes("/sessions/"));
    assert.equal(sess.length, 2);
    assert.equal(sess[0].body.messages.length, 200);
    assert.equal(sess[0].body.turn_end, undefined);
    assert.equal(sess[1].body.messages.length, 1);
    assert.equal(sess[1].body.turn_end, true);
    await c.close();
    await mock.close();
    ok("sessions batch cap 200");
  }

  // sessionsApi false -> retain
  {
    const mock = await startMockHindsight();
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_SESSIONS_API: "false" });
    const r = await c.callTool("hindsight_append_session", { session_id: "s", messages: [{ role: "user", content: "x" }] });
    assert.equal(r.data.via, "retain_fallback");
    assert.ok(mock.requests.some((q) => q.path.endsWith("/memories")));
    assert.ok(!mock.requests.some((q) => q.path.includes("/sessions/")));
    await c.close();
    await mock.close();
    ok("sessionsApi false forces retain");
  }

  // JSON 404 fallback vs HTML gateway 404
  {
    const mock = await startMockHindsight({ sessions: "json404" });
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url });
    const r = await c.callTool("hindsight_append_session", { session_id: "s", messages: [{ role: "user", content: "x" }] });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.via, "retain_fallback");
    assert.match(r.data.reason, /JSON API error/);
    await c.close();
    await mock.close();

    const mock405 = await startMockHindsight({ sessions: "json405" });
    const c405 = startClient({ HOME: home, HINDSIGHT_API_URL: mock405.url });
    const r405 = await c405.callTool("hindsight_append_session", { session_id: "s", messages: [{ role: "user", content: "x" }] });
    assert.equal(r405.data.via, "retain_fallback");
    await c405.close();
    await mock405.close();

    const html = await startMockHindsight({ sessions: "html404" });
    const ch = startClient({ HOME: home, HINDSIGHT_API_URL: html.url });
    const rh = await ch.callTool("hindsight_append_session", { session_id: "s", messages: [{ role: "user", content: "x" }] });
    assert.equal(rh.isError, true, rh.text);
    assert.equal(rh.data.error, "sessions_unavailable");
    assert.ok(!html.requests.some((q) => q.method === "POST" && q.path.endsWith("/memories")), "HTML 404 must not fall back to retain");
    await ch.close();
    await html.close();
    ok("JSON 404/405 fallback vs HTML gateway 404");
  }

  // reflect sources
  {
    const mock = await startMockHindsight();
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url });
    const plain = await c.callTool("hindsight_reflect", { query: "prefs" });
    assert.equal(plain.data.sources, undefined);
    assert.equal(mock.requests.at(-1).body.include, undefined);
    const withSrc = await c.callTool("hindsight_reflect", { query: "prefs", include_sources: true });
    assert.deepEqual(mock.requests.at(-1).body.include, { facts: {} });
    assert.equal(withSrc.data.answer, withSrc.data.text);
    assert.equal(withSrc.data.sources.length, 1);
    assert.equal(withSrc.data.sources[0].text.length, 500);
    assert.equal(withSrc.data.sources[0].document_id, "doc-1");
    await c.close();
    const c2 = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_REFLECT_INCLUDE_SOURCES: "true" });
    const cfgSrc = await c2.callTool("hindsight_reflect", { query: "prefs" });
    assert.ok(Array.isArray(cfgSrc.data.sources));
    const off = await c2.callTool("hindsight_reflect", { query: "prefs", include_sources: false });
    assert.equal(off.data.sources, undefined);
    await c2.close();
    await mock.close();
    ok("reflect sources + 500 char truncation");
  }

  // entities + non-Latin doc ids
  {
    const mock = await startMockHindsight();
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url });
    await c.callTool("hindsight_retain", { content: "note", entities: [{ text: "build-server", type: "HOST" }] });
    assert.deepEqual(mock.requests.at(-1).body.items[0].entities, [{ text: "build-server", type: "HOST" }]);
    await c.callTool("hindsight_retain", { content: "note", entities: [] });
    assert.equal(mock.requests.at(-1).body.items[0].entities, undefined);
    await c.callTool("hindsight_retain", { content: "note", document_id: "日本語タイトル" });
    const doc = mock.requests.at(-1).body.items[0].document_id;
    assert.match(doc, /^日本語タイトル--[0-9a-f]{12}$/);
    await c.callTool("hindsight_retain", { content: "note", document_id: "ascii-doc" });
    assert.equal(mock.requests.at(-1).body.items[0].document_id, "ascii-doc");

    const ing = await c.callTool("hindsight_ingest_document", { title: "設計メモ", content: "body", entities: [{ text: "api" }] });
    assert.equal(ing.isError, false, ing.text);
    assert.match(ing.data.document_id, /--[0-9a-f]{12}$/);
    assert.deepEqual(mock.requests.at(-1).body.items[0].entities, [{ text: "api" }]);
    const ing2 = await c.callTool("hindsight_ingest_document", { title: "Design Notes", content: "body" });
    assert.equal(ing2.data.document_id, "design-notes");
    assert.equal(mock.requests.at(-1).body.items[0].entities, undefined);
    await c.close();
    await mock.close();
    ok("entities forwarding and non-Latin doc id hash");
  }

  // recallTagGroups
  {
    const mock = await startMockHindsight();
    const cfgDir = tmpHome();
    const cfgPath = path.join(cfgDir, "coding-agent.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
      recallTags: ["project:mod-core"],
      recallTagGroups: [["project:mod-core", "project:mod-prompts"]],
    }));
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_CONFIG: cfgPath });
    await c.callTool("hindsight_recall", { query: "q" });
    assert.deepEqual(mock.requests.at(-1).body.tags, ["project:mod-core", "project:mod-prompts"]);
    await c.callTool("hindsight_reflect", { query: "q" });
    assert.deepEqual(mock.requests.at(-1).body.tags, ["project:mod-core", "project:mod-prompts"]);
    await c.callTool("hindsight_recall", { query: "q", tags: ["project:mod-core"], tags_match: "all" });
    assert.deepEqual(mock.requests.at(-1).body.tags, ["project:mod-core"]);
    await c.callTool("hindsight_recall", { query: "q", tags: ["project:mod-core"], tags_match: "all_strict" });
    assert.deepEqual(mock.requests.at(-1).body.tags, ["project:mod-core"]);
    await c.close();
    await mock.close();
    ok("recallTagGroups expansion and all/all_strict bypass");
  }

  // git origin placeholders
  {
    const mock = await startMockHindsight();
    const base = tmpHome();
    const httpsRepo = writeGitRepo(path.join(base, "https-repo"), "https://user:secret@github.com/willbohn/hindsight-grokbot.git?foo=1#frag");
    const sshRepo = writeGitRepo(path.join(base, "ssh-repo"), "git@github.com:willbohn/hindsight-grokbot.git");
    const sshUrlRepo = writeGitRepo(path.join(base, "sshurl-repo"), "ssh://git@github.com/acme/widgets.git");
    const noOrigin = writeGitRepo(path.join(base, "no-origin"), null);

    // linked worktree
    const main = writeGitRepo(path.join(base, "main-repo"), "https://github.com/willbohn/hindsight-grokbot.git");
    const wtGit = path.join(main, ".git", "worktrees", "wt");
    fs.mkdirSync(wtGit, { recursive: true });
    fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
    const wt = path.join(base, "linked-wt");
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, ".git"), "gitdir: " + wtGit + "\n");

    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_BANK_ID: "grok::{gitRepoFullName}" });
    const call = async (dir) => {
      const r = await c.callTool("hindsight_bank_stats", { project_dir: dir });
      assert.equal(r.isError, false, r.text);
      return decodeURIComponent(mock.requests.at(-1).path.split("/banks/")[1].split("/")[0]);
    };
    assert.equal(await call(httpsRepo), "grok::willbohn:hindsight-grokbot");
    assert.equal(await call(sshRepo), "grok::willbohn:hindsight-grokbot");
    assert.equal(await call(sshUrlRepo), "grok::acme:widgets");
    assert.equal(await call(wt), "grok::willbohn:hindsight-grokbot");
    assert.equal(await call(noOrigin), "grok::unknown");

    const owner = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_BANK_ID: "{gitOwner}--{repoUrl}", HINDSIGHT_MCP_PROJECT_CWD: httpsRepo });
    const rs = await owner.callTool("hindsight_bank_stats");
    assert.equal(rs.isError, false, rs.text);
    const bank = decodeURIComponent(mock.requests.at(-1).path.split("/banks/")[1].split("/")[0]);
    assert.equal(bank, "willbohn--https://github.com/willbohn/hindsight-grokbot.git");
    assert.ok(!bank.includes("secret"));
    await owner.close();

    // $HOME is not a project
    const homeBank = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_BANK_ID: "{gitRepoFullName}", HINDSIGHT_MCP_PROJECT_CWD: home });
    await homeBank.callTool("hindsight_bank_stats");
    assert.equal(decodeURIComponent(mock.requests.at(-1).path.split("/banks/")[1].split("/")[0]), "unknown");
    await homeBank.close();

    // tags + metadata templates
    const tagged = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_RETAIN_TAGS: "repo:{gitRepoFullName}", HINDSIGHT_MCP_PROJECT_CWD: sshRepo });
    await tagged.callTool("hindsight_retain", { content: "x", metadata: { origin: "{repoUrl}" } });
    assert.deepEqual(mock.requests.at(-1).body.items[0].tags, ["repo:willbohn:hindsight-grokbot"]);
    assert.equal(mock.requests.at(-1).body.items[0].metadata.origin, "github.com:willbohn/hindsight-grokbot.git");
    await tagged.close();
    await c.close();
    await mock.close();
    ok("git origin placeholders, worktree, unknown, credential stripping");
  }

  // auth token env, redirects, header command
  {
    const mock = await startMockHindsight({ requireBearer: "env-token" });
    const cfgPath = path.join(tmpHome(), "c.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ apiTokenEnv: "MY_HS_TOKEN" }));
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_CONFIG: cfgPath, MY_HS_TOKEN: "env-token" });
    const r = await c.callTool("hindsight_bank_stats");
    assert.equal(r.isError, false, r.text);
    assert.equal(mock.requests.at(-1).auth, "Bearer env-token");
    await c.close();
    await mock.close();
    ok("apiTokenEnv");
  }

  {
    // same-host redirect followed
    const target = await startMockHindsight();
    const front = await startMockHindsight({ redirect: { status: 307, location: target.url + "/health-redirect" } });
    // location without path replacement: the mock redirects every path to a fixed location.
    // Use a front that preserves the path.
    await front.close();
    const preserve = http.createServer((req, res) => {
      res.writeHead(307, { Location: target.url + req.url });
      res.end();
    });
    await new Promise((r) => preserve.listen(0, "127.0.0.1", r));
    const frontUrl = "http://127.0.0.1:" + preserve.address().port;
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: frontUrl });
    const r = await c.callTool("hindsight_bank_stats");
    // hostname is 127.0.0.1 for both, so same-host redirect is followed even across ports.
    assert.equal(r.isError, false, r.text);
    assert.ok(target.requests.some((q) => q.path.endsWith("/stats")));
    await c.close();
    preserve.close();
    await target.close();
    ok("same-host redirect followed");
  }

  {
    const target = await startMockHindsight();
    const preserve = http.createServer((req, res) => {
      res.writeHead(302, { Location: target.url.replace("127.0.0.1", "localhost") + req.url });
      res.end();
    });
    await new Promise((r) => preserve.listen(0, "127.0.0.1", r));
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: "http://127.0.0.1:" + preserve.address().port, HINDSIGHT_API_KEY: "sekrit" });
    const r = await c.callTool("hindsight_bank_stats");
    assert.equal(r.isError, true, r.text);
    assert.equal(r.data.error, "redirect_refused");
    assert.match(r.data.message, /cross-host/);
    assert.equal(target.requests.length, 0, "credentials must not be forwarded cross-host");
    await c.close();
    preserve.close();
    await target.close();
    ok("cross-host redirect refused");
  }

  {
    const { execFileSync } = await import("node:child_process");
    const https = await import("node:https");
    const dir = tmpHome();
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", dir + "/k.pem", "-out", dir + "/c.pem", "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    const tls = https.createServer({ key: fs.readFileSync(dir + "/k.pem"), cert: fs.readFileSync(dir + "/c.pem") }, (req, res) => {
      res.writeHead(302, { Location: "http://127.0.0.1:" + tls.address().port + req.url });
      res.end();
    });
    await new Promise((r) => tls.listen(0, "127.0.0.1", r));
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: "https://127.0.0.1:" + tls.address().port, NODE_TLS_REJECT_UNAUTHORIZED: "0", HINDSIGHT_API_KEY: "sekrit" });
    const r = await c.callTool("hindsight_bank_stats");
    assert.equal(r.isError, true, r.text);
    assert.equal(r.data.error, "redirect_refused", r.text);
    assert.match(r.data.message, /downgrade/);
    await c.close();
    tls.close();
    ok("https to http downgrade refused");
  }

  // page search floor
  {
    const mock = await startMockHindsight();
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url });
    const r = await c.callTool("hindsight_search_pages", { query: "infra" });
    assert.equal(r.isError, false, r.text);
    assert.equal(mock.requests.at(-1).query.min_scores, JSON.stringify({ semantic: 0.55 }));
    await c.close();
    await mock.close();

    const reject = await startMockHindsight({ rejectMinScores: true });
    const c2 = startClient({ HOME: home, HINDSIGHT_API_URL: reject.url });
    const r2 = await c2.callTool("hindsight_search_pages", { query: "infra" });
    assert.equal(r2.isError, false, r2.text);
    const searches = reject.requests.filter((q) => q.path.endsWith("/pages/search"));
    assert.equal(searches.length, 2);
    assert.ok(searches[0].query.min_scores);
    assert.equal(searches[1].query.min_scores, undefined);
    await c2.close();
    await reject.close();

    const badHome = tmpHome();
    const badCfg = path.join(badHome, "c.json");
    fs.writeFileSync(badCfg, JSON.stringify({ pageSearchMinScores: "nope" }));
    const mock3 = await startMockHindsight();
    const c3 = startClient({ HOME: home, HINDSIGHT_API_URL: mock3.url, HINDSIGHT_CONFIG: badCfg });
    const r3 = await c3.callTool("hindsight_search_pages", { query: "infra" });
    assert.equal(r3.isError, false, r3.text);
    assert.equal(mock3.requests.at(-1).query.min_scores, JSON.stringify({ semantic: 0.55 }));
    const end = await c3.close();
    assert.match(end.stderr, /ignoring pageSearchMinScores/);
    await mock3.close();
    ok("page search min_scores and 400 retry");
  }

  // 402
  {
    const mock = await startMockHindsight({ status402: true });
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url });
    const r = await c.callTool("hindsight_bank_stats");
    assert.equal(r.isError, true);
    assert.equal(r.data.error, "payment_required");
    assert.match(r.data.message, /out of credits/);
    await c.close();
    await mock.close();
    ok("HTTP 402 out of credits");
  }

  // project scoping
  {
    const mock = await startMockHindsight();
    const base = tmpHome();
    const repo = writeGitRepo(path.join(base, "proj"), "git@github.com:willbohn/hindsight-grokbot.git");
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_PROJECT_SCOPING: "true", HINDSIGHT_MCP_PROJECT_CWD: repo });
    const list = await c.send("tools/list");
    const recallTool = list.result.tools.find((t) => t.name === "hindsight_recall");
    assert.ok(recallTool.inputSchema.properties.scope);
    const pages = list.result.tools.find((t) => t.name === "hindsight_search_pages");
    assert.equal(pages.inputSchema.properties.scope, undefined, "page search stays unscoped");

    const both = await c.callTool("hindsight_retain", { content: "x", tags: ["project:a", "scope:global"] });
    assert.equal(both.isError, true);
    assert.match(both.data.message, /both/);
    const multi = await c.callTool("hindsight_retain", { content: "x", tags: ["project:a", "project:b"] });
    assert.equal(multi.isError, true);
    assert.match(multi.data.message, /multiple/);

    const kept = await c.callTool("hindsight_retain", { content: "x" });
    assert.equal(kept.isError, false, kept.text);
    const item = mock.requests.at(-1).body.items[0];
    assert.ok(item.tags.includes("project:willbohn:hindsight-grokbot"), JSON.stringify(item.tags));
    assert.equal(item.metadata.project_root, repo);
    assert.ok(item.metadata.cwd);

    const glob = await c.callTool("hindsight_retain", { content: "pref", tags: ["scope:global"] });
    assert.equal(glob.isError, false, glob.text);
    assert.deepEqual(mock.requests.at(-1).body.items[0].tags, ["scope:global"]);

    const sess = await c.callTool("hindsight_append_session", { session_id: "sc", messages: [{ role: "user", content: "hi" }] });
    assert.equal(sess.isError, false, sess.text);
    const sreq = mock.requests.at(-1);
    assert.ok(sreq.body.session.tags.includes("project:willbohn:hindsight-grokbot"));
    assert.deepEqual(sreq.body.session.observation_scopes, [["project:willbohn:hindsight-grokbot"]]);

    await c.callTool("hindsight_recall", { query: "q" });
    assert.deepEqual(mock.requests.at(-1).body.tags, ["scope:global", "project:willbohn:hindsight-grokbot"]);
    assert.equal(mock.requests.at(-1).body.tags_match, "any_strict");
    await c.callTool("hindsight_recall", { query: "q", scope: "global" });
    assert.deepEqual(mock.requests.at(-1).body.tags, ["scope:global"]);
    await c.callTool("hindsight_recall", { query: "q", scope: "all" });
    assert.equal(mock.requests.at(-1).body.tags, undefined);
    assert.deepEqual(mock.requests.at(-1).body.types, ["observation", "world", "experience"]);
    await c.callTool("hindsight_reflect", { query: "q", scope: "current", project: "other" });
    assert.deepEqual(mock.requests.at(-1).body.tags, ["scope:global", "project:other"]);
    const badProj = await c.callTool("hindsight_recall", { query: "q", scope: "global", project: "other" });
    assert.equal(badProj.isError, true);
    await c.close();

    const ex = startClient({
      HOME: home,
      HINDSIGHT_API_URL: mock.url,
      HINDSIGHT_PROJECT_SCOPING: "true",
      HINDSIGHT_MCP_PROJECT_CWD: repo,
      HINDSIGHT_RECALL_EXCLUDE_TAGS: "draft",
    });
    await ex.callTool("hindsight_recall", { query: "q" });
    const groups = mock.requests.at(-1).body.tag_groups;
    assert.ok(Array.isArray(groups), JSON.stringify(mock.requests.at(-1).body));
    assert.deepEqual(groups[0], { tags: ["scope:global", "project:willbohn:hindsight-grokbot"], match: "any_strict" });
    assert.deepEqual(groups[1], { not: { tags: ["draft"], match: "any_strict" } });
    assert.equal(mock.requests.at(-1).body.tags, undefined);
    await ex.close();

    // off: no behavior change
    const off = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_MCP_PROJECT_CWD: repo });
    const offList = await off.send("tools/list");
    assert.equal(offList.result.tools.find((t) => t.name === "hindsight_recall").inputSchema.properties.scope, undefined);
    await off.callTool("hindsight_retain", { content: "x", tags: ["project:a", "scope:global"] });
    assert.equal((await off.callTool("hindsight_retain", { content: "x" })).isError, false);
    assert.equal(mock.requests.at(-1).body.items[0].tags, undefined);
    await off.close();
    await mock.close();
    ok("project scoping writes, sessions, reads, exclusions");
  }

  // apiHeadersCommand refresh on 401
  {
    const state = path.join(tmpHome(), "n");
    fs.writeFileSync(state, "0");
    const cmd = "node -e \"const fs=require('fs'); const p='" + state + "'; let n=Number(fs.readFileSync(p,'utf8')); n++; fs.writeFileSync(p, String(n)); process.stdout.write(n>=2 ? 'good' : 'bad');\"";
    const mock = await startMockHindsight({ headerName: "X-Access", headerValue: "good" });
    const cfgPath = path.join(tmpHome(), "c.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ apiHeadersCommand: { "X-Access": cmd } }));
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url, HINDSIGHT_CONFIG: cfgPath });
    const r = await c.callTool("hindsight_bank_stats");
    assert.equal(r.isError, false, r.text);
    const hits = mock.requests.filter((q) => q.path.endsWith("/stats"));
    assert.ok(hits.length >= 2, "expected retry, got " + hits.length);
    assert.equal(hits[0].headers["x-access"], "bad");
    assert.equal(hits.at(-1).headers["x-access"], "good");
    await c.close();
    await mock.close();
    ok("apiHeadersCommand refresh on 401");
  }

  // annotations
  {
    const mock = await startMockHindsight();
    const c = startClient({ HOME: home, HINDSIGHT_API_URL: mock.url });
    const list = await c.send("tools/list");
    for (const t of list.result.tools) {
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        assert.equal(typeof t.annotations?.[k], "boolean", t.name + " missing " + k);
      }
    }
    await c.close();
    await mock.close();
    ok("tool annotations");
  }

  console.log("PASS features: " + passed.length + " — " + passed.join("; "));
}

run().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
