/**
 * Self-repair repairs a MidBrain install that exists; it never creates one
 * (issue #133). Installing stays the job of `npx midbrain-memory-mcp install`
 * and NanoClaw's /add-midbrain. Real filesystem, sandboxed via makeTestEnv().
 */

import { existsSync } from "fs";
import fs from "fs/promises";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { makeTestEnv, diffSnapshots } from "./helpers/test-env.mjs";
import { runSelfRepair } from "../install.mjs";
import { allClients, detectClients } from "../shared/clients/registry.mjs";
import { MCP_KEY } from "../shared/clients/utils.mjs";

const DURABLE = { context: { kind: "durable", path: "/durable/install" } };

// Every client the registry knows: makeTestEnv() throws for a client with no
// fixture, so a new client fails here until it is held to the same rule.
const CLIENT_IDS = allClients().map((client) => client.id);

let errSpy;

beforeEach(() => {
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
});

describe("self-repair never sets up a client MidBrain was never set up in (#133)", () => {
  it.each(CLIENT_IDS)("%s: a server start changes no file", async (id) => {
    const env = await makeTestEnv({ clients: [id] });
    try {
      expect(detectClients().map((client) => client.id)).toContain(id);
      const before = await env.snapshot();

      await runSelfRepair(DURABLE);

      expect(diffSnapshots(before, await env.snapshot())).toEqual([]);
    } finally {
      await env.restore();
    }
  });
});

describe("self-repair still repairs an install it finds", () => {
  it("opencode: restores lost plugin files while the MCP server is still configured", async () => {
    const env = await makeTestEnv({ clients: ["opencode"] });
    try {
      await fs.writeFile(env.paths.opencodeConfig, JSON.stringify({ mcp: { [MCP_KEY]: { type: "local" } } }));
      const before = await env.snapshot();

      await runSelfRepair(DURABLE);

      const changed = diffSnapshots(before, await env.snapshot());
      expect(changed.length).toBeGreaterThan(0);
      expect(changed.filter((c) => !c.path.startsWith(env.paths.opencodePlugins))).toEqual([]);
      expect(existsSync(path.join(env.paths.opencodePlugins, "midbrain-memory.ts"))).toBe(true);
    } finally {
      await env.restore();
    }
  });
});
