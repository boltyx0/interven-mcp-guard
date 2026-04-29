# Changelog

All notable changes to `@interven/mcp-guard` are documented in this file.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- (planned) `interven_explain` tool that returns the policy text behind
  a recent decision.
- (planned) HTTP transport for clients that don't use stdio.

## [0.2.1] — 2026-04-29

### Fixed

- Repository URL in `package.json` now points at the live source repo at
  [github.com/boltyx0/interven-mcp-guard](https://github.com/boltyx0/interven-mcp-guard).
  Previous 0.2.0 had a stale URL that 404'd on npmjs.com.

## [0.2.0] — 2026-04-28

### Added

- **Proxy mode.** Run `interven-mcp-guard proxy -- <upstream-cmd> [args...]`
  to spawn another MCP server as a child and intercept every `tools/call`
  transparently. The LLM cannot bypass.
- Approval polling in proxy mode: REQUIRE_APPROVAL blocks until the
  analyst approves in the Console or `INTERVEN_APPROVAL_MAX_WAIT_MS`
  elapses (default 4 hours).
- `INTERVEN_FAIL_OPEN=1` opt-in for fail-open behavior when `/v1/scan`
  is unreachable. Default remains fail-closed.

## [0.1.0] — 2026-04-28

### Added

- Initial release. Stdio MCP server exposing two tools (`interven_scan`,
  `interven_scan_response`) and one resource (`interven://about`).
- Support for `INTERVEN_API_KEY`, `INTERVEN_GATEWAY_URL`,
  `INTERVEN_SCAN_TIMEOUT_MS` env vars.
- One-shot retry on transport / 5xx errors; never on timeout (avoids
  duplicate approvals).
- Wire-up documented for Claude Desktop, Cursor, Cline, and the OpenAI
  Agents SDK.
- MIT license, CONTRIBUTING.md, SECURITY.md.
