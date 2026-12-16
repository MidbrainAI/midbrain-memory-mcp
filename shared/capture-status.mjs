import { getClient } from './clients/registry.mjs';
import { CodexHookCheckError } from './codex-hook-list.mjs';
import { configuredProjectDir } from './project-dir.mjs';

/** Local configuration and approval checks. Never calls the memory API. */
export async function inspectCaptureStatus(client = process.env.MIDBRAIN_CLIENT) {
  if (!client || typeof client === 'string') client = getClient(client);
  const adapter = client.id === 'nanoclaw' ? getClient('claude') : client;
  if (!adapter.captureIssue) return { state: 'unavailable', message: 'This MCP connection has no local capture adapter.' };
  try {
    const projectDir = configuredProjectDir() || process.cwd();
    let issue = await adapter.captureIssue(projectDir);
    if (issue && client.id === 'nanoclaw') {
      issue = `NanoClaw capture is unavailable in this group. ${issue} Use /add-midbrain for Claude-backed groups.`;
    }
    return issue ? { state: 'blocked', message: issue } : {
      state: 'configured',
      message: `${client.displayName} capture is configured. This check does not verify that a turn reached the memory service.`,
    };
  } catch (error) {
    if (client.id === 'codex') {
      const reason = error instanceof CodexHookCheckError ? ` ${error.message}` : '';
      return {
        state: 'unknown',
        message: `MidBrain could not verify Codex hook approval.${reason} Try checking capture status again.`,
      };
    }
    return {
      state: 'unknown',
      message: `MidBrain could not read the ${client.displayName} capture configuration. Check the client settings or rerun the installer.`,
    };
  }
}

export function captureBlocksSearch(status) {
  return status.state === 'blocked' || status.state === 'unknown';
}
