import { expectedHookCommand } from "./helpers/hook-command.mjs";
/**
 * Unit tests for shared/clients/claude.mjs
 *
 * All filesystem operations are mocked — no real files read or written.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import path from "path";
import os from "os";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeResetMocks, makeExistsFor, makeReadFileReturns } from "./fs-mock.mjs";
import { makeTestEnv } from "./helpers/test-env.mjs";
import { sandboxHomeEnv } from "./helpers/sandboxed-child-env.mjs";
import { formatPkContext } from "../shared/pk-inject.mjs";
import { PKG_VERSION } from "../shared/clients/utils.mjs";
import { cursorCapturesTurn, isCursorPayload } from "../plugins/claude-code/common.mjs";

const mocks = vi.hoisted(() => ({
  readFile:   vi.fn(),
  writeFile:  vi.fn().mockResolvedValue(undefined),
  mkdir:      vi.fn().mockResolvedValue(undefined),
  chmod:      vi.fn().mockResolvedValue(undefined),
  stat:       vi.fn(),
  realpath:   vi.fn(),
  copyFile:   vi.fn().mockResolvedValue(undefined),
  existsSync: vi.fn(() => false),
  writeCredential: vi.fn().mockResolvedValue({ action: "written", backupPath: null }),
}));

vi.mock("fs/promises", () => ({
  default: { readFile: mocks.readFile, writeFile: mocks.writeFile, mkdir: mocks.mkdir,
             chmod: mocks.chmod, stat: mocks.stat, realpath: mocks.realpath, copyFile: mocks.copyFile },
  readFile: mocks.readFile, writeFile: mocks.writeFile, mkdir: mocks.mkdir, chmod: mocks.chmod,
}));
vi.mock("fs", async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, existsSync: mocks.existsSync, realpathSync: orig.realpathSync };
});
vi.mock("../shared/clients/credential-writer.mjs", () => ({
  writeCredential: mocks.writeCredential,
}));

const fs = { readFile: mocks.readFile, writeFile: mocks.writeFile, mkdir: mocks.mkdir,
             chmod: mocks.chmod, stat: mocks.stat, realpath: mocks.realpath, copyFile: mocks.copyFile };
const resetMocks = makeResetMocks(mocks);
const existsFor = makeExistsFor(mocks);
const readFileReturns = makeReadFileReturns(mocks);

const testEnv = await makeTestEnv();
const { Claude } = await import("../shared/clients/claude.mjs");
const { shimFilename, buildShimBody } = await import("../shared/clients/shim.mjs");

const HOME = os.homedir();
const IS_WIN = process.platform === "win32";
const CLAUDE_SHIM = path.join(HOME, ".midbrain", "bin", shimFilename("claude"));
const MCP_KEY = "midbrain-memory";
const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
const PK_ENV = "MIDBRAIN_ENABLE_PK_INJECTION";

const PATHS = {
  claudeKey:      path.join(HOME, ".config", "claude", ".midbrain-key"),
  claudeJson:     path.join(HOME, ".claude.json"),
  claudeSettings: path.join(HOME, ".claude", "settings.json"),
};

afterAll(async () => {
  await testEnv.restore();
});

function fileError(code, filePath) {
  const err = new Error(`${code}: test failure, open '${filePath}'`);
  err.code = code;
  return err;
}

// ===================================================================
// isInstalled
// ===================================================================

describe("Claude.isInstalled", () => {
  const cc = new Claude();
  beforeEach(resetMocks);

  it("detects via .claude.json", () => {
    existsFor(PATHS.claudeJson);
    expect(cc.isInstalled()).toBe(true);
  });

  it("detects via settings.json", () => {
    existsFor(PATHS.claudeSettings);
    expect(cc.isInstalled()).toBe(true);
  });

  it("detects when both exist", () => {
    existsFor(PATHS.claudeJson, PATHS.claudeSettings);
    expect(cc.isInstalled()).toBe(true);
  });

  it("returns false when neither exists", () => {
    expect(cc.isInstalled()).toBe(false);
  });
});

it("honors a local managed hook lock and ignores that key in user settings", async () => {
  resetMocks();
  const cc = new Claude();
  const managedDir = IS_WIN ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode')
    : process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
  const managedFile = path.join(managedDir, "managed-settings.json");
  const hooks = {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: expectedHookCommand(CLAUDE_SHIM, "user") }] }],
    Stop: [{ hooks: [{ type: "command", command: expectedHookCommand(CLAUDE_SHIM, "assistant") }] }],
  };
  const userSettings = JSON.stringify({ allowManagedHooksOnly: true, hooks });
  const shim = buildShimBody("claude");
  mocks.stat.mockResolvedValue({ mode: 0o755 });
  readFileReturns({ [PATHS.claudeSettings]: userSettings, [CLAUDE_SHIM]: shim });
  await expect(cc.captureIssue()).resolves.toBeNull();

  readFileReturns({ [PATHS.claudeSettings]: userSettings, [CLAUDE_SHIM]: shim,
    [managedFile]: JSON.stringify({ allowManagedHooksOnly: true }) });
  await expect(cc.captureIssue()).resolves.toMatch(/settings block/);
});

// ===================================================================
// resolveClientKey
// ===================================================================

describe("Claude.resolveClientKey", () => {
  const cc = new Claude();
  beforeEach(resetMocks);

  it("returns the client key when present", async () => {
    readFileReturns({ [PATHS.claudeKey]: "claude-key\n" });

    await expect(cc.resolveClientKey()).resolves.toEqual({
      key: "claude-key",
      source: PATHS.claudeKey,
    });
  });

  it("returns null when the client key file is missing", async () => {
    await expect(cc.resolveClientKey()).resolves.toBeNull();
  });

  it("throws when the client key file is empty", async () => {
    readFileReturns({ [PATHS.claudeKey]: " \n" });

    await expect(cc.resolveClientKey()).rejects.toThrow(/Key file is empty/);
    await expect(cc.resolveClientKey()).rejects.toThrow(PATHS.claudeKey);
  });

  it("throws when the client key file is unreadable", async () => {
    mocks.readFile.mockRejectedValue(fileError("EACCES", PATHS.claudeKey));

    await expect(cc.resolveClientKey()).rejects.toThrow(/Permission denied reading key file/);
    await expect(cc.resolveClientKey()).rejects.toThrow(PATHS.claudeKey);
  });

  it("throws unexpected client key read errors", async () => {
    mocks.readFile.mockRejectedValue(fileError("EIO", PATHS.claudeKey));

    await expect(cc.resolveClientKey()).rejects.toThrow(/EIO/);
  });
});

describe("Claude.writeKey", () => {
  const cc = new Claude();
  beforeEach(resetMocks);

  it("delegates the client credential and preserves the summary", async () => {
    const line = await cc.writeKey("claude-dummy");

    expect(mocks.writeCredential).toHaveBeenCalledWith({
      clientId: "claude",
      scope: "client",
      targetPath: PATHS.claudeKey,
      key: "claude-dummy",
      replaceApproved: false,
    });
    expect(line).toBe("Key: ~/.config/claude/.midbrain-key (chmod 600)");
  });
});

// ===================================================================
// installGlobal
// ===================================================================

describe("Claude.installGlobal", () => {
  const cc = new Claude();
  beforeEach(resetMocks);

  it("adds MCP server to .claude.json", async () => {
    readFileReturns({ [PATHS.claudeJson]: '{"mcpServers": {}}' });
    existsFor(PATHS.claudeJson);
    await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    expect(writeCall).toBeDefined();
    const written = JSON.parse(writeCall[1]);
    expect(written.mcpServers[MCP_KEY]).toBeDefined();
    expect(written.mcpServers[MCP_KEY].type).toBe("stdio");
    expect(written.mcpServers[MCP_KEY].env.MIDBRAIN_CLIENT).toBe("claude");
  });

  it("preserves existing mcpServers entries", async () => {
    readFileReturns({
      [PATHS.claudeJson]: JSON.stringify({
        mcpServers: { "other-mcp": { command: "other" } },
      }),
    });
    existsFor(PATHS.claudeJson);
    await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const written = JSON.parse(writeCall[1]);
    expect(written.mcpServers["other-mcp"]).toEqual({ command: "other" });
    expect(written.mcpServers[MCP_KEY]).toBeDefined();
  });

  it("updates existing midbrain-memory entry", async () => {
    readFileReturns({
      [PATHS.claudeJson]: JSON.stringify({
        mcpServers: { [MCP_KEY]: { command: "old-node", args: ["old.js"] } },
      }),
    });
    existsFor(PATHS.claudeJson);
    const lines = await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const written = JSON.parse(writeCall[1]);
    expect(written.mcpServers[MCP_KEY].command).not.toBe("old-node");
    expect(lines.some((s) => s.includes("updated"))).toBe(true);
  });

  it("creates .claude.json from scratch when file missing", async () => {
    const lines = await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const written = JSON.parse(writeCall[1]);
    expect(written.mcpServers[MCP_KEY]).toBeDefined();
    expect(lines.some((s) => s.includes("added"))).toBe(true);
  });

  it("command defaults to npx -y midbrain-memory-mcp@latest", async () => {
    readFileReturns({ [PATHS.claudeJson]: "{}" });
    existsFor(PATHS.claudeJson);
    await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const written = JSON.parse(writeCall[1]);
    const srv = written.mcpServers[MCP_KEY];
    expect(srv.command).toBe("npx");
    expect(srv.args).toEqual(["-y", "midbrain-memory-mcp@latest"]);
  });

  it("--dev writes absolute node + index.js paths", async () => {
    readFileReturns({ [PATHS.claudeJson]: "{}" });
    existsFor(PATHS.claudeJson);
    await cc.installGlobal({ isDev: true });

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const written = JSON.parse(writeCall[1]);
    const srv = written.mcpServers[MCP_KEY];
    expect(path.isAbsolute(srv.command)).toBe(true);
    expect(srv.args[0]).toContain("index.js");
  });

  it("preserves custom env vars on existing midbrain entry", async () => {
    readFileReturns({
      [PATHS.claudeJson]: JSON.stringify({
        mcpServers: {
          [MCP_KEY]: {
            type: "stdio", command: "/old/node", args: ["/old/index.js"],
            env: { MIDBRAIN_CONFIG_DIR: "/old/cfg", CUSTOM_CC: "keep-me" },
          },
        },
      }),
    });
    existsFor(PATHS.claudeJson);
    await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const written = JSON.parse(writeCall[1]);
    const env = written.mcpServers[MCP_KEY].env;
    expect(env.CUSTOM_CC).toBe("keep-me");
    expect(env.MIDBRAIN_CLIENT).toBe("claude");
    expect(env.MIDBRAIN_CONFIG_DIR).toBeUndefined();
  });

  it("adds hooks and permissions to settings.json", async () => {
    const lines = await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeSettings);
    expect(writeCall).toBeDefined();
    const written = JSON.parse(writeCall[1]);
    expect(written.hooks.SessionStart[0].hooks[0]).toEqual({
      type: "command",
      command: expectedHookCommand(CLAUDE_SHIM, "session"),
      timeout: 30,
      statusMessage: "MidBrain loads your persona and profile",
    });
    expect(written.hooks.UserPromptSubmit[0].hooks[0].statusMessage).toBe("MidBrain saves your prompts");
    expect(written.hooks.Stop[0].hooks[0].statusMessage).toBe("MidBrain saves Claude’s replies");
    expect(lines).toContain("    UserPromptSubmit — MidBrain saves your prompts.");
    expect(written.permissions.allow).toContain("mcp__midbrain-memory__memory_search");
  });

  it("adds the MidBrain permission keys including the local capture check", async () => {
    await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeSettings);
    const written = JSON.parse(writeCall[1]);
    expect(written.permissions.allow).toHaveLength(7);
    expect(written.permissions.allow).toContain("mcp__midbrain-memory__capture_status");
    expect(written.permissions.allow).toContain("mcp__midbrain-memory__grep");
    expect(written.permissions.allow).toContain("mcp__midbrain-memory__list_files");
    expect(written.permissions.allow).toContain("mcp__midbrain-memory__read_file");
    expect(written.permissions.allow).toContain("mcp__midbrain-memory__memory_setup_project");
    expect(written.permissions.allow).toContain("mcp__midbrain-memory__get_episodic_memories_by_date");
  });

  it("does not duplicate existing permissions", async () => {
    readFileReturns({
      [PATHS.claudeSettings]: JSON.stringify({
        permissions: { allow: ["mcp__midbrain-memory__memory_search", "mcp__midbrain-memory__grep"] },
      }),
    });
    await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeSettings);
    const written = JSON.parse(writeCall[1]);
    const midbrainPerms = written.permissions.allow.filter((p) => p.startsWith("mcp__midbrain-memory__"));
    expect(midbrainPerms).toHaveLength(7);
  });

  it("hooks call the stable claude-hook shim, never checkout script paths", async () => {
    await cc.installGlobal();

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeSettings);
    const written = JSON.parse(writeCall[1]);
    const shim = CLAUDE_SHIM;
    const userHook = written.hooks.UserPromptSubmit[0].hooks[0];
    const stopHook = written.hooks.Stop[0].hooks[0];
    expect(userHook.command).toBe(expectedHookCommand(shim, "user"));
    expect(stopHook.command).toBe(expectedHookCommand(shim, "assistant"));
    expect(userHook.command).not.toContain(REPO_ROOT);
    expect(stopHook.command).not.toContain(REPO_ROOT);
    expect(userHook.type).toBe("command");
    expect(userHook.timeout).toBe(30);
    expect(stopHook.timeout).toBe(30);
    expect(userHook.async).not.toBe(true);
    expect(stopHook.async).toBe(true);
  });

  it("installGlobal writes the canonical claude-hook shim 0755", async () => {
    await cc.installGlobal();

    const shim = CLAUDE_SHIM;
    const shimWrite = fs.writeFile.mock.calls.find(([p]) => p === shim);
    expect(shimWrite).toBeDefined();
    // Byte-parity with the source builder: the win32 .cmd body calls npx.cmd,
    // the POSIX body calls npx directly.
    expect(shimWrite[1]).toBe(buildShimBody("claude"));
    expect(shimWrite[1]).toContain("hook claude");
    // Exec bit only applies on POSIX; win32 .cmd shims are not chmod'd.
    if (!IS_WIN) expect(fs.chmod).toHaveBeenCalledWith(shim, 0o755);
  });
});

// ===================================================================
// capture-user hook stdout contract
// ===================================================================

describe("Claude capture-user hook wrapper", () => {
  function tempHomeWithKey() {
    const home = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-hook-home-"));
    const keyDir = path.join(home, ".config", "midbrain");
    fsSync.mkdirSync(keyDir, { recursive: true });
    fsSync.writeFileSync(path.join(keyDir, ".midbrain-key"), "test-key\n", { mode: 0o600 });
    return home;
  }

  function preload(mode) {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-hook-preload-"));
    const file = path.join(dir, "fetch-preload.mjs");
    fsSync.writeFileSync(file, `
      import fs from "node:fs";

      globalThis.fetch = async (url, opts = {}) => {
        const text = String(url);
        if (process.env.MB_TEST_FETCH_LOG) fs.appendFileSync(process.env.MB_TEST_FETCH_LOG, JSON.stringify({ url: text, body: opts.body ?? null }) + "\\n");
        if (${JSON.stringify(mode)} === "throw") throw new Error("network down");
        if (${JSON.stringify(mode)} === "delayed-store" && text.includes("/memories/episodic")) {
          return new Promise((resolve) => {
            setTimeout(() => {
              fs.writeFileSync(process.env.MB_TEST_STORE_MARKER, "stored");
              resolve({ ok: true, status: 201 });
            }, 50);
          });
        }
        if (text.includes("/memories/episodic")) return { ok: true, status: 201 };
        if (text.includes("/api/v1/persona")) {
          const description = ${JSON.stringify(mode)} === "identity" ? "Be concise." : null;
          return { ok: true, status: 200, json: async () => ({ description }) };
        }
        if (text.includes("/api/v1/profile")) {
          const description = ${JSON.stringify(mode)} === "identity" ? "Works at CX2." : null;
          return { ok: true, status: 200, json: async () => ({ description }) };
        }
        if (text.includes("/memories/search/procedural")) {
          const body = ${JSON.stringify(mode)} === "match"
            ? [{ id: 42, title: "Workflow", content: "Use the checklist" }]
            : [];
          return { ok: true, status: 200, json: async () => body };
        }
        return { ok: false, status: 404, text: async () => "not found" };
      };
    `);
    return { dir, file };
  }

  function runHook(input, { mode = "empty", home = tempHomeWithKey(), extraEnv = {}, script = "capture-user.mjs" } = {}) {
    const loaded = preload(mode);
    const result = spawnSync(process.execPath, [
      // --import requires a file:// URL on Windows (absolute C:\ paths are
      // rejected by the ESM loader); pathToFileURL is a no-op-safe on POSIX.
      "--import", pathToFileURL(loaded.file).href,
      path.join(REPO_ROOT, "plugins", "claude-code", script),
    ], {
      input: JSON.stringify(input),
      encoding: "utf8",
      env: sandboxHomeEnv(home, extraEnv),
    });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
    return result;
  }

  /** Every MidBrain request the hook made: its URL and, for a POST, its JSON body. */
  function requests(input, opts = {}) {
    const home = tempHomeWithKey();
    const fetchLog = path.join(home, "fetch.log");
    const result = runHook(input, { ...opts, home, extraEnv: { ...opts.extraEnv, MB_TEST_FETCH_LOG: fetchLog } });
    const lines = fsSync.existsSync(fetchLog) ? fsSync.readFileSync(fetchLog, "utf8").trim().split("\n") : [];
    fsSync.rmSync(home, { recursive: true, force: true });
    expect(result.status).toBe(0);
    return lines.map((line) => JSON.parse(line)).map(({ url, body }) => ({ url, body: body && JSON.parse(body) }));
  }

  const saves = (reqs) => reqs.filter(({ url }) => url.includes("/memories/episodic")).map(({ body }) => body);

  // Prompt shapes Claude Code passed to UserPromptSubmit (2.1.332, #125), and the
  // sentence the transcript adds before peer and coordinator messages (2.1.329-2.1.332).
  it.each([
    ["a background task's result", "<task-notification>\n<task-id>bcbqw72ba</task-id>\n<tool-use-id>toolu_01</tool-use-id>\n<status>completed</status>\n</task-notification>", "task-notification"],
    ["a background subagent's report", "<agent-message from=\"a1d6ef6beb8fd8296\">\n[Subagent hand-back] SUBDONE\n</agent-message>", "agent-message"],
    ["a message from another session", "<cross-session-message from=\"uds:/tmp/cc-socks/715.sock\">\nReply with just PEERPING.\n</cross-session-message>", "cross-session-message"],
    ["a background task's result after leading whitespace", "\n<task-notification>\n<task-id>b1</task-id>\n</task-notification>", "task-notification"],
    ["a subagent's report after Claude Code's sentence", "Another Claude session sent a message:\n<agent-message from=\"a1\">\nDONE\n</agent-message>", "agent-message"],
    ["a coordinator's message to a subagent", "The coordinator sent a message while you were working:\nAlso check the README.", "coordinator-message"],
  ])("saves %s with role tool, not as the user's, and searches no procedural context", (_label, prompt, source) => {
    const reqs = requests({ prompt, cwd: "/repo", session_id: "s1" }, {
      mode: "match", extraEnv: { MIDBRAIN_ENABLE_PK_INJECTION: "1" },
    });
    expect(saves(reqs)).toEqual([{
      text: prompt,
      role: "tool",
      memory_metadata: expect.objectContaining({ session_id: "s1", prompt_source: source }),
    }]);
    expect(reqs.filter(({ url }) => url.includes("/search/procedural"))).toEqual([]);
  });

  it.each([
    ["a typed prompt", "Reply with just ONE"],
    ["a typed prompt that quotes a tag later on", "What does <task-notification> mean in my log?"],
    ["a typed prompt that starts with a lookalike tag", "<task-notifications> is my element name"],
    ["a typed prompt that mentions the coordinator", "The coordinator said we ship today"],
  ])("still saves %s as the user's", (_label, prompt) => {
    const [save] = saves(requests({ prompt, cwd: "/repo", session_id: "s1" }));
    expect(save.role).toBe("user");
    expect(save.memory_metadata).not.toHaveProperty("prompt_source");
  });

  it("emits no stdout and skips procedural injection by default", () => {
    const result = runHook({ prompt: "workflow please", cwd: "/repo" }, { mode: "match" });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("waits for default-off episodic capture before exiting", () => {
    const marker = path.join(os.tmpdir(), `claude-store-${Date.now()}-${Math.random()}`);
    const result = runHook(
      { prompt: "capture me before exit", cwd: "/repo" },
      { mode: "delayed-store", extraEnv: { MB_TEST_STORE_MARKER: marker } },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(fsSync.readFileSync(marker, "utf8")).toBe("stored");
    fsSync.rmSync(marker, { force: true });
  });

  it("writes the scope fallback to the hook log when the cwd has no project key (#92)", () => {
    const home = tempHomeWithKey();
    const result = runHook(
      { prompt: "outside any project", cwd: path.join(home, "scratch") },
      { home, extraEnv: { MIDBRAIN_LOG_DIR: path.join(home, "logs") } },
    );
    expect(result.status).toBe(0);
    const log = fsSync.readFileSync(path.join(home, "logs", "midbrain-claude.log"), "utf8");
    expect(log).toMatch(/SCOPE: no project key covers the project directory; captures from it use the (client|global) key \(project directory: /);
    fsSync.rmSync(home, { recursive: true, force: true });
  });

  it("never repeats persona and profile on a prompt (#61: once per session)", () => {
    const result = runHook({ prompt: "hello", cwd: "/repo" }, { mode: "identity" });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("SessionStart adds persona and profile once as additionalContext", () => {
    const result = runHook(
      { hook_event_name: "SessionStart", source: "startup", session_id: "s1", cwd: "/repo" },
      { mode: "identity", script: "session-context.mjs" },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(payload.hookSpecificOutput.additionalContext).toContain("## Agent persona\nBe concise.");
    expect(payload.hookSpecificOutput.additionalContext).toContain("## User profile\nWorks at CX2.");
  });

  it("SessionStart adds nothing when persona and profile are blank or unreadable", () => {
    for (const mode of ["empty", "throw"]) {
      const result = runHook(
        { hook_event_name: "SessionStart", source: "startup", cwd: "/repo" },
        { mode, script: "session-context.mjs" },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
    }
  });

  it("SessionStart skips Cursor-hosted runs (Cursor gets identity from the MCP server)", () => {
    const result = runHook(
      { hook_event_name: "sessionStart", cursor_version: "2.0.0", cwd: "/repo" },
      { mode: "identity", script: "session-context.mjs" },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("emits hookSpecificOutput.additionalContext when PK matches and injection is opted in", () => {
    const result = runHook(
      { prompt: "workflow please", cwd: "/repo" },
      { mode: "match", extraEnv: { [PK_ENV]: "1" } },
    );

    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(payload.hookSpecificOutput.additionalContext).toContain("<!-- mb:ctx-start -->");
    expect(payload.hookSpecificOutput.additionalContext).toContain("Workflow");
  });

  it("emits no stdout when no PK matches", () => {
    const result = runHook({ prompt: "unrelated", cwd: "/repo" }, { mode: "empty" });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("fails open with no stdout when the API fails", () => {
    const result = runHook({ prompt: "workflow please", cwd: "/repo" }, { mode: "throw" });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("fails open with no stdout when no key is configured", () => {
    const home = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-hook-no-key-"));
    const result = runHook({ prompt: "workflow please", cwd: "/repo" }, { mode: "match", home });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    fsSync.rmSync(home, { recursive: true, force: true });
  });
});

// ===================================================================
// capture-assistant hook storage contract
// ===================================================================

describe("Claude capture-assistant hook wrapper", () => {
  function tempHomeWithKey() {
    const home = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-home-"));
    const keyDir = path.join(home, ".config", "midbrain");
    fsSync.mkdirSync(keyDir, { recursive: true });
    fsSync.writeFileSync(path.join(keyDir, ".midbrain-key"), "test-key\n", { mode: 0o600 });
    return home;
  }

  function preload(logPath, { firstStatus = 201 } = {}) {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-preload-"));
    const file = path.join(dir, "fetch-preload.mjs");
    fsSync.writeFileSync(file, `
      import fs from "node:fs";
      let calls = 0;
      globalThis.fetch = async (_url, opts = {}) => {
        if (opts.body) fs.appendFileSync(${JSON.stringify(logPath)}, opts.body + "\\n");
        calls += 1;
        const status = calls === 1 ? ${JSON.stringify(firstStatus)} : 201;
        return { ok: status >= 200 && status < 300, status, text: async () => "" };
      };
    `);
    return { dir, file };
  }

  function coldTranscript(home) {
    const transcriptDir = path.join(home, ".claude", "projects", "-workspace-agent");
    fsSync.mkdirSync(transcriptDir, { recursive: true });
    const transcript = path.join(transcriptDir, "11111111-1111-4111-8111-111111111111.jsonl");
    const rows = [
      {
        type: "user",
        uuid: "22222222-2222-4222-8222-222222222222",
        sessionId: "cold-session",
        cwd: "/workspace/agent",
        message: { role: "user", content: "first cold opener" },
      },
      {
        type: "attachment",
        uuid: "33333333-3333-4333-8333-333333333333",
        parentUuid: "22222222-2222-4222-8222-222222222222",
        sessionId: "cold-session",
        cwd: "/workspace/agent",
        attachment: {
          type: "hook_non_blocking_error",
          hookName: "UserPromptSubmit",
          hookEvent: "UserPromptSubmit",
          exitCode: 127,
          command: `${path.join(home, ".midbrain", "bin", shimFilename("claude"))} user`,
        },
      },
      {
        type: "assistant",
        uuid: "44444444-4444-4444-8444-444444444444",
        parentUuid: "33333333-3333-4333-8333-333333333333",
        sessionId: "cold-session",
        cwd: "/workspace/agent",
        message: { role: "assistant", content: [{ type: "text", text: "first cold reply" }] },
      },
    ];
    fsSync.writeFileSync(transcript, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    return transcript;
  }

  function runAssistant(home, loaded, transcript, extraEnv = {}) {
    const env = sandboxHomeEnv(home, extraEnv);
    return spawnSync(process.execPath, [
      "--import", pathToFileURL(loaded.file).href,
      path.join(REPO_ROOT, "plugins", "claude-code", "capture-assistant.mjs"),
    ], {
      input: JSON.stringify({
        last_assistant_message: "first cold reply",
        transcript_path: transcript,
        cwd: "/workspace/agent",
        session_id: "cold-session",
        hook_event_name: "Stop",
      }),
      encoding: "utf8",
      env,
    });
  }

  it("scrubs echoed injected PK blocks before storing assistant memory", () => {
    const home = tempHomeWithKey();
    const logPath = path.join(fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-log-")), "fetch.jsonl");
    const loaded = preload(logPath);
    const block = formatPkContext([{ id: 33, title: "Claude Echo", content: "do not store" }]);

    const result = spawnSync(process.execPath, [
      "--import", pathToFileURL(loaded.file).href,
      path.join(REPO_ROOT, "plugins", "claude-code", "capture-assistant.mjs"),
    ], {
      input: JSON.stringify({ last_assistant_message: `${block}\n\nVisible response`, cwd: "/repo" }),
      encoding: "utf8",
      env: sandboxHomeEnv(home),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    const [body] = fsSync.readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(body.text).toBe("Visible response");
    expect(body.text).not.toContain("Claude Echo");
    expect(body.text).not.toContain("<!-- mb:pk 33 -->");
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(path.dirname(logPath), { recursive: true, force: true });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
  });

  it("recovers an untouched v0.4.8 cold opener before the assistant", () => {
    const home = tempHomeWithKey();
    const claudeDir = path.join(home, ".claude");
    fsSync.mkdirSync(claudeDir, { recursive: true });
    fsSync.writeFileSync(
      path.join(claudeDir, ".midbrain-capture-client"),
      "nanoclaw\n",
      { mode: 0o600 },
    );
    const logDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-log-"));
    const logPath = path.join(logDir, "fetch.jsonl");
    const loaded = preload(logPath);
    const transcript = coldTranscript(home);
    const result = runAssistant(home, loaded, transcript);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    const bodies = fsSync.readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(bodies.map(({ text, role, memory_metadata }) => ({ text, role, memory_metadata }))).toEqual([
      {
        text: "first cold opener",
        role: "user",
        memory_metadata: {
          client: "nanoclaw",
          cwd: "/workspace/agent",
          session_id: "cold-session",
        },
      },
      {
        text: "first cold reply",
        role: "assistant",
        memory_metadata: {
          client: "nanoclaw",
          cwd: "/workspace/agent",
          session_id: "cold-session",
        },
      },
    ]);
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(logDir, { recursive: true, force: true });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
  });

  it("never retries the recovered opener on a repeated Stop", () => {
    const home = tempHomeWithKey();
    fsSync.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-capture-client"), "nanoclaw\n", { mode: 0o600 });
    const logDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-log-"));
    const logPath = path.join(logDir, "fetch.jsonl");
    const loaded = preload(logPath);
    const transcript = coldTranscript(home);

    expect(runAssistant(home, loaded, transcript).status).toBe(0);
    expect(runAssistant(home, loaded, transcript).status).toBe(0);
    const bodies = fsSync.readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    expect(bodies.map(({ role }) => role)).toEqual(["user", "assistant", "assistant"]);
    expect(bodies.filter(({ role }) => role === "user")).toHaveLength(1);
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(logDir, { recursive: true, force: true });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
  });

  it("preserves assistant capture when the recovered-user POST is rejected", () => {
    const home = tempHomeWithKey();
    fsSync.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-capture-client"), "nanoclaw\n", { mode: 0o600 });
    const logDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-log-"));
    const logPath = path.join(logDir, "fetch.jsonl");
    const loaded = preload(logPath, { firstStatus: 500 });

    const result = runAssistant(home, loaded, coldTranscript(home));
    expect(result.status).toBe(0);
    const bodies = fsSync.readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    expect(bodies.map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(fsSync.existsSync(path.join(home, ".cache", "midbrain"))).toBe(false);
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(logDir, { recursive: true, force: true });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
  });

  it("spools only the assistant when no key resolves after the terminal claim", () => {
    const home = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-no-key-"));
    fsSync.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-capture-client"), "nanoclaw\n", { mode: 0o600 });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-spool-binding"), `${"a".repeat(64)}\n`, { mode: 0o600 });
    const logDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-log-"));
    const loaded = preload(path.join(logDir, "fetch.jsonl"));

    const result = runAssistant(home, loaded, coldTranscript(home), {
      MIDBRAIN_KEY_WAIT_MS: "0",
      MIDBRAIN_API_KEY: undefined,
      MIDBRAIN_API_URL: undefined,
      MIDBRAIN_PROJECT_DIR: undefined,
      MIDBRAIN_STATE_DIR: undefined,
      CLAUDE_CONFIG_DIR: undefined,
    });
    expect(result.status).toBe(0);
    const spool = fsSync.readFileSync(path.join(home, ".claude", ".midbrain-spool.ndjson"), "utf8")
      .trim().split("\n").map(JSON.parse);
    expect(spool.map(({ text, role }) => ({ text, role }))).toEqual([
      { text: "first cold reply", role: "assistant" },
    ]);
    expect(fsSync.statSync(path.join(home, ".claude", ".midbrain-legacy-opener", "recovered")).size).toBe(0);
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(logDir, { recursive: true, force: true });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
  });

  it("does not recover from an untrusted transcript but still captures the assistant", () => {
    const home = tempHomeWithKey();
    fsSync.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-capture-client"), "nanoclaw\n", { mode: 0o600 });
    const logDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-log-"));
    const logPath = path.join(logDir, "fetch.jsonl");
    const loaded = preload(logPath);
    const outside = path.join(home, "outside.jsonl");
    fsSync.writeFileSync(outside, "{}\n");

    expect(runAssistant(home, loaded, outside).status).toBe(0);
    const bodies = fsSync.readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    expect(bodies.map(({ role }) => role)).toEqual(["assistant"]);
    expect(fsSync.existsSync(path.join(home, ".claude", ".midbrain-legacy-opener"))).toBe(false);
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(logDir, { recursive: true, force: true });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
  });

  it("captures the NanoClaw message delivered before a later internal-only Stop response", () => {
    const home = tempHomeWithKey();
    fsSync.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-capture-client"), "nanoclaw\n", { mode: 0o600 });
    const logPath = path.join(fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-assist-log-")), "fetch.jsonl");
    const loaded = preload(logPath);
    const transcriptDir = path.join(home, ".claude", "projects", "-repo");
    fsSync.mkdirSync(transcriptDir, { recursive: true });
    const transcript = path.join(transcriptDir, "session.jsonl");
    const rows = [
      { type: "user", message: { role: "user", content: "older prompt" } },
      { type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", name: "mcp__nanoclaw__send_message", input: { to: "Carlos", text: "older reply" } },
      ] } },
      { type: "user", message: { role: "user", content: "current prompt" } },
      { type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", name: "ToolSearch", input: { query: "send_message" } },
      ] } },
      { type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "tool-search", content: "loaded" },
      ] } },
      { type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", name: "mcp__nanoclaw__send_message", input: {
          to: "Carlos", text: "delivered current reply",
        } },
      ] } },
      { type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "send-message", content: "sent" },
      ] } },
      { type: "assistant", message: { role: "assistant", content: [
        { type: "text", text: "<internal>connection status changed after delivery</internal>" },
      ] } },
    ];
    fsSync.writeFileSync(transcript, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

    const result = spawnSync(process.execPath, [
      "--import", pathToFileURL(loaded.file).href,
      path.join(REPO_ROOT, "plugins", "claude-code", "capture-assistant.mjs"),
    ], {
      input: JSON.stringify({
        last_assistant_message: "<internal>connection status changed after delivery</internal>",
        transcript_path: transcript,
        cwd: "/repo",
        session_id: "fallback-session",
      }),
      encoding: "utf8",
      env: sandboxHomeEnv(home),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    const [body] = fsSync.readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(body.text).toBe("delivered current reply");
    expect(body.text).not.toContain("older reply");
    expect(body.text).not.toContain("connection status");
    expect(body.memory_metadata).toEqual({
      client: "nanoclaw",
      cwd: "/repo",
      session_id: "fallback-session",
    });
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(path.dirname(logPath), { recursive: true, force: true });
    fsSync.rmSync(loaded.dir, { recursive: true, force: true });
  });
});

describe("Claude NanoClaw spool binding boundary", () => {
  it.each([
    ["capture-user.mjs", { prompt: "project-bound opener" }],
    ["capture-assistant.mjs", { last_assistant_message: "project-bound reply" }],
  ])("%s does not spool a hard project-key failure under the global sidecar", (script, payload) => {
    const home = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-binding-home-"));
    const project = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-binding-project-"));
    fsSync.mkdirSync(path.join(home, ".config", "midbrain"), { recursive: true });
    fsSync.writeFileSync(path.join(home, ".config", "midbrain", ".midbrain-key"), "global-key\n", { mode: 0o600 });
    fsSync.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-capture-client"), "nanoclaw\n", { mode: 0o600 });
    fsSync.writeFileSync(path.join(home, ".claude", ".midbrain-spool-binding"), `${"a".repeat(64)}\n`, { mode: 0o600 });
    fsSync.mkdirSync(path.join(project, ".midbrain"), { recursive: true });
    fsSync.writeFileSync(path.join(project, ".midbrain", ".midbrain-key"), "", { mode: 0o600 });

    const result = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "plugins", "claude-code", script),
    ], {
      input: JSON.stringify({ ...payload, cwd: project }),
      encoding: "utf8",
      env: sandboxHomeEnv(home, { MIDBRAIN_KEY_WAIT_MS: "0" }),
    });

    expect(result.status).toBe(0);
    expect(fsSync.existsSync(path.join(home, ".claude", ".midbrain-spool.ndjson"))).toBe(false);
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(project, { recursive: true, force: true });
  });
});

// ===================================================================
// capture-client label resolution (issue #48)
// ===================================================================

describe("Claude capture hooks client label (issue #48)", () => {
  const CAPTURE_ENV = "MIDBRAIN_CAPTURE_CLIENT";
  const MARKER_REL = path.join(".claude", ".midbrain-capture-client");

  function tempHomeWithKey({ marker, markerAsDirectory = false } = {}) {
    const home = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-label-home-"));
    const keyDir = path.join(home, ".config", "midbrain");
    fsSync.mkdirSync(keyDir, { recursive: true });
    fsSync.writeFileSync(path.join(keyDir, ".midbrain-key"), "test-key\n", { mode: 0o600 });
    const markerPath = path.join(home, MARKER_REL);
    if (markerAsDirectory) {
      // readFile on a directory fails (EISDIR) — the "unreadable marker" case.
      fsSync.mkdirSync(markerPath, { recursive: true });
    } else if (marker !== undefined) {
      fsSync.mkdirSync(path.dirname(markerPath), { recursive: true });
      fsSync.writeFileSync(markerPath, marker);
    }
    return home;
  }

  /**
   * Spawns a real capture script with a body-logging fetch preload and returns
   * the episodic POST it made: { raw, body, headers }. Proves the label
   * actually flows into the stored memory_metadata AND the UA header, not
   * just out of a helper function.
   */
  function capturedEpisodic(script, homeOpts = {}, extraEnv = {}, testOpts = {}) {
    const home = tempHomeWithKey(homeOpts);
    const markerPath = path.join(home, MARKER_REL);
    const logPath = path.join(fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-label-log-")), "fetch.jsonl");
    const preloadDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "claude-label-preload-"));
    const preloadFile = path.join(preloadDir, "fetch-preload.mjs");
    fsSync.writeFileSync(preloadFile, `
      import fs from "node:fs";
      import fsp from "node:fs/promises";
      const originalReadFile = fsp.readFile.bind(fsp);
      let markerReads = 0;
      fsp.readFile = async (file, ...args) => {
        const result = await originalReadFile(file, ...args);
        if (${JSON.stringify(Boolean(testOpts.mutateMarkerAfterFirstRead))} &&
            String(file) === ${JSON.stringify(markerPath)} && ++markerReads === 1) {
          fs.writeFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(testOpts.mutateMarkerAfterFirstRead || "")});
        }
        return result;
      };
      globalThis.fetch = async (url, opts = {}) => {
        fs.appendFileSync(${JSON.stringify(logPath)},
          JSON.stringify({ url: String(url), body: opts.body ?? null, headers: opts.headers ?? null }) + "\\n");
        return { ok: true, status: 201 };
      };
    `);
    const input = script === "capture-user.mjs"
      ? { prompt: "label probe", cwd: "/repo", session_id: "sess_claude" }
      : { last_assistant_message: "label probe", cwd: "/repo", session_id: "sess_claude" };
    const result = spawnSync(process.execPath, [
      "--import", pathToFileURL(preloadFile).href,
      path.join(REPO_ROOT, "plugins", "claude-code", script),
    ], {
      input: JSON.stringify(input),
      encoding: "utf8",
      env: sandboxHomeEnv(home, extraEnv),
    });
    expect(result.status).toBe(0);
    const episodic = fsSync.readFileSync(logPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line))
      .find((entry) => entry.url.includes("/memories/episodic"));
    fsSync.rmSync(home, { recursive: true, force: true });
    fsSync.rmSync(path.dirname(logPath), { recursive: true, force: true });
    fsSync.rmSync(preloadDir, { recursive: true, force: true });
    expect(episodic).toBeDefined();
    return { raw: episodic.body, body: JSON.parse(episodic.body), headers: episodic.headers };
  }

  function capturedClient(script, homeOpts = {}, extraEnv = {}) {
    return capturedEpisodic(script, homeOpts, extraEnv).body.memory_metadata?.client;
  }

  function capturedUserAgent(script, homeOpts = {}, extraEnv = {}) {
    return capturedEpisodic(script, homeOpts, extraEnv).headers?.["X-Midbrain-User-Agent"];
  }

  it("marker present: episodic POST body carries client nanoclaw", () => {
    const { raw, body } = capturedEpisodic("capture-user.mjs", { marker: "nanoclaw\n" });
    expect(raw).toContain('"client":"nanoclaw"');
    expect(body.memory_metadata.client).toBe("nanoclaw");
  });

  it("marker labels assistant captures too", () => {
    expect(capturedClient("capture-assistant.mjs", { marker: "nanoclaw\n" })).toBe("nanoclaw");
  });

  it("direct user and assistant bodies carry complete Claude and NanoClaw metadata", () => {
    for (const [homeOpts, client] of [[{}, "claude"], [{ marker: "nanoclaw\n" }, "nanoclaw"]]) {
      for (const script of ["capture-user.mjs", "capture-assistant.mjs"]) {
        const { body } = capturedEpisodic(script, homeOpts);
        expect(body.memory_metadata).toEqual({
          client,
          cwd: "/repo",
          session_id: "sess_claude",
        });
      }
    }
  });

  it("defaults to claude when no marker exists", () => {
    expect(capturedClient("capture-user.mjs")).toBe("claude");
  });

  it("marker present: X-Midbrain-User-Agent carries the same nanoclaw label as memory_metadata.client", () => {
    const { body, headers } = capturedEpisodic("capture-user.mjs", { marker: "nanoclaw\n" });
    expect(headers["X-Midbrain-User-Agent"]).toBe(
      `midbrain-memory-mcp/${PKG_VERSION} ${body.memory_metadata.client}`,
    );
  });

  it("reuses the captured label when the marker changes before API creation", () => {
    const { body, headers } = capturedEpisodic(
      "capture-user.mjs",
      { marker: "nanoclaw\n" },
      {},
      { mutateMarkerAfterFirstRead: "claude\n" },
    );
    expect(body.memory_metadata.client).toBe("nanoclaw");
    expect(headers["X-Midbrain-User-Agent"]).toBe(`midbrain-memory-mcp/${PKG_VERSION} nanoclaw`);
  });

  it("defaults X-Midbrain-User-Agent to the claude token when no marker exists", () => {
    expect(capturedUserAgent("capture-user.mjs")).toBe(`midbrain-memory-mcp/${PKG_VERSION} claude`);
  });

  it("MIDBRAIN_CAPTURE_CLIENT env wins over the marker", () => {
    const client = capturedClient("capture-user.mjs", { marker: "nanoclaw\n" },
      { [CAPTURE_ENV]: "host-label" });
    expect(client).toBe("host-label");
  });

  it("invalid env value is ignored and the marker still applies", () => {
    const client = capturedClient("capture-user.mjs", { marker: "nanoclaw\n" },
      { [CAPTURE_ENV]: "Not Valid!" });
    expect(client).toBe("nanoclaw");
  });

  it("reads only the marker's first line, trimmed", () => {
    expect(capturedClient("capture-user.mjs", { marker: " nanoclaw \nsecond line\n" })).toBe("nanoclaw");
  });

  it("falls back to claude on invalid marker content", () => {
    const invalid = [
      "NanoClaw\n",            // uppercase
      "nano claw\n",           // spaces
      "../escape\n",           // path chars
      "",                      // empty
      `${"a".repeat(33)}\n`,   // longer than 32 chars
    ];
    for (const marker of invalid) {
      expect({ marker, client: capturedClient("capture-user.mjs", { marker }) })
        .toEqual({ marker, client: "claude" });
    }
  });

  it("falls back to claude when the marker is unreadable", () => {
    expect(capturedClient("capture-user.mjs", { markerAsDirectory: true })).toBe("claude");
  });
});

// ===================================================================
// installProject
// ===================================================================

describe("Claude.installProject", () => {
  const cc = new Claude();
  const PROJECT_DIR = "/home/testuser/myproject";
  beforeEach(resetMocks);

  it("writes .mcp.json with project-level MCP config", async () => {
    await cc.installProject(PROJECT_DIR);

    const configPath = path.join(PROJECT_DIR, ".mcp.json");
    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === configPath);
    expect(writeCall).toBeDefined();
    const written = JSON.parse(writeCall[1]);
    expect(written.mcpServers[MCP_KEY]).toBeDefined();
    expect(written.mcpServers[MCP_KEY].env.MIDBRAIN_PROJECT_DIR).toBe(PROJECT_DIR);
    expect(written.mcpServers[MCP_KEY].env.MIDBRAIN_CLIENT).toBe("claude");
  });

  it("patches ~/.claude.json project-local scope (trust gate bypass)", async () => {
    readFileReturns({ [PATHS.claudeJson]: JSON.stringify({ projects: {} }) });
    await cc.installProject(PROJECT_DIR);

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    expect(writeCall).toBeDefined();
    const written = JSON.parse(writeCall[1]);
    const entry = written.projects[PROJECT_DIR].mcpServers[MCP_KEY];
    expect(entry).toBeDefined();
    expect(entry.env.MIDBRAIN_PROJECT_DIR).toBe(PROJECT_DIR);
  });

  it("preserves custom env vars on existing project-local entry", async () => {
    readFileReturns({
      [PATHS.claudeJson]: JSON.stringify({
        projects: {
          [PROJECT_DIR]: {
            mcpServers: {
              [MCP_KEY]: {
                type: "stdio", command: "npx", args: ["-y", "midbrain-memory-mcp"],
                env: { MIDBRAIN_CONFIG_DIR: "/old", CUSTOM_VAR: "keep-me" },
              },
            },
          },
        },
      }),
    });
    await cc.installProject(PROJECT_DIR);

    const writeCall = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const written = JSON.parse(writeCall[1]);
    const entry = written.projects[PROJECT_DIR].mcpServers[MCP_KEY];
    expect(entry.env.CUSTOM_VAR).toBe("keep-me");
    expect(entry.env.MIDBRAIN_CLIENT).toBe("claude");
    expect(entry.env.MIDBRAIN_CONFIG_DIR).toBeUndefined();
  });

  it("is idempotent — second run skips write when already at @latest", async () => {
    readFileReturns({ [PATHS.claudeJson]: JSON.stringify({ projects: {} }) });
    await cc.installProject(PROJECT_DIR);

    const firstWrite = fs.writeFile.mock.calls.find(([p]) => p === PATHS.claudeJson);
    const firstResult = JSON.parse(firstWrite[1]);

    resetMocks();
    readFileReturns({ [PATHS.claudeJson]: JSON.stringify(firstResult) });
    await cc.installProject(PROJECT_DIR);

    expect(firstResult.projects[PROJECT_DIR].mcpServers[MCP_KEY]).toBeDefined();
  });

  it("does not overwrite corrupt ~/.claude.json project-local config", async () => {
    readFileReturns({
      [PATHS.claudeJson]: "{ not json",
    });
    existsFor(PATHS.claudeJson);

    await expect(cc.installProject(PROJECT_DIR)).rejects.toThrow(/could not patch/i);
    await expect(cc.installProject(PROJECT_DIR)).rejects.toThrow(PATHS.claudeJson);

    const claudeJsonWrites = fs.writeFile.mock.calls.filter(([p]) => p === PATHS.claudeJson);
    expect(claudeJsonWrites).toHaveLength(0);
  });
});

