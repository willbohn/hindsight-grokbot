---
name: hindsight-memory-setup
description: Use when configuring the hindsight-memory plugin for Hindsight Cloud or a self-hosted Hindsight server, including bank names, tokens, and the optional coding-agent config file.
---

# Set up hindsight-memory

This is Will Bohn's community plugin. It is not an official Hindsight or Vectorize release.

1. Point `HINDSIGHT_API_URL` at self-hosted Hindsight (default `http://localhost:8888`) or Hindsight Cloud (`https://api.hindsight.ai`).
2. Set `HINDSIGHT_API_KEY`, or `apiTokenEnv` in `~/.hindsight/coding-agent.json` (override the path with `HINDSIGHT_CONFIG`).
3. Choose a bank before writing memory: `grok-bot::<bot-name>`, `grok-bot::shared`, or `cursor::<project-name>`. Do not leave the bot named "Grok Bot" if it will be renamed later.
4. Optional config keys: `sessionsApi`, `reflectIncludeSources`, `recallTagGroups`, `recallTags`, `pageSearchMinScores`, `apiHeaders`, `apiHeadersCommand`, `projectScoping`.
5. Verify with `hindsight_health`. HTTP 402 means the account is out of credits.

Automatic per-turn thought injection requires host hooks, which this MCP + skills plugin does not run. Use `hindsight_append_session` explicitly.
