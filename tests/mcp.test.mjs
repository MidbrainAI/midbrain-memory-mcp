/**
 * Integration tests for the MCP server (index.js).
 *
 * Self-contained: creates an in-process MCP server via createServer(),
 * connects a Client through InMemoryTransport (no child process, no stdio),
 * and mocks globalThis.fetch to simulate API responses.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parse as jsoncParse } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "fs";
import os from "os";
import path from "path";

import { createServer, startMcpServer } from "../index.js";
import { loadServerInstructions } from "../mcp.mjs";
import { formatIdentityContext } from "../shared/identity-context.mjs";
import { PKG_VERSION } from "../shared/clients/utils.mjs";
import { makeTestEnv } from "./helpers/test-env.mjs";
import { sandboxHomeEnv } from "./helpers/sandboxed-child-env.mjs";

// Windows cannot represent POSIX 0o600 file modes; skip exact-mode assertions
// there (the key file is still written; only the permission bits differ).
const IS_WIN = process.platform === "win32";

const __filename = fileURLToPath(import.meta.url);
const SERVER_PATH = path.resolve(path.dirname(__filename), "..", "index.js");

// ---------------------------------------------------------------------------
// Mock API response data
// ---------------------------------------------------------------------------

const MOCK_DATA = {
  searchSemantic: [
    {
      id: 1,
      role: "user",
      text: "How do I set up the project?",
      memory_metadata: {},
      score: 0.95,
      occurred_at: "2025-06-01T10:30:00Z",
    },
    {
      id: 2,
      role: "external",
      text: "Project setup instructions from docs",
      memory_metadata: { source: "docs/setup.md", line_start: 1 },
      score: 0.88,
      occurred_at: "2025-05-15T08:00:00Z",
    },
    {
      id: 3,
      role: "assistant",
      text: "You can set up the project by running npm install",
      memory_metadata: {},
      score: 0.82,
      occurred_at: "2025-06-01T10:31:00Z",
    },
  ],
  searchLexical: [
    { source: "docs/setup.md", line_number: 12, text: "npm install midbrain-memory-mcp" },
    { source: "docs/setup.md", line_number: 45, text: "npm run setup" },
  ],
  searchLexicalMixed: [
    { source: "docs/setup.md", line_number: 12, text: "semantic line number", memory_type: "semantic" },
    { source: "", text: "episodic result", memory_type: "episodic" },
    { source: "docs/api.md", line_start: 7, text: "semantic line start", memory_type: "semantic" },
    { text: "untyped result" },
    { source: "docs/no-line.md", text: "semantic unknown line", memory_type: "semantic" },
  ],
  episodicList: {
    items: [
      { role: "user", text: "What did we discuss?", occurred_at: "2025-06-01T14:00:00Z" },
      { role: "assistant", text: "We discussed the API design.", occurred_at: "2025-06-01T13:59:00Z" },
    ],
    total: 2,
    page: 1,
    limit: 1000,
  },
  filesList: [
    { source: "docs/setup.md", chunk_count: 5 },
    { source: "docs/api.md", chunk_count: 12 },
  ],
  readFile: {
    path: "docs/setup.md",
    start_line: 1,
    content: "1: # Setup Guide\n2: Install with npm.",
    chunks_used: 1,
  },
};

/** Build a fake Response object matching the fetch() API. */
function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** Route fetch calls by URL path, return mock responses. */
function mockFetch(url, opts) {
  const parsed = new URL(url);
  const p = parsed.pathname;

  if (p === "/api/v1/memories/search/semantic") {
    const query = parsed.searchParams.get("query");
    if (query === "__empty__") return Promise.resolve(jsonResponse([]));
    if (query === "__only_episodic__") {
      // Return only user/assistant (episodic) results — no external/semantic
      return Promise.resolve(jsonResponse([
        MOCK_DATA.searchSemantic[0], // user
        MOCK_DATA.searchSemantic[2], // assistant
      ]));
    }
    if (query === "__server_error__") {
      return Promise.resolve(jsonResponse({ detail: "Internal server error" }, 500));
    }
    return Promise.resolve(jsonResponse(MOCK_DATA.searchSemantic));
  }
  if (p === "/api/v1/memories/search/lexical") {
    const pattern = parsed.searchParams.get("pattern");
    if (pattern === "[invalid") {
      return Promise.resolve(jsonResponse({ detail: "Invalid regex pattern" }, 400));
    }
    if (pattern === "__empty__") return Promise.resolve(jsonResponse([]));
    if (pattern === "__mixed__") return Promise.resolve(jsonResponse(MOCK_DATA.searchLexicalMixed));
    if (pattern === "__server_error__") {
      return Promise.resolve(jsonResponse({ detail: "Internal server error" }, 500));
    }
    return Promise.resolve(jsonResponse(MOCK_DATA.searchLexical));
  }
  if (p === "/api/v1/memories/episodic") {
    const startDate = parsed.searchParams.get("start_date") || "";
    if (startDate.startsWith("1999")) {
      return Promise.resolve(jsonResponse({ items: [], total: 0, page: 1, limit: 1000 }));
    }
    if (startDate.startsWith("2020")) {
      // Return truncated result: total > items.length
      return Promise.resolve(jsonResponse({
        items: [
          { role: "user", text: "First message", occurred_at: "2020-01-01T10:00:00Z" },
        ],
        total: 50,
        page: 1,
        limit: 1000,
      }));
    }
    return Promise.resolve(jsonResponse(MOCK_DATA.episodicList));
  }
  if (p === "/api/v1/memories/semantic/files") {
    return Promise.resolve(jsonResponse(MOCK_DATA.filesList));
  }
  if (p.startsWith("/api/v1/memories/semantic/files/")) {
    const filePath = decodeURIComponent(p.replace("/api/v1/memories/semantic/files/", ""));
    if (filePath === "nonexistent.md") {
      if (opts?.method === "POST") {
        return Promise.resolve(jsonResponse({ detail: "Method Not Allowed" }, 405));
      }
      return Promise.resolve(jsonResponse({ detail: "Not found" }, 404));
    }
    return Promise.resolve(jsonResponse(MOCK_DATA.readFile));
  }
  return Promise.resolve(jsonResponse({ detail: "Not found" }, 404));
}

// ---------------------------------------------------------------------------
// In-process MCP setup
// ---------------------------------------------------------------------------

let client;
let clientTransport;
let serverTransport;
let tmpKeyDir;
let mcpTestSandbox;
let fetchSpy;
const savedEnv = {};

/**
 * Child env for a CLI spawn: a fresh home under the suite sandbox with its own
 * logs and temp (seeded update-check cache), and no inherited MidBrain
 * credentials or path overrides. A new home per call keeps one spawned
 * server's state out of the next.
 */
function cliChildEnv(extraEnv = {}) {
  return sandboxHomeEnv(fs.mkdtempSync(path.join(mcpTestSandbox, "child-home-")), extraEnv);
}

beforeAll(async () => {
  for (const k of [
    "MIDBRAIN_API_KEY",
    "MIDBRAIN_PROJECT_DIR",
    "MIDBRAIN_TEST_SANDBOX",
    "TMPDIR",
    "TEMP",
    "TMP",
  ]) {
    savedEnv[k] = process.env[k];
  }
  mcpTestSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-suite-sandbox-"));
  process.env.MIDBRAIN_TEST_SANDBOX = mcpTestSandbox;
  process.env.TMPDIR = mcpTestSandbox;
  process.env.TEMP = mcpTestSandbox;
  process.env.TMP = mcpTestSandbox;

  // Mock fetch before any tool calls
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(mockFetch);

  // Create a temp API key file
  tmpKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-test-"));
  const keyPath = path.join(tmpKeyDir, ".midbrain-key");
  fs.writeFileSync(keyPath, "test-key-for-mcp-tests\n", "utf8");
  fs.chmodSync(keyPath, 0o600);

  // Set env vars for the in-process server
  process.env.MIDBRAIN_API_KEY = "test-key-for-mcp-tests";
  process.env.MIDBRAIN_PROJECT_DIR = "";

  // Create linked in-memory transport pair
  [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const server = createServer();
  await server.connect(serverTransport);

  client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(clientTransport);
}, 15_000);

afterAll(async () => {
  try { await clientTransport?.close(); } catch { /* ignore */ }
  try { await serverTransport?.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpKeyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(mcpTestSandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  fetchSpy?.mockRestore();

  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MCP server tool listing", () => {
  it("exposes exactly 13 tools", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(13);
  });

  it("exposes the expected tool names", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "capture_status",
      "check_session_status",
      "create_agent",
      "get_episodic_memories_by_date",
      "grep",
      "list_agents",
      "list_files",
      "memory_diagnostics",
      "memory_search",
      "memory_setup_project",
      "read_file",
      "set_agent",
      "set_user_api_key",
    ]);
  });

  it("marks exactly the read-only tools with readOnlyHint", async () => {
    const { tools } = await client.listTools();
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
    expect(readOnly).toEqual([
      "capture_status",
      "check_session_status",
      "get_episodic_memories_by_date",
      "grep",
      "list_agents",
      "list_files",
      "memory_diagnostics",
      "memory_search",
      "read_file",
    ]);
    // Tools that write keys, configs or agents carry no read-only claim.
    for (const t of tools.filter((tool) => !readOnly.includes(tool.name))) {
      expect(t.annotations?.readOnlyHint).not.toBe(true);
    }
  });

  it("exposes optional probe control for memory_diagnostics", async () => {
    const { tools } = await client.listTools();
    const diagnostics = tools.find((tool) => tool.name === "memory_diagnostics");
    expect(diagnostics).toBeDefined();
    expect(diagnostics.inputSchema.properties.probe.type).toBe("boolean");
  });
});

describe("memory_setup_project — Codex project config", () => {
  let fakeHome;
  let projectDir;
  let savedHome;
  let savedUserProfile;

  beforeEach(() => {
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-home-"));
    projectDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codex-project-")));
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    process.env.HOME = fakeHome;
    // os.homedir() honors USERPROFILE on Windows, HOME on POSIX; set both so
    // the fake home isolates client detection/config writes cross-platform.
    process.env.USERPROFILE = fakeHome;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(projectDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("writes project .codex/config.toml with project env and no hooks.json", async () => {
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: projectDir, api_key: "codex-project-key" },
    });

    const configPath = path.join(projectDir, ".codex", "config.toml");
    expect(fs.existsSync(configPath)).toBe(true);
    expect(fs.existsSync(path.join(projectDir, ".codex", "hooks.json"))).toBe(false);

    const parsed = parseToml(fs.readFileSync(configPath, "utf8"));
    const entry = parsed.mcp_servers["midbrain-memory"];
    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(["-y", "midbrain-memory-mcp@latest"]);
    expect(entry.env.MIDBRAIN_CLIENT).toBe("codex");
    expect(entry.env.MIDBRAIN_PROJECT_DIR).toBe(projectDir);
    expect(result.content[0].text).toContain("Codex");
    expect(result.content[0].text).toContain("project trust");
  });
});

