# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-26

### Changed

- Renamed the GitHub repository from `willbohn/hindsight-grokbot` to `willbohn/tyrell-hindsight`, and renamed the plugin and MCP server from `hindsight-memory` to `tyrell-hindsight`, so the name stays distinct from official Hindsight plugins.
- Restored the approved Hindsight eye mark in `assets/logo.svg` and 512×512 `assets/logo.png` from `v0.3.2`.
- Updated `assets/social-card.svg` and 1280×640 `assets/social-card.png` to show the Hindsight eye mark with the distinct title `tyrell-hindsight` and the subtitle "Unofficial community Hindsight plugin for Grok Bot & Cursor".
- Updated the README brand and attribution section and `THIRD_PARTY_NOTICES.md` with the upstream MIT notice, the written permission granted by Hindsight AI on December 25, 2026 to use the Hindsight eye mark for this distinct, unofficial community plugin, and the non-affiliation notice.
- Bumped the plugin version from 0.3.3 to 0.4.0.

## [0.3.3] - 2026-12-24

### Changed

- Replaced `assets/logo.svg`, 512×512 `assets/logo.png`, `assets/social-card.svg`, and 1280×640 `assets/social-card.png` with original community artwork created for `willbohn/hindsight-grokbot` (MIT License, Copyright (c) 2026 Will Bohn). No upstream Vectorize or Hindsight logo assets are bundled.
- Updated the README brand and attribution section and `THIRD_PARTY_NOTICES.md` to describe the original community artwork and to keep the compatibility and non-affiliation notice.
- Bumped the plugin version from 0.3.2 to 0.3.3.

## [0.3.2] - 2026-12-24

Community documentation and attribution for the independent `hindsight-grokbot` plugin.

### Added

- `CHANGELOG.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and `SECURITY.md`.
- `THIRD_PARTY_NOTICES.md` with the upstream MIT copyright notice for the Hindsight vector mark.
- README section on brand and attribution.
- `"license": "MIT"` in `package.json`.

## [0.3.1] - 2026-12-24

### Changed

- Replaced `assets/logo.svg`, 512×512 `assets/logo.png`, `assets/social-card.svg`, and 1280×640 `assets/social-card.png` with the approved artwork based on the Hindsight eye mark and horizontal lockup.
- Bumped the plugin version from 0.3.0 to 0.3.1.

## [0.3.0] - 2026-12-24

### Added

- Hindsight Coding Agents 0.10 features on the zero-dependency stdio MCP server: Sessions API via `hindsight_append_session`, reflect sources, ingest `entities`, `recallTagGroups`, git origin placeholders, redirect-safe auth (`apiTokenEnv`, `apiHeaders`, `apiHeadersCommand`), and `pageSearchMinScores`.
- Explicit Sessions API tools, because a Grok Bot MCP + skills plugin cannot run upstream per-turn hooks.
- Opt-in `projectScoping` (default off).
- Community logo and social-card artwork, and GitHub Actions CI on Node 20 and Node 22.

## [0.2.0] - 2026-12-18

### Added

- Self-hosted resilience, Hindsight API contract fixes, and bank bootstrap.
- MIT `LICENSE`.

## [0.1.0] - 2026-12-18

Initial community Cursor / Agent Plugin: zero-dependency stdio MCP server, `plugin.json`, `mcp.json`, and the `hindsight-memory` skill for self-hosted Hindsight.

[0.4.0]: https://github.com/willbohn/tyrell-hindsight/releases/tag/v0.4.0
[0.3.3]: https://github.com/willbohn/tyrell-hindsight/releases/tag/v0.3.3
[0.3.2]: https://github.com/willbohn/tyrell-hindsight/releases/tag/v0.3.2
[0.3.1]: https://github.com/willbohn/tyrell-hindsight/releases/tag/v0.3.1
[0.3.0]: https://github.com/willbohn/tyrell-hindsight/releases/tag/v0.3.0
[0.2.0]: https://github.com/willbohn/tyrell-hindsight/compare/c7d9271...96d8044
[0.1.0]: https://github.com/willbohn/tyrell-hindsight/commit/c7d9271
