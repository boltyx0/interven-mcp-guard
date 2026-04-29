# Contributing to `@interven/mcp-guard`

Thanks for considering a contribution. This package is the open-source MCP
server that puts [Interven](https://intervensecurity.com) in front of AI
agent tool calls. It's MIT licensed and we accept contributions from the
community.

## Ground rules

- **The package must remain useful without an Interven account.** If you're
  adding a feature, the failure mode when the user has no `INTERVEN_API_KEY`
  must be a clear error message, not a crash and not silent success.
- **No vendor lock-in.** Anything we add here that talks to Interven over
  HTTP must work against a self-hosted gateway via `INTERVEN_GATEWAY_URL`.
- **Stdio transport is the default and the priority.** If you add HTTP
  transport, it goes behind a flag and stdio remains the supported path.

## Local development

```bash
git clone https://github.com/boltyx0/interven-mcp-guard
cd interven-mcp-guard
npm install
npm run build
```

To run against a real Claude Desktop / Cursor / Cline client during
development, point the client's MCP config at your local build:

```json
{
  "mcpServers": {
    "interven-dev": {
      "command": "node",
      "args": ["/abs/path/to/interven-mcp-guard/dist/index.js"],
      "env": {
        "INTERVEN_API_KEY": "iv_live_...",
        "INTERVEN_GATEWAY_URL": "https://api.intervensecurity.com"
      }
    }
  }
}
```

Restart the client. Watch stderr — the server logs there.

## Tests

```bash
npm test
```

Tests run against a mocked `/v1/scan` endpoint by default. To run against
a live gateway, set `INTERVEN_API_KEY` and `INTERVEN_LIVE_TESTS=1`.

## Submitting a PR

1. Fork → branch → push.
2. Open the PR against `main`. Use a Conventional-Commits-style title
   (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`).
3. Include in the description: the user-visible problem, the fix, and how
   you tested.
4. CI will run lint, build, and tests. Don't merge if CI fails.
5. We'll review within 48 hours on weekdays.

## What we accept

- Bug fixes (always).
- New MCP-compatible client wire-up docs (Claude Desktop variants, Cursor,
  Cline, OpenAI Agents SDK, others).
- New tools the LLM can call (e.g. an `interven_explain` tool that returns
  the policy text behind a recent decision).
- Performance fixes (timeouts, retries, connection pooling).
- Better error messages.

## What we don't accept

- Changes that hide the policy decision from the LLM (e.g. silently
  swallowing DENY).
- Anything that introduces a third-party dependency without a clear
  justification.
- Telemetry / phone-home behavior. The package only talks to the configured
  Interven gateway, nothing else.
- Dependencies on closed-source Interven internals — only the public
  `/v1/scan` and `/v1/scan/response` HTTP API.

## Reporting security issues

Don't open a public issue. Email `security@intervensecurity.com` with a
description and proof-of-concept. We acknowledge within 24 hours and aim
to fix and release within 7 days. See `SECURITY.md` for the full policy.

## Releases

Maintainers cut releases:

```bash
npm version patch    # or minor / major
npm publish --access public
git push --follow-tags
```

The `prepublishOnly` script runs the build automatically. Tag the release
on GitHub with the auto-generated changelog from `CHANGELOG.md`.
