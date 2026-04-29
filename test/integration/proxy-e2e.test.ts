/**
 * End-to-end integration test for proxy mode.
 *
 *   [test driver] --stdin--> [proxy under test (dist/index.js proxy --)]
 *                                  |
 *                                  +--> child: fake-upstream.mjs
 *                                  |
 *                                  +--> HTTP -> mock /v1/scan listening on
 *                                       127.0.0.1:<random-port>
 *
 * The test verifies:
 *   1. tools/list passes through unchanged (no scan)
 *   2. tools/call with ALLOW decision forwards to upstream and returns the
 *      upstream's result
 *   3. tools/call with DENY decision returns an isError result, upstream
 *      never sees the call
 *   4. tools/call with SANITIZE decision forwards a rewritten body
 *
 * The proxy must be built first (`npm run build`) — these tests run
 * against `dist/index.js`.
 */
import { spawn, ChildProcess } from "node:child_process";
import { createServer, IncomingMessage, ServerResponse, Server } from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_DIST = path.resolve(__dirname, "../../dist/index.js");
const FAKE_UPSTREAM = path.resolve(__dirname, "../fixtures/fake-upstream.mjs");

interface ScanReceived {
  tool_name: string;
  body: unknown;
}

let mockServer: Server;
let mockPort = 0;
let nextDecision: {
  decision: "ALLOW" | "DENY" | "SANITIZE" | "REQUIRE_APPROVAL";
  sanitized_body?: unknown;
  reason_codes?: string[];
} = { decision: "ALLOW" };
const scanLog: ScanReceived[] = [];

beforeAll(async () => {
  mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/v1/scan") {
      let body = "";
      req.on("data", (c) => (body += c.toString()));
      req.on("end", () => {
        try {
          const j = JSON.parse(body);
          scanLog.push({ tool_name: j.metadata?.tool_name ?? "", body: j.body });
        } catch {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          decision: nextDecision.decision,
          risk_score: 0.1,
          risk_band: "low",
          reason_codes: nextDecision.reason_codes ?? [],
          trace_id: "trace-test-123",
          ...(nextDecision.sanitized_body !== undefined ? { sanitized_body: nextDecision.sanitized_body } : {}),
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const addr = mockServer.address();
  if (typeof addr === "object" && addr) mockPort = addr.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
});

interface RunResult {
  responses: any[];
  proxyStderr: string;
}

async function runProxyExchange(messages: any[]): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const proxy: ChildProcess = spawn(
      process.execPath,
      [PROXY_DIST, "proxy", "--", process.execPath, FAKE_UPSTREAM],
      {
        env: {
          ...process.env,
          INTERVEN_API_KEY: "iv_live_test",
          INTERVEN_GATEWAY_URL: `http://127.0.0.1:${mockPort}`,
          INTERVEN_SCAN_TIMEOUT_MS: "5000",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const responses: any[] = [];
    let stderr = "";
    if (!proxy.stdout || !proxy.stdin || !proxy.stderr) return reject(new Error("no stdio"));

    const rl = readline.createInterface({ input: proxy.stdout });
    rl.on("line", (line) => {
      try { responses.push(JSON.parse(line)); } catch {}
    });
    proxy.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

    // Send messages one by one; give the proxy ~250ms between to settle.
    (async () => {
      for (const m of messages) {
        proxy.stdin!.write(JSON.stringify(m) + "\n");
        await new Promise((r) => setTimeout(r, 250));
      }
      // Wait a bit more for the last response to flush, then close.
      await new Promise((r) => setTimeout(r, 500));
      proxy.kill("SIGTERM");
    })();

    proxy.on("exit", () => resolve({ responses, proxyStderr: stderr }));
    proxy.on("error", reject);
  });
}

function clearScanLog() {
  scanLog.length = 0;
}

describe("proxy mode e2e", () => {
  it("passes tools/list through without scanning", async () => {
    clearScanLog();
    nextDecision = { decision: "ALLOW" };
    const r = await runProxyExchange([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]);
    const list = r.responses.find((m) => m.id === 2);
    expect(list).toBeDefined();
    expect(list.result.tools[0].name).toBe("echo");
    expect(scanLog.length).toBe(0); // no scan for tools/list
  });

  it("ALLOW: forwards tools/call and returns upstream's response", async () => {
    clearScanLog();
    nextDecision = { decision: "ALLOW" };
    const r = await runProxyExchange([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "hello" } } },
    ]);
    const call = r.responses.find((m) => m.id === 2);
    expect(call).toBeDefined();
    expect(call.result.content[0].text).toContain('echo: {"text":"hello"}');
    expect(scanLog.length).toBe(1);
    expect(scanLog[0].tool_name).toBe("echo");
  });

  it("DENY: returns isError result, upstream never sees the call", async () => {
    clearScanLog();
    nextDecision = { decision: "DENY", reason_codes: ["pii_in_body"] };
    const r = await runProxyExchange([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "ssn: 123-45-6789" } } },
    ]);
    const call = r.responses.find((m) => m.id === 2);
    expect(call).toBeDefined();
    expect(call.result.isError).toBe(true);
    expect(call.result.content[0].text).toMatch(/blocked.*echo.*DENY/i);
    expect(scanLog.length).toBe(1);
    // Upstream's `echo:` text must NOT appear — proxy intercepted the call.
    expect(call.result.content[0].text).not.toContain("echo: {");
  });

  it("SANITIZE: forwards a rewritten body to upstream", async () => {
    clearScanLog();
    nextDecision = {
      decision: "SANITIZE",
      sanitized_body: { text: "[REDACTED:pii:ssn]" },
      reason_codes: ["pii_in_body"],
    };
    const r = await runProxyExchange([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "ssn: 123-45-6789" } } },
    ]);
    const call = r.responses.find((m) => m.id === 2);
    expect(call).toBeDefined();
    // Upstream should have echoed the SANITIZED args, not the original.
    expect(call.result.content[0].text).toContain("[REDACTED:pii:ssn]");
    expect(call.result.content[0].text).not.toContain("123-45-6789");
  });
});
