#!/usr/bin/env node
/**
 * MidBrain Memory MCP Server — entry point.
 *
 * Dispatches to mcp.mjs (MCP tools), install.mjs (install subcommand),
 * or published hook entry points.
 * All logic lives in those modules.
 *
 * IMPORTANT: No console.log — corrupts stdio JSON-RPC pipe. Use console.error only.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, loadServerInstructions } from "./mcp.mjs";
import { captureBlocksSearch, inspectCaptureStatus } from "./shared/capture-status.mjs";
import { PKG_VERSION, checkForUpdate, prepareCaptureClientMigration } from "./install.mjs";
import { realpathSync } from "fs";
import { fileURLToPath } from "url";

export { createServer };

/**
 * Start the real MCP stdio path. Check capture before advertising recall.
 */
export async function startMcpServer({
  serverFactory = createServer,
  transportFactory = () => new StdioServerTransport(),
  prepareCaptureClientMigrationFn = prepareCaptureClientMigration,
  loadServerInstructionsFn = loadServerInstructions,
  inspectCaptureStatusFn = inspectCaptureStatus,
  checkForUpdateFn = checkForUpdate,
  prepareOptions,
  log = console.error,
} = {}) {
  let preparation;
  let captureUnavailable;
  try {
    preparation = await prepareCaptureClientMigrationFn(prepareOptions);
  } catch (error) {
    if (error.code !== 'NANOCLAW_CAPTURE_NOT_READY') throw error;
    captureUnavailable = 'NanoClaw capture setup is incomplete. Check the MidBrain hooks and credentials for the selected group, then restart it.';
  }
  let captureStatus;
  if (captureUnavailable) captureStatus = async () => ({ state: 'blocked', message: captureUnavailable });
  else if (preparation?.otherNanoClawProvider) {
    captureStatus = async () => {
      const status = await inspectCaptureStatusFn(preparation.provider);
      if (status.state !== 'unavailable') return status;
      return { state: 'blocked', message: 'This NanoClaw group has no supported MidBrain capture adapter. Configure capture for the active provider and restart the group.' };
    };
  }
  const capture = await (captureStatus || inspectCaptureStatusFn)();
  const blocked = captureBlocksSearch(capture);
  if (blocked) log(`[midbrain] ${capture.message} Memory search is paused.`);
  const identity = await loadServerInstructionsFn();
  const guidance = capture.state === 'unavailable' ? undefined :
    'On the first user message, call capture_status before doing any memory lookup. If it reports capture blocked or unknown, tell the user in your first reply and continue without recall. The check is local and uses no credits.';
  const instructions = [guidance, identity].filter(Boolean).join('\n\n') || undefined;
  const server = serverFactory(PKG_VERSION, { instructions, ...(captureStatus && { captureStatus }) });
  const transport = transportFactory();
  await server.connect(transport);
  log(`MCP server running (midbrain-memory-mcp v${PKG_VERSION})`);
  if (captureUnavailable) return;
  try {
    const update = checkForUpdateFn({ ...prepareOptions, preparation });
    if (update?.catch) update.catch(() => {});
  } catch { /* never break the connected server */ }
}

const isMain = process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    console.log(PKG_VERSION);
    process.exit(0);
  } else if (process.argv[2] === "hook") {
    const [, , , client, event] = process.argv;
    if (client === "claude" && event === "user") {
      await import("./plugins/claude-code/capture-user.mjs");
    } else if (client === "claude" && event === "assistant") {
      await import("./plugins/claude-code/capture-assistant.mjs");
    } else if (client === "claude" && event === "session") {
      await import("./plugins/claude-code/session-context.mjs");
    } else if (client === "codex" && event === "user") {
      await import("./plugins/codex/capture-user.mjs");
    } else if (client === "codex" && event === "assistant") {
      await import("./plugins/codex/capture-assistant.mjs");
    } else if (client === "codex" && event === "tool") {
      await import("./plugins/codex/capture-tool.mjs");
    } else if (client === "codex" && event === "session") {
      await import("./plugins/codex/session-context.mjs");
    } else if (client === "hermes" && event === "user") {
      await import("./plugins/hermes/capture-user.mjs");
    } else if (client === "hermes" && event === "assistant") {
      await import("./plugins/hermes/capture-assistant.mjs");
    } else if (client === "cursor" && event === "user") {
      await import("./plugins/cursor/capture-user.mjs");
    } else if (client === "cursor" && event === "assistant") {
      await import("./plugins/cursor/capture-assistant.mjs");
    } else if (client === "cursor" && event === "tool") {
      await import("./plugins/cursor/capture-tool.mjs");
    } else if (client === "cursor" && event === "session-end") {
      await import("./plugins/cursor/capture-session-end.mjs");
    } else if (client === "prime-agent" && (event === "watch" || event === "sync")) {
      const { runCaptureCli } = await import("./plugins/prime-agent/common.mjs");
      await runCaptureCli(event);
    } else {
      console.error("Usage: midbrain-memory-mcp hook claude user|assistant|session OR hook codex user|assistant|tool|session OR hook hermes user|assistant OR hook cursor user|assistant|tool|session-end OR hook prime-agent watch|sync");
      process.exit(2);
    }
  } else if (process.argv[2] === "capture-user" || process.argv[2] === "capture-assistant") {
    // Legacy form written by early project-level Claude settings: the hooks
    // did nothing, so the capture silently never happened (issue #92).
    const role = process.argv[2] === "capture-user" ? "user" : "assistant";
    console.error(`[midbrain] "${process.argv[2]}" is the legacy form of "hook claude ${role}"; re-run the installer to refresh the hook command.`);
    await import(role === "user" ? "./plugins/claude-code/capture-user.mjs" : "./plugins/claude-code/capture-assistant.mjs");
  } else if (process.argv[2] === "install") {
    const { runInstallerCli } = await import("./install.mjs");
    await runInstallerCli(process.argv.slice(3));
  } else if (process.argv[2] === "import") {
    const { runImportCli } = await import("./shared/history-import/cli.mjs");
    process.exitCode = await runImportCli(process.argv.slice(3));
  } else if (process.argv[2] === "user-key") {
    const { runUserKeyCli } = await import("./install.mjs");
    await runUserKeyCli(process.argv.slice(3));
  } else {
    await startMcpServer();
  }
}
