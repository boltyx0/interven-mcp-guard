# Security policy

## Supported versions

The latest published `0.x` version on npm is supported. We will backport
security fixes one minor version, not further.

| Version | Supported |
|---------|-----------|
| 0.x (latest) | ✅ |
| 0.x (n-1)    | 🟡 (security fixes only) |
| < 0.x (n-1)  | ❌ |

## Reporting a vulnerability

**Do not open a public GitHub issue for security reports.**

Email **security@intervensecurity.com** with:

- A description of the vulnerability
- The version of `@interven/mcp-guard` you tested against
- Reproduction steps or a proof-of-concept
- The impact (RCE, DoS, info-disclosure, etc.)

We commit to:

- **Acknowledge** within 24 hours (weekdays).
- **Triage and reply** within 72 hours.
- **Patch and release** within 7 days for high-severity issues, sooner for
  critical ones.
- **Credit** the reporter in the changelog and release notes (unless you
  prefer to remain anonymous).

We do not currently run a paid bug bounty program, but high-quality reports
that result in shipped fixes get a thank-you, a credit, and Interven swag
(stickers / shirts) on request.

## Threat model for this package

`@interven/mcp-guard` runs as an MCP stdio server, launched by an MCP
client (Claude Desktop, Cursor, Cline, OpenAI Agents SDK, etc.). It talks
to a single configured upstream — the Interven gateway — and nothing else.

In scope for security reports:

- Bugs that cause the package to leak `INTERVEN_API_KEY` or the contents
  of scanned tool calls outside the configured gateway.
- Bugs that cause the package to misreport a `DENY` decision as `ALLOW`
  (or vice versa).
- Bugs in the JSON parsing of `/v1/scan` responses that could be exploited
  by a compromised gateway response.
- Supply-chain concerns about transitive dependencies.

Out of scope:

- Compromise of the host machine running the MCP client. We trust the host.
- Compromise of the Interven gateway itself (separate threat model — see
  the gateway repo).
- LLM jailbreaks that cause the model to skip calling `interven_scan` —
  this is a policy / prompt problem, not a server bug. (Use proxy mode
  in v0.2 if you need to make scanning non-optional.)

## Known limitations

- The package trusts the response from `INTERVEN_GATEWAY_URL`. If you
  override `INTERVEN_GATEWAY_URL` to a malicious endpoint, that endpoint
  can return crafted JSON. We do not currently sign or verify the response
  beyond schema-validating it. Consider this when self-hosting.
- The package logs decision summaries to stderr. If the MCP client logs
  stderr to disk, those summaries (which can contain redacted tool args)
  end up on disk. Configure your client's logging accordingly.
