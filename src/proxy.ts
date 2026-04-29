/**
 * Proxy mode — transparently front another MCP server and run every
 * `tools/call` through Interven before the upstream tool sees it.
 *
 * Wire-up (Claude Desktop / Cursor / Cline):
 *
 *   {
 *     "mcpServers": {
 *       "slack-via-interven": {
 *         "command": "npx",
 *         "args": [
 *           "-y", "@interven/mcp-guard", "proxy",
 *           "--", "npx", "-y", "@modelcontextprotocol/server-slack"
 *         ],
 *         "env": {
 *           "INTERVEN_API_KEY": "iv_live_...",
 *           "SLACK_BOT_TOKEN": "xoxb-..."
 *         }
 *       }
 *     }
 *   }
 *
 * From the client's perspective, the proxy speaks like the upstream Slack
 * MCP server — same tools, same schemas. Every tools/call gets scanned by
 * Interven first; ALLOW forwards to the real upstream, DENY returns an
 * error to the client, SANITIZE forwards with redacted args, REQUIRE_APPROVAL
 * blocks until the analyst approves.
 *
 * The LLM does not need to know Interven exists. It can't bypass.
 */
import { spawn } from "node:child_process";
import type { Writable } from "node:stream";

const PKG_VERSION = "0.2.0";
const DEFAULT_GATEWAY = "https://api.intervensecurity.com";

interface ProxyConfig {
  apiKey: string;
  gatewayUrl: string;
  scanTimeoutMs: number;
  upstreamCmd: string;
  upstreamArgs: string[];
  approvalPollMs: number;
  approvalMaxWaitMs: number;
}

interface ScanResponse {
  decision: "ALLOW" | "DENY" | "SANITIZE" | "REQUIRE_APPROVAL";
  risk_score: number;
  risk_band: string;
  reason_codes: string[];
  trace_id: string;
  approval_id?: string;
  sanitized_body?: unknown;
}

// ---------- JSON-RPC framing over stdio (newline-delimited JSON) ----------

interface JsonRpcMessage {
  jsonrpc?: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class LineFramer {
  private buf = "";

  feed(chunk: string, onLine: (line: string) => void): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) !== -1) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (line) onLine(line);
    }
  }
}

// ---------- Interven HTTP client (proxy-mode flavor) ----------

async function scanCall(
  cfg: ProxyConfig,
  toolName: string,
  args: unknown,
): Promise<ScanResponse> {
  const body = {
    method: "POST",
    url: `mcp://upstream/${toolName}`,
    body: args ?? {},
    runtime_type: "mcp_proxy",
    metadata: { upstream_cmd: cfg.upstreamCmd, tool_name: toolName },
  };

  const res = await fetch(`${cfg.gatewayUrl}/v1/scan`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": `interven-mcp-guard-proxy/${PKG_VERSION}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.scanTimeoutMs),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`scan failed: HTTP ${res.status} ${txt.slice(0, 200)}`);
  }

  return (await res.json()) as ScanResponse;
}

async function pollApproval(cfg: ProxyConfig, approvalId: string): Promise<"approved" | "denied" | "timeout"> {
  const deadline = Date.now() + cfg.approvalMaxWaitMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cfg.gatewayUrl}/v1/approvals/${encodeURIComponent(approvalId)}`, {
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "User-Agent": `interven-mcp-guard-proxy/${PKG_VERSION}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const j = (await res.json()) as { status?: string };
        if (j.status === "approved") return "approved";
        if (j.status === "denied") return "denied";
      }
    } catch {
      // transient — keep polling
    }
    await new Promise((r) => setTimeout(r, cfg.approvalPollMs));
  }
  return "timeout";
}

// ---------- Argv parsing ----------

export function parseProxyArgv(argv: string[]): { upstreamCmd: string; upstreamArgs: string[] } {
  // Expected shape: [..., "proxy", "--", "<cmd>", "<arg1>", "<arg2>", ...]
  const dashIdx = argv.indexOf("--");
  if (dashIdx === -1 || dashIdx === argv.length - 1) {
    throw new Error(
      "proxy mode requires '-- <upstream-cmd> [args...]' at the end of the argv",
    );
  }
  const tail = argv.slice(dashIdx + 1);
  return { upstreamCmd: tail[0], upstreamArgs: tail.slice(1) };
}

