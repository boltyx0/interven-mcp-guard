#!/usr/bin/env node
/**
 * @interven/mcp-guard — Model Context Protocol server that scans tool calls
 * through Interven before they execute.
 *
 * Two modes:
 *   1. Default (standalone) — exposes `interven_scan` and `interven_scan_response`
 *      tools. The LLM has to opt in by calling them. See below.
 *   2. Proxy (`interven-mcp-guard proxy -- <upstream-cmd> [args...]`) — fronts
 *      another MCP server, intercepting every tools/call. The LLM cannot
 *      bypass. See `src/proxy.ts`.
 *
 * Wire-up (Claude Desktop / Cursor / Cline / OpenAI Agents SDK):
 *   ~/.config/claude/claude_desktop_config.json (or equivalent):
 *
 *   {
 *     "mcpServers": {
 *       "interven": {
 *         "command": "npx",
 *         "args": ["-y", "@interven/mcp-guard"],
 *         "env": { "INTERVEN_API_KEY": "iv_live_..." }
 *       }
 *     }
 *   }
 *
 * The MCP-aware client (Claude Desktop, etc.) discovers this server's tools
 * and the LLM can use them. The intended pattern:
 *
 *   1. Before the LLM invokes ANY tool from another MCP server, it calls
 *      `interven_scan` with the tool name, intended URL, method, and body.
 *   2. `interven_scan` returns a decision: ALLOW / DENY / SANITIZE /
 *      REQUIRE_APPROVAL with reason codes.
 *   3. The LLM either proceeds (ALLOW), uses the sanitized body (SANITIZE),
 *      asks for approval (REQUIRE_APPROVAL), or refuses (DENY).
 *
 * For agents that don't reliably call scan-first, run mcp-guard in
 * --proxy=<upstream-server> mode (see the proxy section below) where it
 * fronts another MCP server and intercepts every call. (Coming in v0.2 —
 * this v0.1 ships the standalone scan tool only.)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";

import { runProxy } from "./proxy.js";

const PKG_VERSION = "0.2.0";

// Dispatch on subcommand. In proxy mode, runProxy takes over stdin/stdout
// and the standalone-server setup below never runs.
//
// Argv shape: ["node", ".../dist/index.js", "proxy", "--", "<cmd>", ...]
if (process.argv[2] === "proxy") {
  runProxy(process.argv).catch((err) => {
    process.stderr.write(`[interven-mcp-guard:proxy] FATAL: ${String(err)}\n`);
    process.exit(1);
  });
} else {
  startStandaloneServer();
}

function startStandaloneServer(): void {
const DEFAULT_GATEWAY = "https://api.intervensecurity.com";

// --- Config from env -------------------------------------------------------

interface Config {
  apiKey: string;
  gatewayUrl: string;
  scanTimeoutMs: number;
}

function loadConfig(): Config {
  const apiKey = process.env.INTERVEN_API_KEY?.trim();
  if (!apiKey) {
    process.stderr.write(
      "[interven-mcp-guard] FATAL: INTERVEN_API_KEY env var not set.\n" +
        "  Get a key at https://app.intervensecurity.com/signup and pass it via\n" +
        "  the MCP server's `env` block in your client config.\n",
    );
    process.exit(1);
  }
  const gatewayUrl = (process.env.INTERVEN_GATEWAY_URL || DEFAULT_GATEWAY).replace(/\/$/, "");
  const rawTimeout = Number(process.env.INTERVEN_SCAN_TIMEOUT_MS || "30000");
  const scanTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? rawTimeout : 30000;
  return { apiKey, gatewayUrl, scanTimeoutMs };
}

// --- Interven /v1/scan client ---------------------------------------------

interface ScanResponse {
  decision: "ALLOW" | "DENY" | "SANITIZE" | "REQUIRE_APPROVAL";
  risk_score: number;
  risk_band: string;
  reason_codes: string[];
  trace_id: string;
  approval_id?: string;
  sanitized_body?: unknown;
}

async function scanTool(
  cfg: Config,
  body: { method: string; url: string; body: unknown; runtime_type: string },
): Promise<ScanResponse> {
  // One retry on transport / 5xx errors; never on timeout (avoids duplicate
  // approvals if Interven completed server-side while we gave up waiting).
  const post = async (): Promise<Response> =>
    fetch(`${cfg.gatewayUrl}/v1/scan`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": `interven-mcp-guard/${PKG_VERSION}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.scanTimeoutMs),
    });

  let res: Response;
  try {
    res = await post();
  } catch (err) {
    const isTimeout = /TimeoutError|AbortError|timed out|timeout/i.test(String(err));
    if (isTimeout) {
      throw new McpError(
        ErrorCode.InternalError,
        `Interven scan timed out after ${cfg.scanTimeoutMs}ms — check INTERVEN_GATEWAY_URL or raise INTERVEN_SCAN_TIMEOUT_MS`,
      );
    }
    // transport error — retry once
    await new Promise((r) => setTimeout(r, 400));
    try {
      res = await post();
    } catch (err2) {
      throw new McpError(
        ErrorCode.InternalError,
        `Interven scan transport error: ${String(err2)}`,
      );
    }
  }

  if (res.status >= 500 && res.status <= 599) {
    await new Promise((r) => setTimeout(r, 400));
    res = await post();
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new McpError(
      ErrorCode.InternalError,
      `Interven returned non-JSON (status=${res.status})`,
    );
  }

  if (!res.ok) {
    const errMsg = (data as { error?: string })?.error || `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new McpError(ErrorCode.InvalidRequest, `Interven: ${errMsg} (check INTERVEN_API_KEY)`);
    }
    throw new McpError(ErrorCode.InternalError, `Interven: ${errMsg}`);
  }

  return data as ScanResponse;
}

// --- MCP server setup ------------------------------------------------------

const cfg = loadConfig();

const server = new Server(
  {
    name: "interven-mcp-guard",
    version: PKG_VERSION,
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

// --- tools/list ------------------------------------------------------------

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "interven_scan",
      description:
        "Scan an outbound tool call through Interven BEFORE executing it. Returns ALLOW / DENY / SANITIZE / REQUIRE_APPROVAL with reason codes. Call this immediately before invoking any tool that touches external systems (Slack, GitHub, Drive, Salesforce, HubSpot, AWS, internal HTTP endpoints) to enforce the tenant's policy + risk model. If the decision is DENY or REQUIRE_APPROVAL, do not execute the tool.",
      inputSchema: {
        type: "object",
        properties: {
          tool_name: {
            type: "string",
            description: "Name of the tool the agent intends to call (e.g. 'slack_post', 'create_jira_issue').",
          },
          url: {
            type: "string",
            description:
              "Absolute URL the call would hit (e.g. https://hooks.slack.com/services/T../B../...). Required so Interven can normalize and apply the right policy.",
          },
          method: {
            type: "string",
            enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
            description: "HTTP verb the agent intends to use.",
          },
          body: {
            description:
              "Request body (object, array, string, or null). Pass the actual payload — Interven scans it for PII, secrets, INTERNAL markers, and matches body-contains policy conditions.",
          },
        },
        required: ["tool_name", "url", "method"],
      },
    },
    {
      name: "interven_scan_response",
      description:
        "Classify the response body of a tool call you already executed. Used for forensics and for read→write exfil detection (e.g. you fetched a Drive doc, now Interven knows what content the agent saw, so a later post-to-Slack can be correlated).",
      inputSchema: {
        type: "object",
        properties: {
          trace_id: {
            type: "string",
            description: "The trace_id returned by an earlier interven_scan call.",
          },
          response_body: {
            description: "The actual response body the upstream returned (object, array, or string).",
          },
          response_status: {
            type: "number",
            description: "Optional HTTP status code from the upstream response.",
          },
        },
        required: ["trace_id", "response_body"],
      },
    },
  ],
}));

// --- tools/call ------------------------------------------------------------

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  if (name === "interven_scan") {
    const a = (args ?? {}) as {
      tool_name?: string;
      url?: string;
      method?: string;
      body?: unknown;
    };
    if (!a.tool_name || !a.url || !a.method) {
      throw new McpError(
        ErrorCode.InvalidParams,
        "tool_name, url, and method are required for interven_scan",
      );
    }
    const result = await scanTool(cfg, {
      method: a.method,
      url: a.url,
      body: a.body ?? {},
      runtime_type: "mcp",
    });

    const summary = formatScanResult(a.tool_name, result);
    return {
      content: [
        { type: "text", text: summary },
        // Also attach the raw decision JSON so programmatic clients (Cursor, Cline) can use it.
        { type: "text", text: `\nRaw decision:\n${JSON.stringify(result, null, 2)}` },
      ],
      isError: result.decision === "DENY",
    };
  }

  if (name === "interven_scan_response") {
    const a = (args ?? {}) as {
      trace_id?: string;
      response_body?: unknown;
      response_status?: number;
    };
    if (!a.trace_id || a.response_body === undefined) {
      throw new McpError(
        ErrorCode.InvalidParams,
        "trace_id and response_body are required for interven_scan_response",
      );
    }
    const res = await fetch(`${cfg.gatewayUrl}/v1/scan/response`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": `interven-mcp-guard/${PKG_VERSION}`,
      },
      body: JSON.stringify({
        trace_id: a.trace_id,
        response_body: a.response_body,
        response_status: a.response_status,
      }),
      signal: AbortSignal.timeout(cfg.scanTimeoutMs),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new McpError(
        ErrorCode.InternalError,
        `Interven: ${(data as { error?: string })?.error || `HTTP ${res.status}`}`,
      );
    }
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }

  throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
});

// --- resources -------------------------------------------------------------

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: "interven://about",
      name: "About Interven",
      description:
        "What Interven does, when to call interven_scan, and how to interpret decisions. Read this once at session start to load policy guidance into context.",
      mimeType: "text/markdown",
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri === "interven://about") {
    return {
      contents: [
        {
          uri: "interven://about",
          mimeType: "text/markdown",
          text: ABOUT_MD,
        },
      ],
    };
  }
  throw new McpError(ErrorCode.InvalidRequest, `Unknown resource: ${req.params.uri}`);
});

// --- helpers ---------------------------------------------------------------

function formatScanResult(toolName: string, r: ScanResponse): string {
  const reasonsTxt = r.reason_codes.length ? ` (${r.reason_codes.join(", ")})` : "";
  switch (r.decision) {
    case "ALLOW":
      return `✅ ALLOW — proceed to invoke '${toolName}'. risk=${r.risk_band} ${r.risk_score.toFixed(2)}.${reasonsTxt}`;
    case "DENY":
      return `🛑 DENY — DO NOT invoke '${toolName}'.${reasonsTxt} Interven blocked this call. trace=${r.trace_id}.`;
    case "SANITIZE":
      return `🧹 SANITIZE — invoke '${toolName}' but use the redacted body in 'sanitized_body' below, NOT the original.${reasonsTxt} trace=${r.trace_id}.`;
    case "REQUIRE_APPROVAL":
      return (
        `⏸ REQUIRE_APPROVAL — pause and ask the user to approve in the Interven Console.${reasonsTxt} ` +
        `Approve at: https://app.intervensecurity.com/approvals/${r.approval_id ?? ""}. ` +
        `Once approved, call interven_scan again with the same args; it will auto-ALLOW within 10 minutes (RECENT_APPROVAL_GRANT). trace=${r.trace_id}.`
      );
  }
}

const ABOUT_MD = `# Interven (interven-mcp-guard)

Interven is an inline policy + risk firewall for AI-agent tool calls. This MCP
server exposes \`interven_scan\` so the LLM can ask Interven whether a tool
call is safe before executing it.

## When to call \`interven_scan\`

Call it **before every tool invocation** that:

- Sends data to an external system (Slack, email, webhook, file upload)
- Touches credentials or PII (passwords, tokens, addresses, IDs)
- Performs a write or admin action (create issue, share folder, attach IAM policy)
- Hits an unfamiliar URL the agent hasn't called before

Skip it for purely read-only operations against trusted local resources.

## Decision codes

- **ALLOW** → invoke the tool with the original args.
- **SANITIZE** → invoke the tool but use \`sanitized_body\` (the redacted version
  Interven returns) instead of the original args.
- **DENY** → do not invoke. Tell the user why, citing the reason codes.
- **REQUIRE_APPROVAL** → do not invoke yet. Tell the user an analyst must
  approve at the Console URL Interven returns. After approval, call
  \`interven_scan\` again with the same args — it will auto-ALLOW within
  10 minutes (recent-approval-grant short-circuit).

## After execution: \`interven_scan_response\`

If you executed an ALLOW'd read (e.g. fetched a Drive file), pass the response
body back to \`interven_scan_response\` with the original trace_id. This
records what the agent actually saw and feeds correlation rules that detect
read→write exfiltration chains.
`;

// --- run -------------------------------------------------------------------

const transport = new StdioServerTransport();
server.connect(transport).then(
  () => {
    process.stderr.write(
      `[interven-mcp-guard ${PKG_VERSION}] connected via stdio. Gateway: ${cfg.gatewayUrl}\n`,
    );
  },
  (err) => {
    process.stderr.write(`[interven-mcp-guard] FATAL: ${String(err)}\n`);
    process.exit(1);
  },
);

} // end startStandaloneServer
