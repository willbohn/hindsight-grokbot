# Security Policy

## Supported versions

`hindsight-grokbot` is pre-1.0. Security fixes land on the `main` branch, and only the latest commit on `main` is supported.

| Version | Supported |
|---|---|
| `main` (latest) | Yes |
| Older commits or tags | No |

## Reporting a vulnerability

Please **do not open a public issue** for security problems, and do not post proof-of-concept exploits publicly.

Report vulnerabilities privately through GitHub Private Vulnerability Reporting:

1. Go to the [Security tab of willbohn/hindsight-grokbot](https://github.com/willbohn/hindsight-grokbot/security).
2. Click **Report a vulnerability** ([direct link](https://github.com/willbohn/hindsight-grokbot/security/advisories/new)).

Please include:

- The affected component (stdio MCP server, manifest, skill, or config handling) and commit or version.
- The Hindsight deployment involved, if relevant (self-hosted URL or Hindsight Cloud), without including API keys, tokens, or custom header values.
- Steps to reproduce, ideally with a minimal MCP request or config.
- The impact you see, for example credential leakage, an unsafe redirect, authentication bypass, or unexpected writes to a memory bank.

## What to expect

- **Acknowledgement** within 7 days.
- **Triage and a status update** within 14 days, including whether the report is accepted and a rough fix timeline.
- **Coordinated disclosure:** we will credit you in the advisory if you want, and ask that details stay private until a fix is on `main`.

## Scope

In scope for this plugin:

- The stdio MCP server in `server/index.mjs`, including request parsing, timeouts, and response handling.
- Authentication and header handling: `HINDSIGHT_API_KEY`, `HINDSIGHT_API_TOKEN`, `apiTokenEnv`, `apiHeaders`, and `apiHeadersCommand`.
- Redirect handling. The server uses manual redirects, follows same-host redirects up to 5 times, and refuses cross-host redirects and https-to-http downgrades so bearer tokens and custom `apiHeaders` are not forwarded to another host, and so an auth-proxy login page is not treated as a successful Hindsight response.
- Leakage of secrets through logs, errors, tool results, or git origin placeholders.
- Plugin configuration that could send memory or credentials to an unintended host.

Out of scope:

- Vulnerabilities in the Hindsight server itself. Report those to [`hindsightai/hindsight`](https://github.com/hindsightai/hindsight/security).
- Compromise of a Hindsight instance caused only by that instance's own configuration, outside this plugin.
- Issues that require an attacker to already control the local environment that launches the MCP server, unless the plugin then exposes credentials or memory beyond that environment.
