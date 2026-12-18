#!/usr/bin/env node
// Hindsight Memory MCP server: zero-dependency stdio JSON-RPC (MCP) client for self-hosted Hindsight.
// Endpoints and schemas verified against vectorize-io/hindsight hindsight-api-slim/hindsight_api/api/http.py.

const SERVER_NAME = "hindsight-memory";
const SERVER_VERSION = "0.1.0";
const DEFAULT_API_URL = "http://localhost:8888";
const DEFAULT_BANK_ID = "default";
const DEFAULT_TIMEOUT_SECS = 30;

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
  const apiUrl = (envValue("HINDSIGHT_API_URL") || DEFAULT_API_URL).replace(/\/+$/, "");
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
  return { apiUrl, bankId, apiKey, timeoutSecs, defaultRetainTags, defaultRetainContext };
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
  return String(docId).split("/").map(encodeURIComponent).join("/");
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
  const ms = Math.round((timeoutSecs || cfg.timeoutSecs) * 1000);
  const timer = setTimeout(() => controller.abort(), ms);
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, signal: controller.signal });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === "AbortError") {
      throw new ToolError("timeout", `Hindsight request timed out after ${ms}ms: ${method} ${path}`);
    }
    throw new ToolError("network", `Cannot reach Hindsight at ${cfg.apiUrl}: ${err && err.message ? err.message : String(err)}`);
  }
  clearTimeout(timer);

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!res.ok) {
    const detail = data && (data.detail || data.message || data.error || data.raw) || res.statusText || `HTTP ${res.status}`;
    const msg = typeof detail === "string" ? detail : JSON.stringify(detail);
    const category =
      res.status === 401 || res.status === 403 ? "auth"
      : res.status === 404 ? "not_found"
      : res.status === 400 || res.status === 422 ? "validation"
      : res.status === 503 ? "unavailable"
      : "upstream";
    throw new ToolError(category, `Hindsight ${method} ${path} failed (${res.status}): ${msg}`, { status: res.status, data });
  }
  return data;
}

// ---------- domain shapers ----------
function shapeMemory(m) {
  if (!m || typeof m !== "object") return m;
  return {
    id: m.id ?? null,
    text: m.text ?? "",
    type: m.type ?? m.fact_type ?? null,
    context: m.context ?? null,
    entities: m.entities ?? [],
    tags: m.tags ?? [],
    occurred_start: m.occurred_start ?? null,
    occurred_end: m.occurred_end ?? null,
    mentioned_at: m.mentioned_at ?? null,
    document_id: m.document_id ?? null,
  };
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
          type: "string",
          enum: ["per_tag", "combined", "all_combinations", "shared"],
          description: "Optional observation scope strategy for tag consolidation.",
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
      "Search Hindsight memory using semantic similarity, entity graph spreading activation, and temporal filtering. Prefer this for fast factual lookups.",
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
          description: "Optional temporal filter window.",
        },
        prefer_observations: {
          type: "boolean",
          description: "When true, let consolidated observations supersede raw facts they were built from to avoid duplicates.",
        },
        include_entities: { type: "boolean", description: "If true, include resolved entity summaries in the response." },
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
      "Invalidate wrong, duplicate, or obsolete world/experience memory IDs with an audit reason so they stop polluting recall and consolidation.",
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
        mental_model_id: { type: "string", description: "Mental model (or page) ID to refresh." },
      },
      required: ["mental_model_id"],
    },
  },
  {
    name: "hindsight_directives",
    description:
      "Manage bank directives (persistent hard rules injected into Hindsight reflect prompts): list, create, or delete.",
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
    description: "List all memory banks on the self-hosted Hindsight instance.",
    annotations: READ_ANNOT,
    inputSchema: { type: "object", properties: {} },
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
      "Inspect and heal the self-hosted async worker queue: list operations (filter by status='failed'|'pending'|'running'|'completed'), get one operation, retry a failed operation, or cancel a stuck operation.",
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
      "Maintain observation synthesis on a self-hosted bank: action='trigger' runs consolidation on pending memories, or action='recover' resets stuck/failed consolidation jobs.",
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
      "Inspect or tune per-bank Hindsight configuration overrides (e.g. retain_extraction_mode, retain_custom_instructions, observations_mission, mcp_server_instructions). Requires HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true on the server.",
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
      if (typeof args.prefer_observations === "boolean") body.prefer_observations = args.prefer_observations;
      if (args.include_entities) body.include = { entities: { max_tokens: 500 } };

      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories/recall`, { body });
      const results = Array.isArray(data?.results) ? data.results.map(shapeMemory) : [];
      const out = { bank_id: bank, count: results.length, results };
      if (args.include_entities && data?.entities) out.entities = data.entities;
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
      return { bank_id: bank, total: data?.total ?? items.length, count: items.length, items };
    }

    case "hindsight_invalidate_memories": {
      const bank = resolveBank(args, cfg);
      if (!Array.isArray(args.memory_ids) || args.memory_ids.length === 0) {
        throw new ToolError("invalid_args", "'memory_ids' must be a non-empty array");
      }
      const body = { memory_ids: args.memory_ids };
      if (args.reason) body.reason = args.reason;
      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories/invalidate`, { body });
      return { bank_id: bank, ...data };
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
      const data = await hsFetch(
        cfg,
        "POST",
        `/v1/default/banks/${encodeSegment(bank)}/mental-models/${encodeSegment(args.mental_model_id)}/refresh`
      );
      return { bank_id: bank, mental_model_id: args.mental_model_id, ...data };
    }

    case "hindsight_directives": {
      const bank = resolveBank(args, cfg);
      const action = args.action;
      if (action === "list") {
        const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/directives`);
        const items = Array.isArray(data?.items) ? data.items.map(shapeDirective) : Array.isArray(data) ? data.map(shapeDirective) : [];
        return { bank_id: bank, count: items.length, directives: items };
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
          return { ok: false, error: e && e.message ? e.message : String(e) };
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
      const data = await hsFetch(cfg, "GET", "/v1/default/banks");
      const banks = Array.isArray(data?.banks) ? data.banks : Array.isArray(data) ? data : [];
      return { count: banks.length, banks };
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
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize": {
      const protocolVersion = (params && params.protocolVersion) || "2024-11-05";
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
      return result(id, {});
    case "tools/list":
      return result(id, { tools: TOOLS });
    case "tools/call": {
      const toolName = params && params.name;
      const toolArgs = params && params.arguments;
      try {
        const out = await runTool(toolName, toolArgs);
        return result(id, {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          isError: false,
        });
      } catch (e) {
        const payload = {
          error: e instanceof ToolError ? e.category : "internal",
          message: e && e.message ? e.message : String(e),
          ...(e instanceof ToolError && e.details ? { details: e.details } : {}),
        };
        return result(id, {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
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
    Promise.resolve(handle(msg)).catch((e) => {
      if (msg && msg.id != null) rpcError(msg.id, -32603, String((e && e.message) || e));
    });
  }
});
process.stdin.on("end", () => process.exit(0));
