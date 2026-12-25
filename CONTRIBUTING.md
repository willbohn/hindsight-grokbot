# Contributing to hindsight-grokbot

Thanks for helping improve `hindsight-grokbot`. Bug reports, docs, and tests for this community plugin are welcome. By participating, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

This repository is an independent, unofficial community plugin by Will Bohn. It is not affiliated with or endorsed by Hindsight AI or Vectorize AI, Inc.

## Upstream boundary

Hindsight itself — the memory server, API, and the upstream integrations under [`hindsightai/hindsight`](https://github.com/hindsightai/hindsight) — belongs to that project. Do not open pull requests or issues there from work on this plugin, and do not treat this repository as the place to change Hindsight core.

Changes that belong in Hindsight core should go to [`hindsightai/hindsight`](https://github.com/hindsightai/hindsight). Changes to this Grok Bot / Cursor plugin belong here.

## Repository layout

```text
server/index.mjs          # Zero-dependency stdio MCP server
plugin.json               # Agent Plugins manifest
.cursor-plugin/plugin.json
mcp.json                  # MCP server launch config
skills/                   # hindsight-memory and setup skills
assets/                   # Logo and social card
test/                     # Mock Hindsight server, smoke, feature, integrity, handshake, and asset checks
.github/workflows/ci.yml  # Node 20 and Node 22
```

## Prerequisites

| Tool | Needed for | Required? |
|---|---|---|
| Node.js 20+ | Syntax check, tests, and the MCP server | Yes |

There are no npm runtime dependencies.

## Local development and tests

These are the same commands CI runs in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

```sh
npm run check
npm test
node test/handshake.mjs
node test/assets.mjs
```

`npm test` runs the mock-server suites, integrity checks, the stdio handshake, and asset dimension checks.

## Pull request expectations

- Keep the scope focused. One fix or feature per pull request is easier to review.
- Add or update tests when tool behavior, manifests, skills, or assets change.
- Run the checks above before opening the pull request.
- Update the README and [CHANGELOG.md](CHANGELOG.md) when behavior or version changes.
- Keep the community status explicit. Do not describe this plugin as an official Hindsight or Vectorize release.
- Report security issues privately. See [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE). Third-party notices for the Hindsight mark are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