describe("memory_search tool", () => {
  it("reports blocked capture without API traffic and resumes recall when enabled", async () => {
    let status = { state: "blocked", message: "Approve the MidBrain hooks in Codex." };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createServer("test", { captureStatus: async () => status });
    const localClient = new Client({ name: "capture-test", version: "1" });
    await server.connect(serverSide);
    await localClient.connect(clientSide);
    try {
      fetchSpy.mockClear();
      const capture = await localClient.callTool({ name: "capture_status", arguments: {} });
      expect(capture.content[0].text).toContain("Approve the MidBrain hooks");
      const calls = [
        { name: "memory_search", arguments: { query: "setup" } },
        { name: "grep", arguments: { pattern: "setup" } },
        { name: "get_episodic_memories_by_date", arguments: { date: "2026-01-01" } },
        { name: "check_session_status", arguments: {} },
      ];
      for (const call of calls) {
        const blocked = await localClient.callTool(call);
        expect(blocked.isError).toBe(true);
        expect(blocked.content[0].text).toContain("Approve the MidBrain hooks");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      status = { state: "unknown", message: "Could not check the hooks." };
      expect((await localClient.callTool(calls[0])).isError).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      status = { state: "configured", message: "Hooks are configured." };
      const result = await localClient.callTool(calls[0]);
      expect(result.isError).not.toBe(true);
      expect(fetchSpy).toHaveBeenCalled();
    } finally {
      await localClient.close();
      await server.close();
    }
  });

  it("has required schema fields", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "memory_search");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.properties).toHaveProperty("query");
    expect(tool.inputSchema.properties).toHaveProperty("limit");
    expect(tool.inputSchema.properties).toHaveProperty("memory_type");
  });

  it("returns formatted results with role, timestamp, and relevance", async () => {
    const result = await client.callTool({ name: "memory_search", arguments: { query: "setup" } });
    const text = result.content[0].text;
    expect(text).toContain("[user |");
    expect(text).toContain("relevance=");
    expect(text).toContain("How do I set up the project?");
  });

  it("uses the validated runtime client label for NanoClaw MCP requests", async () => {
    const savedClient = process.env.MIDBRAIN_CLIENT;
    const savedCaptureClient = process.env.MIDBRAIN_CAPTURE_CLIENT;
    const callOffset = fetchSpy.mock.calls.length;
    process.env.MIDBRAIN_CLIENT = "claude";
    process.env.MIDBRAIN_CAPTURE_CLIENT = "nanoclaw";
    try {
      await client.callTool({ name: "memory_search", arguments: { query: "setup" } });
    } finally {
      if (savedClient === undefined) delete process.env.MIDBRAIN_CLIENT;
      else process.env.MIDBRAIN_CLIENT = savedClient;
      if (savedCaptureClient === undefined) delete process.env.MIDBRAIN_CAPTURE_CLIENT;
      else process.env.MIDBRAIN_CAPTURE_CLIENT = savedCaptureClient;
    }

    const requestHeaders = fetchSpy.mock.calls.slice(callOffset).map(([, opts]) => opts.headers);
    expect(requestHeaders.length).toBeGreaterThan(0);
    expect(requestHeaders.every((headers) =>
      headers["X-Midbrain-User-Agent"] === `midbrain-memory-mcp/${PKG_VERSION} nanoclaw`
    )).toBe(true);
  });

  it("includes source:line for semantic memories with metadata", async () => {
    const result = await client.callTool({ name: "memory_search", arguments: { query: "setup" } });
    const text = result.content[0].text;
    expect(text).toContain("docs/setup.md:1");
  });

  it("filters to semantic-only when memory_type=semantic", async () => {
    const result = await client.callTool({
      name: "memory_search",
      arguments: { query: "setup", memory_type: "semantic" },
    });
    const text = result.content[0].text;
    expect(text).toContain("external");
    expect(text).not.toContain("[user |");
    expect(text).not.toContain("[assistant |");
  });

  it("filters to episodic-only when memory_type=episodic", async () => {
    const result = await client.callTool({
      name: "memory_search",
      arguments: { query: "setup", memory_type: "episodic" },
    });
    const text = result.content[0].text;
    expect(text).not.toContain("[external |");
    expect(text).toContain("[user |");
  });

  it("returns no-results message for empty API response", async () => {
    const result = await client.callTool({
      name: "memory_search",
      arguments: { query: "__empty__" },
    });
    const text = result.content[0].text;
    expect(text).toBe("No memories found matching that query.");
  });

  it("returns no-results when all results filtered out by memory_type", async () => {
    // __only_episodic__ returns only user+assistant; filtering for semantic yields nothing
    const result = await client.callTool({
      name: "memory_search",
      arguments: { query: "__only_episodic__", memory_type: "semantic" },
    });
    const text = result.content[0].text;
    expect(text).toBe("No memories found matching that query.");
  });

  it("returns error text on API 500 (never throws)", async () => {
    const result = await client.callTool({
      name: "memory_search",
      arguments: { query: "__server_error__" },
    });
    const text = result.content[0].text;
    expect(text).toContain("Memory search failed");
    expect(text).toContain("500");
  });
});

describe("grep tool", () => {
  it("has required schema fields", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "grep");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.properties).toHaveProperty("pattern");
    expect(tool.inputSchema.properties).toHaveProperty("source");
    expect(tool.inputSchema.properties).toHaveProperty("limit");
    expect(tool.inputSchema.properties).toHaveProperty("memory_type");
    expect(tool.description).toContain("semantic and episodic");
    expect(tool.inputSchema.properties.source.description).toContain("semantic");
  });

  it("returns ripgrep-style formatted results", async () => {
    const result = await client.callTool({ name: "grep", arguments: { pattern: "npm" } });
    const text = result.content[0].text;
    expect(text).toContain("docs/setup.md:12: npm install midbrain-memory-mcp");
    expect(text).toContain("docs/setup.md:45: npm run setup");
  });

  it.each([
    ["default", undefined],
    ["explicit all", "all"],
  ])("retains mixed results in API order for %s", async (_label, memoryType) => {
    const callOffset = fetchSpy.mock.calls.length;
    const arguments_ = { pattern: "__mixed__" };
    if (memoryType) arguments_.memory_type = memoryType;

    const result = await client.callTool({ name: "grep", arguments: arguments_ });

    expect(result.content[0].text).toBe([
      "docs/setup.md:12: semantic line number",
      "[episodic]: episodic result",
      "docs/api.md:7: semantic line start",
      "[memory]: untyped result",
      "docs/no-line.md:?: semantic unknown line",
    ].join("\n"));
    expect(result.content[0].text).not.toContain("undefined");

    const requestUrl = new URL(fetchSpy.mock.calls[callOffset][0]);
    expect(requestUrl.searchParams.get("memory_type")).toBe("all");
  });

  it.each(["semantic", "episodic"])("forwards memory_type=%s exactly", async (memoryType) => {
    const callOffset = fetchSpy.mock.calls.length;
    await client.callTool({
      name: "grep",
      arguments: { pattern: "npm", source: "docs/setup.md", limit: 7, memory_type: memoryType },
    });

    const requestUrl = new URL(fetchSpy.mock.calls[callOffset][0]);
    expect(requestUrl.searchParams.get("pattern")).toBe("npm");
    expect(requestUrl.searchParams.get("source")).toBe("docs/setup.md");
    expect(requestUrl.searchParams.get("limit")).toBe("7");
    expect(requestUrl.searchParams.get("memory_type")).toBe(memoryType);
  });

  it("rejects an invalid memory_type before calling the API", async () => {
    const callOffset = fetchSpy.mock.calls.length;
    const result = await client.callTool({
      name: "grep",
      arguments: { pattern: "npm", memory_type: "procedural" },
    });

    expect(result.isError).toBe(true);
    expect(fetchSpy.mock.calls).toHaveLength(callOffset);
  });

  it("returns regex error for invalid pattern", async () => {
    const result = await client.callTool({ name: "grep", arguments: { pattern: "[invalid" } });
    const text = result.content[0].text;
    expect(text).toMatch(/regex error/i);
  });

  it("returns no-matches message for empty API response", async () => {
    const result = await client.callTool({ name: "grep", arguments: { pattern: "__empty__" } });
    const text = result.content[0].text;
    expect(text).toBe("No matches for pattern '__empty__'.");
  });

  it("returns error text on API 500 (never throws)", async () => {
    const result = await client.callTool({ name: "grep", arguments: { pattern: "__server_error__" } });
    const text = result.content[0].text;
    expect(text).toContain("Grep failed");
    expect(text).toContain("500");
  });
});

describe("get_episodic_memories_by_date tool", () => {
  it("has required schema fields", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "get_episodic_memories_by_date");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.properties).toHaveProperty("date");
    expect(tool.inputSchema.properties).toHaveProperty("offset_days");
  });

  it("returns error for invalid date", async () => {
    const result = await client.callTool({
      name: "get_episodic_memories_by_date",
      arguments: { date: "not-a-date" },
    });
    const text = result.content[0].text;
    expect(text).toContain("Invalid date format");
  });

  it("returns chronological conversation timeline", async () => {
    const result = await client.callTool({
      name: "get_episodic_memories_by_date",
      arguments: { date: "2025-06-01" },
    });
    const text = result.content[0].text;
    expect(text).toContain("[assistant]: We discussed the API design.");
    expect(text).toContain("[user]: What did we discuss?");
    // Chronological: assistant at 13:59 should come before user at 14:00
    const assistantIdx = text.indexOf("[assistant]");
    const userIdx = text.indexOf("[user]");
    expect(assistantIdx).toBeLessThan(userIdx);
  });

  it("returns no-results message for empty date range", async () => {
    const result = await client.callTool({
      name: "get_episodic_memories_by_date",
      arguments: { date: "1999-01-01" },
    });
    const text = result.content[0].text;
    expect(text).toContain("No episodic memories found");
  });

  it("shows truncation warning when total exceeds returned items", async () => {
    const result = await client.callTool({
      name: "get_episodic_memories_by_date",
      arguments: { date: "2020-01-01" },
    });
    const text = result.content[0].text;
    expect(text).toContain("showing 1 of 50 memories");
  });
});

describe("list_files tool", () => {
  it("has no required parameters", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "list_files");
    expect(tool).toBeDefined();
    const required = tool.inputSchema.required || [];
    expect(required).toHaveLength(0);
  });

  it("returns file list with chunk counts", async () => {
    const result = await client.callTool({ name: "list_files", arguments: {} });
    const text = result.content[0].text;
    expect(text).toContain("Files (2):");
    expect(text).toContain("docs/setup.md  (5 chunks)");
    expect(text).toContain("docs/api.md  (12 chunks)");
  });
});

describe("read_file tool", () => {
  it("has required file_path parameter", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "read_file");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.properties).toHaveProperty("file_path");
    expect(tool.inputSchema.properties).toHaveProperty("start_line");
    expect(tool.inputSchema.properties).toHaveProperty("num_lines");
  });

  it("returns numbered file content", async () => {
    const result = await client.callTool({
      name: "read_file",
      arguments: { file_path: "docs/setup.md" },
    });
    const text = result.content[0].text;
    expect(text).toContain("docs/setup.md:1");
    expect(text).toContain("# Setup Guide");
  });

  it("returns not-found message for missing file", async () => {
    const callOffset = fetchSpy.mock.calls.length;
    const result = await client.callTool({
      name: "read_file",
      arguments: { file_path: "nonexistent.md" },
    });
    const text = result.content[0].text;
    expect(text).toBe("No content found for 'nonexistent.md' at line 1.");

    const requests = fetchSpy.mock.calls.slice(callOffset);
    expect(requests).toHaveLength(1);
    expect(requests[0][1]).toMatchObject({ method: "GET" });
  });
});

describe("memory_setup_project tool", () => {
  it("has project_dir as required parameter", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "memory_setup_project");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.required).toContain("project_dir");
  });

  it("returns error for relative path", async () => {
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: "relative/path" },
    });
    const text = result.content[0].text;
    expect(text).toContain("absolute path");
  });

  it("returns error for nonexistent directory", async () => {
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: "/tmp/nonexistent-dir-" + Date.now() },
    });
    const text = result.content[0].text;
    expect(text).toContain("does not exist");
  });
});

