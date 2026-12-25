#!/usr/bin/env node
// Full stdio MCP smoke test for hindsight-grokbot.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMockHindsight } from "./mock-hindsight.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = process.env.HINDSIGHT_SERVER_PATH || path.resolve(__dirname, "../server/index.mjs");
const passed = [];
const ok = (label) => { passed.push(label); };

function startClient(env) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, HINDSIGHT_API_KEY: "", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  const received = [];
  let nextId = 1;
  let stderr = "";
  let nonJsonStdout = [];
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
      let msg;
      try { msg = JSON.parse(line); } catch { nonJsonStdout.push(line); continue; }
      received.push(msg);
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const send = (method, params) => {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, { resolve });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const raw = (text) => child.stdin.write(text);
  const waitFor = (pred, timeoutMs = 3000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = received.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > timeoutMs) return reject(new Error("timeout waiting for message"));
      setTimeout(tick, 10);
    };
    tick();
  });
  const callToolRaw = (name, args = {}) => send("tools/call", { name, arguments: args });
  const callTool = async (name, args = {}) => {
    const resp = await callToolRaw(name, args);
    assert.ok(resp.result, "Expected result for " + name + ", got " + JSON.stringify(resp));
    const text = resp.result.content[0].text;
    const parsed = JSON.parse(text); // must always be valid JSON
    return { isError: resp.result.isError, data: parsed, text };
  };
  const close = () => new Promise((resolve) => {
    child.stdin.end();
    child.once("exit", () => resolve({ stderr, nonJsonStdout }));
  });
  return { send, raw, waitFor, callTool, callToolRaw, close, received };
}

