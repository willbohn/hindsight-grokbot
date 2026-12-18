#!/usr/bin/env node
// Full stdio MCP smoke test for hindsight-grokbot.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMockHindsight } from "./mock-hindsight.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = process.env.HINDSIGHT_SERVER_PATH || path.resolve(__dirname, "../server/index.mjs");

function startClient(env) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, ...env },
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
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const send = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const callTool = async (name, args = {}) => {
    const resp = await send("tools/call", { name, arguments: args });
    assert.ok(resp.result, `Expected result for ${name}, got ${JSON.stringify(resp)}`);
    const parsed = JSON.parse(resp.result.content[0].text);
    return { isError: resp.result.isError, data: parsed };
  };
  const close = () => new Promise((resolve) => {
    child.stdin.end();
    child.once("exit", () => resolve(stderr));
  });
  return { send, callTool, close };
}

async function run() {
  // 1. No-auth self-hosted mode + all 19 tools + sub-actions
  const mock = await startMockHindsight();
  const client = startClient({
    HINDSIGHT_API_URL: mock.url,
    HINDSIGHT_BANK_ID: "my-bank",
    HINDSIGHT_API_KEY: "",
    HINDSIGHT_RETAIN_TAGS: "grokbot,self-hosted",
    HINDSIGHT_RETAIN_CONTEXT: "chat",
  });

  const init = await client.send("initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "smoke", version: "1" }, capabilities: {} });
  assert.equal(init.result.serverInfo.name, "hindsight-memory");

  const ping = await client.send("ping");
  assert.deepEqual(ping.result, {});

  const list = await client.send("tools/list");
  assert.equal(list.result.tools.length, 19, `Expected 19 tools, got ${list.result.tools.length}`);

  // Core memory tools
  const retain = await client.callTool("hindsight_retain", { content: "Postgres runs in Docker on port 5432", document_id: "doc-1", async: true });
  assert.equal(retain.isError, false);
  assert.equal(retain.data.operation_id, "op-retain-1");
  const lastRetainReq = mock.requests.at(-1);
  assert.equal(lastRetainReq.auth, null, "No-auth mode must not send Authorization header");
  assert.deepEqual(lastRetainReq.body.items[0].tags, ["grokbot", "self-hosted"]);
  assert.equal(lastRetainReq.body.items[0].context, "chat");

  const recall = await client.callTool("hindsight_recall", { query: "Hindsight", prefer_observations: true, include_entities: true });
  assert.equal(recall.isError, false);
  assert.equal(recall.data.count, 1);
  assert.ok(recall.data.entities?.Hindsight);

  const reflect = await client.callTool("hindsight_reflect", { query: "What does Will prefer?", abstain: true, response_schema: { type: "object" } });
  assert.equal(reflect.isError, false);
  assert.equal(reflect.data.structured_output.summary, "self-hosted");

  const listMem = await client.callTool("hindsight_list_memories", { q: "Hindsight", limit: 10 });
  assert.equal(listMem.isError, false);
  assert.equal(listMem.data.count, 1);

  const inv = await client.callTool("hindsight_invalidate_memories", { memory_ids: ["mem-1"], reason: "superseded" });
  assert.equal(inv.isError, false);
  assert.equal(inv.data.invalidated_count, 1);

  // Pages, Mental Models & Directives
  assert.equal((await client.callTool("hindsight_list_pages")).data.tree.nodes.length, 1);
  assert.equal((await client.callTool("hindsight_search_pages", { query: "infra" })).data.results.length, 1);
  assert.equal((await client.callTool("hindsight_read_page", { page_id: "page-1" })).data.page.id, "page-1");
  assert.equal((await client.callTool("hindsight_create_page", { name: "Ops", source_query: "Summarize ops" })).data.page.id, "page-2");
  assert.equal((await client.callTool("hindsight_refresh_mental_model", { mental_model_id: "page-1" })).data.operation_id, "op-refresh-1");

  assert.equal((await client.callTool("hindsight_directives", { action: "list" })).data.count, 1);
  assert.equal((await client.callTool("hindsight_directives", { action: "create", name: "No guessing", content: "Abstain if unsure" })).data.directive.id, "dir-2");
  assert.equal((await client.callTool("hindsight_directives", { action: "delete", directive_id: "dir-2" })).data.deleted, true);

  // Self-hosted Maintenance & TLC
  const health = await client.callTool("hindsight_health", { include_stats: true, check_llm: true });
  assert.equal(health.isError, false);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.api_version, "0.9.5-mock");
  assert.equal(health.data.llm_health.operations.length, 2);
  assert.ok(health.data.warnings.some((w) => w.includes("failed async operations")));

  assert.equal((await client.callTool("hindsight_list_banks")).data.count, 2);
  assert.equal((await client.callTool("hindsight_bank_stats")).data.total_nodes, 42);

  assert.equal((await client.callTool("hindsight_operations", { action: "list", status: "failed" })).data.count, 1);
  assert.equal((await client.callTool("hindsight_operations", { action: "get", operation_id: "op-1" })).data.operation.id, "op-1");
  assert.equal((await client.callTool("hindsight_operations", { action: "retry", operation_id: "op-1" })).data.retried, true);
  assert.equal((await client.callTool("hindsight_operations", { action: "cancel", operation_id: "op-1" })).data.cancelled, true);

  assert.equal((await client.callTool("hindsight_consolidate", { action: "trigger" })).data.operation_id, "op-cons-1");
  assert.equal((await client.callTool("hindsight_consolidate", { action: "recover" })).data.recovered, 2);

  assert.equal((await client.callTool("hindsight_documents", { action: "list" })).data.items.length, 1);
  assert.equal((await client.callTool("hindsight_documents", { action: "get", document_id: "folder/doc-1" })).data.document.id, "folder/doc-1");
  assert.equal((await client.callTool("hindsight_documents", { action: "reprocess", document_id: "folder/doc-1" })).data.reprocessed, true);
  assert.equal((await client.callTool("hindsight_documents", { action: "delete", document_id: "folder/doc-1" })).data.deleted, true);

  assert.equal((await client.callTool("hindsight_bank_config", { action: "get" })).data.config.retain_extraction_mode, "concise");
  assert.equal((await client.callTool("hindsight_bank_config", { action: "update", updates: { retain_extraction_mode: "custom" } })).data.overrides.retain_extraction_mode, "custom");

  assert.equal((await client.callTool("hindsight_llm_requests", { status: "error" })).data.items.length, 1);

  // Error path: invalid args
  const bad = await client.callTool("hindsight_retain", {});
  assert.equal(bad.isError, true);
  assert.equal(bad.data.error, "invalid_args");

  const stderr1 = await client.close();
  assert.equal(stderr1, "", "Server stderr should be empty");
  await mock.close();

  // 2. Bearer-token auth + 401 check + unexpanded ${VAR} placeholder fallback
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
  assert.equal(authStats.data.bank_id, "default", "Unexpanded ${HINDSIGHT_BANK_ID} must fall back to 'default'");
  assert.equal(authMock.requests.at(-1).auth, "Bearer top-secret-token");
  await authClient.close();

  // Unexpanded ${HINDSIGHT_API_KEY} must NOT be sent as "Bearer ${HINDSIGHT_API_KEY}" (and should trigger 401 on authMock)
  const unauthClient = startClient({
    HINDSIGHT_API_URL: authMock.url,
    HINDSIGHT_API_KEY: "${HINDSIGHT_API_KEY}",
  });
  const denied = await unauthClient.callTool("hindsight_bank_stats");
  assert.equal(denied.isError, true);
  assert.equal(denied.data.error, "auth");
  assert.equal(authMock.requests.at(-1).auth, null, "Unexpanded ${HINDSIGHT_API_KEY} must not be sent");
  await unauthClient.close();
  await authMock.close();

  // 3. Degraded readiness (503) surfaces cleanly in hindsight_health
  const sickMock = await startMockHindsight({ readyStatus: 503 });
  const sickClient = startClient({ HINDSIGHT_API_URL: sickMock.url });
  const sickHealth = await sickClient.callTool("hindsight_health", { include_stats: false });
  assert.equal(sickHealth.isError, false);
  assert.equal(sickHealth.data.ok, false);
  assert.ok(sickHealth.data.warnings.some((w) => w.includes("Readiness probe")));
  await sickClient.close();
  await sickMock.close();

  console.log("PASS: all 19 tools, auth/no-auth, ${VAR} placeholder fallback, and error/degraded paths verified.");
}

run().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
