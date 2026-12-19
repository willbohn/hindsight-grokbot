#!/usr/bin/env node
// Hindsight Memory MCP server: zero-dependency stdio JSON-RPC (MCP) client for self-hosted Hindsight.
// Endpoints and schemas verified against vectorize-io/hindsight hindsight-api-slim/hindsight_api/api/http.py.

const SERVER_NAME = "hindsight-memory";
const SERVER_VERSION = "0.2.0";
const DEFAULT_API_URL = "http://localhost:8888";
const DEFAULT_BANK_ID = "default";
const DEFAULT_TIMEOUT_SECS = 30;
const DEFAULT_MAX_RESPONSE_CHARS = 60000;
const MAX_ERROR_DETAIL_CHARS = 500;
// MCP protocol revisions this server knows. initialize echoes the client's revision when
// supported; otherwise it answers with the newest revision the server supports.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// ---------- config ----------
function envValue(name) {
  const v = process.env[name];
  if (v == null) return undefined;
  const t = v.trim();
  // Unexpanded ${VAR} placeholder means the MCP host did not substitute it.
  if (!t || /^\$\{[^}]+\}$/.test(t)) return undefined;
  return t;
}

function getConfig() {
  const apiUrl = normalizeApiUrl(envValue("HINDSIGHT_API_URL") || DEFAULT_API_URL);
  const bankId = envValue("HINDSIGHT_BANK_ID") || DEFAULT_BANK_ID;
  const apiKey = envValue("HINDSIGHT_API_KEY");
  const rawTimeout = envValue("HINDSIGHT_TIMEOUT_SECS") || envValue("HINDSIGHT_TIMEOUT");
  const timeoutSecs = rawTimeout && Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0
    ? Number(rawTimeout)
    : DEFAULT_TIMEOUT_SECS;
  const rawTags = envValue("HINDSIGHT_RETAIN_TAGS");
  const defaultRetainTags = rawTags
    ? rawTags.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const defaultRetainContext = envValue("HINDSIGHT_RETAIN_CONTEXT");
  const rawMax = envValue("HINDSIGHT_MAX_RESPONSE_CHARS");
  const maxResponseChars = rawMax && Number.isFinite(Number(rawMax)) && Number(rawMax) >= 2000
    ? Math.floor(Number(rawMax))
    : DEFAULT_MAX_RESPONSE_CHARS;
  return { apiUrl, bankId, apiKey, timeoutSecs, defaultRetainTags, defaultRetainContext, maxResponseChars };
}

// Accepts bare hosts ("hindsight.tailnet:8888" -> http://...), strips trailing slashes and
// query/hash, and strips a trailing "/mcp" or "/mcp/<bank>" path copied from a built-in MCP URL.
function normalizeApiUrl(raw) {
  let u = String(raw).trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = "http://" + u;
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    throw new ToolError("config", `HINDSIGHT_API_URL is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError("config", `HINDSIGHT_API_URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  let path = parsed.pathname.replace(/\/+$/, "");
  path = path.replace(/\/mcp(?:\/[^/]*)?\/?$/, "");
  return parsed.origin + path;
}

class ToolError extends Error {
  constructor(category, message, details) {
    super(message);
    this.category = category;
    this.details = details;
  }
}

function encodeSegment(s) {
  return encodeURIComponent(String(s));
}

function encodeDocPath(docId) {
  return String(docId)
    .split("/")
    .map((seg) => (seg === "." ? "%2E" : seg === ".." ? "%2E%2E" : encodeURIComponent(seg)))
    .join("/");
}

function resolveBank(args, cfg) {
  const b = args && typeof args.bank_id === "string" && args.bank_id.trim() ? args.bank_id.trim() : cfg.bankId;
  if (!b) throw new ToolError("invalid_args", "bank_id is required");
  return b;
}

function buildQuery(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== null && item !== "") qs.append(k, String(item));
      }
    } else {
      qs.set(k, String(v));
    }
  }
  const s = qs.toString();
  return s ? "?" + s : "";
}

function clip(s, n = MAX_ERROR_DETAIL_CHARS) {
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + `… [${t.length} chars total]` : t;
}

function looksLikeHtml(text, contentType) {
  return /text\/html/i.test(contentType || "") || /^\s*(<!doctype html|<html|<head|<body)/i.test(text || "");
}

function htmlTitle(text) {
  const m = /<title[^>]*>([^<]*)<\/title>/i.exec(text || "") || /<h1[^>]*>([^<]*)<\/h1>/i.exec(text || "");
  return m ? m[1].trim() : "";
}

function networkHint(code, apiUrl) {
  switch (code) {
    case "ECONNREFUSED":
      return "Connection refused: is the Hindsight API running and listening on this host/port (default 8888)? In Docker, check the published port and that the container is up (`docker ps`).";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Host name did not resolve: check HINDSIGHT_API_URL spelling, DNS, or Tailscale/MagicDNS connectivity.";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "Host unreachable: check the network route, VPN, or Tailscale connection to the Hindsight host.";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "Connection timed out: check firewall rules, reverse proxy, or Tailscale ACLs between this host and Hindsight.";
    case "UND_ERR_SOCKET":
      return "Connection closed before a response: the host may be down, the port may not be the Hindsight API, or a proxy/tunnel in between dropped it. Check HINDSIGHT_API_URL and that Hindsight is running.";
    case "ECONNRESET":
      return "Connection reset by the server or a proxy: check reverse-proxy logs and whether Hindsight restarted.";
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "TLS certificate problem: fix the reverse-proxy certificate, or use a trusted certificate (e.g. Tailscale HTTPS).";
    default:
      return `Check that Hindsight is reachable at ${apiUrl} from the machine running this MCP server (HINDSIGHT_API_URL).`;
  }
}

