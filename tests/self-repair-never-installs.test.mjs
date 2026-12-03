/**
 * Self-repair repairs a MidBrain install that exists; it never creates one
 * (issue #133). Installing stays the job of `npx midbrain-memory-mcp install`
 * and NanoClaw's /add-midbrain. Real filesystem, sandboxed via makeTestEnv().
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { makeTestEnv, diffSnapshots } from "./helpers/test-env.mjs";
import { runSelfRepair } from "../install.mjs";
import { detectClients } from "../shared/clients/registry.mjs";

const DURABLE = { context: { kind: "durable", path: "/durable/install" } };

// Every client the registry knows. A new client must be added here and to
// the test-env fixtures, so it is held to the same rule.
const CLIENT_IDS = ["claude", "codex", "cursor", "hermes", "nanoclaw", "openclaw", "opencode", "prime-agent"];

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

  it("covers every client in the registry", async () => {
    const env = await makeTestEnv({ clients: CLIENT_IDS });
    try {
      expect(detectClients().map((client) => client.id).sort()).toEqual([...CLIENT_IDS].sort());
    } finally {
      await env.restore();
    }
  });
});