describe("Cursor-hosted Claude hook payloads (#100)", () => {
  // Cursor's Third-Party Imports payload (cursor-agent 2026.10.01, probed live).
  const cursor = { hook_event_name: "beforeSubmitPrompt", cursor_version: "2026.10.01-e373342", workspace_roots: ["/repo"] };

  it("detects Cursor payloads and never a Claude Code payload", () => {
    expect(isCursorPayload(cursor)).toBe(true);
    expect(isCursorPayload({ hook_event_name: "stop" })).toBe(true);
    expect(isCursorPayload({ hook_event_name: "UserPromptSubmit", prompt: "x", session_id: "s", cwd: "/repo" })).toBe(false);
    expect(isCursorPayload({ hook_event_name: "Stop", last_assistant_message: "x" })).toBe(false);
    expect(isCursorPayload(null)).toBe(false);
  });

  it("defers only when the MidBrain Cursor hooks are installed, and fails open", async () => {
    await expect(cursorCapturesTurn(cursor, { hasCursorHooks: async () => true })).resolves.toBe(true);
    await expect(cursorCapturesTurn(cursor, { hasCursorHooks: async () => false })).resolves.toBe(false);
    await expect(cursorCapturesTurn(cursor, { hasCursorHooks: async () => { throw new Error("boom"); } })).resolves.toBe(false);
    const hasCursorHooks = async () => { throw new Error("never asked for a Claude payload"); };
    await expect(cursorCapturesTurn({ hook_event_name: "UserPromptSubmit" }, { hasCursorHooks })).resolves.toBe(false);
  });
});