async function hsFetch(cfg, method, path, { query, body, timeoutSecs } = {}) {
  const url = cfg.apiUrl + path + buildQuery(query);
  const headers = { Accept: "application/json" };
  if (cfg.apiKey) headers.Authorization = "Bearer " + cfg.apiKey;
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const controller = new AbortController();
  const secs = timeoutSecs || cfg.timeoutSecs;
  const ms = Math.round(secs * 1000);
  // The timer stays armed until the body is fully read, so a stalled body also times out.
  const timer = setTimeout(() => controller.abort(), ms);
  const timeoutError = () =>
    new ToolError(
      "timeout",
      `Hindsight request timed out after ${ms}ms: ${method} ${path}. The server may be busy (LLM-backed retain/reflect/consolidation can be slow); retry, use async=true for retain, or raise HINDSIGHT_TIMEOUT_SECS.`
    );
  let res;
  let text;
  try {
    try {
      res = await fetch(url, { method, headers, body: payload, signal: controller.signal, redirect: "follow" });
    } catch (err) {
      if (controller.signal.aborted) throw timeoutError();
      // Walk the cause chain: proxies/tunnels may wrap the underlying socket error.
      let code = err?.code || "";
      for (let c = err?.cause, depth = 0; c && depth < 5; c = c.cause, depth++) {
        if (c.code && (!code || code.startsWith("UND_ERR"))) code = c.code;
      }
      if (!code && err?.cause?.code) code = err.cause.code;
      const causeMsg = err?.cause?.message && err.cause.message !== err.message ? ` (${err.cause.message})` : "";
      throw new ToolError(
        "network",
        `Cannot reach Hindsight at ${cfg.apiUrl}: ${err && err.message ? err.message : String(err)}${code ? ` [${code}]` : ""}${causeMsg}. ${networkHint(code, cfg.apiUrl)}`,
        code ? { code } : undefined
      );
    }
    try {
      text = await res.text();
    } catch (err) {
      if (controller.signal.aborted) throw timeoutError();
      throw new ToolError("network", `Hindsight connection dropped while reading the response to ${method} ${path}: ${err && err.message ? err.message : String(err)}`);
    }
  } finally {
    clearTimeout(timer);
  }

  const contentType = res.headers.get("content-type") || "";
  let data = null;
  let parsedJson = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsedJson = true;
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    let detail;
    if (parsedJson && data && typeof data === "object") {
      detail = data.detail ?? data.message ?? data.error ?? JSON.stringify(data);
    } else if (text && looksLikeHtml(text, contentType)) {
      const title = htmlTitle(text);
      detail = `non-JSON HTML response${title ? ` ("${clip(title, 120)}")` : ""}`;
    } else if (text) {
      detail = clip(text);
    }
    const msg = clip(typeof detail === "string" ? detail : JSON.stringify(detail));
    const status = res.status;
    let category =
      status === 401 || status === 403 ? "auth"
      : status === 404 ? "not_found"
      : status === 400 || status === 422 ? "validation"
      : status === 409 ? "conflict"
      : status === 502 || status === 503 || status === 504 ? "unavailable"
      : "upstream";
    let hint = "";
    if (category === "auth") {
      hint = cfg.apiKey
        ? " Hint: HINDSIGHT_API_KEY was sent but rejected — check it matches the server's API key (HINDSIGHT_API_TENANT_API_KEY)."
        : " Hint: the server requires authentication but HINDSIGHT_API_KEY is not set — set it to the server's API key.";
    } else if (status === 404) {
      hint = " Hint: check the bank_id / resource id. A bank that was never written to does not exist yet — it is created by the first hindsight_retain or by hindsight_setup_bank.";
    } else if (status === 502 || status === 503 || status === 504) {
      hint = parsedJson
        ? " Hint: Hindsight reported it is not ready (often the database is unreachable) — run hindsight_health."
        : " Hint: a reverse proxy (nginx/Caddy/Cloudflare/Tailscale) could not reach Hindsight — check that the Hindsight container is running and the proxy upstream is correct.";
    } else if (status >= 300 && status < 400) {
      hint = ` Hint: redirect to ${res.headers.get("location") || "another URL"} — point HINDSIGHT_API_URL at the final URL (e.g. https instead of http).`;
      category = "upstream";
    } else if (!parsedJson && text && looksLikeHtml(text, contentType)) {
      hint = " Hint: an HTML page came back instead of the Hindsight API — check HINDSIGHT_API_URL (wrong port, control-plane UI on 9999, or an auth proxy login page).";
    }
    throw new ToolError(category, `Hindsight ${method} ${path} failed (${status}): ${msg || res.statusText || "HTTP " + status}.${hint}`, {
      status,
      ...(parsedJson ? { data } : {}),
    });
  }

  if (text && !parsedJson) {
    const html = looksLikeHtml(text, contentType);
    throw new ToolError(
      "bad_response",
      `Hindsight ${method} ${path} returned HTTP ${res.status} with a non-JSON ${html ? "HTML " : ""}body${html && htmlTitle(text) ? ` ("${clip(htmlTitle(text), 120)}")` : ""}: ${clip(text, 200)}. Hint: HINDSIGHT_API_URL probably points at a reverse proxy, login page, or the control-plane UI instead of the Hindsight API (default port 8888).`,
      { status: res.status, content_type: contentType }
    );
  }
  if (res.redirected && !parsedJson && !text) {
    return null;
  }
  return data;
}

// ---------- domain shapers ----------
function shapeMemory(m) {
  if (!m || typeof m !== "object") return m;
  const out = {
    id: m.id ?? null,
    text: m.text ?? "",
    // /memories/list rows name the fact type `fact_type`; recall results use `type`.
    type: m.type ?? m.fact_type ?? null,
    context: m.context ?? null,
    // /memories/list returns entities as a comma-separated string; recall returns an array.
    entities: Array.isArray(m.entities)
      ? m.entities
      : typeof m.entities === "string" && m.entities.trim()
        ? m.entities.split(",").map((e) => e.trim()).filter(Boolean)
        : [],
    tags: m.tags ?? [],
    occurred_start: m.occurred_start ?? null,
    occurred_end: m.occurred_end ?? null,
    mentioned_at: m.mentioned_at ?? null,
    document_id: m.document_id ?? null,
  };
  if (m.state && m.state !== "valid") out.state = m.state;
  if (m.invalidation_reason) out.invalidation_reason = m.invalidation_reason;
  if (m.proof_count != null && m.proof_count > 1) out.proof_count = m.proof_count;
  return out;
}

function shapeOperation(op) {
  if (!op || typeof op !== "object") return op;
  return {
    id: op.id ?? op.operation_id ?? null,
    task_type: op.task_type ?? op.operation_type ?? null,
    status: op.status ?? null,
    items_count: op.items_count ?? null,
    document_id: op.document_id ?? null,
    error_message: op.error_message ?? null,
    retry_count: op.retry_count ?? 0,
    created_at: op.created_at ?? null,
    updated_at: op.updated_at ?? null,
    ...(op.started_at ? { started_at: op.started_at } : {}),
    ...(op.completed_at ? { completed_at: op.completed_at } : {}),
    ...(op.next_retry_at ? { next_retry_at: op.next_retry_at } : {}),
    ...(op.mental_model_id ? { mental_model_id: op.mental_model_id } : {}),
    ...(op.progress ? { progress: op.progress } : {}),
  };
}

function shapeDirective(d) {
  if (!d || typeof d !== "object") return d;
  return {
    id: d.id ?? null,
    name: d.name ?? null,
    content: d.content ?? "",
    priority: d.priority ?? 0,
    is_active: d.is_active ?? true,
    tags: d.tags ?? [],
  };
}