function loadProxyConfig(argv: string[]): ProxyConfig {
  const apiKey = process.env.INTERVEN_API_KEY?.trim();
  if (!apiKey) {
    process.stderr.write(
      "[interven-mcp-guard:proxy] FATAL: INTERVEN_API_KEY not set\n",
    );
    process.exit(1);
  }
  const { upstreamCmd, upstreamArgs } = parseProxyArgv(argv);
  return {
    apiKey,
    gatewayUrl: (process.env.INTERVEN_GATEWAY_URL || DEFAULT_GATEWAY).replace(/\/$/, ""),
    scanTimeoutMs: numEnv("INTERVEN_SCAN_TIMEOUT_MS", 30_000),
    upstreamCmd,
    upstreamArgs,
    approvalPollMs: numEnv("INTERVEN_APPROVAL_POLL_MS", 3_000),
    approvalMaxWaitMs: numEnv("INTERVEN_APPROVAL_MAX_WAIT_MS", 4 * 60 * 60 * 1000),
  };
}

function numEnv(name: string, def: number): number {
  const v = Number(process.env[name] ?? "");
  return Number.isFinite(v) && v > 0 ? v : def;
}

// ---------- Main proxy loop ----------

interface PendingCall {
  toolName: string;
  originalArgs: unknown;
  scanDecision: ScanResponse;
}

export async function runProxy(argv: string[]): Promise<void> {
  const cfg = loadProxyConfig(argv);

  process.stderr.write(
    `[interven-mcp-guard:proxy ${PKG_VERSION}] gateway=${cfg.gatewayUrl} upstream=${cfg.upstreamCmd} ${cfg.upstreamArgs.join(" ")}\n`,
  );

  // Spawn the upstream MCP server. stdio: pipe stdin & stdout for JSON-RPC
  // framing; inherit stderr so the upstream's logs surface to the operator.
  const child = spawn(cfg.upstreamCmd, cfg.upstreamArgs, {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });
  if (!child.stdin || !child.stdout) {
    process.stderr.write("[interven-mcp-guard:proxy] FATAL: child stdio not available\n");
    process.exit(1);
  }
  const childStdin = child.stdin;
  const childStdout = child.stdout;

  child.on("exit", (code) => {
    process.stderr.write(`[interven-mcp-guard:proxy] upstream exited code=${code}\n`);
    process.exit(code ?? 0);
  });

  // Track in-flight calls by request id so we can interpret the upstream's
  // response (and stamp our own scan info on it if we want to).
  const pending = new Map<number | string, PendingCall>();

  const clientFramer = new LineFramer();
  const upstreamFramer = new LineFramer();

  // ---- client -> proxy ----
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    clientFramer.feed(chunk.toString(), (line) => {
      void handleClientLine(line, childStdin, pending, cfg);
    });
  });
  process.stdin.on("end", () => {
    childStdin.end();
  });

  // ---- upstream -> client ----
  childStdout.setEncoding("utf8");
  childStdout.on("data", (chunk) => {
    upstreamFramer.feed(chunk.toString(), (line) => {
      handleUpstreamLine(line, process.stdout, pending);
    });
  });
}