describe("memory_setup_project — config file integration", () => {
  let tmpProjectDir;
  let savedConfigDir;
  let savedHome;
  let savedUserProfile;
  let savedHermesHome;
  let fakeHome;

  beforeEach(() => {
    tmpProjectDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-project-test-")));
    savedConfigDir = process.env.MIDBRAIN_CONFIG_DIR;

    // Isolate HOME so tests never touch the real ~/.claude.json or ~/.config/opencode.
    // os.homedir() honors $HOME on POSIX and %USERPROFILE% on Windows, so set both.
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-fake-home-"));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    // The Hermes adapter honors $HERMES_HOME ahead of ~/.hermes; unset it so a
    // developer running the suite from inside a Hermes session (HERMES_HOME set)
    // doesn't leak the real config dir into detection. Keeps the block hermetic.
    savedHermesHome = process.env.HERMES_HOME;
    delete process.env.HERMES_HOME;

    // Seed fake HOME so existsSync-based client detection in index.js succeeds
    // for both OpenCode and Claude Code by default. Individual tests can override.
    fs.mkdirSync(path.join(fakeHome, ".config", "opencode"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".claude.json"), JSON.stringify({ projects: {} }, null, 2), "utf8");
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.MIDBRAIN_CONFIG_DIR;
    else process.env.MIDBRAIN_CONFIG_DIR = savedConfigDir;

    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;

    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;

    if (savedHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = savedHermesHome;

    try { fs.rmSync(tmpProjectDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("creates .midbrain/.midbrain-key with chmod 600", async () => {
    process.env.MIDBRAIN_CONFIG_DIR = tmpKeyDir;
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "proj-test-key" },
    });
    const text = result.content[0].text;
    expect(text).toContain("Key file created");

    const keyPath = path.join(tmpProjectDir, ".midbrain", ".midbrain-key");
    expect(fs.existsSync(keyPath)).toBe(true);
    const content = fs.readFileSync(keyPath, "utf8").trim();
    expect(content).toBe("proj-test-key");
    const stat = fs.statSync(keyPath);
    if (!IS_WIN) expect(stat.mode & 0o777).toBe(0o600);
  });

  it("preserves existing key file", async () => {
    process.env.MIDBRAIN_CONFIG_DIR = tmpKeyDir;
    // Pre-create key
    const keyDir = path.join(tmpProjectDir, ".midbrain");
    fs.mkdirSync(keyDir, { recursive: true });
    fs.writeFileSync(path.join(keyDir, ".midbrain-key"), "existing-key\n", "utf8");

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "new-key" },
    });
    const text = result.content[0].text;
    expect(text).toContain("preserved");
    const content = fs.readFileSync(path.join(keyDir, ".midbrain-key"), "utf8").trim();
    expect(content).toBe("existing-key");
  });

  it("configures Hermes through its active config without a dead project file", async () => {
    const hermesHome = path.join(fakeHome, "hermes-active");
    process.env.HERMES_HOME = hermesHome;
    fs.mkdirSync(hermesHome, { recursive: true });

    const first = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "hermes-project-key" },
    });
    const configPath = path.join(hermesHome, "config.yaml");
    const firstRaw = fs.readFileSync(configPath, "utf8");
    const config = parseYaml(firstRaw);

    expect(config.mcp_servers["midbrain-memory"]).toEqual({
      command: "npx",
      args: ["-y", "midbrain-memory-mcp@latest"],
      env: {
        MIDBRAIN_CLIENT: "hermes",
        MIDBRAIN_PROJECT_DIR: "${TERMINAL_CWD}",
      },
    });
    expect(config.hooks).toBeUndefined();
    expect(fs.existsSync(path.join(tmpProjectDir, ".hermes", "config.yaml"))).toBe(false);
    expect(first.content[0].text).toContain(
      "If a Hermes gateway is already running, restart that gateway before memory capture takes effect.",
    );

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "replacement-key" },
    });
    expect(fs.readFileSync(configPath, "utf8")).toBe(firstRaw);
    expect(fs.readFileSync(
      path.join(tmpProjectDir, ".midbrain", ".midbrain-key"),
      "utf8",
    ).trim()).toBe("hermes-project-key");
  });

  it("writes opencode.json when MIDBRAIN_CONFIG_DIR contains 'opencode'", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });
    const text = result.content[0].text;
    expect(text).toMatch(/(Config written|midbrain-memory entry)/);

    const configPath = path.join(tmpProjectDir, "opencode.json");
    expect(fs.existsSync(configPath)).toBe(true);
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(config.mcp).toBeDefined();
    expect(config.mcp["midbrain-memory"]).toBeDefined();
    expect(config.mcp["midbrain-memory"].type).toBe("local");
    expect(config.mcp["midbrain-memory"].environment.MIDBRAIN_PROJECT_DIR).toBe(tmpProjectDir);
    expect(config.mcp["midbrain-memory"].enabled).toBe(true);

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("writes .mcp.json when MIDBRAIN_CONFIG_DIR contains 'claude'", async () => {
    const ccConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cfg-"));
    fs.writeFileSync(path.join(ccConfigDir, ".midbrain-key"), "cc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ccConfigDir;

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "cc-test-key" },
    });
    const text = result.content[0].text;
    expect(text).toMatch(/(Config written|midbrain-memory entry)/);

    const configPath = path.join(tmpProjectDir, ".mcp.json");
    expect(fs.existsSync(configPath)).toBe(true);
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(config.mcpServers).toBeDefined();
    expect(config.mcpServers["midbrain-memory"]).toBeDefined();
    expect(config.mcpServers["midbrain-memory"].env.MIDBRAIN_PROJECT_DIR).toBe(tmpProjectDir);

    fs.rmSync(ccConfigDir, { recursive: true, force: true });
  });

  it("merges into existing opencode.json without clobbering", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    // Pre-create opencode.json with existing config
    const existingConfig = {
      $schema: "https://opencode.ai/config.json",
      provider: { aws: {} },
      model: "my-model",
      mcp: { "other-server": { type: "local", enabled: true } },
    };
    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      JSON.stringify(existingConfig, null, 2),
      "utf8"
    );

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });

    const config = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    expect(config.provider).toEqual({ aws: {} });
    expect(config.model).toBe("my-model");
    expect(config.mcp["other-server"]).toEqual({ type: "local", enabled: true });
    expect(config.mcp["midbrain-memory"]).toBeDefined();

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("merges into existing .mcp.json without clobbering", async () => {
    const ccConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cfg-"));
    fs.writeFileSync(path.join(ccConfigDir, ".midbrain-key"), "cc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ccConfigDir;

    // Pre-create .mcp.json
    const existingConfig = {
      mcpServers: { "other-server": { command: "other", args: ["-v"] } },
    };
    fs.writeFileSync(
      path.join(tmpProjectDir, ".mcp.json"),
      JSON.stringify(existingConfig, null, 2),
      "utf8"
    );

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "cc-test-key" },
    });

    const config = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, ".mcp.json"), "utf8"));
    expect(config.mcpServers["other-server"]).toEqual({ command: "other", args: ["-v"] });
    expect(config.mcpServers["midbrain-memory"]).toBeDefined();

    fs.rmSync(ccConfigDir, { recursive: true, force: true });
  });

  it("removes invalid mcpServers from opencode.json", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      JSON.stringify({ mcpServers: { old: {} }, model: "keep-me" }),
      "utf8"
    );

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });
    const text = result.content[0].text;
    expect(text).toContain("mcpServers");

    const config = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    expect(config.mcpServers).toBeUndefined();
    expect(config.model).toBe("keep-me");
    expect(config.mcp["midbrain-memory"]).toBeDefined();

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("uses npx -y midbrain-memory-mcp@latest in command (PRD-010)", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });

    const config = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    const cmd = config.mcp["midbrain-memory"].command;
    expect(cmd).toEqual(["npx", "-y", "midbrain-memory-mcp@latest"]);

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("includes restart reminder in output", async () => {
    process.env.MIDBRAIN_CONFIG_DIR = tmpKeyDir;
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "test-key" },
    });
    const text = result.content[0].text;
    expect(text).toContain("restart");
  });

  it("writes configs based on client existence checks, not just config dir string", async () => {
    // Config dir doesn't contain "opencode" or "claude" — but existence checks find both
    process.env.MIDBRAIN_CONFIG_DIR = tmpKeyDir;
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "test-key" },
    });
    const text = result.content[0].text;
    // With bidirectional detection, configs are written if clients exist on disk
    // (regardless of MIDBRAIN_CONFIG_DIR string matching)
    expect(text).toMatch(/(Config written|midbrain-memory entry)/);
  });

  it("never throws — returns error as text", async () => {
    // Even for a valid-looking but permission-denied scenario, should not throw
    process.env.MIDBRAIN_CONFIG_DIR = tmpKeyDir;
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "test-key" },
    });
    expect(result.content[0].type).toBe("text");
    expect(typeof result.content[0].text).toBe("string");
  });

  it("adds $schema when creating new opencode.json", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });

    const config = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    expect(config.$schema).toBe("https://opencode.ai/config.json");

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("falls back to server key when api_key not provided", async () => {
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir },
    });
    const text = result.content[0].text;
    expect(text).toContain("Key file created");

    const keyContent = fs.readFileSync(
      path.join(tmpProjectDir, ".midbrain", ".midbrain-key"),
      "utf8"
    ).trim();
    expect(keyContent).toBe("test-key-for-mcp-tests");
  });

  it("uses existing opencode.jsonc instead of creating opencode.json", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    // Create opencode.jsonc with comments
    const jsoncContent = '{\n  // My project settings\n  "$schema": "https://opencode.ai/config.json",\n  "model": "my-model"\n}\n';
    fs.writeFileSync(path.join(tmpProjectDir, "opencode.jsonc"), jsoncContent, "utf8");

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });

    // Should NOT create opencode.json
    expect(fs.existsSync(path.join(tmpProjectDir, "opencode.json"))).toBe(false);
    // Should write to opencode.jsonc
    expect(fs.existsSync(path.join(tmpProjectDir, "opencode.jsonc"))).toBe(true);

    const raw = fs.readFileSync(path.join(tmpProjectDir, "opencode.jsonc"), "utf8");
    // Comments preserved
    expect(raw).toContain("// My project settings");
    // MCP config added
    const parsed = jsoncParse(raw);
    expect(parsed.mcp["midbrain-memory"]).toBeDefined();
    expect(parsed.mcp["midbrain-memory"].type).toBe("local");
    // Existing keys preserved
    expect(parsed.model).toBe("my-model");

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("preserves comments when merging into existing opencode.jsonc", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    const jsoncContent = [
      "{",
      "  // Provider configuration",
      '  "$schema": "https://opencode.ai/config.json",',
      '  "provider": {',
      '    // AWS Bedrock setup',
      '    "amazon-bedrock": { "options": { "region": "eu-central-1" } }',
      "  },",
      '  "mcp": {',
      "    // Other MCP servers",
      '    "other-server": { "type": "local", "enabled": true }',
      "  }",
      "}",
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(tmpProjectDir, "opencode.jsonc"), jsoncContent, "utf8");

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });

    const raw = fs.readFileSync(path.join(tmpProjectDir, "opencode.jsonc"), "utf8");
    expect(raw).toContain("// Provider configuration");
    expect(raw).toContain("// AWS Bedrock setup");
    expect(raw).toContain("// Other MCP servers");
    expect(raw).toContain("midbrain-memory");
    expect(raw).toContain("other-server");

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("prefers opencode.jsonc over opencode.json when both exist", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    // Create both files
    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      '{"from": "json"}',
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.jsonc"),
      '{\n  // JSONC version\n  "from": "jsonc"\n}',
      "utf8"
    );

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "oc-test-key" },
    });

    // opencode.jsonc should be updated (has midbrain-memory)
    const jsoncRaw = fs.readFileSync(path.join(tmpProjectDir, "opencode.jsonc"), "utf8");
    expect(jsoncRaw).toContain("midbrain-memory");
    expect(jsoncRaw).toContain("// JSONC version");

    // opencode.json should be untouched
    const jsonRaw = fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8");
    expect(jsonRaw).not.toContain("midbrain-memory");

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("writes BOTH OpenCode and Claude Code configs when called from OpenCode (bidirectional)", async () => {
    // Simulate calling from OpenCode (config dir contains "opencode")
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "oc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir + "/opencode"; // contains "opencode"
    fs.mkdirSync(ocConfigDir + "/opencode", { recursive: true });
    fs.writeFileSync(path.join(ocConfigDir, "opencode", ".midbrain-key"), "oc-key\n", "utf8");

    // fakeHome already has a seeded ~/.claude.json from beforeEach — hasClaude is true deterministically.
    const claudeJsonPath = path.join(fakeHome, ".claude.json");

    try {
      const result = await client.callTool({
        name: "memory_setup_project",
        arguments: { project_dir: tmpProjectDir, api_key: "bidir-test-key" },
      });
      expect(result.content[0].text).toMatch(/(Config written|midbrain-memory entry)/);

      // OpenCode config should be written
      const ocConfigPath = path.join(tmpProjectDir, "opencode.json");
      expect(fs.existsSync(ocConfigPath)).toBe(true);
      const ocConfig = JSON.parse(fs.readFileSync(ocConfigPath, "utf8"));
      expect(ocConfig.mcp?.["midbrain-memory"]).toBeDefined();

      // Claude Code .mcp.json should also be written (bidirectional)
      const ccConfigPath = path.join(tmpProjectDir, ".mcp.json");
      expect(fs.existsSync(ccConfigPath)).toBe(true);
      const ccConfig = JSON.parse(fs.readFileSync(ccConfigPath, "utf8"));
      expect(ccConfig.mcpServers?.["midbrain-memory"]).toBeDefined();
      expect(ccConfig.mcpServers["midbrain-memory"].env.MIDBRAIN_PROJECT_DIR).toBe(tmpProjectDir);

      // Fake ~/.claude.json should be patched with project-local entry
      const updated = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
      const entry = updated.projects?.[tmpProjectDir]?.mcpServers?.["midbrain-memory"];
      expect(entry).toBeDefined();
      expect(entry.env.MIDBRAIN_PROJECT_DIR).toBe(tmpProjectDir);
    } finally {
      fs.rmSync(ocConfigDir, { recursive: true, force: true });
    }
  });

  it("writes BOTH OpenCode and Claude Code configs when called from Claude Code (reverse bidirectional)", async () => {
    // Simulate calling from Claude Code (config dir contains "claude")
    const ccConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cfg-"));
    fs.writeFileSync(path.join(ccConfigDir, ".midbrain-key"), "cc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ccConfigDir;

    // fakeHome seeded by beforeEach: both ~/.config/opencode and ~/.claude.json exist.
    const claudeJsonPath = path.join(fakeHome, ".claude.json");

    try {
      const result = await client.callTool({
        name: "memory_setup_project",
        arguments: { project_dir: tmpProjectDir, api_key: "reverse-bidir-key" },
      });
      expect(result.content[0].text).toMatch(/(Config written|midbrain-memory entry)/);

      // Claude .mcp.json must be written
      expect(fs.existsSync(path.join(tmpProjectDir, ".mcp.json"))).toBe(true);

      // OpenCode config must also be written (detected via fakeHome/.config/opencode existence)
      expect(fs.existsSync(path.join(tmpProjectDir, "opencode.json"))).toBe(true);

      // ~/.claude.json must be patched
      const updated = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
      expect(updated.projects?.[tmpProjectDir]?.mcpServers?.["midbrain-memory"]).toBeDefined();
    } finally {
      fs.rmSync(ccConfigDir, { recursive: true, force: true });
    }
  });

  it("warns when neither client is detected", async () => {
    // Unseed fakeHome so neither OpenCode nor Claude Code is detected
    fs.rmSync(path.join(fakeHome, ".config"), { recursive: true, force: true });
    fs.rmSync(path.join(fakeHome, ".claude.json"), { force: true });

    // Use a config dir that doesn't contain "opencode" or "claude" substrings
    process.env.MIDBRAIN_CONFIG_DIR = tmpKeyDir;

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "no-client-key" },
    });
    const text = result.content[0].text;
    expect(text).toContain("no supported AI clients detected");
    // No project configs should have been written
    expect(fs.existsSync(path.join(tmpProjectDir, "opencode.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmpProjectDir, ".mcp.json"))).toBe(false);
  });

  it("patches ~/.claude.json project-local scope for Claude Code projects", async () => {
    const ccConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cfg-"));
    fs.writeFileSync(path.join(ccConfigDir, ".midbrain-key"), "cc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ccConfigDir;

    // fakeHome already seeded with ~/.claude.json from beforeEach
    try {
      const result = await client.callTool({
        name: "memory_setup_project",
        arguments: { project_dir: tmpProjectDir, api_key: "cc-test-key" },
      });
      const text = result.content[0].text;

      // Should write .mcp.json
      expect(text).toMatch(/(Config written|midbrain-memory entry)/);
      expect(fs.existsSync(path.join(tmpProjectDir, ".mcp.json"))).toBe(true);

      // Should patch ~/.claude.json successfully (fakeHome has a writable one)
      expect(text).toMatch(/(Config patched|project-local)/);
    } finally {
      fs.rmSync(ccConfigDir, { recursive: true, force: true });
    }
  });

  it("patches ~/.claude.json with correct project-local MCP entry", async () => {
    const ccConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cfg-"));
    fs.writeFileSync(path.join(ccConfigDir, ".midbrain-key"), "cc-key\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ccConfigDir;

    const claudeJsonPath = path.join(fakeHome, ".claude.json");

    try {
      await client.callTool({
        name: "memory_setup_project",
        arguments: { project_dir: tmpProjectDir, api_key: "cc-test-key" },
      });

      const updated = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
      const entry = updated.projects?.[tmpProjectDir]?.mcpServers?.["midbrain-memory"];
      expect(entry).toBeDefined();
      expect(entry.type).toBe("stdio");
      expect(entry.env.MIDBRAIN_PROJECT_DIR).toBe(tmpProjectDir);
      expect(entry.env.MIDBRAIN_CLIENT).toBe("claude");
      expect(entry.command).toBe("npx");
      expect(entry.args).toEqual(["-y", "midbrain-memory-mcp@latest"]);
    } finally {
      fs.rmSync(ccConfigDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// PRD-010: memory_setup_project migration of stale configs
// ---------------------------------------------------------------------------

describe("memory_setup_project — stale config migration (PRD-010)", () => {
  let tmpProjectDir;
  let savedConfigDir;
  let savedHome;
  let savedUserProfile;
  let fakeHome;

  beforeEach(() => {
    tmpProjectDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-migrate-")));
    savedConfigDir = process.env.MIDBRAIN_CONFIG_DIR;
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-fake-home-migrate-"));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    fs.mkdirSync(path.join(fakeHome, ".config", "opencode"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".claude.json"), JSON.stringify({ projects: {} }, null, 2), "utf8");
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.MIDBRAIN_CONFIG_DIR;
    else process.env.MIDBRAIN_CONFIG_DIR = savedConfigDir;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    try { fs.rmSync(tmpProjectDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("G-2: migrates stale absolute-path entry in opencode.json; preserves siblings + env vars", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "k\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    // Pre-create opencode.json with a stale absolute-path midbrain entry + sibling
    const stale = {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        "midbrain-memory": {
          type: "local",
          command: [
            "/usr/local/Cellar/node@20/20.19.2/bin/node",
            "/usr/local/lib/node_modules/midbrain-memory-mcp/index.js",
          ],
          environment: {
            MIDBRAIN_CONFIG_DIR: "/old/config/opencode",
            CUSTOM_VAR: "custom-value",
          },
          enabled: true,
        },
        "notion": {
          type: "local",
          command: ["docker", "run", "--rm", "-i", "mcp/notion"],
          enabled: true,
        },
      },
    };
    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      JSON.stringify(stale, null, 2),
      "utf8",
    );

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "new-key" },
    });
    const text = result.content[0].text;

    const updated = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    // Migrated to @latest
    expect(updated.mcp["midbrain-memory"].command).toEqual(["npx", "-y", "midbrain-memory-mcp@latest"]);
    // Custom env var preserved
    expect(updated.mcp["midbrain-memory"].environment.CUSTOM_VAR).toBe("custom-value");
    // MIDBRAIN_CONFIG_DIR no longer set (replaced by MIDBRAIN_CLIENT)
    expect(updated.mcp["midbrain-memory"].environment.MIDBRAIN_CLIENT).toBe("opencode");
    // MIDBRAIN_PROJECT_DIR set
    expect(updated.mcp["midbrain-memory"].environment.MIDBRAIN_PROJECT_DIR).toBe(tmpProjectDir);
    // Sibling preserved byte-for-byte
    expect(updated.mcp.notion).toEqual(stale.mcp.notion);
    // Summary mentions the entry was updated
    expect(text.toLowerCase()).toMatch(/updated|added/);

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("G-3: migrates unpinned npx entry in opencode.json", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "k\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: {
          "midbrain-memory": {
            type: "local",
            command: ["npx", "-y", "midbrain-memory-mcp"],
            environment: {},
            enabled: true,
          },
        },
      }, null, 2),
      "utf8",
    );

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "new-key" },
    });

    const updated = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    expect(updated.mcp["midbrain-memory"].command).toEqual(["npx", "-y", "midbrain-memory-mcp@latest"]);

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("G-4: tool response summary includes per-file migration outcome", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "k\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: {
          "midbrain-memory": {
            type: "local",
            command: ["midbrain-memory-mcp"],
            environment: {},
            enabled: true,
          },
        },
      }, null, 2),
      "utf8",
    );

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "new-key" },
    });
    const text = result.content[0].text;
    expect(text).toMatch(/midbrain-memory updated|midbrain-memory entry added/i);

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("pinned @X.Y.Z entries are preserved, not migrated", async () => {
    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "k\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: {
          "midbrain-memory": {
            type: "local",
            command: ["npx", "-y", "midbrain-memory-mcp@0.3.1"],
            environment: {},
            enabled: true,
          },
        },
      }, null, 2),
      "utf8",
    );

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "new-key" },
    });
    const text = result.content[0].text;

    const updated = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    expect(updated.mcp["midbrain-memory"].command).toEqual(["npx", "-y", "midbrain-memory-mcp@0.3.1"]);
    expect(text.toLowerCase()).toMatch(/pinned/);

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("G-9: surfaces per-client error without discarding other client's success (PRD-010 P2a)", async () => {
    // Verifies PRD-010 AC-3 "partial failure surfaces per-file error;
    // no rollback" end-to-end across both clients. OpenCode migration
    // succeeds (rewrites a stale absolute-path entry to @latest) and
    // then Claude migration throws a non-EACCES JSON parse error on
    // <project>/.mcp.json. Before the per-client try/catch landed,
    // the outer catch in setupProject would have returned only the
    // Claude error message, silently discarding the OpenCode summary
    // even though opencode.json was already mutated on disk.

    const ocConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cfg-"));
    fs.writeFileSync(path.join(ocConfigDir, ".midbrain-key"), "k\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ocConfigDir;

    // 1. Seed OpenCode config with a stale absolute-path entry that WILL migrate
    fs.writeFileSync(
      path.join(tmpProjectDir, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: {
          "midbrain-memory": {
            type: "local",
            command: [
              "/usr/local/Cellar/node@20/20.19.2/bin/node",
              "/usr/local/lib/node_modules/midbrain-memory-mcp/index.js",
            ],
            environment: {},
            enabled: true,
          },
        },
      }, null, 2),
      "utf8",
    );

    // 2. Seed <project>/.mcp.json with INVALID JSON so readJson throws
    //    a non-ENOENT, non-EACCES parse error inside migrateClaudeConfigs.
    fs.writeFileSync(
      path.join(tmpProjectDir, ".mcp.json"),
      "{ this is not valid json ",
      "utf8",
    );

    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "new-key" },
    });
    const text = result.content[0].text;

    // 3a. OpenCode summary line present (entry overwritten)
    expect(text.toLowerCase()).toMatch(/updated|added/);

    // 3b. Claude error line present, scoped to Claude (not the generic outer catch)
    expect(text).toMatch(/Error.*Claude/i);

    // 4. OpenCode config actually rewritten on disk (no rollback)
    const updated = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, "opencode.json"), "utf8"));
    expect(updated.mcp["midbrain-memory"].command).toEqual(["npx", "-y", "midbrain-memory-mcp@latest"]);

    fs.rmSync(ocConfigDir, { recursive: true, force: true });
  });

  it("G-4b: migrates stale entry in ~/.claude.json project-local scope", async () => {
    const ccConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cfg-"));
    fs.writeFileSync(path.join(ccConfigDir, ".midbrain-key"), "k\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ccConfigDir;

    const claudeJsonPath = path.join(fakeHome, ".claude.json");
    // Seed stale absolute-path entry in project-local + a sibling project
    fs.writeFileSync(
      claudeJsonPath,
      JSON.stringify({
        projects: {
          [tmpProjectDir]: {
            mcpServers: {
              "midbrain-memory": {
                type: "stdio",
                command: "/usr/local/bin/node",
                args: ["/Users/me/midbrain-memory-mcp/index.js"],
                env: { MIDBRAIN_CONFIG_DIR: "/old", KEEP: "me" },
              },
            },
          },
          "/some/other/proj": {
            mcpServers: { "midbrain-memory": { type: "stdio", command: "noop" } },
          },
        },
      }, null, 2),
      "utf8",
    );

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "k" },
    });

    const updated = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
    const entry = updated.projects[tmpProjectDir].mcpServers["midbrain-memory"];
    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(["-y", "midbrain-memory-mcp@latest"]);
    // Custom env preserved
    expect(entry.env.KEEP).toBe("me");
    // Other project untouched
    expect(updated.projects["/some/other/proj"].mcpServers["midbrain-memory"])
      .toEqual({ type: "stdio", command: "noop" });

    fs.rmSync(ccConfigDir, { recursive: true, force: true });
  });

  it("G-4c: migrates stale entry in <project>/.mcp.json", async () => {
    const ccConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cfg-"));
    fs.writeFileSync(path.join(ccConfigDir, ".midbrain-key"), "k\n", "utf8");
    process.env.MIDBRAIN_CONFIG_DIR = ccConfigDir;

    fs.writeFileSync(
      path.join(tmpProjectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "midbrain-memory": {
            command: "/usr/local/bin/node",
            args: ["/Users/me/midbrain-memory-mcp/index.js"],
            env: { MIDBRAIN_CONFIG_DIR: "/old", CUSTOM: "v" },
          },
          "sibling": { command: "other", args: [] },
        },
      }, null, 2),
      "utf8",
    );

    await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: tmpProjectDir, api_key: "k" },
    });

    const updated = JSON.parse(fs.readFileSync(path.join(tmpProjectDir, ".mcp.json"), "utf8"));
    expect(updated.mcpServers["midbrain-memory"].command).toBe("npx");
    expect(updated.mcpServers["midbrain-memory"].args).toEqual(["-y", "midbrain-memory-mcp@latest"]);
    expect(updated.mcpServers["midbrain-memory"].env.CUSTOM).toBe("v");
    expect(updated.mcpServers.sibling).toEqual({ command: "other", args: [] });

    fs.rmSync(ccConfigDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// PRD-010: --version flag + startup version log (G-5..G-8)
// ---------------------------------------------------------------------------

describe("index.js CLI — --version flag (PRD-010)", () => {
  // These runs exit before touching HOME or the temp dir; one sandbox home
  // for the block is enough.
  let home;
  beforeAll(() => { home = fs.mkdtempSync(path.join(mcpTestSandbox, "version-home-")); });

  /** Spawn `node index.js <args>` and return {status, stdout, stderr}. */
  function spawnServer(args, extraEnv = {}) {
    return spawnSync(process.execPath, [SERVER_PATH, ...args], {
      env: sandboxHomeEnv(home, extraEnv),
      encoding: "utf8",
      timeout: 5000,
    });
  }

  it("G-6: --version prints version to stdout and exits 0", () => {
    const result = spawnServer(["--version"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    // No MCP startup line in stderr — short-circuited before transport
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("G-7: -v prints version to stdout and exits 0", () => {
    const result = spawnServer(["-v"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("B-14: --version with trailing args still short-circuits", () => {
    const result = spawnServer(["--version", "foo", "bar"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("does not emit the PRD-005 update notice (no network call)", () => {
    // Short-circuit happens before checkForUpdate(). Stderr stays quiet
    // regardless of whether npm registry is reachable.
    const result = spawnServer(["--version"]);
    expect(result.stderr).not.toMatch(/Update available/);
  });
});

describe("index.js startup — version log line (PRD-010 G-5)", () => {
  it("G-8: importing index.js via createServer() does NOT trigger process.exit", () => {
    // If --version short-circuit were at module-level instead of inside isMain,
    // this test file itself wouldn't have run. We've already imported
    // createServer at the top without process exiting; calling it again is
    // a further sanity check.
    const s = createServer();
    expect(s).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// PRD-011: install subcommand dispatch (G-1..G-6 + R-1..R-4)
// ---------------------------------------------------------------------------

describe("index.js CLI — install subcommand (PRD-011)", () => {
  function spawnServer(args, extraEnv = {}) {
    return spawnSync(process.execPath, [SERVER_PATH, ...args], {
      env: cliChildEnv(extraEnv),
      encoding: "utf8",
      timeout: 5000,
    });
  }

  it("G-1: install --help exits 0 with installer help text", () => {
    const result = spawnServer(["install", "--help"]);
    expect(result.status).toBe(0);
    const out = (result.stdout || "") + (result.stderr || "");
    expect(out).toContain("--project");
    expect(out).toContain("--dev");
    expect(out).toContain("--help");
    expect(out).toContain("npx midbrain-memory-mcp install");
    // MCP server must NOT have started
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("G-4: --version beats install in argv ordering", () => {
    const result = spawnServer(["--version", "install"]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    // install help must NOT have printed
    expect(result.stdout).not.toContain("--project");
  });

  it("NanoClaw hook dispatch: claude user exits 0 without starting MCP when stdin is empty", () => {
    const result = spawnServer(["hook", "claude", "user"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it.each(["capture-user", "capture-assistant"])(
    "legacy %s dispatches to the Claude hook with a notice instead of doing nothing (#92)",
    (command) => {
      const result = spawnServer([command]);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("legacy form");
      expect(result.stderr).not.toMatch(/MCP server running/);
    },
  );

  it("NanoClaw hook dispatch: claude assistant exits 0 without starting MCP when stdin is empty", () => {
    const result = spawnServer(["hook", "claude", "assistant"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("Codex hook dispatch: user exits 0 without starting MCP when stdin is empty", () => {
    const result = spawnServer(["hook", "codex", "user"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("Codex hook dispatch: assistant exits 0 with JSON stdout when stdin is empty", () => {
    const result = spawnServer(["hook", "codex", "assistant"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("{}");
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("Codex hook dispatch: tool exits 0 with JSON stdout when stdin is empty", () => {
    const result = spawnServer(["hook", "codex", "tool"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("{}");
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it.each([
    ["user", '{"continue":true}'],
    ["assistant", "{}"],
    ["tool", "{}"],
    ["session-end", "{}"],
  ])("Cursor hook dispatch: %s exits 0 with its fail-open JSON when stdin is empty", (role, stdout) => {
    const result = spawnServer(["hook", "cursor", role]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("NanoClaw hook dispatch: unknown hook exits 2 with usage", () => {
    const result = spawnServer(["hook", "claude", "bogus"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage: midbrain-memory-mcp hook claude user|assistant|session OR hook codex user|assistant|tool|session");
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("G-6: unknown subcommand falls through to normal MCP start", () => {
    // Spawn, wait briefly for the 'MCP server running' line, then kill.
    const child = spawnSync(process.execPath, [SERVER_PATH, "foo"], {
      // Starting the real entry point also starts self-repair. Force the
      // documented CI gate so this process can never inspect or mutate the
      // developer's real client installations.
      env: cliChildEnv({ CI: "1" }),
      encoding: "utf8",
      timeout: 1500,
      // SIGTERM after the timeout since normal start waits on stdin.
    });
    // spawnSync with a timeout returns once the child terminates or the
    // timeout fires. Either way, stderr should have the startup line.
    expect(child.stderr).toMatch(/MCP server running \(midbrain-memory-mcp v/);
    expect(child.stdout).not.toContain("--project");
  });

  it("G-3: install --project (no value) exits 1 with validation error", () => {
    const result = spawnServer(["install", "--project"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("requires a path argument");
    expect(result.stderr).not.toMatch(/MCP server running/);
  });

  it("G-2: install --project <tmpdir> writes project files end-to-end", () => {
    // Three isolated tmpdirs: project, HOME, MIDBRAIN_CONFIG_DIR.
    // Without HOME + MIDBRAIN_CONFIG_DIR isolation the installer would
    // write into the real ~/.claude.json and ~/.config/opencode — that
    // is test contamination.
    const projectTmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "mbm-prd011-proj-"));
    const homeTmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "mbm-prd011-home-"));
    const configTmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "mbm-prd011-cfg-"));

    // Write a global key file so resolveProjectKey finds something.
    const globalKeyDir = path.join(homeTmpdir, ".config", "midbrain");
    fs.mkdirSync(globalKeyDir, { recursive: true });
    const globalKeyPath = path.join(globalKeyDir, ".midbrain-key");
    fs.writeFileSync(globalKeyPath, "test-key-prd011");
    fs.chmodSync(globalKeyPath, 0o600);

    // Stub ~/.claude.json so detectTools() reports claudeCode=true and
    // the .mcp.json + ~/.claude.json project-local paths both fire.
    fs.writeFileSync(path.join(homeTmpdir, ".claude.json"), "{}");

    try {
      const result = spawnSync(
        process.execPath,
        [SERVER_PATH, "install", "--project", projectTmpdir],
        {
          env: sandboxHomeEnv(homeTmpdir, { MIDBRAIN_CONFIG_DIR: configTmpdir }),
          encoding: "utf8",
          timeout: 30000,
        }
      );

      expect(result.status).toBe(0);
      expect(result.stderr).not.toMatch(/MCP server running/);

      // Key file created at <project>/.midbrain/.midbrain-key, chmod 600
      const keyFile = path.join(projectTmpdir, ".midbrain", ".midbrain-key");
      expect(fs.existsSync(keyFile)).toBe(true);
      const stat = fs.statSync(keyFile);
      // chmod 600 = owner rw only; lower 9 bits must equal 0o600 (POSIX only)
      if (!IS_WIN) expect(stat.mode & 0o777).toBe(0o600);

      // <project>/.mcp.json written with @latest (PRD-010 preserved through dispatch)
      const mcpJson = path.join(projectTmpdir, ".mcp.json");
      expect(fs.existsSync(mcpJson)).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(mcpJson, "utf8"));
      const entry = parsed.mcpServers?.["midbrain-memory"];
      expect(entry).toBeDefined();
      expect(entry.args).toEqual(["-y", "midbrain-memory-mcp@latest"]);
    } finally {
      fs.rmSync(projectTmpdir, { recursive: true, force: true });
      fs.rmSync(homeTmpdir, { recursive: true, force: true });
      fs.rmSync(configTmpdir, { recursive: true, force: true });
    }
  });

  it("G-5: no-arg startup produces MCP server running line (regression)", () => {
    const child = spawnSync(process.execPath, [SERVER_PATH], {
      // See G-6: exercise startup without authorizing real-home self-repair.
      env: cliChildEnv({ CI: "1" }),
      encoding: "utf8",
      timeout: 1500,
    });
    expect(child.stderr).toMatch(/MCP server running \(midbrain-memory-mcp v/);
  });
});

// ---------------------------------------------------------------------------
// PRD-011: index.js source-level invariants (R-1..R-4)
// ---------------------------------------------------------------------------

describe("index.js source invariants (PRD-011 R-1..R-4)", () => {
  const serverSrc = fs.readFileSync(SERVER_PATH, "utf8");

  it("R-1: console.log appears on exactly one line (the --version short-circuit)", () => {
    const matches = serverSrc.match(/console\.log\(/g) || [];
    expect(matches.length).toBe(1);
  });

  it("R-2: dispatch and startup ordering keeps migration before readiness and repair after", () => {
    const lines = serverSrc.split("\n");
    const idxVersion = lines.findIndex((l) =>
      /process\.argv\.includes\(["']--version["']\)/.test(l)
    );
    const idxHook = lines.findIndex((l) =>
      /process\.argv\[2\]\s*===\s*["']hook["']/.test(l)
    );
    const idxInstall = lines.findIndex((l) =>
      /process\.argv\[2\]\s*===\s*["']install["']/.test(l)
    );
    const idxStart = lines.findIndex((l) => /await startMcpServer\(/.test(l));
    const idxPrepare = lines.findIndex((l) => /await prepareCaptureClientMigrationFn\(/.test(l));
    const idxCreate = lines.findIndex((l) => /const server = serverFactory\(/.test(l));
    const idxUpdate = lines.findIndex((l) => /checkForUpdateFn\(/.test(l));

    expect(idxVersion).toBeGreaterThan(-1);
    expect(idxHook).toBeGreaterThan(idxVersion);
    expect(idxInstall).toBeGreaterThan(idxHook);
    expect(idxStart).toBeGreaterThan(idxInstall);
    expect(idxPrepare).toBeGreaterThan(-1);
    expect(idxCreate).toBeGreaterThan(idxPrepare);
    expect(idxUpdate).toBeGreaterThan(idxCreate);
  });

  it("R-3: setupProject is imported by mcp.mjs (not index.js entry point)", () => {
    // index.js only imports PKG_VERSION and checkForUpdate from install.mjs
    expect(serverSrc).not.toMatch(/setupProject/);
    // mcp.mjs statically imports setupProject
    const mcpSrc = fs.readFileSync(path.resolve(path.dirname(SERVER_PATH), "mcp.mjs"), "utf8");
    expect(mcpSrc).toMatch(/^import\s.*setupProject.*from\s+['"]\.\/install\.mjs['"]/m);
  });

  it("R-4: index.js statically imports PKG_VERSION + checkForUpdate, dynamically imports installer CLIs", () => {
    // Static import for PKG_VERSION and checkForUpdate
    expect(serverSrc).toMatch(/^import\s.*PKG_VERSION.*from\s+["']\.\/install\.mjs["']/m);
    // Dynamic imports for the CLI subcommands (installer + user-key) keep
    // install.mjs out of the hot stdio-server start path.
    const dynamicMatches =
      serverSrc.match(/await\s+import\(["']\.\/install\.mjs["']\)/g) || [];
    expect(dynamicMatches.length).toBe(2);
    expect(serverSrc).toMatch(/runInstallerCli/);
    expect(serverSrc).toMatch(/runUserKeyCli/);
  });

  it("R-5: Claude hook completion uses natural process exit after stdin teardown", () => {
    const commonSrc = fs.readFileSync(
      path.resolve(path.dirname(SERVER_PATH), "plugins", "claude-code", "common.mjs"),
      "utf8",
    );
    expect(commonSrc).not.toMatch(/process\.stdin\.destroy\(/);
    expect(commonSrc).not.toMatch(/process\.exit\(/);
    expect(commonSrc).toMatch(/process\.exitCode\s*=\s*code/);
  });
});

describe("server instructions carry persona and profile for Cursor", () => {
  let identityEnv;
  beforeEach(async () => { identityEnv = await makeTestEnv(); });
  afterEach(async () => { await identityEnv.restore(); });
  const identityApi = () => ({
    getPersona: vi.fn(async () => "Be concise."),
    getProfile: vi.fn(async () => "Works at CX2."),
  });

  it("sends the instructions in the initialize result", async () => {
    const server = createServer("1.0.0", { instructions: "Persona block" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const probe = new Client({ name: "probe", version: "1.0.0" });
    await server.connect(serverTransport);
    await probe.connect(clientTransport);

    expect(probe.getInstructions()).toBe("Persona block");
    await probe.close();
  });

  it("sends no instructions by default", async () => {
    const server = createServer("1.0.0");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const probe = new Client({ name: "probe", version: "1.0.0" });
    await server.connect(serverTransport);
    await probe.connect(clientTransport);

    expect(probe.getInstructions()).toBeUndefined();
    await probe.close();
  });

  it("loads identity in the native server instructions", async () => {
    await expect(loadServerInstructions({ clientId: "cursor", createApiFn: async () => identityApi() }))
      .resolves.toBe(formatIdentityContext({ persona: "Be concise.", profile: "Works at CX2." }));
  });

  it.each(["claude", "codex", "hermes", "opencode", "openclaw", "nanoclaw", undefined])(
    "loads nothing for %s, whose hooks or plugin inject it", async (clientId) => {
      const createApiFn = vi.fn(async () => identityApi());
      await expect(loadServerInstructions({ clientId, createApiFn })).resolves.toBeUndefined();
      expect(createApiFn).not.toHaveBeenCalled();
    },
  );

  it("is fail-open when no key resolves or both fields are blank", async () => {
    await expect(loadServerInstructions({
      clientId: "cursor",
      createApiFn: async () => { throw new Error("No API key configured"); },
    })).resolves.toBe("No persona or profile is supplied for this server connection.");
    await expect(loadServerInstructions({
      clientId: "cursor",
      createApiFn: async () => ({ getPersona: async () => null, getProfile: async () => null }),
    })).resolves.toBe("No persona or profile is supplied for this server connection.");
  });

  it("startMcpServer builds the server with the loaded instructions", async () => {
    const serverFactory = vi.fn(() => ({ connect: async () => {} }));
    await startMcpServer({
      serverFactory,
      transportFactory: () => ({}),
      prepareCaptureClientMigrationFn: async () => ({}),
      loadServerInstructionsFn: async () => "Persona block",
      inspectCaptureStatusFn: async () => ({ state: "unavailable" }),
      checkForUpdateFn: () => {},
      log: () => {},
    });

    expect(serverFactory).toHaveBeenCalledWith(PKG_VERSION, { instructions: "Persona block" });
  });

  it("reports missing approval before connecting and asks the assistant to check on the first turn", async () => {
    const connect = vi.fn(async () => {});
    const log = vi.fn();
    const serverFactory = vi.fn(() => ({ connect }));
    const loadServerInstructionsFn = vi.fn(async () => "Persona block");
    await startMcpServer({
      serverFactory,
      transportFactory: () => ({}),
      prepareCaptureClientMigrationFn: async () => ({}),
      inspectCaptureStatusFn: async () => ({ state: "blocked", message: "MidBrain hooks need approval." }),
      loadServerInstructionsFn,
      checkForUpdateFn: () => {},
      log,
    });

    expect(log).toHaveBeenCalledWith("[midbrain] MidBrain hooks need approval. Memory search is paused.");
    expect(log.mock.invocationCallOrder[0]).toBeLessThan(connect.mock.invocationCallOrder[0]);
    expect(serverFactory).toHaveBeenCalledWith(PKG_VERSION, {
      instructions: expect.stringMatching(/On the first user message, call capture_status[\s\S]*Persona block/),
    });
    expect(serverFactory.mock.calls[0][1].instructions).not.toContain("MidBrain hooks need approval");
  });
});

// ---------------------------------------------------------------------------
// PRD-011: memory_setup_project MCP tool coexistence (G-8 regression)
// ---------------------------------------------------------------------------

describe("memory_setup_project MCP tool coexistence (PRD-011 G-8)", () => {
  let client;
  let server;
  let projectTmpdir;
  let homeTmpdir;
  let origHome;
  let origUserProfile;
  let origConfigDir;
  let origMidbrainProjectDir;

  beforeEach(async () => {
    projectTmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "mbm-prd011-mcp-proj-"));
    homeTmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "mbm-prd011-mcp-home-"));

    origHome = process.env.HOME;
    origUserProfile = process.env.USERPROFILE;
    origConfigDir = process.env.MIDBRAIN_CONFIG_DIR;
    origMidbrainProjectDir = process.env.MIDBRAIN_PROJECT_DIR;
    process.env.HOME = homeTmpdir;
    process.env.USERPROFILE = homeTmpdir;
    delete process.env.MIDBRAIN_CONFIG_DIR;
    delete process.env.MIDBRAIN_PROJECT_DIR;

    // Inject key via env var (no file needed).
    process.env.MIDBRAIN_API_KEY = "test-key-g8";

    // Stub ~/.claude.json so setupProject's hasClaude branch runs and
    // writes <project>/.mcp.json. Without this the Claude migration
    // helper never fires.
    fs.writeFileSync(path.join(homeTmpdir, ".claude.json"), "{}");

    // Boot in-process MCP server + client.
    server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-client", version: "1.0" }, { capabilities: {} });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    if (origConfigDir === undefined) delete process.env.MIDBRAIN_CONFIG_DIR;
    else process.env.MIDBRAIN_CONFIG_DIR = origConfigDir;
    if (origMidbrainProjectDir !== undefined)
      process.env.MIDBRAIN_PROJECT_DIR = origMidbrainProjectDir;
    delete process.env.MIDBRAIN_API_KEY;
    fs.rmSync(projectTmpdir, { recursive: true, force: true });
    fs.rmSync(homeTmpdir, { recursive: true, force: true });
  });

  it("G-8: memory_setup_project still writes key file + .mcp.json with @latest", async () => {
    const result = await client.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: projectTmpdir },
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe("text");
    const text = result.content[0].text;

    // Key file written at <project>/.midbrain/.midbrain-key, chmod 600
    const keyFile = path.join(projectTmpdir, ".midbrain", ".midbrain-key");
    expect(fs.existsSync(keyFile)).toBe(true);
    if (!IS_WIN) expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);

    // <project>/.mcp.json written with @latest (PRD-010 behavior preserved)
    const mcpJson = path.join(projectTmpdir, ".mcp.json");
    expect(fs.existsSync(mcpJson)).toBe(true);
    const parsed = jsoncParse(fs.readFileSync(mcpJson, "utf8"));
    const entry = parsed.mcpServers?.["midbrain-memory"];
    expect(entry).toBeDefined();
    expect(entry.args).toEqual(["-y", "midbrain-memory-mcp@latest"]);
    expect(fs.existsSync(path.join(homeTmpdir, ".claude", "CLAUDE.md"))).toBe(true);
    expect(fs.existsSync(path.join(projectTmpdir, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectTmpdir, "CLAUDE.md"))).toBe(true);

    // Tool response shape unchanged: text content with key + config lines
    expect(text).toMatch(/key|Key|midbrain/);
    expect(text).toContain("Rules written");
  });
});

// ---------------------------------------------------------------------------
// check_session_status tool
// ---------------------------------------------------------------------------

describe("check_session_status tool", () => {
  let rcClient;
  let rcServer;
  let rcFetchSpy;
  let recentTimestamp;
  let recentClient;
  const rcSavedEnv = {};

  function sessionStatusMockFetch(url, opts) {
    const parsed = new URL(url);
    const p = parsed.pathname;
    const limit = parsed.searchParams.get("limit");

    if (p === "/api/v1/memories/episodic" && limit === "1") {
      return Promise.resolve(jsonResponse({
        items: [{
          role: "assistant",
          text: "Implemented the auth module",
          occurred_at: recentTimestamp,
          memory_metadata: { client: recentClient },
        }],
        total: 1, page: 1, limit: 1,
      }));
    }
    return mockFetch(url, opts);
  }

  beforeEach(async () => {
    recentTimestamp = new Date(Date.now() - 5 * 60_000).toISOString();
    recentClient = "opencode";
    rcFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(sessionStatusMockFetch);
    for (const k of ["MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR"]) {
      rcSavedEnv[k] = process.env[k];
    }
    process.env.MIDBRAIN_API_KEY = "test-key-session";
    process.env.MIDBRAIN_PROJECT_DIR = "";

    rcServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await rcServer.connect(st);
    rcClient = new Client({ name: "test-session-status", version: "0.0.1" });
    await rcClient.connect(ct);
  });

  afterEach(async () => {
    try { await rcClient?.close(); } catch { /* ignore */ }
    try { await rcServer?.close(); } catch { /* ignore */ }
    rcFetchSpy?.mockRestore();
    for (const [k, v] of Object.entries(rcSavedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("returns recent activity summary with timestamp and client", async () => {
    const result = await rcClient.callTool({ name: "check_session_status", arguments: {} });
    const text = result.content[0].text;
    expect(text).toContain("Most recent episodic memory:");
    expect(text).toContain("min ago");
    expect(text).toContain("client: opencode");
    expect(text).toContain("get_episodic_memories_by_date");
  });

  it("returns Codex as a recent activity client label", async () => {
    recentClient = "codex";

    const result = await rcClient.callTool({ name: "check_session_status", arguments: {} });
    const text = result.content[0].text;

    expect(text).toContain("client: codex");
  });

  it("suppresses recency hint on subsequent tool calls (markEpisodicSeen)", async () => {
    // First call: check_session_status marks the memory as seen
    await rcClient.callTool({ name: "check_session_status", arguments: {} });

    // Second call: memory_search should NOT have a recency hint
    const r2 = await rcClient.callTool({ name: "memory_search", arguments: { query: "setup" } });
    expect(r2.content[0].text).not.toContain("[Note:");
  });
});

describe("check_session_status — no activity", () => {
  let rcClient;
  let rcServer;
  let rcFetchSpy;
  const rcSavedEnv = {};

  function emptyMockFetch(url, opts) {
    const parsed = new URL(url);
    const p = parsed.pathname;
    const limit = parsed.searchParams.get("limit");

    if (p === "/api/v1/memories/episodic" && limit === "1") {
      return Promise.resolve(jsonResponse({ items: [], total: 0, page: 1, limit: 1 }));
    }
    return mockFetch(url, opts);
  }

  beforeEach(async () => {
    rcFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(emptyMockFetch);
    for (const k of ["MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR"]) {
      rcSavedEnv[k] = process.env[k];
    }
    process.env.MIDBRAIN_API_KEY = "test-key-empty-session";
    process.env.MIDBRAIN_PROJECT_DIR = "";

    rcServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await rcServer.connect(st);
    rcClient = new Client({ name: "test-session-empty", version: "0.0.1" });
    await rcClient.connect(ct);
  });

  afterEach(async () => {
    try { await rcClient?.close(); } catch { /* ignore */ }
    try { await rcServer?.close(); } catch { /* ignore */ }
    rcFetchSpy?.mockRestore();
    for (const [k, v] of Object.entries(rcSavedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("returns no-activity message when episodic store is empty", async () => {
    const result = await rcClient.callTool({ name: "check_session_status", arguments: {} });
    const text = result.content[0].text;
    expect(text).toBe("No episodic memories found.");
  });
});

describe("check_session_status — API failure", () => {
  let rcClient;
  let rcServer;
  let rcFetchSpy;
  const rcSavedEnv = {};

  function failMockFetch(url, opts) {
    const parsed = new URL(url);
    const p = parsed.pathname;
    const limit = parsed.searchParams.get("limit");

    if (p === "/api/v1/memories/episodic" && limit === "1") {
      return Promise.resolve(jsonResponse({ detail: "Server error" }, 500));
    }
    return mockFetch(url, opts);
  }

  beforeEach(async () => {
    rcFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(failMockFetch);
    for (const k of ["MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR"]) {
      rcSavedEnv[k] = process.env[k];
    }
    process.env.MIDBRAIN_API_KEY = "test-key-fail-session";
    process.env.MIDBRAIN_PROJECT_DIR = "";

    rcServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await rcServer.connect(st);
    rcClient = new Client({ name: "test-session-fail", version: "0.0.1" });
    await rcClient.connect(ct);
  });

  afterEach(async () => {
    try { await rcClient?.close(); } catch { /* ignore */ }
    try { await rcServer?.close(); } catch { /* ignore */ }
    rcFetchSpy?.mockRestore();
    for (const [k, v] of Object.entries(rcSavedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("returns error message when API fails", async () => {
    const result = await rcClient.callTool({ name: "check_session_status", arguments: {} });
    const text = result.content[0].text;
    expect(text).toContain("Failed to check session status");
  });
});

// ---------------------------------------------------------------------------
// Recency hint: peekRecency injects hints into tool responses
// ---------------------------------------------------------------------------

describe("recency hint (peekRecency)", () => {
  let rcClient;
  let rcServer;
  let rcFetchSpy;
  let recentTimestamp;
  const rcSavedEnv = {};

  function recentMockFetch(url, opts) {
    const parsed = new URL(url);
    const p = parsed.pathname;
    const limit = parsed.searchParams.get("limit");

    if (p === "/api/v1/memories/episodic" && limit === "1") {
      return Promise.resolve(jsonResponse({
        items: [{ role: "assistant", text: "Latest work from other client", occurred_at: recentTimestamp }],
        total: 1, page: 1, limit: 1,
      }));
    }
    return mockFetch(url, opts);
  }

  beforeEach(async () => {
    recentTimestamp = new Date(Date.now() - 5 * 60_000).toISOString();
    rcFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(recentMockFetch);

    for (const k of ["MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR"]) {
      rcSavedEnv[k] = process.env[k];
    }
    process.env.MIDBRAIN_API_KEY = "test-key-recency";
    process.env.MIDBRAIN_PROJECT_DIR = "";

    rcServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await rcServer.connect(st);
    rcClient = new Client({ name: "test-recency", version: "0.0.1" });
    await rcClient.connect(ct);
  });

  afterEach(async () => {
    try { await rcClient?.close(); } catch { /* ignore */ }
    try { await rcServer?.close(); } catch { /* ignore */ }
    rcFetchSpy?.mockRestore();
    for (const [k, v] of Object.entries(rcSavedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("memory_search appends recency hint when newer memories exist", async () => {
    const result = await rcClient.callTool({ name: "memory_search", arguments: { query: "setup" } });
    const text = result.content[0].text;
    expect(text).toContain("[Note: Newer episodic memories exist on server");
    expect(text).toContain("get_episodic_memories_by_date");
    expect(text).toContain("min ago");
  });

  it("grep appends recency hint when newer memories exist", async () => {
    const result = await rcClient.callTool({ name: "grep", arguments: { pattern: "npm" } });
    const text = result.content[0].text;
    expect(text).toContain("[Note: Newer episodic memories exist on server");
  });

  it("list_files appends recency hint when newer memories exist", async () => {
    const result = await rcClient.callTool({ name: "list_files", arguments: {} });
    const text = result.content[0].text;
    expect(text).toContain("Files (2):");
    expect(text).toContain("[Note: Newer episodic memories exist on server");
  });

  it("read_file appends recency hint when newer memories exist", async () => {
    const result = await rcClient.callTool({ name: "read_file", arguments: { file_path: "docs/setup.md" } });
    const text = result.content[0].text;
    expect(text).toContain("# Setup Guide");
    expect(text).toContain("[Note: Newer episodic memories exist on server");
  });

  it("does not hint on second call within TTL (cached)", async () => {
    const r1 = await rcClient.callTool({ name: "memory_search", arguments: { query: "setup" } });
    expect(r1.content[0].text).toContain("[Note:");

    const r2 = await rcClient.callTool({ name: "memory_search", arguments: { query: "setup" } });
    expect(r2.content[0].text).not.toContain("[Note:");
  });

  it("get_episodic_memories_by_date does not emit recency hint", async () => {
    const result = await rcClient.callTool({
      name: "get_episodic_memories_by_date",
      arguments: { date: "2025-06-01" },
    });
    const text = result.content[0].text;
    expect(text).toContain("[assistant]");
    expect(text).not.toContain("[Note: Newer episodic memories exist");
  });

  it("memory_setup_project does not emit recency hint", async () => {
    const result = await rcClient.callTool({
      name: "memory_setup_project",
      arguments: { project_dir: "/tmp/nonexistent-dir-" + Date.now() },
    });
    const text = result.content[0].text;
    expect(text).not.toContain("[Note:");
  });
});

// ---------------------------------------------------------------------------
// Recency hint: old unseen memories still produce a hint
// ---------------------------------------------------------------------------

describe("recency hint — old unseen memories still hint", () => {
  let rcClient;
  let rcServer;
  let rcFetchSpy;
  const rcSavedEnv = {};

  function oldMockFetch(url, opts) {
    const parsed = new URL(url);
    const p = parsed.pathname;
    const limit = parsed.searchParams.get("limit");

    if (p === "/api/v1/memories/episodic" && limit === "1") {
      return Promise.resolve(jsonResponse({
        items: [{ role: "user", text: "Old message", occurred_at: "2025-01-01T10:00:00Z" }],
        total: 1, page: 1, limit: 1,
      }));
    }
    return mockFetch(url, opts);
  }

  beforeEach(async () => {
    rcFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(oldMockFetch);
    for (const k of ["MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR"]) {
      rcSavedEnv[k] = process.env[k];
    }
    process.env.MIDBRAIN_API_KEY = "test-key-old";
    process.env.MIDBRAIN_PROJECT_DIR = "";

    rcServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await rcServer.connect(st);
    rcClient = new Client({ name: "test-recency-old", version: "0.0.1" });
    await rcClient.connect(ct);
  });

  afterEach(async () => {
    try { await rcClient?.close(); } catch { /* ignore */ }
    try { await rcServer?.close(); } catch { /* ignore */ }
    rcFetchSpy?.mockRestore();
    for (const [k, v] of Object.entries(rcSavedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("memory_search hints even when latest memory is old", async () => {
    const result = await rcClient.callTool({ name: "memory_search", arguments: { query: "setup" } });
    const text = result.content[0].text;
    expect(text).toContain("[Note: Newer episodic memories exist on server");
    expect(text).toContain("days ago");
  });

  it("grep hints even when latest memory is old", async () => {
    const result = await rcClient.callTool({ name: "grep", arguments: { pattern: "npm" } });
    const text = result.content[0].text;
    expect(text).toContain("[Note:");
  });
});

// ---------------------------------------------------------------------------
// Recency hint: peek failure is silent
// ---------------------------------------------------------------------------

describe("recency hint — peek failure is silent", () => {
  let rcClient;
  let rcServer;
  let rcFetchSpy;
  const rcSavedEnv = {};

  function failingPeekMockFetch(url, opts) {
    const parsed = new URL(url);
    const p = parsed.pathname;
    const limit = parsed.searchParams.get("limit");

    if (p === "/api/v1/memories/episodic" && limit === "1") {
      return Promise.reject(new Error("Network failure on peek"));
    }
    return mockFetch(url, opts);
  }

  beforeEach(async () => {
    rcFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(failingPeekMockFetch);
    for (const k of ["MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR"]) {
      rcSavedEnv[k] = process.env[k];
    }
    process.env.MIDBRAIN_API_KEY = "test-key-fail";
    process.env.MIDBRAIN_PROJECT_DIR = "";

    rcServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await rcServer.connect(st);
    rcClient = new Client({ name: "test-recency-fail", version: "0.0.1" });
    await rcClient.connect(ct);
  });

  afterEach(async () => {
    try { await rcClient?.close(); } catch { /* ignore */ }
    try { await rcServer?.close(); } catch { /* ignore */ }
    rcFetchSpy?.mockRestore();
    for (const [k, v] of Object.entries(rcSavedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("memory_search returns normal results when peek fails", async () => {
    const result = await rcClient.callTool({ name: "memory_search", arguments: { query: "setup" } });
    const text = result.content[0].text;
    expect(text).toContain("How do I set up the project?");
    expect(text).not.toContain("[Note:");
  });

  it("grep returns normal results when peek fails", async () => {
    const result = await rcClient.callTool({ name: "grep", arguments: { pattern: "npm" } });
    const text = result.content[0].text;
    expect(text).toContain("docs/setup.md:12:");
    expect(text).not.toContain("[Note:");
  });
});

// ---------------------------------------------------------------------------
// Recency hint: empty episodic store
// ---------------------------------------------------------------------------

describe("recency hint — empty episodic store", () => {
  let rcClient;
  let rcServer;
  let rcFetchSpy;
  const rcSavedEnv = {};

  function emptyPeekMockFetch(url, opts) {
    const parsed = new URL(url);
    const p = parsed.pathname;
    const limit = parsed.searchParams.get("limit");

    if (p === "/api/v1/memories/episodic" && limit === "1") {
      return Promise.resolve(jsonResponse({ items: [], total: 0, page: 1, limit: 1 }));
    }
    return mockFetch(url, opts);
  }

  beforeEach(async () => {
    rcFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(emptyPeekMockFetch);
    for (const k of ["MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR"]) {
      rcSavedEnv[k] = process.env[k];
    }
    process.env.MIDBRAIN_API_KEY = "test-key-empty";
    process.env.MIDBRAIN_PROJECT_DIR = "";

    rcServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await rcServer.connect(st);
    rcClient = new Client({ name: "test-recency-empty", version: "0.0.1" });
    await rcClient.connect(ct);
  });

  afterEach(async () => {
    try { await rcClient?.close(); } catch { /* ignore */ }
    try { await rcServer?.close(); } catch { /* ignore */ }
    rcFetchSpy?.mockRestore();
    for (const [k, v] of Object.entries(rcSavedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("memory_search has no hint when episodic store is empty", async () => {
    const result = await rcClient.callTool({ name: "memory_search", arguments: { query: "setup" } });
    const text = result.content[0].text;
    expect(text).toContain("How do I set up the project?");
    expect(text).not.toContain("[Note:");
  });
});

// ---------------------------------------------------------------------------
// Account management tools
// ---------------------------------------------------------------------------

describe("account management tools", () => {
  let acServer;
  let acClient;
  let acFetchSpy;
  let acFakeHome;
  const acSavedEnv = {};
  const acEnvKeys = ["HOME", "USERPROFILE", "MIDBRAIN_USER_API_KEY", "MIDBRAIN_API_KEY", "MIDBRAIN_PROJECT_DIR", "MIDBRAIN_CLIENT"];

  function keystoreFile() {
    return path.join(acFakeHome, ".config", "midbrain", ".midbrain-keystore.json");
  }
  function readKeystore() {
    return JSON.parse(fs.readFileSync(keystoreFile(), "utf8"));
  }

  beforeEach(async () => {
    for (const k of acEnvKeys) acSavedEnv[k] = process.env[k];
    acFakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-account-home-")));
    process.env.HOME = acFakeHome;
    process.env.USERPROFILE = acFakeHome;
    process.env.MIDBRAIN_USER_API_KEY = "sk-user-test";
    process.env.MIDBRAIN_CLIENT = "generic";
    delete process.env.MIDBRAIN_API_KEY;
    delete process.env.MIDBRAIN_PROJECT_DIR;

    acServer = createServer("test");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await acServer.connect(st);
    acClient = new Client({ name: "test-account", version: "0.0.1" });
    await acClient.connect(ct);
  });

  afterEach(async () => {
    try { await acClient?.close(); } catch { /* ignore */ }
    try { await acServer?.close(); } catch { /* ignore */ }
    acFetchSpy?.mockRestore();
    try { fs.rmSync(acFakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
    for (const k of acEnvKeys) {
      if (acSavedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = acSavedEnv[k];
    }
  });

  function mockAccountFetch(handler) {
    acFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => handler(String(url), opts));
  }

  it("list_agents renders the account's agents", async () => {
    mockAccountFetch(async (url) => {
      if (url.endsWith("/api/v1/account/agents")) {
        return { ok: true, status: 200, json: async () => [
          { agent_id: "agent_1", name: "Work", key_provider: "midbrain" },
        ], text: async () => "" };
      }
      throw new Error(`unexpected ${url}`);
    });
    const res = await acClient.callTool({ name: "list_agents", arguments: {} });
    expect(res.content[0].text).toContain("Work (agent_1)");
  });

  it("create_agent creates agent + key, catalogs it, and never echoes any secret fragment", async () => {
    mockAccountFetch(async (url, opts) => {
      if (url.endsWith("/api/v1/account/agents") && opts.method === "POST") {
        return { ok: true, status: 201, json: async () => ({ agent_id: "agent_9", name: "New" }), text: async () => "" };
      }
      if (url.endsWith("/api/v1/account/keys") && opts.method === "POST") {
        return { ok: true, status: 201, json: async () => ({
          key: "sk-supersecret-abcd", token: "tok-1", key_alias: "New key", agent_id: "agent_9", max_budget: null,
        }), text: async () => "" };
      }
      throw new Error(`unexpected ${url}`);
    });
    const res = await acClient.callTool({
      name: "create_agent",
      arguments: { name: "New" },
    });
    const text = res.content[0].text;
    expect(text).toContain("agent_9");
    // Privacy contract: no key material, no fragment, no last-four suffix.
    expect(text).not.toContain("sk-supersecret");
    expect(text).not.toContain("abcd");
    expect(text).not.toContain("...");
    // Both agent + its key cataloged locally.
    const ks = readKeystore();
    expect(ks.agents.agent_9.agent_key).toBe("sk-supersecret-abcd");
    expect(ks.agents.agent_9.alias).toBe("New");
    // Never a selector: no active/default pointer written.
    expect(ks.active_agent_id).toBeUndefined();
    expect(ks.default_agent_id).toBeUndefined();
  });

  it("create_agent preflights the keystore and never mints when it is corrupt", async () => {
    // Seed a corrupt keystore so the preflight read throws BEFORE any network
    // call — proving no agent/key is minted (and thus never orphaned).
    fs.mkdirSync(path.dirname(keystoreFile()), { recursive: true });
    fs.writeFileSync(keystoreFile(), "{ not valid json ");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await acClient.callTool({ name: "create_agent", arguments: { name: "New" } });
    expect(fetchSpy).not.toHaveBeenCalled(); // no mint attempted
    expect(res.content[0].text).toMatch(/Failed to create agent/i);
    fetchSpy.mockRestore();
  });

  // A symlinked keystore makes the guarded write fail AFTER the key is minted,
  // exercising the compensating-rollback path. Seed it and mock the account API.
  function seedSymlinkedKeystoreAndMint(handleDelete) {
    const dir = path.dirname(keystoreFile());
    fs.mkdirSync(dir, { recursive: true });
    const decoy = path.join(acFakeHome, "decoy.json");
    fs.writeFileSync(decoy, "{}");
    fs.symlinkSync(decoy, keystoreFile());

    mockAccountFetch(async (url, opts) => {
      if (url.endsWith("/api/v1/account/agents") && opts.method === "POST") {
        return { ok: true, status: 201, json: async () => ({ agent_id: "agent_orphan", name: "New" }), text: async () => "" };
      }
      if (url.endsWith("/api/v1/account/keys") && opts.method === "POST") {
        return { ok: true, status: 201, json: async () => ({ key: "sk-lost-secret-zzzz", token: "tok-1", key_alias: "k", agent_id: "agent_orphan" }), text: async () => "" };
      }
      if (url.includes("/api/v1/account/agents/agent_orphan") && opts.method === "DELETE") {
        return handleDelete();
      }
      throw new Error(`unexpected ${opts.method} ${url}`);
    });
  }

  it("create_agent rolls back the agent when the store fails post-mint (no secret/path)", async () => {
    if (process.platform === "win32") return; // symlink privilege varies on Windows
    seedSymlinkedKeystoreAndMint(() => ({ ok: true, status: 204, text: async () => "", json: async () => null }));

    const res = await acClient.callTool({ name: "create_agent", arguments: { name: "New" } });
    const text = res.content[0].text;
    // The compensating DELETE was issued for the minted agent.
    const deleteCall = acFetchSpy.mock.calls.find(([u, o]) => String(u).includes("/agents/agent_orphan") && o.method === "DELETE");
    expect(deleteCall).toBeDefined();
    expect(text).toMatch(/rolled back/i);
    expect(text).toContain("symlink-target");        // fixed category label
    expect(text).not.toContain("sk-lost-secret");    // never the secret
    expect(text).not.toContain(acFakeHome);          // never a username-bearing path
  });

  it("create_agent reports the orphaned agent id when rollback also fails", async () => {
    if (process.platform === "win32") return;
    seedSymlinkedKeystoreAndMint(() => ({ ok: false, status: 500, text: async () => "boom", json: async () => null }));

    const res = await acClient.callTool({ name: "create_agent", arguments: { name: "New" } });
    const text = res.content[0].text;
    expect(text).toContain("agent_orphan");          // names the orphan for manual cleanup
    expect(text).toMatch(/rollback also failed/i);
    expect(text).not.toContain("sk-lost-secret");    // never the secret
    expect(text).not.toContain(acFakeHome);          // never a username-bearing path
  });

  it("set_agent refuses to overwrite an existing project key with a different agent without replace", async () => {
    fs.mkdirSync(path.dirname(keystoreFile()), { recursive: true });
    fs.writeFileSync(keystoreFile(), JSON.stringify({
      version: 1,
      agents: {
        agent_1: { agent_key: "sk-1", alias: "Work", key_provider: "midbrain" },
        agent_2: { agent_key: "sk-2", alias: "Personal", key_provider: "midbrain" },
      },
    }));
    const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-setagent-replace-")));
    try {
      // First set succeeds (no prior key).
      await acClient.callTool({ name: "set_agent", arguments: { agent: "work", project_dir: projectDir } });
      // Switching to a DIFFERENT agent without replace must be refused.
      const refused = await acClient.callTool({ name: "set_agent", arguments: { agent: "personal", project_dir: projectDir } });
      expect(refused.content[0].text).toMatch(/replace: true/i);
      // Existing key unchanged after refusal.
      let projKey = fs.readFileSync(path.join(projectDir, ".midbrain", ".midbrain-key"), "utf8").trim();
      expect(projKey).toBe("sk-1");
      // With replace: true it goes through.
      const ok = await acClient.callTool({
        name: "set_agent",
        arguments: { agent: "personal", project_dir: projectDir, replace: true },
      });
      expect(ok.content[0].text).toContain("agent_2");
      projKey = fs.readFileSync(path.join(projectDir, ".midbrain", ".midbrain-key"), "utf8").trim();
      expect(projKey).toBe("sk-2");
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("set_agent writes a PROJECT .midbrain-key and never the global one", async () => {
    // Seed the keystore with two cataloged agents.
    const dir = path.dirname(keystoreFile());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(keystoreFile(), JSON.stringify({
      version: 1,
      agents: {
        agent_1: { agent_key: "sk-1", alias: "Work", key_provider: "midbrain" },
        agent_2: { agent_key: "sk-2", alias: "Personal", key_provider: "midbrain" },
      },
    }));
    const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-setagent-proj-")));
    try {
      const res = await acClient.callTool({
        name: "set_agent",
        arguments: { agent: "personal", project_dir: projectDir },
      });
      expect(res.content[0].text).toContain("agent_2");
      expect(res.content[0].text).toMatch(/Restart your client/i);
      // Project key file written with agent_2's key.
      const projKey = fs.readFileSync(path.join(projectDir, ".midbrain", ".midbrain-key"), "utf8").trim();
      expect(projKey).toBe("sk-2");
      // Global .midbrain-key must NOT be created.
      expect(fs.existsSync(path.join(acFakeHome, ".config", "midbrain", ".midbrain-key"))).toBe(false);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("set_agent refuses on ambiguous match and lists candidates", async () => {
    const dir = path.dirname(keystoreFile());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(keystoreFile(), JSON.stringify({
      version: 1,
      agents: {
        agent_1: { agent_key: "sk-1", alias: "Work Agent" },
        agent_2: { agent_key: "sk-2", alias: "Personal Agent" },
      },
    }));
    const res = await acClient.callTool({
      name: "set_agent",
      arguments: { agent: "agent", project_dir: "/tmp/whatever" },
    });
    expect(res.content[0].text).toMatch(/more than one agent/i);
    expect(res.content[0].text).toContain("agent_1");
    expect(res.content[0].text).toContain("agent_2");
  });

  it("set_user_api_key persists the key without network validation or echoing a fragment", async () => {
    delete process.env.MIDBRAIN_USER_API_KEY; // force keystore-only resolution afterwards
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await acClient.callTool({
      name: "set_user_api_key",
      arguments: { user_api_key: "sk-new-user-wxyz" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    // Privacy contract: confirmation must not contain the key or any fragment.
    const text = res.content[0].text;
    expect(text).not.toContain("sk-new-user-wxyz");
    expect(text).not.toContain("wxyz");
    expect(text).not.toContain("...");
    expect(text).toContain("User API key saved");
    expect(readKeystore().user_key).toBe("sk-new-user-wxyz");
    fetchSpy.mockRestore();
  });

  it("account tools report a clear error when no user key is configured", async () => {
    delete process.env.MIDBRAIN_USER_API_KEY;
    const res = await acClient.callTool({ name: "list_agents", arguments: {} });
    expect(res.content[0].text).toMatch(/No user API key configured/i);
  });
});
