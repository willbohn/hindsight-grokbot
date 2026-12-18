# hindsight-grokbot

A zero-dependency Cursor / Agent Plugin (`plugin.json` + `mcp.json` + stdio MCP server + skill) for using a **self-hosted [Hindsight](https://github.com/vectorize-io/hindsight)** memory instance with Grok Bot and Cursor—matching and improving on [Hermes Agent's Hindsight integration](https://github.com/vectorize-io/hindsight/tree/main/hindsight-integrations/hermes), with built-in **self-hosted maintenance & TLC** tooling.

## How this compares to Hermes Agent & Hindsight's built-in MCP

- **Hermes Agent ([hindsight-integrations/hermes](https://github.com/vectorize-io/hindsight/tree/main/hindsight-integrations/hermes) / [docs](https://github.com/vectorize-io/hindsight/blob/main/hindsight-docs/docs-integrations/hermes.md)):** Exposes 7 agent tools (`hindsight_retain`, `hindsight_recall`, `hindsight_reflect`, `hindsight_search_pages`, `hindsight_read_page`, `hindsight_list_pages`, `hindsight_create_page`) plus Python-runtime per-turn hooks.
- **Hindsight's built-in MCP server ([docs](https://github.com/vectorize-io/hindsight/blob/main/skills/hindsight-docs/references/developer/mcp-server.md)):** Hindsight ships a Streamable HTTP MCP server at `/mcp` and `/mcp/{bank_id}/` (27 tools in single-bank mode, 30+ in multi-bank mode) focused on memory, mental models, pages, directives, documents, and sessions.
- **What `hindsight-grokbot` adds:**
  1. **Zero-dep stdio Agent Plugin** (`plugin.json` + `mcp.json` + `SKILL.md`)—no npm install, works directly with local Agent Plugin hosts.
  2. **Richer memory workflow than Hermes's 7 tools:** adds `prefer_observations`, `temporal_window`, `abstain`, structured `response_schema`, `hindsight_list_memories`, `hindsight_invalidate_memories` (clean soft-invalidation of wrong/duplicate facts with an audit reason), `hindsight_refresh_mental_model`, and `hindsight_directives`.
  3. **Self-hosted Maintenance & TLC tools** not bundled in Hermes or built-in `/mcp`: composite `hindsight_health` (liveness + DB readiness + `/v1/version` + stats + opt-in `POST /health/llm` probe), async queue `retry`/`cancel`, consolidation `trigger` & `recover`, document `reprocess`, per-bank `config` get/patch, and `hindsight_llm_requests` trace inspection.
  4. **Hermes-compatible env vars** (`HINDSIGHT_API_URL`, `HINDSIGHT_BANK_ID`, `HINDSIGHT_API_KEY`, `HINDSIGHT_TIMEOUT`/`HINDSIGHT_TIMEOUT_SECS`, `HINDSIGHT_RETAIN_TAGS`, `HINDSIGHT_RETAIN_CONTEXT`) plus a repeatable **Self-Hosted TLC Runbook** in `skills/hindsight-memory/SKILL.md`.

> **Note:** Unlike Hermes Agent's Python plugin, an MCP plugin cannot hook every agent turn automatically; instead, `skills/hindsight-memory/SKILL.md` teaches the agent when to recall, retain, reflect, invalidate stale facts, and run maintenance.

## Domain Data Shapes

- `Memory = { id, text, type, context, entities, tags, occurred_start, occurred_end, mentioned_at, document_id }`
- `Reflection = { text, abstained, based_on, structured_output, usage }`
- `Page = { id, name, source_query, content, tags, parent_id, last_refreshed_at }`
- `Directive = { id, name, content, priority, is_active, tags }`
- `Document = { id, bank_id, tags, created_at, updated_at, text_length, memory_unit_count }`
- `BankHealth = { ok, api_url, auth_configured, bank_id, live, ready, api_version, features, stats, llm_health, warnings }`
- `Operation = { id, task_type, status, items_count, document_id, error_message, retry_count, created_at, updated_at }`

## Tools (19)

### Core Memory
| Tool | Hindsight Endpoint | Purpose |
|---|---|---|
| `hindsight_retain` | `POST /v1/default/banks/{bank_id}/memories` | Store one or batch memories with tags, context, timestamps, `document_id`, `async` |
| `hindsight_recall` | `POST /v1/default/banks/{bank_id}/memories/recall` | Semantic + entity-graph + temporal search (`prefer_observations`, `temporal_window`, `include_entities`) |
| `hindsight_reflect` | `POST /v1/default/banks/{bank_id}/reflect` | LLM cross-memory synthesis (`abstain`, `apply_all_directives`, `response_schema`) |
| `hindsight_list_memories` | `GET /v1/default/banks/{bank_id}/memories/list` | Audit/browse raw memory units by substring, type, consolidation state, tags, or dates |
| `hindsight_invalidate_memories` | `POST /v1/default/banks/{bank_id}/memories/invalidate` | Soft-invalidate wrong/duplicate/stale world or experience memories with a reason |

### Knowledge Base (Pages, Mental Models & Directives)
| Tool | Hindsight Endpoint | Purpose |
|---|---|---|
| `hindsight_list_pages` | `GET /v1/default/banks/{bank_id}/pages/tree` | List living pages and folder hierarchy |
| `hindsight_search_pages` | `GET /v1/default/banks/{bank_id}/pages/search` | Hybrid BM25 + vector search over pages |
| `hindsight_read_page` | `GET /v1/default/banks/{bank_id}/pages/{page_id}` | Read one living page in full |
| `hindsight_create_page` | `POST /v1/default/banks/{bank_id}/pages` | Create a living page from `name` + `source_query` |
| `hindsight_refresh_mental_model` | `POST /v1/default/banks/{bank_id}/mental-models/{id}/refresh` | Trigger async refresh of a mental model / living page |
| `hindsight_directives` | `GET/POST/DELETE /v1/default/banks/{bank_id}/directives` | List, create, or delete persistent rules injected into `reflect` |

### Self-Hosted Maintenance & TLC
| Tool | Hindsight Endpoint | Purpose |
|---|---|---|
| `hindsight_health` | `GET /health/live`, `/health/ready`, `/v1/version`, `/stats`, opt-in `POST /health/llm` | Composite health report with actionable warnings |
| `hindsight_list_banks` | `GET /v1/default/banks` | List all banks on the instance |
| `hindsight_bank_stats` | `GET /v1/default/banks/{bank_id}/stats` | Graph counts, pending/failed ops, consolidation lag, paused mental models |
| `hindsight_operations` | `GET/POST/DELETE /v1/default/banks/{bank_id}/operations...` | List, inspect, `retry`, or `cancel` async worker operations |
| `hindsight_consolidate` | `POST /v1/default/banks/{bank_id}/consolidate`, `/consolidation/recover` | Trigger observation synthesis or recover stuck consolidation |
| `hindsight_documents` | `GET/POST/DELETE /v1/default/banks/{bank_id}/documents...` | List, inspect, `reprocess`, or `delete` ingested documents |
| `hindsight_bank_config` | `GET/PATCH /v1/default/banks/{bank_id}/config` | Inspect or tune per-bank overrides (requires `HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true`) |
| `hindsight_llm_requests` | `GET /v1/default/banks/{bank_id}/llm-requests` | Inspect recent LLM call latency, token usage, provider, and errors |

## Configuration

| Environment Variable | Default | Notes |
|---|---|---|
| `HINDSIGHT_API_URL` | `http://localhost:8888` | Base URL of your self-hosted Hindsight API |
| `HINDSIGHT_BANK_ID` | `default` | Default memory bank ID (can be overridden per tool call) |
| `HINDSIGHT_API_KEY` | *(unset)* | Optional Bearer token; omitted when running no-auth self-hosted |
| `HINDSIGHT_TIMEOUT_SECS` | `30` | Request timeout in seconds (`HINDSIGHT_TIMEOUT` also accepted; `reflect` uses at least 60s) |
| `HINDSIGHT_RETAIN_TAGS` | *(unset)* | Optional comma-separated default tags applied to `hindsight_retain` |
| `HINDSIGHT_RETAIN_CONTEXT` | *(unset)* | Optional default `context` label applied to `hindsight_retain` |

Unexpanded `${VAR}` placeholders passed by an MCP client via `mcp.json` are automatically ignored so defaults and inherited env vars work cleanly.

## Self-Hosted Server Flags Worth Enabling

If you run your own Hindsight instance and want all TLC tools active, check these server env vars:
- `HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true` — enables `hindsight_bank_config` (`GET/PATCH /config`).
- `HINDSIGHT_API_ENABLE_BANK_LLM_HEALTH=true` (default on) — enables `hindsight_health(check_llm=true)`.
- `HINDSIGHT_API_ENABLE_LLM_TRACE=true` (if gated on your version) — populates `hindsight_llm_requests`.

## Local Install & Verification

```bash
# Syntax check + full mock-server stdio MCP smoke test
npm run check
npm test

# Install locally for Cursor IDE (real directory, not a symlink)
mkdir -p ~/.cursor/plugins/local/hindsight-memory
cp -R plugin.json mcp.json package.json server skills ~/.cursor/plugins/local/hindsight-memory/
```

> **Grok Bot note:** Grok Bot loads plugins from the Cursor dashboard / marketplace rather than `~/.cursor/plugins/local`. Local installation proves the plugin in Cursor IDE; to use it inside Grok Bot, connect it via your dashboard/marketplace plugin flow (or point Grok Bot's MCP settings at `node /path/to/hindsight-grokbot/server/index.mjs`).