// ---------- tool definitions ----------
const READ_ANNOT = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_ANNOT = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE_ANNOT = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const BANK_PROP = {
  type: "string",
  description: "Optional Hindsight bank ID (defaults to HINDSIGHT_BANK_ID or 'default').",
};

const TOOLS = [
  // --- Core Memory ---
  {
    name: "hindsight_retain",
    description:
      "Store one or more memories into Hindsight with automatic entity extraction, temporal indexing, and optional tags/context/document_id. Set async=true for background ingestion on large batches.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        content: { type: "string", description: "Memory text to store (for a single item). Use 'items' for batch retain." },
        context: { type: "string", description: "Optional context label (e.g. 'preferences', 'project:x', 'correction')." },
        timestamp: { type: "string", description: "Optional ISO-8601 timestamp when the event occurred." },
        document_id: { type: "string", description: "Optional source document/session ID for grouping or later replacement/reprocessing." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags for scoped recall and mental models." },
        metadata: { type: "object", additionalProperties: { type: "string" }, description: "Optional string key/value metadata." },
        observation_scopes: {
          description:
            "Optional observation scoping for consolidation: 'per_tag', 'combined', 'all_combinations', 'shared', or explicit tag lists like [[\"project:x\"]].",
          oneOf: [
            { type: "string", enum: ["per_tag", "combined", "all_combinations", "shared"] },
            { type: "array", items: { type: "array", items: { type: "string" } } },
          ],
        },
        strategy: { type: "string", description: "Optional named retain strategy configured on the bank." },
        update_mode: { type: "string", enum: ["replace", "append"], description: "When document_id already exists: 'replace' or 'append'." },
        items: {
          type: "array",
          description: "Batch of MemoryItem objects ({ content, context?, timestamp?, document_id?, tags?, metadata?, observation_scopes?, strategy?, update_mode? }). Overrides top-level 'content'.",
          items: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
        },
        async: { type: "boolean", description: "If true, enqueue retention asynchronously and return an operation_id (default false)." },
        document_tags: { type: "array", items: { type: "string" }, description: "Optional tags applied to all items in the request." },
      },
    },
  },
  {
    name: "hindsight_recall",
    description:
      "Search Hindsight memory using semantic similarity, entity graph spreading activation, and temporal ranking. Prefer this for fast factual lookups. temporal_window boosts memories dated inside the window; it does not exclude others.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        query: { type: "string", description: "Natural-language search query." },
        types: {
          type: "array",
          items: { type: "string", enum: ["world", "experience", "observation"] },
          description: "Optional fact types to include (defaults to all).",
        },
        budget: { type: "string", enum: ["low", "mid", "high"], description: "Retrieval thoroughness budget (default 'mid')." },
        max_tokens: { type: "integer", description: "Maximum tokens of recalled facts (default 4096)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tag filter." },
        tags_match: {
          type: "string",
          enum: ["any", "all", "any_strict", "all_strict"],
          description: "Tag matching mode (default 'any').",
        },
        temporal_window: {
          type: "object",
          properties: {
            start: { type: "string", description: "ISO-8601 inclusive start." },
            end: { type: "string", description: "ISO-8601 inclusive end." },
          },
          description: "Optional temporal ranking window (boosts, does not filter).",
        },
        query_timestamp: {
          type: "string",
          description: "Optional ISO-8601 anchor time for relative dates ('last week') and recency scoring.",
        },
        prefer_observations: {
          type: "boolean",
          description: "When true, let consolidated observations supersede raw facts they were built from to avoid duplicates.",
        },
        include_entities: {
          type: "boolean",
          description: "Include resolved entity summaries (server default true). Set false for a leaner response.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "hindsight_reflect",
    description:
      "Synthesize an answer across memories, observations, mental models, and directives using Hindsight's LLM reflection engine. Use for higher-level questions, patterns, or summaries.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        query: { type: "string", description: "Question or synthesis prompt." },
        budget: { type: "string", enum: ["low", "mid", "high"], description: "Reflection depth budget (default 'low')." },
        context: { type: "string", description: "Optional extra situational context for reflection." },
        max_tokens: { type: "integer", description: "Maximum tokens in the synthesized response (default 4096)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tag filter." },
        tags_match: { type: "string", enum: ["any", "all", "any_strict", "all_strict"] },
        fact_types: { type: "array", items: { type: "string", enum: ["world", "experience", "observation"] } },
        abstain: { type: "boolean", description: "If true, allow Hindsight to abstain cleanly when memory lacks evidence." },
        apply_all_directives: { type: "boolean", description: "Whether to inject all active bank directives." },
        response_schema: { type: "object", description: "Optional JSON Schema for structured_output." },
      },
      required: ["query"],
    },
  },
  {
    name: "hindsight_list_memories",
    description:
      "List or audit raw memory units in a bank with pagination, substring search (q), fact type, consolidation_state, document_id, tags, or date range.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        q: { type: "string", description: "Optional substring filter." },
        type: { type: "string", enum: ["world", "experience", "observation"] },
        consolidation_state: { type: "string", description: "Optional consolidation state filter (e.g. 'pending', 'consolidated', 'failed')." },
        state: { type: "string", description: "Optional memory validity state filter." },
        document_id: { type: "string" },
        entity_id: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        tags_match: { type: "string", enum: ["any", "all", "any_strict", "all_strict"] },
        start_date: { type: "string", description: "ISO-8601 inclusive start." },
        end_date: { type: "string", description: "ISO-8601 exclusive end." },
        limit: { type: "integer", description: "Max rows (default 50, max 1000)." },
        offset: { type: "integer", description: "Pagination offset (default 0)." },
      },
    },
  },
  {
    name: "hindsight_invalidate_memories",
    description:
      "Soft-invalidate wrong, duplicate, or obsolete world/experience memory IDs (up to 1000 per call) with an audit reason so they stop polluting recall and consolidation. Reversible per memory on the server; observations cannot be invalidated.",
    annotations: DESTRUCTIVE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        memory_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "UUIDs of world/experience memories to invalidate.",
        },
        reason: { type: "string", description: "Audit reason (e.g. 'superseded', 'duplicate', 'incorrect')." },
      },
      required: ["memory_ids"],
    },
  },

  // --- Knowledge Base: Pages, Mental Models & Directives ---
  {
    name: "hindsight_list_pages",
    description: "Return the full tree of living knowledge-base pages and folders in a bank.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: { bank_id: BANK_PROP },
    },
  },
  {
    name: "hindsight_search_pages",
    description: "Hybrid BM25 + vector search across a bank's living pages.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        query: { type: "string", description: "Search query." },
        limit: { type: "integer", description: "Max pages to return (default 10, max 50)." },
      },
      required: ["query"],
    },
  },
  {
    name: "hindsight_read_page",
    description: "Read a single living page in full by page_id.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        page_id: { type: "string", description: "Page ID from hindsight_list_pages or hindsight_search_pages." },
      },
      required: ["page_id"],
    },
  },
  {
    name: "hindsight_create_page",
    description:
      "Create a living knowledge page (backed by a Hindsight mental model) from a name and source_query. Omit 'tags' unless you intentionally want to restrict the page to memories carrying those exact tags.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        name: { type: "string", description: "Human-readable page title." },
        source_query: { type: "string", description: "Prompt/question Hindsight uses to synthesize and refresh this page." },
        parent_id: { type: "string", description: "Optional parent folder node ID." },
        tags: { type: "array", items: { type: "string" }, description: "Optional scoping tags (filters which memories build this page)." },
        max_tokens: { type: "integer", description: "Max tokens (256-8192)." },
      },
      required: ["name", "source_query"],
    },
  },
  {
    name: "hindsight_refresh_mental_model",
    description: "Trigger an asynchronous refresh of a mental model or living page so it incorporates recent memories.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        mental_model_id: { type: "string", description: "Mental model ID, or a page's mental_model_id (from hindsight_create_page / page tree)." },
        mode: { type: "string", enum: ["full"], description: "Optional: 'full' regenerates the content from scratch this once (clears drift from delta refreshes). Omit to use the model's configured trigger mode." },
      },
      required: ["mental_model_id"],
    },
  },
  {
    name: "hindsight_directives",
    description:
      "Manage bank directives (persistent hard rules injected into Hindsight reflect prompts): list (active only unless include_inactive=true), create, or delete.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["list", "create", "delete"], description: "Operation to perform." },
        directive_id: { type: "string", description: "Required for action='delete'." },
        name: { type: "string", description: "Required for action='create'." },
        content: { type: "string", description: "Directive rule text. Required for action='create'." },
        priority: { type: "integer", description: "Optional priority (higher runs first)." },
        is_active: { type: "boolean", description: "Whether active (default true)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags scoping the directive." },
        include_inactive: { type: "boolean", description: "For action='list': also return inactive directives (default false)." },
      },
      required: ["action"],
    },
  },

  // --- Self-Hosted Maintenance, Diagnostics & TLC ---
  {
    name: "hindsight_health",
    description:
      "Run a comprehensive self-hosted health check: liveness (/health/live), DB readiness (/health/ready), API version & feature flags (/v1/version), bank stats, and optional live LLM provider probe (check_llm=true).",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        include_stats: { type: "boolean", description: "Include bank stats in the health report (default true)." },
        check_llm: {
          type: "boolean",
          description: "If true, also call POST /health/llm to probe retain/consolidation/reflect LLM connectivity (makes a minimal real provider call; default false).",
        },
      },
    },
  },
  {
    name: "hindsight_list_banks",
    description: "List memory banks on the self-hosted Hindsight instance (paginated, most recently written first).",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Optional case-insensitive substring filter on bank ID or name." },
        limit: { type: "integer", description: "Max banks (default 100, server max 1000)." },
        offset: { type: "integer", description: "Pagination offset." },
      },
    },
  },
  {
    name: "hindsight_bank_stats",
    description:
      "Inspect a bank's health metrics: node/link/document/observation counts, pending & failed operations, pending & failed consolidation, last_consolidated_at, last_memory_write_at, and paused mental models.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: { bank_id: BANK_PROP },
    },
  },
  {
    name: "hindsight_operations",
    description:
      "Inspect and heal the self-hosted async worker queue: list operations (filter by status: 'pending', 'processing', 'completed', 'failed', 'cancelled'), get one operation, retry a failed operation, or cancel a stuck operation.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["list", "get", "retry", "cancel"], description: "Queue action." },
        operation_id: { type: "string", description: "Required for get, retry, cancel." },
        status: { type: "string", description: "Optional status filter for action='list' (e.g. 'failed', 'pending')." },
        type: { type: "string", description: "Optional task type filter for action='list'." },
        limit: { type: "integer", description: "Max rows for action='list' (default 25)." },
        offset: { type: "integer", description: "Pagination offset for action='list'." },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_consolidate",
    description:
      "Maintain observation synthesis on a self-hosted bank: action='trigger' queues consolidation of pending memories, or action='recover' resets memories whose consolidation permanently failed so the next run retries them.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["trigger", "recover"], description: "'trigger' to run consolidation, 'recover' to unstick wedged consolidation." },
        observation_scopes: {
          type: "array",
          items: { type: "array", items: { type: "string" } },
          description: "Optional tag scopes for action='trigger' (each scope is a list of tags).",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_documents",
    description:
      "Audit and maintain ingested documents in a bank: list, get, reprocess (re-run extraction after model/prompt upgrades), or delete (destructive).",
    annotations: DESTRUCTIVE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["list", "get", "reprocess", "delete"] },
        document_id: { type: "string", description: "Required for get, reprocess, delete." },
        q: { type: "string", description: "Optional search filter for action='list'." },
        tags: { type: "array", items: { type: "string" } },
        limit: { type: "integer", description: "Max rows for action='list' (default 25)." },
        offset: { type: "integer" },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_bank_config",
    description:
      "Inspect or tune per-bank Hindsight configuration (resolved config + bank overrides), e.g. reflect_mission, retain_mission, observations_mission, disposition_*, retain_extraction_mode, retain_custom_instructions. GET always works; PATCH requires HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true on the server.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["get", "update"] },
        updates: {
          type: "object",
          description: "Key/value config overrides for action='update' (Python field names or HINDSIGHT_API_* env names).",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_setup_bank",
    description:
      "Bootstrap or update a memory bank: creates the bank if missing (idempotent) and optionally sets its display name, reflect_mission, retain_mission, observations_mission, and disposition (skepticism/literalism/empathy, 1-5). Then reports the bank's stats.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        name: { type: "string", description: "Optional display label for the bank." },
        reflect_mission: { type: "string", description: "Optional mission steering hindsight_reflect (who the agent is, what to prioritise)." },
        retain_mission: { type: "string", description: "Optional mission steering what retain extracts." },
        observations_mission: { type: "string", description: "Optional mission steering consolidation into observations." },
        disposition_skepticism: { type: "integer", minimum: 1, maximum: 5 },
        disposition_literalism: { type: "integer", minimum: 1, maximum: 5 },
        disposition_empathy: { type: "integer", minimum: 1, maximum: 5 },
      },
    },
  },
  {
    name: "hindsight_llm_requests",
    description:
      "Inspect recent LLM calls made by the self-hosted Hindsight server (latency, token usage, provider, status/errors) to diagnose slowness, cost spikes, or provider failures.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        status: { type: "string", enum: ["success", "error"], description: "Filter by call outcome." },
        operation: { type: "string", description: "Filter by operation (e.g. 'retain', 'reflect', 'consolidation')." },
        provider: { type: "string", description: "Filter by LLM provider." },
        trace_id: { type: "string", description: "Filter to one operation trace." },
        document_id: { type: "string", description: "Filter to calls for a specific document." },
        limit: { type: "integer", description: "Max rows (default 25)." },
        offset: { type: "integer" },
      },
    },
  },
];

