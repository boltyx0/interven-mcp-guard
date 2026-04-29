#!/usr/bin/env node
/**
 * Tiny fake "upstream MCP server" for integration tests. Speaks
 * newline-delimited JSON-RPC on stdin/stdout. Implements just enough to
 * verify the proxy:
 *
 *   - tools/list returns a fixed list
 *   - tools/call(name='echo') returns the args it received
 *
 * The proxy-under-test spawns this as its child. The integration test
 * speaks JSON-RPC into the proxy's stdin and reads the proxy's stdout.
 */
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-upstream", version: "0.0.1" } },
    });
    return;
  }

  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo back the args you sent.",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "tools/call") {
    const args = msg.params?.arguments ?? {};
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: `echo: ${JSON.stringify(args)}` }],
      },
    });
    return;
  }

  // Unknown method
  send({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: "method not found" } });
});

process.stderr.write("[fake-upstream] ready\n");
