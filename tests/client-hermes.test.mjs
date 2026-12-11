import { expectedHookCommand } from "./helpers/hook-command.mjs";
/**
 * Unit tests for shared/clients/hermes.mjs
 *
 * Production filesystem operations are mocked for call-shape assertions.
 * The real sandbox fixture contains fallback writes; the real `yaml` parser is
 * used (mirrors client-codex.test.mjs using real TOML).
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import path from "path";
import os from "os";

import { makeResetMocks, makeExistsFor, makeReadFileReturns, makeStatFor } from "./fs-mock.mjs";
import { makeTestEnv, assertSandboxed } from "./helpers/test-env.mjs";

const mocks = vi.hoisted(() => {
  const state = {
  readFile:   vi.fn(),
  writeFile:  vi.fn().mockResolvedValue(undefined),
  mkdir:      vi.fn().mockResolvedValue(undefined),
  chmod:      vi.fn().mockResolvedValue(undefined),
  stat:       vi.fn(),
  realpath:   vi.fn(),
  copyFile:   vi.fn().mockResolvedValue(undefined),
  existsSync: vi.fn(() => false),
  writeCredential: vi.fn(),
  };
  state.writeCredential.mockImplementation(async ({ targetPath, key }) => {
    const slash = Math.max(targetPath.lastIndexOf('/'), targetPath.lastIndexOf('\\'));
    await state.mkdir(targetPath.slice(0, slash), { recursive: true });
    await state.writeFile(targetPath, `${key}\n`, 'utf8');
    await state.chmod(targetPath, 0o600);
    return { action: 'written', backupPath: null };
  });
  return state;
});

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

const resetMocks = makeResetMocks(mocks);
const existsFor = makeExistsFor(mocks);
const readFileReturns = makeReadFileReturns(mocks);
const statFor = makeStatFor(mocks);

const { BaseClient } = await import("../shared/clients/base.mjs");
const { Hermes } = await import("../shared/clients/hermes.mjs");
const { buildShimBody } = await import("../shared/clients/shim.mjs");
const YAML = await import("yaml");

const IS_WIN = process.platform === "win32";
const HERMES_SHIM_FILE = IS_WIN ? "hermes-hook.cjs" : "hermes-hook";
const ORIGINAL_HERMES_HOME = process.env.HERMES_HOME;
const ORIGINAL_LOCALAPPDATA = process.env.LOCALAPPDATA;
let testEnv;
let HOME;
let PATHS;

// hermesHome() resolves to %LOCALAPPDATA%/hermes on win32 by default; pin
// HERMES_HOME to ~/.hermes so the adapter and PATHS agree on every platform.
// Tests that exercise the fallback logic set their own HERMES_HOME/LOCALAPPDATA.
let PINNED_HERMES_HOME;

// One sandbox per file keeps mutable env resolution under a throwaway root;
// mocked fs calls remain available for the adapter's call-shape assertions.
beforeAll(async () => {
  testEnv = await makeTestEnv();
  HOME = testEnv.home;
  PATHS = {
    hermesHome: path.join(HOME, ".hermes"),
    hermesConfig: path.join(HOME, ".hermes", "config.yaml"),
    hermesShim: path.join(HOME, ".midbrain", "bin", HERMES_SHIM_FILE),
    hermesKey: path.join(HOME, ".config", "hermes", ".midbrain-key"),
  };
  PINNED_HERMES_HOME = PATHS.hermesHome;
});

afterAll(async () => {
  await testEnv?.restore();
});

/** Return the parsed YAML object written to config.yaml (last write). */
function lastConfigWrite() {
  const calls = mocks.writeFile.mock.calls.filter((c) => c[0] === PATHS.hermesConfig);
  if (calls.length === 0) return null;
  return YAML.parse(calls[calls.length - 1][1]);
}

/** Return the raw YAML string written to config.yaml (last write). */
function lastConfigRaw() {
  const calls = mocks.writeFile.mock.calls.filter((c) => c[0] === PATHS.hermesConfig);
  return calls.length ? calls[calls.length - 1][1] : "";
}

const HERMES_HOOK_RE = IS_WIN ? /hermes-hook\.cjs" user$/ : /hermes-hook' user$/;
const TERMINAL_CWD = "${TERMINAL_CWD}";
const RESTART_WARNING =
  "If a Hermes gateway is already running, restart that gateway before memory capture takes effect.";