// ---------- tool handlers ----------
async function runTool(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const cfg = getConfig();

  switch (name) {
    case "hindsight_retain": {
      const bank = resolveBank(args, cfg);
      let items;
      if (Array.isArray(args.items) && args.items.length > 0) {
        items = args.items.map((it) => {
          if (!it || typeof it.content !== "string" || !it.content.trim()) {
            throw new ToolError("invalid_args", "Each item in 'items' must have a non-empty string 'content'");
          }
          const mergedTags = Array.isArray(it.tags) ? it.tags : (cfg.defaultRetainTags.length ? cfg.defaultRetainTags : undefined);
          const item = { content: it.content };
          if (it.context ?? cfg.defaultRetainContext) item.context = it.context ?? cfg.defaultRetainContext;
          if (it.timestamp) item.timestamp = it.timestamp;
          if (it.document_id) item.document_id = it.document_id;
          if (mergedTags) item.tags = mergedTags;
          if (it.metadata) item.metadata = it.metadata;
          if (it.observation_scopes) item.observation_scopes = it.observation_scopes;
          if (it.strategy) item.strategy = it.strategy;
          if (it.update_mode) item.update_mode = it.update_mode;
          return item;
        });
      } else {
        if (typeof args.content !== "string" || !args.content.trim()) {
          throw new ToolError("invalid_args", "Provide either 'content' (non-empty string) or 'items' (non-empty array)");
        }
        const item = { content: args.content };
        const ctx = args.context ?? cfg.defaultRetainContext;
        if (ctx) item.context = ctx;
        if (args.timestamp) item.timestamp = args.timestamp;
        if (args.document_id) item.document_id = args.document_id;
        const tags = Array.isArray(args.tags) ? args.tags : (cfg.defaultRetainTags.length ? cfg.defaultRetainTags : undefined);
        if (tags) item.tags = tags;
        if (args.metadata) item.metadata = args.metadata;
        if (args.observation_scopes) item.observation_scopes = args.observation_scopes;
        if (args.strategy) item.strategy = args.strategy;
        if (args.update_mode) item.update_mode = args.update_mode;
        items = [item];
      }
      const body = { items, async: Boolean(args.async) };
      if (Array.isArray(args.document_tags) && args.document_tags.length > 0) body.document_tags = args.document_tags;
      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories`, { body });
      return {
        success: Boolean(data?.success ?? true),
        bank_id: data?.bank_id ?? bank,
        items_count: data?.items_count ?? items.length,
        is_async: Boolean(data?.is_async ?? args.async),
        operation_id: data?.operation_id ?? null,
        operation_ids: data?.operation_ids ?? null,
        usage: data?.usage ?? null,
      };
    }

    case "hindsight_recall": {
      const bank = resolveBank(args, cfg);
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new ToolError("invalid_args", "'query' is required");
      }
      const body = {
        query: args.query,
        budget: args.budget || "mid",
        max_tokens: args.max_tokens || 4096,
      };
      if (Array.isArray(args.types) && args.types.length > 0) body.types = args.types;
      if (Array.isArray(args.tags) && args.tags.length > 0) body.tags = args.tags;
      if (args.tags_match) body.tags_match = args.tags_match;
      if (args.temporal_window) body.temporal_window = args.temporal_window;
      if (args.query_timestamp) body.query_timestamp = args.query_timestamp;
      if (typeof args.prefer_observations === "boolean") body.prefer_observations = args.prefer_observations;
      if (args.include_entities === true) body.include = { entities: { max_tokens: 500 } };
      else if (args.include_entities === false) body.include = { entities: null };

      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories/recall`, { body });
      const results = Array.isArray(data?.results) ? data.results.map(shapeMemory) : [];
      const out = { bank_id: bank, count: results.length, results };
      if (args.include_entities !== false && data?.entities && Object.keys(data.entities).length) out.entities = data.entities;
      return out;
    }

    case "hindsight_reflect": {
      const bank = resolveBank(args, cfg);
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new ToolError("invalid_args", "'query' is required");
      }
      const body = {
        query: args.query,
        budget: args.budget || "low",
        max_tokens: args.max_tokens || 4096,
      };
      if (args.context) body.context = args.context;
      if (Array.isArray(args.tags) && args.tags.length > 0) body.tags = args.tags;
      if (args.tags_match) body.tags_match = args.tags_match;
      if (Array.isArray(args.fact_types) && args.fact_types.length > 0) body.fact_types = args.fact_types;
      if (typeof args.abstain === "boolean") body.abstain = args.abstain;
      if (typeof args.apply_all_directives === "boolean") body.apply_all_directives = args.apply_all_directives;
      if (args.response_schema) body.response_schema = args.response_schema;

      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/reflect`, {
        body,
        timeoutSecs: Math.max(cfg.timeoutSecs, 60),
      });
      return {
        bank_id: bank,
        text: data?.text ?? "",
        abstained: Boolean(data?.abstained ?? false),
        based_on: data?.based_on ?? null,
        structured_output: data?.structured_output ?? null,
        usage: data?.usage ?? null,
      };
    }

    case "hindsight_list_memories": {
      const bank = resolveBank(args, cfg);
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/memories/list`, {
        query: {
          q: args.q,
          type: args.type,
          consolidation_state: args.consolidation_state,
          state: args.state,
          document_id: args.document_id,
          entity_id: args.entity_id,
          tags: args.tags,
          tags_match: args.tags_match,
          start_date: args.start_date,
          end_date: args.end_date,
          limit: args.limit ?? 50,
          offset: args.offset ?? 0,
        },
      });
      const items = Array.isArray(data?.items) ? data.items.map(shapeMemory) : [];
      const offset = args.offset ?? 0;
      const total = data?.total ?? items.length;
      const out = { bank_id: bank, total, count: items.length, offset, items };
      if (items.length > 0 && offset + items.length < total) out.next_offset = offset + items.length;
      return out;
    }

    case "hindsight_invalidate_memories": {
      const bank = resolveBank(args, cfg);
      if (!Array.isArray(args.memory_ids) || args.memory_ids.length === 0) {
        throw new ToolError("invalid_args", "'memory_ids' must be a non-empty array");
      }
      const body = { memory_ids: args.memory_ids };
      if (args.reason) body.reason = args.reason;
      if (args.memory_ids.length > 1000) {
        throw new ToolError("invalid_args", "'memory_ids' accepts at most 1000 IDs per call");
      }
      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories/invalidate`, { body });
      const results = Array.isArray(data?.results) ? data.results : [];
      const summary = {};
      for (const r of results) summary[r?.status ?? "unknown"] = (summary[r?.status ?? "unknown"] || 0) + 1;
      return { bank_id: bank, summary, results, ...(data && !Array.isArray(data?.results) ? data : {}) };
    }

    case "hindsight_list_pages": {
      const bank = resolveBank(args, cfg);
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/pages/tree`);
      return { bank_id: bank, tree: data };
    }

    case "hindsight_search_pages": {
      const bank = resolveBank(args, cfg);
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new ToolError("invalid_args", "'query' is required");
      }
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/pages/search`, {
        query: { q: args.query, limit: args.limit ?? 10 },
      });
      return { bank_id: bank, ...data };
    }

    case "hindsight_read_page": {
      const bank = resolveBank(args, cfg);
      if (!args.page_id) throw new ToolError("invalid_args", "'page_id' is required");
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/pages/${encodeSegment(args.page_id)}`);
      return { bank_id: bank, page: data };
    }

    case "hindsight_create_page": {
      const bank = resolveBank(args, cfg);
      if (!args.name || !args.source_query) {
        throw new ToolError("invalid_args", "'name' and 'source_query' are required");
      }
      const body = { name: args.name, source_query: args.source_query };
      if (args.parent_id) body.parent_id = args.parent_id;
      if (Array.isArray(args.tags) && args.tags.length > 0) body.tags = args.tags;
      if (args.max_tokens) body.max_tokens = args.max_tokens;
      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/pages`, { body });
      return { bank_id: bank, page: data };
    }

    case "hindsight_refresh_mental_model": {
      const bank = resolveBank(args, cfg);
      if (!args.mental_model_id) throw new ToolError("invalid_args", "'mental_model_id' is required");
      if (args.mode && args.mode !== "full") {
        throw new ToolError("invalid_args", "'mode' must be 'full' (or omitted to use the configured mode)");
      }
      const data = await hsFetch(
        cfg,
        "POST",
        `/v1/default/banks/${encodeSegment(bank)}/mental-models/${encodeSegment(args.mental_model_id)}/refresh`,
        args.mode ? { body: { mode: args.mode } } : {}
      );
      return { bank_id: bank, mental_model_id: args.mental_model_id, ...data };
    }

    case "hindsight_directives": {
      const bank = resolveBank(args, cfg);
      const action = args.action;
      if (action === "list") {
        const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/directives`, {
          query: { active_only: args.include_inactive ? "false" : undefined, limit: 1000 },
        });
        const out = { bank_id: bank };
        const items = Array.isArray(data?.items) ? data.items.map(shapeDirective) : Array.isArray(data) ? data.map(shapeDirective) : [];
        return { ...out, total: data?.total ?? items.length, count: items.length, directives: items };
      }
      if (action === "create") {
        if (!args.name || !args.content) throw new ToolError("invalid_args", "'name' and 'content' are required for action='create'");
        const body = { name: args.name, content: args.content };
        if (typeof args.priority === "number") body.priority = args.priority;
        if (typeof args.is_active === "boolean") body.is_active = args.is_active;
        if (Array.isArray(args.tags)) body.tags = args.tags;
        const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/directives`, { body });
        return { bank_id: bank, directive: shapeDirective(data) };
      }
      if (action === "delete") {
        if (!args.directive_id) throw new ToolError("invalid_args", "'directive_id' is required for action='delete'");
        const data = await hsFetch(cfg, "DELETE", `/v1/default/banks/${encodeSegment(bank)}/directives/${encodeSegment(args.directive_id)}`);
        return { bank_id: bank, deleted: true, directive_id: args.directive_id, result: data };
      }
      throw new ToolError("invalid_args", `Unknown directives action: ${action}`);
    }

    case "hindsight_health": {
      const bank = resolveBank(args, cfg);
      const includeStats = args.include_stats !== false;
      const checkLlm = Boolean(args.check_llm);

      const safe = async (fn) => {
        try {
          return { ok: true, data: await fn() };
        } catch (e) {
          return {
            ok: false,
            error: e && e.message ? e.message : String(e),
            category: e instanceof ToolError ? e.category : "internal",
            status: e instanceof ToolError ? e.details?.status : undefined,
          };
        }
      };

      const [live, ready, versionV1] = await Promise.all([
        safe(() => hsFetch(cfg, "GET", "/health/live")),
        safe(() => hsFetch(cfg, "GET", "/health/ready")),
        safe(() => hsFetch(cfg, "GET", "/v1/version")),
      ]);
      const version = versionV1.ok ? versionV1 : await safe(() => hsFetch(cfg, "GET", "/version"));

      const [stats, llmHealth] = await Promise.all([
        includeStats ? safe(() => hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/stats`)) : Promise.resolve(null),
        checkLlm ? safe(() => hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/health/llm`)) : Promise.resolve(null),
      ]);

      const warnings = [];
      if (!live.ok) warnings.push("Liveness probe failed: " + live.error);
      if (!ready.ok) warnings.push("Readiness probe (DB) failed: " + ready.error);
      if (stats && stats.ok && stats.data) {
        if ((stats.data.failed_operations ?? 0) > 0) warnings.push(`${stats.data.failed_operations} failed async operations — run hindsight_operations(action='list', status='failed')`);
        if ((stats.data.failed_consolidation ?? 0) > 0) warnings.push(`${stats.data.failed_consolidation} failed consolidations — consider hindsight_consolidate(action='recover')`);
        if ((stats.data.pending_consolidation ?? 0) > 100) warnings.push(`${stats.data.pending_consolidation} memories awaiting consolidation — consider hindsight_consolidate(action='trigger')`);
        if ((stats.data.paused_mental_models ?? 0) > 0) warnings.push(`${stats.data.paused_mental_models} paused mental models`);
      }
      let bankExists;
      if (stats) {
        if (stats.ok) bankExists = true;
        else if (stats.status === 404) {
          bankExists = false;
          warnings.push("Bank '" + bank + "' does not exist yet — it is created by the first hindsight_retain, or explicitly with hindsight_setup_bank. Check HINDSIGHT_BANK_ID for typos.");
        } else {
          warnings.push("Bank stats unavailable: " + stats.error);
        }
      }
      if (stats && !stats.ok && stats.category === "auth") warnings.push("Authentication failed while reading bank stats — check HINDSIGHT_API_KEY.");
      if (llmHealth && !llmHealth.ok) warnings.push("LLM health probe failed: " + llmHealth.error);
      if (llmHealth && llmHealth.ok && Array.isArray(llmHealth.data?.operations)) {
        for (const op of llmHealth.data.operations) {
          if (!op.ok) warnings.push(`LLM check failed for ${op.operation}: ${op.status}`);
        }
      }

      return {
        ok: live.ok && ready.ok && (!llmHealth || (llmHealth.ok && (llmHealth.data?.operations || []).every((o) => o.ok))),
        api_url: cfg.apiUrl,
        auth_configured: Boolean(cfg.apiKey),
        bank_id: bank,
        ...(bankExists !== undefined ? { bank_exists: bankExists } : {}),
        live: live.ok ? live.data : { ok: false, error: live.error },
        ready: ready.ok ? ready.data : { ok: false, error: ready.error },
        api_version: version.ok ? (version.data?.api_version ?? null) : null,
        features: version.ok ? (version.data?.features ?? null) : null,
        stats: stats ? (stats.ok ? stats.data : { error: stats.error }) : undefined,
        llm_health: llmHealth ? (llmHealth.ok ? llmHealth.data : { error: llmHealth.error }) : undefined,
        warnings,
      };
    }

    case "hindsight_list_banks": {
      const offset = args.offset ?? 0;
      const data = await hsFetch(cfg, "GET", "/v1/default/banks", {
        query: { q: args.q, limit: args.limit ?? 100, offset },
      });
      const banks = Array.isArray(data?.banks) ? data.banks : Array.isArray(data) ? data : [];
      const total = data?.total ?? banks.length;
      const out = { count: banks.length, total, offset, banks };
      if (banks.length > 0 && offset + banks.length < total) out.next_offset = offset + banks.length;
      return out;
    }

    case "hindsight_setup_bank": {
      const bank = resolveBank(args, cfg);
      const body = {};
      for (const k of ["name", "reflect_mission", "retain_mission", "observations_mission"]) {
        if (args[k] !== undefined) {
          if (typeof args[k] !== "string") throw new ToolError("invalid_args", "'" + k + "' must be a string");
          body[k] = args[k];
        }
      }
      for (const k of ["disposition_skepticism", "disposition_literalism", "disposition_empathy"]) {
        if (args[k] !== undefined) {
          const v = args[k];
          if (!Number.isInteger(v) || v < 1 || v > 5) throw new ToolError("invalid_args", "'" + k + "' must be an integer from 1 to 5");
          body[k] = v;
        }
      }
      const profile = await hsFetch(cfg, "PUT", "/v1/default/banks/" + encodeSegment(bank), { body });
      let stats = null;
      try {
        stats = await hsFetch(cfg, "GET", "/v1/default/banks/" + encodeSegment(bank) + "/stats");
      } catch (e) {
        stats = { error: e && e.message ? e.message : String(e) };
      }
      return {
        bank_id: profile?.bank_id ?? bank,
        name: profile?.name ?? null,
        mission: profile?.mission ?? profile?.background ?? null,
        disposition: profile?.disposition ?? null,
        applied: body,
        stats,
      };
    }

    case "hindsight_bank_stats": {
      const bank = resolveBank(args, cfg);
      return await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/stats`);
    }

    case "hindsight_operations": {
      const bank = resolveBank(args, cfg);
      const action = args.action;
      if (action === "list") {
        const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/operations`, {
          query: { status: args.status, type: args.type, limit: args.limit ?? 25, offset: args.offset ?? 0 },
        });
        const ops = Array.isArray(data?.operations) ? data.operations.map(shapeOperation) : [];
        return { bank_id: bank, total: data?.total ?? ops.length, count: ops.length, operations: ops };
      }
      if (!args.operation_id) throw new ToolError("invalid_args", `'operation_id' is required for action='${action}'`);
      const opPath = `/v1/default/banks/${encodeSegment(bank)}/operations/${encodeSegment(args.operation_id)}`;
      if (action === "get") {
        const data = await hsFetch(cfg, "GET", opPath);
        return { bank_id: bank, operation: shapeOperation(data) };
      }
      if (action === "retry") {
        const data = await hsFetch(cfg, "POST", opPath + "/retry");
        return { bank_id: bank, operation_id: args.operation_id, retried: true, result: data };
      }
      if (action === "cancel") {
        const data = await hsFetch(cfg, "DELETE", opPath);
        return { bank_id: bank, operation_id: args.operation_id, cancelled: true, result: data };
      }
      throw new ToolError("invalid_args", `Unknown operations action: ${action}`);
    }

    case "hindsight_consolidate": {
      const bank = resolveBank(args, cfg);
      if (args.action === "trigger") {
        const body = Array.isArray(args.observation_scopes) ? { observation_scopes: args.observation_scopes } : {};
        const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/consolidate`, { body });
        return { bank_id: bank, action: "trigger", ...data };
      }
      if (args.action === "recover") {
        const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/consolidation/recover`);
        return { bank_id: bank, action: "recover", ...data };
      }
      throw new ToolError("invalid_args", `Unknown consolidate action: ${args.action}`);
    }

    case "hindsight_documents": {
      const bank = resolveBank(args, cfg);
      const action = args.action;
      if (action === "list") {
        const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/documents`, {
          query: { q: args.q, tags: args.tags, limit: args.limit ?? 25, offset: args.offset ?? 0 },
        });
        return { bank_id: bank, total: data?.total ?? (data?.items?.length ?? 0), items: data?.items ?? [] };
      }
      if (!args.document_id) throw new ToolError("invalid_args", `'document_id' is required for action='${action}'`);
      const docPath = `/v1/default/banks/${encodeSegment(bank)}/documents/${encodeDocPath(args.document_id)}`;
      if (action === "get") {
        return { bank_id: bank, document: await hsFetch(cfg, "GET", docPath) };
      }
      if (action === "reprocess") {
        const data = await hsFetch(cfg, "POST", docPath + "/reprocess");
        return { bank_id: bank, document_id: args.document_id, reprocessed: true, result: data };
      }
      if (action === "delete") {
        const data = await hsFetch(cfg, "DELETE", docPath);
        return { bank_id: bank, document_id: args.document_id, deleted: true, result: data };
      }
      throw new ToolError("invalid_args", `Unknown documents action: ${action}`);
    }

    case "hindsight_bank_config": {
      const bank = resolveBank(args, cfg);
      if (args.action === "get") {
        return await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/config`);
      }
      if (args.action === "update") {
        if (!args.updates || typeof args.updates !== "object" || Object.keys(args.updates).length === 0) {
          throw new ToolError("invalid_args", "'updates' must be a non-empty object for action='update'");
        }
        return await hsFetch(cfg, "PATCH", `/v1/default/banks/${encodeSegment(bank)}/config`, {
          body: { updates: args.updates },
        });
      }
      throw new ToolError("invalid_args", `Unknown bank_config action: ${args.action}`);
    }

    case "hindsight_llm_requests": {
      const bank = resolveBank(args, cfg);
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/llm-requests`, {
        query: {
          status: args.status,
          operation: args.operation,
          provider: args.provider,
          trace_id: args.trace_id,
          document_id: args.document_id,
          limit: args.limit ?? 25,
          offset: args.offset ?? 0,
        },
      });
      return { bank_id: bank, ...data };
    }

    default:
      throw new ToolError("not_found", `Unknown tool: ${name}`);
  }
}