async function run() {
  // 1. No-auth self-hosted mode + all 20 tools + sub-actions
  const mock = await startMockHindsight();
  const client = startClient({
    HINDSIGHT_API_URL: mock.url + "/", // trailing slash must be normalized
    HINDSIGHT_BANK_ID: "my-bank",
    HINDSIGHT_RETAIN_TAGS: "grokbot,self-hosted",
    HINDSIGHT_RETAIN_CONTEXT: "chat",
  });

  const init = await client.send("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "smoke", version: "1" }, capabilities: {} });
  assert.equal(init.result.serverInfo.name, "hindsight-memory");
  assert.equal(init.result.serverInfo.version, "0.3.1");
  assert.equal(init.result.protocolVersion, "2025-06-18", "supported client protocol version is echoed");
  client.raw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const ping = await client.send("ping");
  assert.deepEqual(ping.result, {});

  const list = await client.send("tools/list");
  assert.equal(list.result.tools.length, 22, "Expected 22 tools, got " + list.result.tools.length);
  for (const t of list.result.tools) {
    assert.ok(t.name && t.description && t.inputSchema?.type === "object", "tool " + t.name + " has name/description/schema");
  }
  ok("initialize/ping/tools-list");

  // Core memory tools
  const retain = await client.callTool("hindsight_retain", { content: "Postgres runs in Docker on port 5432", document_id: "doc-1", async: true });
  assert.equal(retain.isError, false);
  assert.equal(retain.data.operation_id, "op-retain-1");
  const lastRetainReq = mock.requests.at(-1);
  assert.equal(lastRetainReq.auth, null, "No-auth mode must not send Authorization header");
  assert.equal(lastRetainReq.path, "/v1/default/banks/my-bank/memories", "trailing slash on HINDSIGHT_API_URL must not produce //");
  assert.deepEqual(lastRetainReq.body.items[0].tags, ["grokbot", "self-hosted"]);
  assert.equal(lastRetainReq.body.items[0].context, "chat");

  const recall = await client.callTool("hindsight_recall", { query: "Hindsight", prefer_observations: true, include_entities: true, query_timestamp: "2026-12-18T00:00:00Z" });
  assert.equal(recall.isError, false);
  assert.equal(recall.data.count, 1);
  assert.ok(recall.data.entities?.Hindsight);
  assert.equal(mock.requests.at(-1).body.query_timestamp, "2026-12-18T00:00:00Z");
  const leanRecall = await client.callTool("hindsight_recall", { query: "Hindsight", include_entities: false });
  assert.deepEqual(mock.requests.at(-1).body.include, { entities: null }, "include_entities=false disables server-default entity inclusion");
  assert.equal(leanRecall.data.entities, undefined);

  const reflect = await client.callTool("hindsight_reflect", { query: "What does Will prefer?", abstain: true, response_schema: { type: "object" } });
  assert.equal(reflect.isError, false);
  assert.equal(reflect.data.structured_output.summary, "self-hosted");

  const listMem = await client.callTool("hindsight_list_memories", { q: "Hindsight", limit: 2 });
  assert.equal(listMem.isError, false);
  assert.equal(listMem.data.count, 2);
  assert.equal(listMem.data.items[0].type, "world", "list rows use fact_type upstream; must map to type");
  assert.deepEqual(listMem.data.items[0].entities, ["Will", "Hindsight"], "comma-separated entities string must become an array");
  assert.deepEqual(listMem.data.items[1].entities, []);
  assert.equal(listMem.data.items[1].state, "invalidated");
  assert.equal(listMem.data.items[1].invalidation_reason, "superseded");
  assert.equal(listMem.data.items[1].proof_count, 3);
  assert.equal(listMem.data.total, 5);
  assert.equal(listMem.data.next_offset, 2, "next_offset offered while more rows remain");
  const listMemEnd = await client.callTool("hindsight_list_memories", { limit: 2, offset: 4 });
  assert.equal(listMemEnd.data.next_offset, undefined);
  ok("list_memories fact_type/entities/next_offset");

  const inv = await client.callTool("hindsight_invalidate_memories", { memory_ids: ["mem-1", "obs-1"], reason: "superseded" });
  assert.equal(inv.isError, false);
  assert.deepEqual(inv.data.summary, { invalidated: 1, not_curatable: 1 });
  assert.equal(inv.data.results.length, 2);
  const invTooMany = await client.callTool("hindsight_invalidate_memories", { memory_ids: Array.from({ length: 1001 }, (_, i) => "m" + i) });
  assert.equal(invTooMany.isError, true);
  assert.equal(invTooMany.data.error, "invalid_args");
  ok("invalidate summary");

  // Pages, Mental Models & Directives
  assert.equal((await client.callTool("hindsight_list_pages")).data.tree.roots.length, 1);
  assert.equal((await client.callTool("hindsight_search_pages", { query: "infra" })).data.results.length, 1);
  assert.equal((await client.callTool("hindsight_read_page", { page_id: "page-1" })).data.page.id, "page-1");
  assert.equal((await client.callTool("hindsight_create_page", { name: "Ops", source_query: "Summarize ops" })).data.page.mental_model_id, "mm-2");
  const refresh = await client.callTool("hindsight_refresh_mental_model", { mental_model_id: "mm-1", mode: "full" });
  assert.equal(refresh.data.operation_id, "op-refresh-1");
  assert.deepEqual(mock.requests.at(-1).body, { mode: "full" }, "refresh mode forwarded as JSON body");
  assert.equal(mock.requests.at(-1).method, "POST");
  await client.callTool("hindsight_refresh_mental_model", { mental_model_id: "mm-1" });
  assert.equal(mock.requests.at(-1).body, null, "no body when mode omitted");
  const badMode = await client.callTool("hindsight_refresh_mental_model", { mental_model_id: "mm-1", mode: "weird" });
  assert.equal(badMode.data.error, "invalid_args");
  ok("refresh mode");

  const dirs = await client.callTool("hindsight_directives", { action: "list" });
  assert.equal(dirs.data.count, 1);
  const dirsAll = await client.callTool("hindsight_directives", { action: "list", include_inactive: true });
  assert.equal(dirsAll.data.count, 2);
  assert.equal(mock.requests.at(-1).query.active_only, "false");
  ok("directives include_inactive");
  assert.equal((await client.callTool("hindsight_directives", { action: "create", name: "No guessing", content: "Abstain if unsure" })).data.directive.id, "dir-2");
  assert.equal((await client.callTool("hindsight_directives", { action: "delete", directive_id: "dir-2" })).data.deleted, true);

  // Self-hosted Maintenance & TLC
  const health = await client.callTool("hindsight_health", { include_stats: true, check_llm: true });
  assert.equal(health.isError, false);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.bank_exists, true);
  assert.equal(health.data.api_version, "0.9.5-mock");
  assert.equal(health.data.llm_health.operations.length, 2);
  assert.ok(health.data.warnings.some((w) => w.includes("failed async operations")));

  const banks = await client.callTool("hindsight_list_banks", { limit: 2 });
  assert.equal(banks.data.count, 2);
  assert.equal(banks.data.total, 3);
  assert.equal(banks.data.next_offset, 2);
  assert.equal(mock.requests.at(-1).query.limit, "2");
  const banks2 = await client.callTool("hindsight_list_banks", { limit: 2, offset: 2 });
  assert.equal(banks2.data.count, 1);
  assert.equal(banks2.data.next_offset, undefined);
  ok("bank-list pagination");
  assert.equal((await client.callTool("hindsight_bank_stats")).data.total_nodes, 42);

  const setup = await client.callTool("hindsight_setup_bank", { bank_id: "team ops", name: "Team Ops", reflect_mission: "Help the ops team", disposition_skepticism: 4 });
  assert.equal(setup.isError, false, JSON.stringify(setup.data));
  const putReq = mock.requests.find((r) => r.method === "PUT");
  assert.equal(putReq.path, "/v1/default/banks/team%20ops");
  assert.ok(putReq.rawPath.includes("/banks/team%20ops"), "bank_id with space must be URL-encoded: " + putReq.rawPath);
  assert.deepEqual(putReq.body, { name: "Team Ops", reflect_mission: "Help the ops team", disposition_skepticism: 4 });
  assert.equal(setup.data.name, "Team Ops");
  assert.equal(setup.data.mission, "Help the ops team");
  assert.equal(setup.data.disposition.skepticism, 4);
  assert.equal(setup.data.stats.total_nodes, 42);
  const setupBad = await client.callTool("hindsight_setup_bank", { disposition_empathy: 9 });
  assert.equal(setupBad.data.error, "invalid_args");
  ok("hindsight_setup_bank");

  assert.equal((await client.callTool("hindsight_operations", { action: "list", status: "failed" })).data.count, 1);
  const opGet = await client.callTool("hindsight_operations", { action: "get", operation_id: "op-1" });
  assert.equal(opGet.data.operation.id, "op-1");
  assert.equal(opGet.data.operation.task_type, "retain", "single-operation read uses operation_type; must map to task_type");
  assert.equal((await client.callTool("hindsight_operations", { action: "retry", operation_id: "op-1" })).data.retried, true);
  assert.equal((await client.callTool("hindsight_operations", { action: "cancel", operation_id: "op-1" })).data.cancelled, true);

  assert.equal((await client.callTool("hindsight_consolidate", { action: "trigger" })).data.operation_id, "op-cons-1");
  assert.equal((await client.callTool("hindsight_consolidate", { action: "recover" })).data.retried_count, 2);

  assert.equal((await client.callTool("hindsight_documents", { action: "list" })).data.items.length, 1);
  assert.equal((await client.callTool("hindsight_documents", { action: "get", document_id: "folder/doc-1" })).data.document.id, "folder/doc-1");
  const weirdDoc = "notes/q4 plan #1.md";
  const weird = await client.callTool("hindsight_documents", { action: "get", document_id: weirdDoc });
  assert.equal(weird.isError, false, JSON.stringify(weird.data));
  assert.equal(weird.data.document.id, weirdDoc);
  assert.ok(mock.requests.at(-1).rawPath.includes("q4%20plan%20%231.md"), "reserved chars encoded: " + mock.requests.at(-1).rawPath);
  assert.equal((await client.callTool("hindsight_documents", { action: "reprocess", document_id: "folder/doc-1" })).data.reprocessed, true);
  assert.equal((await client.callTool("hindsight_documents", { action: "delete", document_id: "folder/doc-1" })).data.deleted, true);
  ok("document ids with slashes/spaces/#");

  assert.equal((await client.callTool("hindsight_bank_config", { action: "get" })).data.config.retain_extraction_mode, "concise");
  assert.equal((await client.callTool("hindsight_bank_config", { action: "update", updates: { retain_extraction_mode: "custom" } })).data.overrides.retain_extraction_mode, "custom");

  assert.equal((await client.callTool("hindsight_llm_requests", { status: "error" })).data.items.length, 1);

  // Error path: invalid args
  const bad = await client.callTool("hindsight_retain", {});
  assert.equal(bad.isError, true);
  assert.equal(bad.data.error, "invalid_args");

  // MCP protocol edge cases
  const unknownVersion = await client.send("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(unknownVersion.result.protocolVersion, "2025-11-25", "unsupported version -> newest supported");
  const noParams = await client.send("initialize");
  assert.equal(noParams.result.protocolVersion, "2025-11-25");
  const unknownMethod = await client.send("resources/list");
  assert.equal(unknownMethod.error.code, -32601);
  const noName = await client.send("tools/call", {});
  assert.equal(noName.error.code, -32602, "tools/call without name is invalid params");
  const unknownTool = await client.send("tools/call", { name: "hindsight_nope", arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  const badArgs = await client.send("tools/call", { name: "hindsight_health", arguments: [1] });
  assert.equal(badArgs.error.code, -32602);
  client.raw("{ this is not json\n");
  const parseErr = await client.waitFor((m) => m.error?.code === -32700);
  assert.equal(parseErr.id, null);
  client.raw(JSON.stringify([{ jsonrpc: "2.0", id: 999, method: "ping" }]) + "\n");
  const batchErr = await client.waitFor((m) => m.error?.code === -32600);
  assert.ok(batchErr);
  client.raw(JSON.stringify({ jsonrpc: "1.0", id: 998, method: "ping" }) + "\n");
  await client.waitFor((m) => m.id === 998 && m.error?.code === -32600);
  const before = client.received.length;
  client.raw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }) + "\n\n");
  client.raw("\r\n");
  const pingAfter = await client.send("ping");
  assert.deepEqual(pingAfter.result, {});
  assert.equal(client.received.length, before + 1, "notifications and blank lines produce no responses");
  ok("MCP protocol: versions, -32700/-32600/-32601/-32602, notifications");

  const end1 = await client.close();
  assert.equal(end1.stderr, "", "Server stderr should be empty");
  assert.deepEqual(end1.nonJsonStdout, [], "stdout must carry only JSON-RPC messages");
  await mock.close();

  // 2. Bearer-token auth + 401 check + unexpanded placeholder fallback
  const authMock = await startMockHindsight({ requireBearer: "top-secret-token" });
  const authClient = startClient({
    HINDSIGHT_API_URL: authMock.url,
    HINDSIGHT_BANK_ID: "${HINDSIGHT_BANK_ID}",
    HINDSIGHT_API_KEY: "top-secret-token",
    HINDSIGHT_RETAIN_TAGS: "${HINDSIGHT_RETAIN_TAGS}",
    HINDSIGHT_RETAIN_CONTEXT: "${HINDSIGHT_RETAIN_CONTEXT}",
  });
  const authStats = await authClient.callTool("hindsight_bank_stats");
  assert.equal(authStats.isError, false);
  assert.equal(authStats.data.bank_id, "default", "Unexpanded bank placeholder must fall back to 'default'");
  assert.equal(authMock.requests.at(-1).auth, "Bearer top-secret-token");
  await authClient.close();

  const unauthClient = startClient({ HINDSIGHT_API_URL: authMock.url, HINDSIGHT_API_KEY: "${HINDSIGHT_API_KEY}" });
  const denied = await unauthClient.callTool("hindsight_bank_stats");
  assert.equal(denied.isError, true);
  assert.equal(denied.data.error, "auth");
  assert.match(denied.data.message, /HINDSIGHT_API_KEY is not set/);
  assert.equal(authMock.requests.at(-1).auth, null, "Unexpanded API key placeholder must not be sent");
  await unauthClient.close();

  const wrongKey = startClient({ HINDSIGHT_API_URL: authMock.url, HINDSIGHT_API_KEY: "wrong" });
  const rejected = await wrongKey.callTool("hindsight_bank_stats");
  assert.equal(rejected.data.error, "auth");
  assert.match(rejected.data.message, /was sent but rejected/);
  await wrongKey.close();
  await authMock.close();
  ok("auth + 401 hints + placeholder fallback");

  // 3. Degraded readiness (503 JSON) surfaces cleanly in hindsight_health
  const sickMock = await startMockHindsight({ readyStatus: 503 });
  const sickClient = startClient({ HINDSIGHT_API_URL: sickMock.url });
  const sickHealth = await sickClient.callTool("hindsight_health", { include_stats: false });
  assert.equal(sickHealth.isError, false);
  assert.equal(sickHealth.data.ok, false);
  assert.ok(sickHealth.data.warnings.some((w) => w.includes("Readiness probe")));
  await sickClient.close();
  await sickMock.close();

  // 3b. Missing bank warning
  const missMock = await startMockHindsight({ missingBanks: ["ghost"] });
  const missClient = startClient({ HINDSIGHT_API_URL: missMock.url, HINDSIGHT_BANK_ID: "ghost" });
  const missHealth = await missClient.callTool("hindsight_health");
  assert.equal(missHealth.isError, false);
  assert.equal(missHealth.data.bank_exists, false);
  assert.ok(missHealth.data.warnings.some((w) => w.includes("does not exist yet") && w.includes("hindsight_setup_bank")));
  const miss404 = await missClient.callTool("hindsight_bank_stats");
  assert.equal(miss404.data.error, "not_found");
  assert.match(miss404.data.message, /hindsight_setup_bank/);
  await missClient.close();
  await missMock.close();
  ok("health missing-bank warning");

  // 4. Reverse proxy 502 HTML: clean, short, actionable error
  const p502 = await startMockHindsight({ mode: "proxy502" });
  const c502 = startClient({ HINDSIGHT_API_URL: p502.url });
  const r502 = await c502.callTool("hindsight_list_memories");
  assert.equal(r502.isError, true);
  assert.equal(r502.data.error, "unavailable");
  assert.match(r502.data.message, /502 Bad Gateway/);
  assert.match(r502.data.message, /reverse proxy/);
  assert.ok(!r502.data.message.includes("<html"), "HTML must not be dumped into the error");
  assert.ok(r502.text.length < 800, "error stays short, got " + r502.text.length);
  const h502 = await c502.callTool("hindsight_health");
  assert.equal(h502.data.ok, false);
  assert.ok(h502.text.length < 3000, "health error text stays short, got " + h502.text.length);
  await c502.close();
  await p502.close();
  ok("reverse-proxy 502 HTML");

  // 5. HTML 200 (login page) must not be reported as success
  const login = await startMockHindsight({ mode: "html200" });
  const cLogin = startClient({ HINDSIGHT_API_URL: login.url });
  const rLogin = await cLogin.callTool("hindsight_list_memories");
  assert.equal(rLogin.isError, true);
  assert.equal(rLogin.data.error, "bad_response");
  assert.match(rLogin.data.message, /Sign in - Access/);
  await cLogin.close();
  await login.close();
  ok("HTML 200 login page");

  // 6. Stalled body times out
  const stall = await startMockHindsight({ mode: "stall" });
  const cStall = startClient({ HINDSIGHT_API_URL: stall.url, HINDSIGHT_TIMEOUT_SECS: "1" });
  const t0 = Date.now();
  const rStall = await cStall.callTool("hindsight_list_memories");
  const elapsed = Date.now() - t0;
  assert.equal(rStall.isError, true);
  assert.equal(rStall.data.error, "timeout");
  assert.match(rStall.data.message, /HINDSIGHT_TIMEOUT_SECS/);
  assert.ok(elapsed < 4000, "timeout fired promptly, took " + elapsed + "ms");
  await cStall.close();
  await stall.close();
  ok("stalled-body timeout in " + elapsed + "ms");

  // 7. Connection refused -> code + self-hosted hint
  const closedPort = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const port = srv.address().port; srv.close(() => resolve(port)); });
  });
  const cRefused = startClient({ HINDSIGHT_API_URL: "http://127.0.0.1:" + closedPort });
  const rRefused = await cRefused.callTool("hindsight_bank_stats");
  assert.equal(rRefused.data.error, "network");
  assert.match(rRefused.data.message, /ECONNREFUSED/);
  assert.match(rRefused.data.message, /Connection refused/);
  await cRefused.close();
  const cDns = startClient({ HINDSIGHT_API_URL: "http://hindsight-does-not-exist.invalid:8888" });
  const rDns = await cDns.callTool("hindsight_bank_stats");
  assert.equal(rDns.data.error, "network");
  assert.match(rDns.data.message, /ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|ECONNREFUSED/, "DNS/proxy failure reports an error code: " + rDns.data.message);
  assert.ok(rDns.data.message.length > 120, "network error carries an actionable hint");
  await cDns.close();
  ok("connection error hints");

  // 8. URL normalization: bare host, /mcp/<bank> suffix copied from built-in MCP URL
  const urlMock = await startMockHindsight();
  const hostPort = urlMock.url.replace("http://", "");
  const cBare = startClient({ HINDSIGHT_API_URL: hostPort + "/mcp/my-bank/" });
  const rBare = await cBare.callTool("hindsight_bank_stats");
  assert.equal(rBare.isError, false, JSON.stringify(rBare.data));
  assert.equal(urlMock.requests.at(-1).path, "/v1/default/banks/default/stats");
  await cBare.close();
  await urlMock.close();
  const cBadUrl = startClient({ HINDSIGHT_API_URL: "ftp://example.com" });
  const rBadUrl = await cBadUrl.callTool("hindsight_bank_stats");
  assert.equal(rBadUrl.data.error, "config");
  await cBadUrl.close();
  ok("URL normalization");

  // 9. Large payload capping keeps valid JSON and reports truncation
  const bigMock = await startMockHindsight({ bigList: 1000 });
  const cBig = startClient({ HINDSIGHT_API_URL: bigMock.url });
  const rBig = await cBig.callTool("hindsight_list_memories", { limit: 1000 });
  assert.equal(rBig.isError, false);
  assert.ok(rBig.text.length <= 60000, "default cap 60000, got " + rBig.text.length);
  assert.equal(rBig.data._truncation.truncated, true);
  assert.ok(rBig.data._truncation.original_chars > 1000000);
  assert.ok(rBig.data.items.length >= 1 && rBig.data.items.length < 1000);
  assert.equal(rBig.data._truncation.omitted_array_items[0].path, "items");
  assert.equal(rBig.data._truncation.omitted_array_items[0].omitted, 1000 - rBig.data.items.length);
  await cBig.close();
  const cBig2 = startClient({ HINDSIGHT_API_URL: bigMock.url, HINDSIGHT_MAX_RESPONSE_CHARS: "8000" });
  const rBig2 = await cBig2.callTool("hindsight_list_memories", { limit: 1000 });
  assert.ok(rBig2.text.length <= 8000, "custom cap 8000, got " + rBig2.text.length);
  assert.equal(rBig2.data._truncation.max_chars, 8000);
  await cBig2.close();
  const cSmall = startClient({ HINDSIGHT_API_URL: bigMock.url });
  const rSmall = await cSmall.callTool("hindsight_bank_stats");
  assert.equal(rSmall.data._truncation, undefined, "small responses are untouched");
  await cSmall.close();
  await bigMock.close();
  ok("large payload capping");

  console.log("PASS: " + passed.length + " groups — " + passed.join("; "));
}

run().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
