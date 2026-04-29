/**
 * Unit tests for proxy-mode internals.
 *
 * The two highest-risk pieces of the proxy:
 *   - LineFramer (newline-delimited JSON-RPC over stdio — easy to break in
 *     ways that look fine until a single message gets split across two
 *     `data` events)
 *   - parseProxyArgv (one wrong cut and the wrong process gets spawned)
 *
 * The end-to-end behavior (scan → forward / deny / approve) is exercised by
 * the integration suite (see test/integration/), which spawns a real child
 * upstream and a mocked /v1/scan.
 */
import { describe, expect, it } from "vitest";
import { LineFramer, parseProxyArgv } from "../src/proxy.js";

describe("LineFramer", () => {
  it("emits a single line for a complete chunk", () => {
    const f = new LineFramer();
    const out: string[] = [];
    f.feed('{"jsonrpc":"2.0","id":1,"method":"x"}\n', (line) => out.push(line));
    expect(out).toEqual(['{"jsonrpc":"2.0","id":1,"method":"x"}']);
  });

  it("buffers partial lines until a newline arrives", () => {
    const f = new LineFramer();
    const out: string[] = [];
    f.feed('{"jsonrpc":"2.0","id":', (line) => out.push(line));
    expect(out).toEqual([]);
    f.feed('1,"method":"x"}\n', (line) => out.push(line));
    expect(out).toEqual(['{"jsonrpc":"2.0","id":1,"method":"x"}']);
  });

  it("emits multiple lines from one chunk", () => {
    const f = new LineFramer();
    const out: string[] = [];
    f.feed('{"a":1}\n{"b":2}\n{"c":3}\n', (line) => out.push(line));
    expect(out).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it("handles a line split across THREE chunks", () => {
    const f = new LineFramer();
    const out: string[] = [];
    f.feed('{"a":', (line) => out.push(line));
    f.feed("1", (line) => out.push(line));
    f.feed("}\n", (line) => out.push(line));
    expect(out).toEqual(['{"a":1}']);
  });

  it("ignores blank lines without crashing", () => {
    const f = new LineFramer();
    const out: string[] = [];
    f.feed("\n\n\n", (line) => out.push(line));
    expect(out).toEqual([]);
  });

  it("trims trailing CR (Windows line endings shouldn't break it)", () => {
    const f = new LineFramer();
    const out: string[] = [];
    f.feed('{"a":1}\r\n', (line) => out.push(line));
    expect(out).toEqual(['{"a":1}']);
  });
});

describe("parseProxyArgv", () => {
  it("splits at the '--' separator", () => {
    const r = parseProxyArgv([
      "node",
      "/path/index.js",
      "proxy",
      "--",
      "npx",
      "-y",
      "@modelcontextprotocol/server-slack",
    ]);
    expect(r.upstreamCmd).toBe("npx");
    expect(r.upstreamArgs).toEqual(["-y", "@modelcontextprotocol/server-slack"]);
  });

  it("supports a single-arg upstream (no upstream args)", () => {
    const r = parseProxyArgv(["node", "/path/index.js", "proxy", "--", "/usr/local/bin/my-mcp"]);
    expect(r.upstreamCmd).toBe("/usr/local/bin/my-mcp");
    expect(r.upstreamArgs).toEqual([]);
  });

  it("throws when '--' is missing", () => {
    expect(() =>
      parseProxyArgv(["node", "/path/index.js", "proxy", "npx", "@x/y"]),
    ).toThrow(/proxy mode requires/);
  });

  it("throws when '--' is the last token (no upstream cmd given)", () => {
    expect(() =>
      parseProxyArgv(["node", "/path/index.js", "proxy", "--"]),
    ).toThrow(/proxy mode requires/);
  });
});