// Pin HERMES_HOME before every test so hermesHome() resolves to ~/.hermes on
// all platforms (win32 would otherwise use %LOCALAPPDATA%/hermes). Tests that
// deliberately probe the fallback set their own value and restore it below.
beforeEach(() => {
  process.env.HERMES_HOME = PINNED_HERMES_HOME;
});
afterEach(() => {
  if (ORIGINAL_HERMES_HOME === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = ORIGINAL_HERMES_HOME;
});

describe("Hermes adapter identity", () => {
  const hermes = new Hermes();

  afterEach(() => {
    vi.restoreAllMocks();
    if (ORIGINAL_HERMES_HOME === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = ORIGINAL_HERMES_HOME;
    if (ORIGINAL_LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = ORIGINAL_LOCALAPPDATA;
  });

  it("extends BaseClient", () => {
    expect(hermes).toBeInstanceOf(BaseClient);
  });

  it("has stable id and display name", () => {
    expect(hermes.id).toBe("hermes");
    expect(hermes.displayName).toBe("Hermes Agent");
  });

  it("trims and normalizes an explicit Hermes home", () => {
    process.env.HERMES_HOME = "  relative-hermes-home  ";
    expect(hermes.projectConfigFiles("/unused")).toEqual([
      path.resolve("relative-hermes-home", "config.yaml"),
    ]);
  });

  it("falls back from a whitespace-only Hermes home", () => {
    process.env.HERMES_HOME = "   ";
    // Fallback is platform-specific: %LOCALAPPDATA%/hermes on win32,
    // ~/.hermes elsewhere.
    const expected = IS_WIN
      ? path.resolve(process.env.LOCALAPPDATA ?? path.join(HOME, "AppData", "Local"), "hermes", "config.yaml")
      : PATHS.hermesConfig;
    expect(hermes.projectConfigFiles("/unused")).toEqual([expected]);
  });

  it("trims Windows LOCALAPPDATA and falls back when it is whitespace-only", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    process.env.HERMES_HOME = " ";
    process.env.LOCALAPPDATA = "  relative-local-app-data  ";
    expect(hermes.projectConfigFiles("/unused")).toEqual([
      path.resolve("relative-local-app-data", "hermes", "config.yaml"),
    ]);

    process.env.LOCALAPPDATA = "   ";
    expect(hermes.projectConfigFiles("/unused")).toEqual([
      path.resolve(HOME, "AppData", "Local", "hermes", "config.yaml"),
    ]);
  });
});

describe("Hermes.isInstalled", () => {
  const hermes = new Hermes();
  beforeEach(resetMocks);

  it("true when config.yaml exists", () => {
    existsFor(PATHS.hermesConfig);
    expect(hermes.isInstalled()).toBe(true);
  });

  it("true when ~/.hermes dir exists", () => {
    existsFor(PATHS.hermesHome);
    expect(hermes.isInstalled()).toBe(true);
  });

  it("false when nothing exists", () => {
    expect(hermes.isInstalled()).toBe(false);
  });
});

describe("Hermes.resolveClientKey", () => {
  const hermes = new Hermes();
  beforeEach(resetMocks);

  it("reads the per-client key file", async () => {
    readFileReturns({ [PATHS.hermesKey]: "sk-hermes-123\n" });
    const result = await hermes.resolveClientKey();
    expect(result).toEqual({ key: "sk-hermes-123", source: PATHS.hermesKey });
  });

  it("returns null when key file missing", async () => {
    expect(await hermes.resolveClientKey()).toBeNull();
  });

  it("falls through from a missing Hermes key to the shared global key", async () => {
    const globalKey = path.join(HOME, ".config", "midbrain", ".midbrain-key");
    readFileReturns({ [globalKey]: "shared-global-key\n" });
    await expect(hermes.resolveKey()).resolves.toEqual({
      key: "shared-global-key",
      source: globalKey,
    });
  });
});

describe("Hermes.writeKey", () => {
  const hermes = new Hermes();
  beforeEach(resetMocks);

  it("writes the key with chmod 600", async () => {
    await assertSandboxed(testEnv, PATHS.hermesKey);
    const msg = await hermes.writeKey("sk-abc");
    expect(mocks.writeFile).toHaveBeenCalledWith(PATHS.hermesKey, "sk-abc\n", "utf8");
    expect(mocks.chmod).toHaveBeenCalledWith(PATHS.hermesKey, 0o600);
    expect(msg).toContain(".config/hermes/.midbrain-key");
    expect(msg).not.toContain("sk-abc");
  });
});

describe("Hermes.installGlobal", () => {
  const hermes = new Hermes();
  beforeEach(resetMocks);

  afterEach(() => {
    if (ORIGINAL_HERMES_HOME === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = ORIGINAL_HERMES_HOME;
  });

  it("uses the normalized explicit config path for reads and writes", async () => {
    process.env.HERMES_HOME = "  relative-hermes-home  ";
    const config = path.resolve("relative-hermes-home", "config.yaml");
    readFileReturns({ [config]: "model:\n  default: x\n" });

    await hermes.installGlobal();

    expect(mocks.readFile).toHaveBeenCalledWith(config, "utf8");
    expect(mocks.writeFile.mock.calls.some(([filePath]) => filePath === config)).toBe(true);
  });

  it("adds mcp_servers.midbrain-memory with hermes client env", async () => {
    await hermes.installGlobal();
    const cfg = lastConfigWrite();
    expect(cfg.mcp_servers["midbrain-memory"]).toEqual({
      command: "npx",
      args: ["-y", "midbrain-memory-mcp@latest"],
      env: {
        MIDBRAIN_CLIENT: "hermes",
        MIDBRAIN_PROJECT_DIR: TERMINAL_CWD,
      },
    });
  });

  it("writes both capture hooks pointing at the stable shim", async () => {
    const lines = await hermes.installGlobal();
    const cfg = lastConfigWrite();
    expect(cfg.hooks.pre_llm_call).toEqual([
      { command: expect.stringContaining(`${HERMES_SHIM_FILE}${IS_WIN ? '"' : "'"} user`), timeout: 30 },
    ]);
    expect(cfg.hooks.post_llm_call).toEqual([
      { command: expect.stringContaining(`${HERMES_SHIM_FILE}${IS_WIN ? '"' : "'"} assistant`), timeout: 30 },
    ]);
    expect(cfg.hooks.pre_llm_call[0].command).not.toContain(`${HERMES_SHIM_FILE}${IS_WIN ? '"' : "'"} hermes`);
    expect(lastConfigRaw()).toContain("# MidBrain saves your prompt to memory");
    expect(lastConfigRaw()).toContain("# MidBrain saves the model reply to memory");
    expect(lines).toContain(`  pre_llm_call runs ${cfg.hooks.pre_llm_call[0].command}`);
    expect(lines).toContain(`  post_llm_call runs ${cfg.hooks.post_llm_call[0].command}`);
    expect(lines).toContain("    MidBrain saves your prompt to memory.");
    expect(lines).toContain("    MidBrain saves the model reply to memory.");
  });

  it("installs the stable hook shim executable", async () => {
    await hermes.installGlobal();
    expect(mocks.writeFile).toHaveBeenCalledWith(
      PATHS.hermesShim,
      expect.stringContaining("hook hermes"),
      "utf8",
    );
    // chmod applies exec bits (POSIX only); win32 shims are .cmd, no chmod.
    if (!IS_WIN) expect(mocks.chmod).toHaveBeenCalledWith(PATHS.hermesShim, 0o755);
  });

  it("points the stable hook shim at this exact clone in dev mode", async () => {
    await hermes.installGlobal({ isDev: true });
    const shimWrite = mocks.writeFile.mock.calls.find(([p]) => p === PATHS.hermesShim);
    const cfg = lastConfigWrite();
    // The dev shim body is platform-specific (POSIX quoting vs win32 .cmd), so
    // assert byte-equality against the source builder rather than reconstruct.
    expect(shimWrite[1]).toBe(buildShimBody("hermes", { isDev: true }));
    expect(shimWrite[1]).toContain(IS_WIN ? JSON.stringify(process.execPath) : process.execPath);
    expect(shimWrite[1]).toContain("index.js");
    expect(shimWrite[1]).toContain(IS_WIN ? '"hook", "hermes", role' : "hook hermes");
    expect(shimWrite[1]).not.toContain("midbrain-memory-mcp@latest");
    expect(cfg.mcp_servers["midbrain-memory"].command).toBe(process.execPath);
    expect(shimWrite[1]).toContain(IS_WIN ? JSON.stringify(cfg.mcp_servers["midbrain-memory"].args[0]) : cfg.mcp_servers["midbrain-memory"].args[0]);
  });

  it("normalizes zero-byte and explicit-null YAML to a mapping", async () => {
    for (const input of ["", "null\n"]) {
      resetMocks();
      readFileReturns({ [PATHS.hermesConfig]: input });
      await expect(hermes.installGlobal()).resolves.toBeDefined();
      expect(lastConfigWrite().mcp_servers["midbrain-memory"]).toBeDefined();
    }
  });

  it.each(["scalar\n", "- sequence\n"])(
    "rejects non-mapping YAML before any mutation: %s",
    async (input) => {
      readFileReturns({ [PATHS.hermesConfig]: input });
      await expect(hermes.installGlobal()).rejects.toThrow(/expected a mapping/i);
      expect(mocks.writeFile).not.toHaveBeenCalled();
      expect(mocks.mkdir).not.toHaveBeenCalled();
      expect(mocks.copyFile).not.toHaveBeenCalled();
    },
  );

  it("backs up an existing config before writing", async () => {
    existsFor(PATHS.hermesConfig);
    readFileReturns({ [PATHS.hermesConfig]: "model:\n  default: x\n" });
    await hermes.installGlobal();
    expect(mocks.copyFile).toHaveBeenCalledWith(PATHS.hermesConfig, PATHS.hermesConfig + ".bak");
  });

  it("preserves unrelated config keys and user hooks", async () => {
    readFileReturns({
      [PATHS.hermesConfig]:
        "model:\n  default: claude-x\nhooks:\n  pre_tool_call:\n    - command: my-guard.sh\n",
    });
    await hermes.installGlobal();
    const cfg = lastConfigWrite();
    expect(cfg.model.default).toBe("claude-x");
    expect(cfg.hooks.pre_tool_call[0].command).toBe("my-guard.sh");
    expect(cfg.hooks.pre_llm_call).toHaveLength(1);
  });

  it("preserves YAML comments on untouched nodes", async () => {
    readFileReturns({
      [PATHS.hermesConfig]: "# top comment\nmodel:\n  default: x # inline\n",
    });
    await hermes.installGlobal();
    const raw = lastConfigRaw();
    expect(raw).toContain("# top comment");
    expect(raw).toContain("# inline");
  });

  it("preserves a pinned MCP version (no overwrite)", async () => {
    readFileReturns({
      [PATHS.hermesConfig]:
        "mcp_servers:\n  midbrain-memory:\n    command: npx\n    args:\n      - -y\n      - midbrain-memory-mcp@0.3.1\n",
    });
    const summary = await hermes.installGlobal();
    const cfg = lastConfigWrite();
    expect(cfg.mcp_servers["midbrain-memory"].args).toContain("midbrain-memory-mcp@0.3.1");
    expect(cfg.mcp_servers["midbrain-memory"].env).toEqual({
      MIDBRAIN_CLIENT: "hermes",
      MIDBRAIN_PROJECT_DIR: TERMINAL_CWD,
    });
    expect(summary.join("\n")).toContain("pinned command preserved; environment updated");
  });

  it.each([
    ["missing", ""],
    ["null", "    env: null\n"],
    ["scalar", "    env: invalid\n"],
    ["sequence", "    env:\n      - unexpected-a\n      - unexpected-b\n"],
  ])("repairs a pinned %s env without retaining invalid values", async (_label, envYaml) => {
    readFileReturns({
      [PATHS.hermesConfig]:
        "mcp_servers:\n  midbrain-memory:\n    command: npx\n    args:\n      - -y\n      - midbrain-memory-mcp@0.3.1\n" + envYaml,
    });

    const summary = await hermes.installGlobal();
    const entry = lastConfigWrite().mcp_servers["midbrain-memory"];
    expect(entry.args).toContain("midbrain-memory-mcp@0.3.1");
    expect(entry.env).toEqual({
      MIDBRAIN_CLIENT: "hermes",
      MIDBRAIN_PROJECT_DIR: TERMINAL_CWD,
    });
    expect(summary.join("\n")).toContain("pinned command preserved; environment updated");
  });

  it("reports an explicit no-op for a pinned entry with an exact valid env", async () => {
    readFileReturns({
      [PATHS.hermesConfig]:
        "mcp_servers:\n  midbrain-memory:\n    command: npx\n    args:\n      - -y\n      - midbrain-memory-mcp@0.3.1\n    env:\n      HTTP_PROXY: http://proxy:8080\n      MIDBRAIN_CLIENT: hermes\n      MIDBRAIN_PROJECT_DIR: \"${TERMINAL_CWD}\"\n",
    });

    const summary = await hermes.installGlobal();
    expect(summary.join("\n")).toContain("pinned command and environment unchanged (no-op)");
  });

  it("preserves custom env keys on the MCP entry", async () => {
    readFileReturns({
      [PATHS.hermesConfig]:
        "mcp_servers:\n  midbrain-memory:\n    command: npx\n    args:\n      - -y\n      - midbrain-memory-mcp@latest\n    env:\n      HTTP_PROXY: http://proxy:8080\n      MIDBRAIN_CLIENT: hermes\n",
    });
    await hermes.installGlobal();
    const cfg = lastConfigWrite();
    expect(cfg.mcp_servers["midbrain-memory"].env.HTTP_PROXY).toBe("http://proxy:8080");
    expect(cfg.mcp_servers["midbrain-memory"].env.MIDBRAIN_CLIENT).toBe("hermes");
    expect(cfg.mcp_servers["midbrain-memory"].env.MIDBRAIN_PROJECT_DIR).toBe(TERMINAL_CWD);
  });

  it("is idempotent — a second install does not duplicate hooks", async () => {
    await hermes.installGlobal();
    const firstRaw = lastConfigRaw();
    readFileReturns({ [PATHS.hermesConfig]: firstRaw });
    await hermes.installGlobal();
    const cfg = lastConfigWrite();
    expect(cfg.hooks.pre_llm_call).toHaveLength(1);
    expect(cfg.hooks.post_llm_call).toHaveLength(1);
  });

  it("fails closed on corrupt YAML (no write)", async () => {
    readFileReturns({ [PATHS.hermesConfig]: "model:\n  default: [unclosed\n" });
    await expect(hermes.installGlobal()).rejects.toThrow(/Failed to parse/);
    const wroteConfig = mocks.writeFile.mock.calls.some((c) => c[0] === PATHS.hermesConfig);
    expect(wroteConfig).toBe(false);
  });

  it("uses a dev entry when isDev is set", async () => {
    await hermes.installGlobal({ isDev: true });
    const cfg = lastConfigWrite();
    expect(cfg.mcp_servers["midbrain-memory"].command).toBe(process.execPath);
    expect(cfg.mcp_servers["midbrain-memory"].args[0]).toContain("index.js");
  });

  it("prints the explicit running-gateway restart warning", async () => {
    const summary = await hermes.installGlobal();
    expect(summary).toContain(RESTART_WARNING);
  });
});

describe("Hermes.installProject", () => {
  const hermes = new Hermes();
  beforeEach(resetMocks);

  let projectDir;
  let projectConfig;

  beforeAll(() => {
    projectDir = path.join(HOME, "work", "acme");
    projectConfig = path.join(projectDir, ".hermes", "config.yaml");
  });

  it("patches the active Hermes config with dynamic project scope", async () => {
    const summary = await hermes.installProject(projectDir);
    const call = mocks.writeFile.mock.calls.find((c) => c[0] === PATHS.hermesConfig);
    expect(call).toBeDefined();
    const cfg = YAML.parse(call[1]);
    expect(cfg.mcp_servers["midbrain-memory"].env.MIDBRAIN_PROJECT_DIR).toBe(TERMINAL_CWD);
    expect(cfg.mcp_servers["midbrain-memory"].env.MIDBRAIN_CLIENT).toBe("hermes");
    expect(mocks.writeFile.mock.calls.some(([p]) => p === projectConfig)).toBe(false);
    expect(summary).toContain(RESTART_WARNING);
  });

  it("does not add capture hooks during project setup", async () => {
    await hermes.installProject(projectDir);
    const call = mocks.writeFile.mock.calls.find((c) => c[0] === PATHS.hermesConfig);
    const cfg = YAML.parse(call[1]);
    expect(cfg.hooks).toBeUndefined();
  });

  it("reports only the normalized absolute active config path", () => {
    expect(hermes.projectConfigFiles(projectDir)).toEqual([PATHS.hermesConfig]);
  });
});

describe("Hermes.isFresh / repairHooks", () => {
  const hermes = new Hermes();
  beforeEach(resetMocks);

  it("checks the event and command in Hermes approval records", async () => {
    await hermes.installGlobal();
    const raw = lastConfigRaw();
    const { hooks } = lastConfigWrite();
    const allowlist = path.join(path.dirname(PATHS.hermesConfig), "shell-hooks-allowlist.json");
    const files = { [PATHS.hermesConfig]: raw, [PATHS.hermesShim]: buildShimBody("hermes") };
    const approvals = [{ event: "pre_llm_call", command: hooks.pre_llm_call[0].command }];
    readFileReturns({ ...files, [allowlist]: JSON.stringify({ approvals }) });
    statFor(PATHS.hermesShim);
    await expect(hermes.captureIssue()).resolves.toMatch(/has not approved/);
    approvals.push({ event: "post_llm_call", command: hooks.post_llm_call[0].command });
    readFileReturns({ ...files, [allowlist]: JSON.stringify({ approvals }) });
    await expect(hermes.captureIssue()).resolves.toBeNull();

    readFileReturns({ ...files, [PATHS.hermesConfig]: `${raw}\nhooks_auto_accept: "yes"\n` });
    await expect(hermes.captureIssue()).resolves.toBeNull();
    vi.stubEnv("HERMES_SAFE_MODE", "true");
    try { await expect(hermes.captureIssue()).resolves.toMatch(/safe mode disables/); }
    finally { vi.unstubAllEnvs(); }
  });

  it("fresh when no config exists", async () => {
    expect(await hermes.isFresh()).toBe(true);
  });

  it("fresh when hooks reference the current shim and the shim is canonical + executable", async () => {
    await hermes.installGlobal();
    const raw = lastConfigRaw();
    readFileReturns({
      [PATHS.hermesConfig]: raw,
      // AC-11: freshness reads the shim body + mode, not mere existence
      [PATHS.hermesShim]: buildShimBody("hermes"),
    });
    statFor(PATHS.hermesShim);
    expect(await hermes.isFresh()).toBe(true);
  });

  it("stale when the shim body is foreign even though the file exists (B14)", async () => {
    await hermes.installGlobal();
    const raw = lastConfigRaw();
    readFileReturns({
      [PATHS.hermesConfig]: raw,
      [PATHS.hermesShim]: `#!/bin/sh\n'/private/tmp/gone/index.js' hook hermes "$@"\n`,
    });
    statFor(PATHS.hermesShim);
    expect(await hermes.isFresh()).toBe(false);
  });

  it("stale when a legacy capture-user.mjs command is present", async () => {
    readFileReturns({
      [PATHS.hermesConfig]:
        "hooks:\n  pre_llm_call:\n    - command: node /old/plugins/hermes/capture-user.mjs\n",
    });
    expect(await hermes.isFresh()).toBe(false);
  });

  it("stale when one expected MidBrain event is missing", async () => {
    await hermes.installGlobal();
    const cfg = lastConfigWrite();
    delete cfg.hooks.post_llm_call;
    readFileReturns({ [PATHS.hermesConfig]: YAML.stringify(cfg) });
    existsFor(PATHS.hermesShim);
    expect(await hermes.isFresh()).toBe(false);
  });

  it("stale when an event has duplicate or wrong-role MidBrain hooks", async () => {
    await hermes.installGlobal();
    const cfg = lastConfigWrite();
    cfg.hooks.pre_llm_call.push({ ...cfg.hooks.pre_llm_call[0] });
    readFileReturns({ [PATHS.hermesConfig]: YAML.stringify(cfg) });
    existsFor(PATHS.hermesShim);
    expect(await hermes.isFresh()).toBe(false);

    cfg.hooks.pre_llm_call = [{ ...cfg.hooks.post_llm_call[0] }];
    readFileReturns({ [PATHS.hermesConfig]: YAML.stringify(cfg) });
    expect(await hermes.isFresh()).toBe(false);
  });

  it("treats canonical Windows hooks under a rejected shim path as stale", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(path.join(HOME, "A&B"));
    const savedHermesHome = process.env.HERMES_HOME;
    try {
      process.env.HERMES_HOME = path.join(HOME, "hermes-win-fixture");
      const shim = path.join(HOME, ".midbrain", "bin", "hermes-hook.cjs");
      // Serialize with the real YAML writer so backslashes in the Windows shim
      // path are escaped exactly as the adapter writes them (a hand-written
      // double-quoted scalar would mis-escape \U, \b, etc. and not round-trip).
      const cfg = YAML.stringify({
        hooks: {
          pre_llm_call: [{ command: expectedHookCommand(shim, "user"), timeout: 30 }],
          post_llm_call: [{ command: expectedHookCommand(shim, "assistant"), timeout: 30 }],
        },
      });
      readFileReturns({ [path.join(process.env.HERMES_HOME, "config.yaml")]: cfg });
      existsFor(shim);
      expect(await hermes.isFresh()).toBe(false);
    } finally {
      platformSpy.mockRestore();
      homeSpy.mockRestore();
      if (savedHermesHome === undefined) delete process.env.HERMES_HOME;
      else process.env.HERMES_HOME = savedHermesHome;
    }
  });

  it("keeps a no-hook Windows config fresh even when the shim path is rejected", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(path.join(HOME, "A&B"));
    const savedHermesHome = process.env.HERMES_HOME;
    try {
      process.env.HERMES_HOME = path.join(HOME, "hermes-win-fixture");
      readFileReturns({
        [path.join(process.env.HERMES_HOME, "config.yaml")]: "model:\n  default: x\n",
      });
      expect(await hermes.isFresh()).toBe(true);
    } finally {
      platformSpy.mockRestore();
      homeSpy.mockRestore();
      if (savedHermesHome === undefined) delete process.env.HERMES_HOME;
      else process.env.HERMES_HOME = savedHermesHome;
    }
  });

  it("rejects Windows repair before reading or mutating a config under a bad shim path", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(path.join(HOME, "A&B"));
    try {
      await expect(hermes.repairHooks()).rejects.toThrow(/unsupported Windows command characters/);
      expect(mocks.readFile).not.toHaveBeenCalled();
      expect(mocks.writeFile).not.toHaveBeenCalled();
      expect(mocks.mkdir).not.toHaveBeenCalled();
    } finally {
      platformSpy.mockRestore();
      homeSpy.mockRestore();
    }
  });

  it.each([undefined, "30", 10, 31])(
    "stale when a MidBrain timeout is non-canonical: %s",
    async (timeout) => {
      await hermes.installGlobal();
      const cfg = lastConfigWrite();
      if (timeout === undefined) delete cfg.hooks.pre_llm_call[0].timeout;
      else cfg.hooks.pre_llm_call[0].timeout = timeout;
      readFileReturns({ [PATHS.hermesConfig]: YAML.stringify(cfg) });
      existsFor(PATHS.hermesShim);
      expect(await hermes.isFresh()).toBe(false);
    },
  );

  it("repairHooks rewrites hooks and reinstalls the shim", async () => {
    readFileReturns({
      [PATHS.hermesConfig]:
        "hooks:\n  pre_llm_call:\n    - command: node /old/plugins/hermes/capture-user.mjs\n",
    });
    const lines = await hermes.repairHooks();
    const cfg = lastConfigWrite();
    expect(cfg.hooks.pre_llm_call[0].command).toMatch(HERMES_HOOK_RE);
    expect(cfg.hooks.pre_llm_call[0].timeout).toBe(30);
    expect(cfg.hooks.post_llm_call[0].timeout).toBe(30);
    // chmod restores exec bits on POSIX only; win32 .cmd shims are not chmod'd.
    if (!IS_WIN) expect(mocks.chmod).toHaveBeenCalledWith(PATHS.hermesShim, 0o755);
    expect(lines.join("\n")).toContain("repaired");
  });
});
