#!/usr/bin/env node
// Local mock Hindsight HTTP server for stdio MCP smoke tests.
// Response shapes follow hindsightai/hindsight hindsight-api-slim/hindsight_api/api/http.py (main, 2026-12-18).
import http from "node:http";

const NGINX_502 =
  "<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>nginx/1.24.0</center>\r\n" +
  "<!-- padding -->".repeat(400) +
  "</body>\r\n</html>\r\n";

export function startMockHindsight({
  requireBearer = null,
  readyStatus = 200,
  mode = "normal", // normal | proxy502 | html200 | stall
  missingBanks = [],
  bigList = 0,
  sessions = "ok", // ok | json404 | html404 | json405 | html405
  rejectMinScores = false,
  status402 = false,
  redirect = null, // { status, location } applied to every request
  headerName = null, // if set, require this request header to equal headerValue
  headerValue = null,
  reflectSources = false,
} = {}) {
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
      rawPath: req.url,
      query: Object.fromEntries(url.searchParams.entries()),
      queryAll: [...url.searchParams.entries()],
      auth: req.headers.authorization || null,
      headers: { ...req.headers },
      body,
    });

    const json = (status, obj) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (mode === "proxy502") {
      res.writeHead(502, { "Content-Type": "text/html" });
      return res.end(NGINX_502);
    }
    if (mode === "html200") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<html><head><title>Sign in - Access</title></head><body>Please log in</body></html>");
    }
    if (mode === "stall") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"items": [');
      return; // never finishes the body
    }

    if (redirect) {
      res.writeHead(redirect.status, { Location: typeof redirect.location === "function" ? redirect.location(req) : redirect.location });
      return res.end();
    }
    if (status402) return json(402, { detail: "Payment required" });
    if (headerName && req.headers[headerName.toLowerCase()] !== headerValue) {
      return json(401, { detail: "missing " + headerName });
    }
    if (requireBearer && !url.pathname.startsWith("/health")) {
      if (req.headers.authorization !== "Bearer " + requireBearer) {
        return json(401, { detail: "Invalid bearer token" });
      }
    }

    const p = url.pathname;
    const m = req.method;

    if (m === "GET" && p === "/health/live") return json(200, { status: "alive" });
    if (m === "GET" && (p === "/health/ready" || p === "/health")) {
      return json(readyStatus, readyStatus === 200 ? { status: "ready", database: "ok" } : { status: "unhealthy", database: "error" });
    }
    if (m === "GET" && (p === "/v1/version" || p === "/version")) {
      return json(200, { api_version: "0.9.5-mock", features: { mcp: true, observations: true, bank_config_api: true, bank_llm_health: true, llm_trace: true } });
    }
    if (m === "GET" && p === "/v1/default/banks") {
      const all = [
        { bank_id: "default", name: "default" },
        { bank_id: "ops", name: "ops" },
        { bank_id: "hermes-will", name: "Hermes" },
      ];
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return json(200, { banks: all.slice(offset, offset + limit), total: all.length, limit, offset });
    }

    const bankMatch = p.match(/^\/v1\/default\/banks\/([^/]+)(\/.*)?$/);
    if (!bankMatch) return json(404, { detail: "Not found: " + p });
    const bankId = decodeURIComponent(bankMatch[1]);
    const sub = bankMatch[2] || "";

    if (m === "PUT" && sub === "") {
      return json(200, {
        bank_id: bankId,
        name: body?.name ?? bankId,
        disposition: {
          skepticism: body?.disposition_skepticism ?? 3,
          literalism: body?.disposition_literalism ?? 3,
          empathy: body?.disposition_empathy ?? 3,
        },
        mission: body?.reflect_mission ?? "",
        background: body?.reflect_mission ?? "",
      });
    }

    if (missingBanks.includes(bankId)) return json(404, { detail: "Bank '" + bankId + "' not found" });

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
      const entitiesDisabled = body?.include && body.include.entities === null;
      return json(200, {
        results: Array.from(memories.values()),
        entities: entitiesDisabled ? null : { Hindsight: { canonical_name: "Hindsight", observations: [] } },
      });
    }
    const sess = sub.match(/^\/sessions\/(.+)$/);
    if (m === "POST" && sess) {
      if (sessions === "json404") return json(404, { detail: "Not Found" });
      if (sessions === "json405") return json(405, { detail: "Method Not Allowed" });
      if (sessions === "html404" || sessions === "html405") {
        res.writeHead(sessions === "html404" ? 404 : 405, { "Content-Type": "text/html" });
        return res.end("<html><head><title>404 Not Found</title></head><body>gateway</body></html>");
      }
      return json(200, {
        thoughts: [{ id: 7, text: "Hindsight thought #7: prefer self-hosted.", source: "doc-1" }],
        checking: true,
      });
    }

    if (m === "POST" && sub === "/reflect") {
      const memories = reflectSources || (body && body.include && body.include.facts)
        ? [{ id: "mem-1", document_id: "doc-1", type: "world", text: "S".repeat(800) }]
        : ["mem-1"];
      return json(200, {
        text: "Based on stored facts, Will prefers self-hosted Hindsight.",
        abstained: false,
        based_on: { memories },
        structured_output: body?.response_schema ? { summary: "self-hosted" } : null,
        usage: { input_tokens: 100, output_tokens: 24 },
      });
    }
    if (m === "GET" && sub === "/memories/list") {
      // Upstream list rows: fact_type (not type) and entities as a comma-separated string.
      if (bigList > 0) {
        const items = Array.from({ length: bigList }, (_, i) => ({
          id: "big-" + i,
          text: "memory " + i + " " + "x".repeat(1500),
          fact_type: "world",
          entities: "Will, Hindsight",
          tags: [],
        }));
        return json(200, { items, total: bigList, limit: bigList, offset: 0 });
      }
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const rows = [
        { id: "mem-1", text: "Will prefers self-hosted Hindsight over cloud memory", context: "preferences", fact_type: "world", entities: "Will, Hindsight", document_id: "doc-1", tags: ["self-hosted"], state: "valid", proof_count: 1 },
        { id: "mem-2", text: "Old hosting provider was X", context: "", fact_type: "experience", entities: "", document_id: "doc-1", tags: [], state: "invalidated", invalidation_reason: "superseded", proof_count: 3 },
      ];
      return json(200, { items: rows.slice(offset, offset + limit), total: 5, limit, offset });
    }
    if (m === "POST" && sub === "/memories/invalidate") {
      const ids = body?.memory_ids || [];
      return json(200, {
        results: ids.map((id, i) => ({ memory_id: id, status: i === 0 ? "invalidated" : id === "obs-1" ? "not_curatable" : "not_found" })),
      });
    }
    if (m === "GET" && sub === "/pages/tree") {
      return json(200, { roots: [{ id: "page-1", name: "Infrastructure", kind: "page", mental_model_id: "mm-1", children: [] }] });
    }
    if (m === "GET" && sub === "/pages/search") {
      if (rejectMinScores && url.searchParams.has("min_scores")) {
        return json(400, { detail: "min_scores is not supported by this server" });
      }
      return json(200, { results: [{ id: "page-1", name: "Infrastructure", score: 0.92 }], total: 1 });
    }
    if (m === "GET" && sub === "/pages/page-1") {
      return json(200, { id: "page-1", name: "Infrastructure", type: "page", description: "Summarize infra", tags: [], timestamp: null, body: "# Infrastructure", markdown: "---\nid: page-1\n---\n# Infrastructure\nSelf-hosted Hindsight on port 8888." });
    }
    if (m === "POST" && sub === "/pages") {
      return json(201, { page_id: "page-2", mental_model_id: "mm-2", operation_id: "op-page-2" });
    }
    if (m === "POST" && sub === "/mental-models/mm-1/refresh") {
      return json(200, { operation_id: "op-refresh-1", status: "queued" });
    }
    if (m === "GET" && sub === "/directives") {
      const all = [
        { id: "dir-1", bank_id: bankId, name: "Cite dates", content: "Always include dates", priority: 10, is_active: true, tags: [] },
        { id: "dir-0", bank_id: bankId, name: "Old rule", content: "Deprecated", priority: 0, is_active: false, tags: [] },
      ];
      const items = url.searchParams.get("active_only") === "false" ? all : all.filter((d) => d.is_active);
      return json(200, { items, total: items.length, limit: 1000, offset: 0 });
    }
    if (m === "POST" && sub === "/directives") {
      return json(200, { id: "dir-2", name: body?.name, content: body?.content, priority: body?.priority ?? 0, is_active: true, tags: body?.tags ?? [] });
    }
    if (m === "DELETE" && sub === "/directives/dir-2") {
      return json(200, { success: true });
    }
    if (m === "GET" && sub === "/operations") {
      return json(200, {
        bank_id: bankId,
        total: 1,
        limit: 25,
        offset: 0,
        operations: [{ id: "op-1", task_type: "retain", status: url.searchParams.get("status") || "failed", items_count: 3, error_message: "429 rate limit", retry_count: 1, created_at: "2026-12-18T09:00:00Z", started_at: "2026-12-18T09:00:05Z", next_retry_at: null }],
      });
    }
    if (m === "GET" && sub === "/operations/op-1") {
      return json(200, { operation_id: "op-1", operation_type: "retain", status: "failed", error_message: "429 rate limit", retry_count: 1, completed_at: "2026-12-18T09:01:00Z" });
    }
    if (m === "POST" && sub === "/operations/op-1/retry") {
      return json(200, { success: true, message: "retried", operation_id: "op-1" });
    }
    if (m === "DELETE" && sub === "/operations/op-1") {
      return json(200, { success: true, message: "cancelled", operation_id: "op-1" });
    }
    if (m === "POST" && sub === "/consolidate") {
      return json(200, { operation_id: "op-cons-1", deduplicated: false });
    }
    if (m === "POST" && sub === "/consolidation/recover") {
      return json(200, { retried_count: 2 });
    }
    if (m === "GET" && sub === "/documents") {
      return json(200, { total: 1, items: [{ id: "folder/doc-1", tags: ["ops"], memory_unit_count: 5 }], limit: 25, offset: 0 });
    }
    // Document ids may contain slashes, spaces, and other reserved characters ({document_id:path}).
    const docMatch = sub.match(/^\/documents\/(.+?)(\/reprocess)?$/);
    if (docMatch) {
      const docId = decodeURIComponent(docMatch[1]);
      const reprocess = Boolean(docMatch[2]);
      if (docId !== "folder/doc-1" && docId !== "notes/q4 plan #1.md") return json(404, { detail: "Document not found" });
      if (m === "GET" && !reprocess) return json(200, { id: docId, bank_id: bankId, original_text: "Self-hosted runbook", tags: ["ops"], memory_unit_count: 5 });
      if (m === "POST" && reprocess) return json(200, { success: true, operation_id: "op-reproc-1", items_count: 1 });
      if (m === "DELETE" && !reprocess) return json(200, { success: true, document_id: docId, memory_units_deleted: 5 });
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

    return json(404, { detail: "Unhandled route: " + m + " " + p });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: "http://127.0.0.1:" + addr.port,
        requests,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
      });
    });
  });
}
