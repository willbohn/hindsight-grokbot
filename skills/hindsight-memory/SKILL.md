---
name: hindsight-memory
description: Use a self-hosted Hindsight memory bank to recall, retain, and reflect across sessions, maintain living knowledge pages and directives, and run self-hosted health, queue-recovery, and consolidation TLC.
---

# Hindsight Memory & Self-Hosted TLC

Use this skill whenever the user wants persistent long-term memory backed by Hindsight, or wants to check, tune, or heal their self-hosted Hindsight instance.

## 1. Choosing the right memory read tool
- **Fast factual lookup** → `hindsight_recall`. Uses semantic + entity graph + temporal search. Set `prefer_observations: true` when you want consolidated observations to supersede duplicate raw facts, and use `temporal_window` for date-bounded questions ("last month", "Q4").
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
- **Directives:** Use `hindsight_directives` (`list` / `create` / `delete`) for persistent hard rules that `hindsight_reflect` should always obey.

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
