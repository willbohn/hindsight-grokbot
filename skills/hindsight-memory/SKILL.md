---
name: hindsight-memory
description: Use a self-hosted Hindsight memory bank to recall, retain, and reflect across sessions, maintain living knowledge pages and directives, and run self-hosted health, queue-recovery, and consolidation TLC.
---

# Hindsight Memory & Self-Hosted TLC

Use this skill whenever the user wants persistent long-term memory backed by Hindsight, or wants to check, tune, or heal their self-hosted Hindsight instance.

## 1. Choosing the right memory read tool
- **Fast factual lookup** → `hindsight_recall`. Uses semantic + entity graph + temporal search. Set `prefer_observations: true` when you want consolidated observations to supersede duplicate raw facts, and use `temporal_window` for date-bounded questions ("last month", "Q4") — it boosts memories dated in that window but does not exclude others, so still check dates. Pass `query_timestamp` to anchor relative dates.
- **Cross-memory synthesis, patterns, or open-ended questions** → `hindsight_reflect`. Uses Hindsight's LLM reflection engine over facts, observations, mental models, and active directives. Set `abstain: true` when you prefer an explicit "not enough evidence" over guessing.
- **Curated topic summaries** → `hindsight_search_pages` or `hindsight_list_pages`, then `hindsight_read_page`. Pages are living mental models kept in a folder tree.

## 2. Writing & correcting memories (Hermes-style + cleaner fixes)
- **Retain durable facts** with `hindsight_retain`: decisions, preferences, project architecture, people/relationships, and lessons learned. Include a short `context` label (e.g. `"preferences"`, `"project:foo"`) and `tags` when scoping matters. Use `async: true` for large batches.
- **Fix wrong or outdated memories cleanly:**
  1. Find the stale unit with `hindsight_recall` or `hindsight_list_memories`.
  2. Call `hindsight_invalidate_memories` with the bad `memory_ids` and a clear `reason` (e.g. `"superseded"`, `"incorrect"`, `"duplicate"`).
  3. Call `hindsight_retain` with the corrected fact (what changed, what is true now, and why).
  4. If consolidated observations look stale, trigger `hindsight_consolidate(action="trigger")`.

## 3. Living Pages & Directives
- **Pages:** Only call `hindsight_create_page` when the user asks for a living summary page (or during an explicit knowledge-base build). **Important Hindsight rule:** `tags` on `hindsight_create_page` *filter* which memories build the page (default `all_strict`), not decorative labels—omit `tags` to build from the whole bank. Call `hindsight_refresh_mental_model` to refresh an existing page after big memory updates.
- **Directives:** Use `hindsight_directives` (`list` / `create` / `delete`) for persistent hard rules that `hindsight_reflect` should always obey. `list` returns only active directives unless `include_inactive: true`.
- **New bank:** If `hindsight_health` reports `bank_exists: false`, the bank is created by the first `hindsight_retain`, or explicitly with `hindsight_setup_bank` (optionally setting `reflect_mission`, `retain_mission`, `observations_mission`, and disposition).

## 4. Self-Hosted Maintenance & TLC Runbook
Run this playbook on demand ("check on Hindsight", "Hindsight feels slow/stale") or as a scheduled routine:

1. **Health & version check:** Call `hindsight_health(include_stats=true, check_llm=false)` first. Only set `check_llm=true` when diagnosing LLM failures or doing a scheduled deep check (it makes a minimal live provider call).
2. **Triage warnings from `stats`:**
   - `failed_operations > 0` → Call `hindsight_operations(action="list", status="failed")`. Inspect `error_message`. Retry transient failures with `action="retry"` or clear unrecoverable ones with `action="cancel"`.
   - `failed_consolidation > 0` or `last_consolidated_at` is stale → Call `hindsight_consolidate(action="recover")`, then `action="trigger"`.
   - `pending_consolidation > 100` → Call `hindsight_consolidate(action="trigger")` so observations stay fresh.
3. **Diagnose LLM slowness / errors:** Call `hindsight_llm_requests(status="error", limit=20)` (or without `status` to inspect recent latency and token usage).
4. **Reprocess after model/prompt upgrades:** Use `hindsight_documents(action="list")` and `hindsight_documents(action="reprocess", document_id=...)` to re-extract key documents without re-uploading.
5. **Confirm destructive actions first:** Never delete documents (`hindsight_documents(action="delete")`), invalidate large batches of memories, or mutate `hindsight_bank_config(action="update")` without confirming the exact target with the user.

## 5. Scheduled TLC Routines (Grok Bot)
When asked to set up or run recurring maintenance, follow these recipes. Stay read-mostly and ask before destructive actions.

- **Daily health & failed-operation check:** `hindsight_health(include_stats=true)` → if `failed_operations > 0`, `hindsight_operations(action="list", status="failed")`, retry only transient failures → report only if action is needed.
- **Weekly consolidation & stale-page refresh:** `hindsight_bank_stats` → `hindsight_consolidate(action="trigger")` if `pending_consolidation > 0` → `hindsight_list_pages` and `hindsight_refresh_mental_model` for stale pages → `hindsight_llm_requests(status="error", limit=20)`.
- **Monthly deep check:** `hindsight_health(check_llm=true)`, `hindsight_list_banks`, and a backup reminder.

## 6. Reading Errors
- `network` / `timeout`: Hindsight unreachable or slow — check the URL, container, Tailscale; consider `async: true` for large retains.
- `unavailable` (502/503/504): reverse proxy cannot reach Hindsight, or the database is not ready — run `hindsight_health`.
- `bad_response`: an HTML page came back — `HINDSIGHT_API_URL` points at a login page or the UI (port 9999) instead of the API (port 8888).
- `auth`: set or correct `HINDSIGHT_API_KEY`.
- `_truncation` in a result: the response was capped to protect the context window — request a smaller `limit` or page with `offset` / `next_offset`.