// ---------- context-window protection ----------
// Structurally shrinks a tool result so its pretty-printed JSON fits maxChars, keeping the
// output valid JSON and describing exactly what was cut.
function capResponse(value, maxChars) {
  let text = JSON.stringify(value, null, 2) ?? "null";
  if (text.length <= maxChars) return text;
  const originalChars = text.length;
  const clone = JSON.parse(text);

  const collect = (node, path, arrays, strings) => {
    if (Array.isArray(node)) {
      arrays.push({ node, path });
      node.forEach((v, i) => collect(v, `${path}[${i}]`, arrays, strings));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) collect(v, path ? `${path}.${k}` : k, arrays, strings);
    } else if (typeof node === "string") {
      strings.push({ path });
    }
  };

  const notes = [];
  // 1. Trim long arrays from the end (largest first), down to a floor of 1 item.
  for (let round = 0; round < 200; round++) {
    text = JSON.stringify(clone, null, 2);
    if (text.length <= maxChars) break;
    const arrays = [];
    collect(clone, "", arrays, []);
    const candidates = arrays.filter((a) => a.node.length > 1).sort((a, b) => b.node.length - a.node.length);
    if (!candidates.length) break;
    const target = candidates[0];
    const size = JSON.stringify(target.node, null, 2).length;
    const keep = Math.max(1, Math.floor(target.node.length * Math.max(0.1, (maxChars * 0.8) / Math.max(size, 1))));
    const newLen = Math.min(target.node.length - 1, keep);
    const dropped = target.node.length - newLen;
    target.node.length = newLen;
    const existing = notes.find((n) => n.path === (target.path || "$") && n.kind === "array");
    if (existing) existing.omitted += dropped;
    else notes.push({ kind: "array", path: target.path || "$", omitted: dropped });
  }

  // 2. Trim long strings (largest first).
  for (let limit = 4000; ; limit = Math.floor(limit / 2)) {
    text = JSON.stringify(clone, null, 2);
    if (text.length <= maxChars || limit < 200) break;
    const walk = (node, path) => {
      if (Array.isArray(node)) node.forEach((v, i) => { node[i] = walk(v, `${path}[${i}]`) ?? v; });
      else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (typeof v === "string" && v.length > limit) {
            node[k] = v.slice(0, limit) + `… [truncated ${v.length - limit} of ${v.length} chars]`;
            notes.push({ kind: "string", path: path ? `${path}.${k}` : k });
          } else walk(v, path ? `${path}.${k}` : k);
        }
      }
      return undefined;
    };
    if (typeof clone === "string" && clone.length > limit) break;
    walk(clone, "");
  }

  text = JSON.stringify(clone, null, 2);
  const summary = {
    truncated: true,
    original_chars: originalChars,
    max_chars: maxChars,
    omitted_array_items: notes.filter((n) => n.kind === "array").map((n) => ({ path: n.path, omitted: n.omitted })),
    truncated_strings: [...new Set(notes.filter((n) => n.kind === "string").map((n) => n.path))].slice(0, 20),
    hint: "Response exceeded the context budget. Use smaller limit/offset pages, narrower filters (q, tags, status), or raise HINDSIGHT_MAX_RESPONSE_CHARS.",
  };
  if (text.length > maxChars) {
    // Last resort: return a JSON string preview.
    return JSON.stringify({ ...summary, preview: text.slice(0, Math.max(500, maxChars - 1500)) }, null, 2);
  }
  if (clone && typeof clone === "object" && !Array.isArray(clone)) {
    return JSON.stringify({ ...clone, _truncation: summary }, null, 2);
  }
  return JSON.stringify({ result: clone, _truncation: summary }, null, 2);
}

