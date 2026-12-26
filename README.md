<p align="center">
  <img src="assets/social-card.png" alt="tyrell-hindsight: community Hindsight memory plugin for Grok Bot and Cursor, with Coding Agents 0.10 features" width="100%" />
</p>

<h1 align="center">tyrell-hindsight</h1>

<p align="center">
  <img src="assets/logo.png" alt="tyrell-hindsight logo" width="96" height="96" />
</p>

<h3 align="center">Zero-dependency Hindsight memory for Grok Bot and Cursor.</h3>

<p align="center">
  Self-hosted and Cloud · stdio MCP · Coding Agents 0.10 Sessions API, reflect sources, entities, and redirect-safe auth.
</p>

<p align="center">
  <a href="https://github.com/willbohn/tyrell-hindsight/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/willbohn/tyrell-hindsight/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue?style=for-the-badge" /></a>
  <img alt="Version 0.4.0" src="https://img.shields.io/badge/version-0.4.0-0f766e?style=for-the-badge" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" />
  <img alt="Community plugin" src="https://img.shields.io/badge/community-plugin-334155?style=for-the-badge" />
</p>

<p align="center">
  <a href="#how-this-compares-to-hermes-agent--hindsights-built-in-mcp">Compare</a> ·
  <a href="#tools-22">Tools</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#local-install--verification">Install</a> ·
  <a href="#coding-agents-010">Coding Agents 0.10</a>
</p>

> Community plugin by Will Bohn. It is not an official Hindsight or Vectorize release, and it is not affiliated with Vectorize.

---

