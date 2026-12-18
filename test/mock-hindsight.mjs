#!/usr/bin/env node
// Local mock Hindsight HTTP server for stdio MCP smoke tests.
import http from "node:http";

export function startMockHindsight({ requireBearer = null, readyStatus = 200 } = {}) {
  const requests = [];
  const memories = new Map([
    [
      "mem-1",
      {
        id: "mem-1",
        text: "Will prefers self-hosted Hindsight over cloud memory",
        type: "world",
        context: "preferences",
        entities: ["Will", "Hindsight"],
        tags: ["self-hosted"],
        occurred_start: "2026-12-01T00:00:00Z",
        occurred_end: "2026-12-01T00:00:00Z",
        mentioned_at: "2026-12-01T00:00:00Z",
        document_id: "doc-1",
      },
    ],
  ]);

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = null;
    if (rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      auth: req.headers.authorization || null,
      body,
    });

    const json = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (requireBearer && !url.pathname.startsWith("/health")) {
      if (req.headers.authorization !== "Bearer " + requireBearer) {
        return json(401, { detail: "Invalid bearer token" });
      }
    }

    const p = url.pathname;
    const m = req.method;

    if (m === "GET" && p === "/health/live") return json(200, { status: "alive" });
    if (m === "GET" && (p === "/health/ready" || p === "/health")) {
      return json(readyStatus, readyStatus === 200 ? { status: "ready", database: "ok" } : { detail: "db unreachable" });
    }
    if (m === "GET" && (p === "/v1/version" || p === "/version")) {
      return json(200, { api_version: "0.9.5-mock", features: { mcp: true, observations: true, bank_config_api: true, bank_llm_health: true, llm_trace: true } });
    }
    if (m === "GET" && p === "/v1/default/banks") {
      return json(200, { banks: [{ bank_id: "default", name: "default" }, { bank_id: "ops", name: "ops" }] });
    }

    const bankMatch = p.match(/^\/v1\/default\/banks\/([^/]+)(\/.*)?$/);
    if (!bankMatch) return json(404, { detail: "Not found: " + p });
    const bankId = decodeURIComponent(bankMatch[1]);
    const sub = bankMatch[2] || "";

    if (m === "GET" && sub === "/stats") {
      return json(200, {
        bank_id: bankId,
        total_nodes: 42,
        total_links: 88,
        total_documents: 3,
        nodes_by_fact_type: { world: 20, experience: 15, observation: 7 },
        pending_operations: 0,
        failed_operations: 1,
        pending_consolidation: 12,
        failed_consolidation: 0,
        total_observations: 7,
        last_consolidated_at: "2026-12-18T10:00:00Z",
        last_memory_write_at: "2026-12-18T11:00:00Z",
        paused_mental_models: 0,
      });
    }
    if (m === "POST" && sub === "/health/llm") {
      return json(200, {
        bank_id: bankId,
        operations: [
          { operation: "retain", ok: true, status: "ok", latency_ms: 120 },
          { operation: "reflect", ok: true, status: "ok", latency_ms: 185 },
        ],
      });
    }
    if (m === "POST" && sub === "/memories") {
      const items = body?.items || [];
      return json(200, {
        success: true,
        bank_id: bankId,
        items_count: items.length,
        is_async: Boolean(body?.async),
        operation_id: body?.async ? "op-retain-1" : null,
      });
    }
    if (m === "POST" && sub === "/memories/recall") {
      return json(200, {
        results: Array.from(memories.values()),
        entities: body?.include?.entities ? { Hindsight: { canonical_name: "Hindsight", observations: [] } } : undefined,
      });
    }
    if (m === "POST" && sub === "/reflect") {
      return json(200, {
        text: "Based on stored facts, Will prefers self-hosted Hindsight.",
        abstained: false,
        based_on: { memories: ["mem-1"] },
        structured_output: body?.response_schema ? { summary: "self-hosted" } : null,
        usage: { input_tokens: 100, output_tokens: 24 },
      });
    }
    if (m === "GET" && sub === "/memories/list") {
      return json(200, { total: memories.size, items: Array.from(memories.values()) });
    }
    if (m === "POST" && sub === "/memories/invalidate") {
      return json(200, { invalidated_count: (body?.memory_ids || []).length, reason: body?.reason || null });
    }
    if (m === "GET" && sub === "/pages/tree") {
      return json(200, { nodes: [{ id: "page-1", name: "Infrastructure", type: "page" }] });
    }
    if (m === "GET" && sub === "/pages/search") {
      return json(200, { results: [{ id: "page-1", name: "Infrastructure", score: 0.92 }] });
    }
    if (m === "GET" && sub === "/pages/page-1") {
      return json(200, { id: "page-1", name: "Infrastructure", content: "# Infrastructure\nSelf-hosted Hindsight on port 8888." });
    }
    if (m === "POST" && sub === "/pages") {
      return json(200, { id: "page-2", name: body?.name, source_query: body?.source_query });
    }
    if (m === "POST" && sub === "/mental-models/page-1/refresh") {
      return json(200, { operation_id: "op-refresh-1", status: "queued" });
    }
    if (m === "GET" && sub === "/directives") {
      return json(200, { items: [{ id: "dir-1", name: "Cite dates", content: "Always include dates", priority: 10, is_active: true, tags: [] }] });
    }
    if (m === "POST" && sub === "/directives") {
      return json(200, { id: "dir-2", name: body?.name, content: body?.content, priority: body?.priority ?? 0, is_active: true, tags: body?.tags ?? [] });
    }
    if (m === "DELETE" && sub === "/directives/dir-2") {
      return json(200, { deleted: true });
    }
    if (m === "GET" && sub === "/operations") {
      return json(200, {
        total: 1,
        operations: [{ id: "op-1", task_type: "retain", status: url.searchParams.get("status") || "failed", items_count: 3, error_message: "429 rate limit", retry_count: 1, created_at: "2026-12-18T09:00:00Z" }],
      });
    }
    if (m === "GET" && sub === "/operations/op-1") {
      return json(200, { id: "op-1", task_type: "retain", status: "failed", items_count: 3, error_message: "429 rate limit", retry_count: 1 });
    }
    if (m === "POST" && sub === "/operations/op-1/retry") {
      return json(200, { operation_id: "op-1", status: "pending" });
    }
    if (m === "DELETE" && sub === "/operations/op-1") {
      return json(200, { operation_id: "op-1", status: "cancelled" });
    }
    if (m === "POST" && sub === "/consolidate") {
      return json(200, { operation_id: "op-cons-1", status: "queued" });
    }
    if (m === "POST" && sub === "/consolidation/recover") {
      return json(200, { recovered: 2, status: "ok" });
    }
    if (m === "GET" && sub === "/documents") {
      return json(200, { total: 1, items: [{ id: "folder/doc-1", tags: ["ops"], memory_unit_count: 5 }] });
    }
    if (m === "GET" && sub === "/documents/folder/doc-1") {
      return json(200, { id: "folder/doc-1", original_text: "Self-hosted runbook", tags: ["ops"] });
    }
    if (m === "POST" && sub === "/documents/folder/doc-1/reprocess") {
      return json(200, { operation_id: "op-reproc-1", status: "queued" });
    }
    if (m === "DELETE" && sub === "/documents/folder/doc-1") {
      return json(200, { deleted: true });
    }
    if (m === "GET" && sub === "/config") {
      return json(200, { bank_id: bankId, config: { retain_extraction_mode: "concise" }, overrides: {} });
    }
    if (m === "PATCH" && sub === "/config") {
      return json(200, { bank_id: bankId, config: { ...body?.updates }, overrides: body?.updates });
    }
    if (m === "GET" && sub === "/llm-requests") {
      return json(200, { total: 1, items: [{ id: "llm-1", operation: "retain", status: url.searchParams.get("status") || "error", provider: "openai", latency_ms: 410 }] });
    }

    return json(404, { detail: `Unhandled route: ${m} ${p}` });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}