// ---------- MCP stdio JSON-RPC loop ----------
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}
function rpcError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handle(msg) {
  if (Array.isArray(msg)) return rpcError(null, -32600, "Invalid Request: JSON-RPC batching is not supported by MCP");
  if (!msg || typeof msg !== "object") return rpcError(null, -32600, "Invalid Request");
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  if (msg.jsonrpc !== "2.0" || typeof method !== "string") {
    if (!isNotification) rpcError(id, -32600, "Invalid Request: expected jsonrpc '2.0' and a string method");
    return;
  }

  switch (method) {
    case "initialize": {
      if (isNotification) return;
      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
      const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return result(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      if (isNotification) return;
      return result(id, {});
    case "tools/list":
      return result(id, { tools: TOOLS });
    case "tools/call": {
      if (isNotification) return;
      const toolName = params && params.name;
      const toolArgs = params && params.arguments;
      if (typeof toolName !== "string" || !toolName) {
        return rpcError(id, -32602, "Invalid params: tools/call requires a string 'name'");
      }
      if (!TOOLS.some((t) => t.name === toolName)) {
        return rpcError(id, -32602, "Unknown tool: " + toolName);
      }
      if (toolArgs !== undefined && (toolArgs === null || typeof toolArgs !== "object" || Array.isArray(toolArgs))) {
        return rpcError(id, -32602, "Invalid params: 'arguments' must be an object");
      }
      let maxChars = DEFAULT_MAX_RESPONSE_CHARS;
      try {
        maxChars = getConfig().maxResponseChars;
      } catch {}
      try {
        const out = await runTool(toolName, toolArgs);
        return result(id, {
          content: [{ type: "text", text: capResponse(out, maxChars) }],
          isError: false,
        });
      } catch (e) {
        const payload = {
          error: e instanceof ToolError ? e.category : "internal",
          message: e && e.message ? e.message : String(e),
          ...(e instanceof ToolError && e.details ? { details: e.details } : {}),
        };
        return result(id, {
          content: [{ type: "text", text: capResponse(payload, maxChars) }],
          isError: true,
        });
      }
    }
    default:
      if (!isNotification) rpcError(id, -32601, "Method not found: " + method);
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      rpcError(null, -32700, "Parse error");
      continue;
    }
    inFlight++;
    Promise.resolve(handle(msg))
      .catch((e) => {
        if (msg && msg.id != null) rpcError(msg.id, -32603, String((e && e.message) || e));
      })
      .finally(() => { inFlight--; });
  }
});
let inFlight = 0;
process.stdin.on("end", () => {
  const wait = () => (inFlight > 0 ? setTimeout(wait, 20) : process.exit(0));
  wait();
});