A zero-dependency Cursor / Agent Plugin (`plugin.json` + `mcp.json` + stdio MCP server + skill) for using a **self-hosted [Hindsight](https://github.com/hindsightai/hindsight)** memory instance with Grok Bot and Cursor—matching and improving on [Hermes Agent's Hindsight integration](https://github.com/hindsightai/hindsight/tree/main/hindsight-integrations/hermes), with built-in **self-hosted maintenance & TLC** tooling.

## How this compares to Hermes Agent & Hindsight's built-in MCP

- **Hermes Agent ([hindsight-integrations/hermes](https://github.com/hindsightai/hindsight/tree/main/hindsight-integrations/hermes) / [docs](https://github.com/hindsightai/hindsight/blob/main/hindsight-docs/docs-integrations/hermes.md)):** Exposes 7 agent tools (`hindsight_retain`, `hindsight_recall`, `hindsight_reflect`, `hindsight_search_pages`, `hindsight_read_page`, `hindsight_list_pages`, `hindsight_create_page`) plus Python-runtime per-turn hooks.
- **Hindsight's built-in MCP server ([docs](https://github.com/hindsightai/hindsight/blob/main/skills/hindsight-docs/references/developer/mcp-server.md)):** Hindsight ships a Streamable HTTP MCP server at `/mcp` and `/mcp/{bank_id}/` (27 tools in single-bank mode, 30+ in multi-bank mode) focused on memory, mental models, pages, directives, documents, and sessions.
- **What `tyrell-hindsight` adds:**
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

## Tools (22)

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
| `hindsight_list_banks` | `GET /v1/default/banks` | List banks on the instance (paginated: `q`, `limit`, `offset`, `next_offset`) |
| `hindsight_setup_bank` | `PUT /v1/default/banks/{bank_id}` | Bootstrap or update a bank: create if missing, set `name`, `reflect_mission`, `retain_mission`, `observations_mission`, disposition (1-5); reports stats |
| `hindsight_bank_stats` | `GET /v1/default/banks/{bank_id}/stats` | Graph counts, pending/failed ops, consolidation lag, paused mental models |
| `hindsight_operations` | `GET/POST/DELETE /v1/default/banks/{bank_id}/operations...` | List, inspect, `retry`, or `cancel` async worker operations |
| `hindsight_consolidate` | `POST /v1/default/banks/{bank_id}/consolidate`, `/consolidation/recover` | Trigger observation synthesis or recover stuck consolidation |
| `hindsight_documents` | `GET/POST/DELETE /v1/default/banks/{bank_id}/documents...` | List, inspect, `reprocess`, or `delete` ingested documents |
| `hindsight_bank_config` | `GET/PATCH /v1/default/banks/{bank_id}/config` | Inspect or tune per-bank overrides (requires `HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true`) |
| `hindsight_llm_requests` | `GET /v1/default/banks/{bank_id}/llm-requests` | Inspect recent LLM call latency, token usage, provider, and errors |

## Configuration

| Environment Variable | Default | Notes |
|---|---|---|
| `HINDSIGHT_API_URL` | `http://localhost:8888` | Base URL of your self-hosted Hindsight API. Trailing slashes, bare `host:port`, and a copied `/mcp` or `/mcp/{bank}` suffix are normalized automatically |
| `HINDSIGHT_BANK_ID` | `default` | Default memory bank ID (can be overridden per tool call) |
| `HINDSIGHT_API_KEY` | *(unset)* | Optional Bearer token; omitted when running no-auth self-hosted |
| `HINDSIGHT_TIMEOUT_SECS` | `30` | Request timeout in seconds (`HINDSIGHT_TIMEOUT` also accepted; `reflect` uses at least 60s) |
| `HINDSIGHT_MAX_RESPONSE_CHARS` | `60000` | Context-window budget per tool result (min 2000). Larger results are shrunk structurally (arrays trimmed, long strings shortened) and annotated with `_truncation` metadata; output stays valid JSON |
| `HINDSIGHT_RETAIN_TAGS` | *(unset)* | Optional comma-separated default tags applied to `hindsight_retain` |
| `HINDSIGHT_RETAIN_CONTEXT` | *(unset)* | Optional default `context` label applied to `hindsight_retain` |

Unexpanded `${VAR}` placeholders passed by an MCP client via `mcp.json` are automatically ignored so defaults and inherited env vars work cleanly.

## Self-Hosted Server Flags Worth Enabling

If you run your own Hindsight instance and want all TLC tools active, check these server env vars:
- `HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true` — enables changing config via `hindsight_bank_config(action="update")` (`PATCH /config`). Reading config (`GET /config`) always works.
- `HINDSIGHT_API_ENABLE_BANK_LLM_HEALTH=true` (default on) — enables `hindsight_health(check_llm=true)`.
- `HINDSIGHT_API_LLM_TRACE_ENABLED=true` — records LLM calls so `hindsight_llm_requests` has data.

## Local Install & Verification

```bash
# Syntax check + full mock-server stdio MCP smoke test
npm run check
npm test

# Install locally for Cursor IDE (real directory, not a symlink)
mkdir -p ~/.cursor/plugins/local/tyrell-hindsight
cp -R plugin.json mcp.json package.json LICENSE server skills assets .cursor-plugin ~/.cursor/plugins/local/tyrell-hindsight/

# Smoke-test the installed copy
HINDSIGHT_SERVER_PATH=~/.cursor/plugins/local/tyrell-hindsight/server/index.mjs node test/smoke.mjs
```

## Self-Hosted Setup Notes

- **Docker:** the API listens on `8888` (control-plane UI on `9999`). Publish `8888` and point `HINDSIGHT_API_URL` at the API port, not the UI.
- **Where the MCP server runs matters:** a stdio server runs on the machine hosting the agent. `localhost:8888` only works if Hindsight runs on that same machine. From another machine, use a LAN address, a Tailscale name (`http://hindsight.<tailnet>.ts.net:8888` or Tailscale HTTPS), or a reverse-proxy URL.
- **Tailscale / reverse proxy:** keep the API private (tailnet-only or behind an authenticating proxy) and enable Hindsight's API key (`HINDSIGHT_API_TENANT_API_KEY`) if it is reachable beyond localhost; set the same value as `HINDSIGHT_API_KEY`. Proxies must allow request bodies large enough for batch retains and timeouts of at least 60–120s for synchronous `retain`/`reflect`.
- **Fresh instance:** banks are created lazily by the first `hindsight_retain`, or explicitly with `hindsight_setup_bank` (optionally setting the mission/disposition). `hindsight_health` reports `bank_exists: false` with a hint when the configured bank has never been created.
- **Hermes compatibility:** the same `HINDSIGHT_*` variables Hermes uses are read here, so an existing Hermes self-hosted configuration can be reused as-is.

## Errors You Might See

| Error category | Meaning | What to do |
|---|---|---|
| `network` | Could not connect (e.g. `ECONNREFUSED`, `ENOTFOUND`) | Start Hindsight / check port, DNS, Tailscale |
| `timeout` | No complete response within the timeout (includes stalled bodies) | Retry, use `async: true` for retain, or raise `HINDSIGHT_TIMEOUT_SECS` |
| `unavailable` | HTTP 502/503/504 | Proxy can't reach Hindsight, or DB not ready — run `hindsight_health` |
| `bad_response` | HTTP 200 but not JSON (login page, UI) | Fix `HINDSIGHT_API_URL` |
| `auth` | 401/403 | Set or correct `HINDSIGHT_API_KEY` |
| `not_found` | 404 | Check bank/resource id; create the bank with a retain or `hindsight_setup_bank` |
| `config` | Invalid `HINDSIGHT_API_URL` | Use an `http://` or `https://` URL |

## Routine Recipes (Grok Bot scheduled TLC)

Create these as Grok Bot routines (scheduled tasks) that use this plugin. They are read-mostly; anything destructive still needs your confirmation.

**Daily — health & failed-operation check**
1. `hindsight_health` (`include_stats: true`, `check_llm: false`).
2. If `bank_exists` is `false` or any probe failed, report it.
3. If `stats.failed_operations > 0`: `hindsight_operations` (`action: "list"`, `status: "failed"`), group by `error_message`, and retry only transient errors (timeouts, 429, provider 5xx) with `action: "retry"`.
4. If `stats.failed_consolidation > 0`: report and suggest `hindsight_consolidate` (`action: "recover"`).
5. Report only when something needs attention (or send a one-line "healthy" summary if you prefer).

**Weekly — consolidation & stale-page refresh**
1. `hindsight_bank_stats`: if `pending_consolidation > 0`, `hindsight_consolidate` (`action: "trigger"`).
2. `hindsight_list_pages`: for pages marked stale (`is_stale: true`), call `hindsight_refresh_mental_model` with that page's `mental_model_id` (use `mode: "full"` only if a page looks drifted).
3. `hindsight_llm_requests` (`status: "error"`, `limit: 20`) to spot provider failures or latency spikes.
4. Summarize counts before/after.

**Monthly — deep check & backup reminder**
1. `hindsight_health` with `check_llm: true` (makes minimal real provider calls).
2. `hindsight_list_banks` to review banks and spot unexpected ones.
3. Remind the owner to verify backups (`hindsight-admin backup` or Postgres/volume snapshots).

> **Grok Bot note:** Grok Bot loads plugins from the Cursor dashboard / marketplace rather than `~/.cursor/plugins/local`. Local installation proves the plugin in Cursor IDE; to use it inside Grok Bot, connect it via your dashboard/marketplace plugin flow (or point Grok Bot's MCP settings at `node /path/to/tyrell-hindsight/server/index.mjs`).


## Coding Agents 0.10

This community plugin by Will Bohn adds the Hindsight Coding Agents 0.10 feature set to the existing zero-dependency stdio server. It is not an official Hindsight or Vectorize release. Upstream source: [hindsightai/hindsight](https://github.com/hindsightai/hindsight).

| Feature | How to use it |
|---|---|
| Sessions API and Thoughts | `hindsight_append_session` posts to `/v1/default/banks/{bank}/sessions/{sessionId}` and returns `thoughts` and `checking`. Message ids are deterministic from role, text, and occurrence count. Batches are capped at 200. `sessionsApi: false` or `HINDSIGHT_SESSIONS_API=false` writes per-turn retains. A JSON 404/405 falls back to retain and reports `via: retain_fallback`. A non-JSON gateway 404/405 is an error. |
| Thoughts injection | Automatic per-turn injection (`autoInject: "thoughts"`) requires host hooks. Grok Bot MCP + skills plugins do not run those hooks, so sessions and thoughts are explicit tool calls. |
| Reflect sources | `reflectIncludeSources` / `HINDSIGHT_REFLECT_INCLUDE_SOURCES` (default false), or per-call `include_sources`. Sends `include: { facts: {} }` and returns `answer` plus `sources` with text truncated to 500 characters. Existing `text` is unchanged. |
| Entities and document ids | `entities: [{ text, type }]` on retain and `hindsight_ingest_document`, sent only when non-empty. Non-Latin titles get a short hash suffix. Unchanged content does not re-apply entities until the document is reprocessed. |
| Recall tag groups | `recallTagGroups` in `~/.hindsight/coding-agent.json` (or `HINDSIGHT_CONFIG`, or `HINDSIGHT_CONFIG_JSON`). Groups that share a tag with the resolved recall tags are unioned in, except when the match mode is `all` or `all_strict`. |
| Git origin placeholders | `{gitOwner}`, `{gitRepoFullName}` (`/` becomes `:`), and `{repoUrl}` in bank ids, tags, and metadata. Read from `.git/config`. Linked worktrees use the main repository. `HINDSIGHT_MCP_PROJECT_CWD` or `project_dir` selects the project. `$HOME` is ignored. Missing origin becomes `unknown`. |
| Auth and redirects | `apiTokenEnv`, `apiHeaders`, and `apiHeadersCommand` (10s timeout, shared refresh, last good value kept, one retry on 401/403). Redirects are manual: same-host redirects are followed up to 5 times; cross-host redirects and https to http downgrades are refused. HTTP 402 means the account is out of credits. Works with self-hosted URLs and `https://api.hindsight.ai`. |
| Page search floor | `pageSearchMinScores` defaults to `{"semantic": 0.55}` and is sent as `min_scores`. Invalid config is ignored with a warning. HTTP 400 mentioning `min_scores` retries once without the floor. The score scale depends on the embedder. |
| Project scoping | Opt-in `projectScoping: true` or `HINDSIGHT_PROJECT_SCOPING=true`. Off by default, and off means no behavior change. Page search stays unscoped. Writes reject both `project:*` and `scope:global`, and reject multiple `project:*` tags. Reads use `scope` `current` (default), `global`, or `all`, plus `project` only with `scope=current`. Tags are retrieval hygiene, not authorization. |

Config precedence: config file, then `HINDSIGHT_CONFIG_JSON`, then individual `HINDSIGHT_*` environment variables. Existing 0.2.0 environment variables keep their meaning.

## Brand and attribution

As of v0.4.0, the logo (`assets/logo.svg` and `assets/logo.png`) is the approved Hindsight eye mark restored from `v0.3.2`. The social card (`assets/social-card.svg` and `assets/social-card.png`) uses that eye mark with the distinct title `tyrell-hindsight`. The eye mark is derived from the Hindsight artwork distributed in [hindsightai/hindsight](https://github.com/hindsightai/hindsight), under the MIT License, Copyright (c) 2025 Vectorize AI, Inc. The notice is reproduced in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Hindsight AI granted written permission on December 25, 2026 to use the Hindsight eye mark for this distinct, unofficial community plugin, and asked that the name not be confused with official Hindsight plugins.

"Hindsight" and the Hindsight mark belong to Vectorize AI, Inc. / Hindsight AI. They are used here only to identify compatibility with Hindsight. `tyrell-hindsight` is an independent, unofficial community plugin by Will Bohn / Tyrell Nexus Corp. It is not affiliated with, sponsored by, or endorsed by Vectorize AI, Inc. or Hindsight AI.

See also [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