async function handleClientLine(
  line: string,
  upstreamIn: Writable,
  pending: Map<number | string, PendingCall>,
  cfg: ProxyConfig,
): Promise<void> {
  let msg: JsonRpcMessage;
  try {
    msg = JSON.parse(line);
  } catch {
    upstreamIn.write(line + "\n");
    return;
  }

  // Only intercept tools/call. Everything else (initialize, tools/list,
  // resources/list, etc.) passes through unchanged.
  if (msg.method !== "tools/call" || !msg.params) {
    upstreamIn.write(line + "\n");
    return;
  }

  const params = msg.params as { name?: string; arguments?: unknown };
  const toolName = params.name ?? "<unknown>";
  const originalArgs = params.arguments ?? {};
  const id = msg.id ?? null;

  let decision: ScanResponse;
  try {
    decision = await scanCall(cfg, toolName, originalArgs);
  } catch (err) {
    // Fail-open vs fail-closed is a policy decision. We default to FAIL-CLOSED
    // (return error to client) because this is a security tool. Operators
    // who want fail-open can set INTERVEN_FAIL_OPEN=1.
    if (process.env.INTERVEN_FAIL_OPEN === "1") {
      process.stderr.write(`[proxy] scan error (fail-open): ${String(err)}\n`);
      upstreamIn.write(line + "\n");
      return;
    }
    writeJsonRpcError(
      id,
      -32000,
      `Interven scan error: ${String(err)}`,
      `[proxy] scan error (fail-closed): ${String(err)}\n`,
    );
    return;
  }

  switch (decision.decision) {
    case "ALLOW":
      process.stderr.write(
        `[proxy] ALLOW ${toolName} risk=${decision.risk_band} trace=${decision.trace_id}\n`,
      );
      pending.set(id ?? Symbol() as never, { toolName, originalArgs, scanDecision: decision });
      upstreamIn.write(line + "\n");
      return;

    case "SANITIZE": {
      const sanitized = decision.sanitized_body ?? originalArgs;
      const rewritten: JsonRpcMessage = {
        ...msg,
        params: { ...params, arguments: sanitized },
      };
      process.stderr.write(
        `[proxy] SANITIZE ${toolName} (${decision.reason_codes.join(",")}) trace=${decision.trace_id}\n`,
      );
      pending.set(id ?? Symbol() as never, { toolName, originalArgs, scanDecision: decision });
      upstreamIn.write(JSON.stringify(rewritten) + "\n");
      return;
    }

    case "DENY":
      process.stderr.write(
        `[proxy] DENY ${toolName} (${decision.reason_codes.join(",")}) trace=${decision.trace_id}\n`,
      );
      writeDenyResponse(id, toolName, decision);
      return;

    case "REQUIRE_APPROVAL":
      process.stderr.write(
        `[proxy] REQUIRE_APPROVAL ${toolName} approval=${decision.approval_id} trace=${decision.trace_id}\n`,
      );
      void handleApprovalAndForward(line, msg, decision, cfg, upstreamIn, id, toolName, originalArgs, pending);
      return;
  }
}

function handleUpstreamLine(
  line: string,
  clientOut: Writable,
  pending: Map<number | string, PendingCall>,
): void {
  // Pass upstream output through unchanged. We could attach Interven trace
  // metadata here, but most MCP clients render the raw response, so we
  // don't want to mangle it. Cleanup pending entries on response.
  try {
    const m = JSON.parse(line) as JsonRpcMessage;
    if (m.id !== undefined && m.id !== null) {
      pending.delete(m.id);
    }
  } catch {
    // not JSON — pass through
  }
  clientOut.write(line + "\n");
}

function writeDenyResponse(
  id: number | string | null,
  toolName: string,
  decision: ScanResponse,
): void {
  const body: JsonRpcMessage = {
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        {
          type: "text",
          text:
            `🛑 Interven blocked '${toolName}' — DENY ` +
            `(${decision.reason_codes.join(", ") || "policy"}). ` +
            `trace=${decision.trace_id}.`,
        },
      ],
      isError: true,
    },
  };
  process.stdout.write(JSON.stringify(body) + "\n");
}

function writeJsonRpcError(
  id: number | string | null,
  code: number,
  message: string,
  stderr?: string,
): void {
  if (stderr) process.stderr.write(stderr);
  const body: JsonRpcMessage = {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
  process.stdout.write(JSON.stringify(body) + "\n");
}

async function handleApprovalAndForward(
  rawLine: string,
  msg: JsonRpcMessage,
  decision: ScanResponse,
  cfg: ProxyConfig,
  upstreamIn: Writable,
  id: number | string | null,
  toolName: string,
  originalArgs: unknown,
  pending: Map<number | string, PendingCall>,
): Promise<void> {
  if (!decision.approval_id) {
    writeDenyResponse(id, toolName, decision);
    return;
  }
  const outcome = await pollApproval(cfg, decision.approval_id);
  if (outcome === "approved") {
    process.stderr.write(`[proxy] approval granted ${decision.approval_id} -> forwarding\n`);
    pending.set(id ?? Symbol() as never, { toolName, originalArgs, scanDecision: decision });
    upstreamIn.write(rawLine + "\n");
  } else if (outcome === "denied") {
    process.stderr.write(`[proxy] approval denied ${decision.approval_id}\n`);
    writeDenyResponse(id, toolName, decision);
  } else {
    process.stderr.write(`[proxy] approval timed out ${decision.approval_id}\n`);
    writeJsonRpcError(
      id,
      -32001,
      `Interven approval timed out for '${toolName}' after ${cfg.approvalMaxWaitMs}ms`,
    );
  }
}
