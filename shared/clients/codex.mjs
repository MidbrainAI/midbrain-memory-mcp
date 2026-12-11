/**
 * Codex client adapter.
 *
 * Encapsulates Codex-specific config handling:
 * - ~/.codex/config.toml (MCP server config)
 * - ~/.codex/hooks.json (global capture hooks)
 * - ~/.config/codex/.midbrain-key (per-client key)
 * - <project>/.codex/config.toml (project MCP config only)
 */

import { BaseClient, readKeyFile } from './base.mjs';
import { writeCredential } from './credential-writer.mjs';
import {
  KEY_FILENAME, MCP_KEY, REPO_ROOT,
  home, readJson, writeJsonIfChanged, backup,
  classifyEntry, formatMigrationLine,
  migrateReservedHostEnv, pinnedHostEnvLine,
} from './utils.mjs';
import {
  shimCommand, installShim, shimStatus, commandReferencesShim,
  commandHasLegacyScriptPath, commandHasMidbrainInvocation,
} from './shim.mjs';

import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { listCodexHooks } from '../codex-hook-list.mjs';

const HOOK_TIMEOUT_SEC = 10;
// SessionStart adds persona/profile once per session; the capture hooks
// never repeat it per prompt (#61).
const HOOK_EVENTS = {
  SessionStart: { role: 'session', label: 'MidBrain loads your persona and profile' },
  UserPromptSubmit: { role: 'user', label: 'MidBrain saves your prompts' },
  PostToolUse: { role: 'tool', label: 'MidBrain buffers tool activity for memory' },
  Stop: { role: 'assistant', label: 'MidBrain saves replies and tool summaries' },
};
const LEGACY_HOOK_SCRIPTS = [
  'capture-user.mjs',
  'capture-tool.mjs',
  'capture-assistant.mjs',
];
let tomlModule;

function codexDir() { return path.join(home(), '.codex'); }
function configPath() { return path.join(codexDir(), 'config.toml'); }
function hooksPath() { return path.join(codexDir(), 'hooks.json'); }

function cfgDir() { return path.join(home(), '.config', 'codex'); }
function keyFilePath() { return path.join(cfgDir(), KEY_FILENAME); }

async function readToml(filePath) {
  try {
    const toml = await loadToml();
    const raw = await fs.readFile(filePath, 'utf8');
    return toml.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`Failed to parse ${filePath}: ${err.message}`, { cause: err });
  }
}

/** Content-compared TOML write; backs up only when actually changing. */
async function writeTomlIfChanged(filePath, data, { backupFirst = false } = {}) {
  const toml = await loadToml();
  const content = toml.stringify(data);
  try {
    if ((await fs.readFile(filePath, 'utf8')) === content) return false;
  } catch { /* missing -> write */ }
  if (backupFirst) await backup(filePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  return true;
}

async function loadToml() {
  tomlModule ||= await import('smol-toml');
  return tomlModule;
}

function buildEntry({ isDev = false, projectDir, extraEnv = {} } = {}) {
  const env = { ...extraEnv, MIDBRAIN_CLIENT: 'codex' };
  if (projectDir) env.MIDBRAIN_PROJECT_DIR = projectDir;
  if (isDev) {
    env.MIDBRAIN_DEV = '1';
    return { command: process.execPath, args: [path.join(REPO_ROOT, 'index.js')], env };
  }
  return { command: 'npx', args: ['-y', 'midbrain-memory-mcp@latest'], env };
}

function patchFeatureAliases(config) {
  if (!config.features || typeof config.features !== 'object') return;
  const hadDeprecated = Object.hasOwn(config.features, 'codex_hooks');
  const wasDisabled = config.features.hooks === false;
  delete config.features.codex_hooks;
  if (hadDeprecated || wasDisabled) config.features.hooks = true;
}

async function patchMcpEntry(config, opts) {
  config.mcp_servers = config.mcp_servers || {};
  const existing = config.mcp_servers[MCP_KEY];
  const { exists, pinned, extraEnv } = classifyEntry(existing, 'env');
  const hostLines = pinned
    ? [pinnedHostEnvLine(existing, 'env')].filter(Boolean)
    : await migrateReservedHostEnv(existing?.env, {
        clientId: 'codex',
        projectDir: opts.projectDir,
        source: opts.source,
      });
  if (!pinned) config.mcp_servers[MCP_KEY] = buildEntry({ ...opts, extraEnv });
  return { exists, pinned, hostLines };
}

function buildHookCommand(scriptName) {
  return shimCommand('codex', scriptName);
}

function midbrainHook(scriptName) {
  return {
    type: 'command',
    command: buildHookCommand(scriptName),
    timeout: HOOK_TIMEOUT_SEC,
  };
}

// Historic legacy commands ended in plugins/codex/<script> (any checkout or
// npx-cache location) or paired a package reference with the exact script
// filename. Boundary-anchored, never substring: a user's own `capture-*.mjs`
// or a `myplugins/codex/` path is never ours. Transitional (pre-0.4.7).
const LEGACY_HOOK_DIR = 'codex';

function isLegacyHookCommand(command) {
  return commandHasLegacyScriptPath(command, LEGACY_HOOK_DIR, LEGACY_HOOK_SCRIPTS);
}

function isMidbrainHook(hook) {
  const command = typeof hook?.command === 'string' ? hook.command : '';
  // Exact-equality fast path: entries this adapter wrote are recognized
  // directly, independent of the ownership heuristics below.
  if (Object.values(HOOK_EVENTS).some(({ role }) => command === buildHookCommand(role))) return true;
  return commandReferencesShim(command, 'codex') ||
    isLegacyHookCommand(command) ||
    commandHasMidbrainInvocation(command, 'codex');
}

function patchHooks(data, { addLabels = false } = {}) {
  data.hooks = data.hooks || {};
  for (const [event, { role, label }] of Object.entries(HOOK_EVENTS)) {
    const groups = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
    const defaults = midbrainHook(role);
    const handlers = groups.flatMap((group) => group.hooks || []);
    const existing = handlers.find((entry) => entry?.command === defaults.command);
    const slot = existing ?? handlers.find(isMidbrainHook);
    // Both the declaration and its position determine Codex trust. Keep
    // existing shim hooks in their groups and add labels on explicit install.
    const hook = existing?.type === 'command' ? { ...existing } : { ...defaults, ...existing };
    const hasLabel = typeof hook.statusMessage === 'string' && hook.statusMessage.trim();
    if (!existing || (addLabels && !hasLabel)) hook.statusMessage = label;
    const updated = groups.flatMap((group) => {
      const entries = group.hooks || [];
      if (!entries.some(isMidbrainHook)) return [group];
      const hooks = entries.filter((entry) => entry === slot || !isMidbrainHook(entry))
        .map((entry) => entry === slot ? hook : entry);
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (!slot) updated.push({ hooks: [hook] });
    data.hooks[event] = updated;
  }
  return data;
}

export class Codex extends BaseClient {
  get id() { return 'codex'; }
  get displayName() { return 'Codex'; }

  async captureIssue(projectDir, listHooks = listCodexHooks) {
    const cwd = path.resolve(projectDir || process.cwd());
    const hooks = await listHooks(cwd);
    // UserPromptSubmit and Stop save the conversation. The other events add
    // context and tool summaries, so they cannot stand in for either one.
    for (const [event, role] of [['userPromptSubmit', 'user'], ['stop', 'assistant']]) {
      const command = buildHookCommand(role);
      const entries = hooks.filter((hook) => hook.eventName === event &&
        (hook.handler?.command ?? hook.command) === command);
      if (entries.length === 0) return 'Codex did not discover a required MidBrain capture hook. Check that hooks are enabled in Codex and reinstall MidBrain if the hook is missing.';
      if (!entries.some((hook) => hook.enabled)) return 'A MidBrain capture hook is disabled. Enable it in Codex Settings > Hooks or /hooks.';
      if (!entries.some((hook) => hook.enabled && ['trusted', 'managed'].includes(hook.trustStatus))) {
        return 'A MidBrain capture hook needs approval. Open Review hooks in Codex or use /hooks in the CLI.';
      }
    }
    return (await shimStatus('codex')).fresh ? null : 'The Codex capture shim is unavailable. Reinstall MidBrain and restart Codex.';
  }

  isInstalled() {
    return existsSync(configPath()) || existsSync(codexDir());
  }

  async resolveClientKey() {
    const source = keyFilePath();
    const key = await readKeyFile(source);
    return key ? { key, source } : null;
  }

  async writeKey(key, { replaceApproved = false } = {}) {
    const kfp = keyFilePath();
    await writeCredential({
      clientId: this.id,
      scope: 'client',
      targetPath: kfp,
      key,
      replaceApproved,
    });
    return `Key: ~/.config/codex/${KEY_FILENAME} (chmod 600)`;
  }

  async installGlobal(_opts = {}) {
    const opts = { isDev: _opts.isDev === true };
    const summary = [];
    const cfp = configPath();
    const hp = hooksPath();

    const config = await readToml(cfp);
    const { exists, pinned, hostLines } = await patchMcpEntry(config, {
      ...opts,
      source: cfp,
    });
    patchFeatureAliases(config);
    await writeTomlIfChanged(cfp, config, { backupFirst: true });
    summary.push(formatMigrationLine('~/.codex/config.toml', exists, pinned));
    summary.push(...hostLines);

    const hooks = patchHooks((await readJson(hp)) || {}, { addLabels: true });
    await installShim('codex', { mode: 'install', isDev: opts.isDev });
    await writeJsonIfChanged(hp, hooks, { backupFirst: true });
    summary.push('~/.codex/hooks.json: MidBrain hooks written');
    summary.push('~/.midbrain/bin/codex-hook: stable Codex hook shim written');
    summary.push('Restart Codex and review the MidBrain hooks in Settings > Hooks (desktop) or /hooks (CLI).');
    return summary;
  }

  async installProject(_projectDir, _opts = {}) {
    const opts = {
      isDev: _opts.isDev === true,
      projectDir: _projectDir,
    };
    const configFile = path.join(_projectDir, '.codex', 'config.toml');
    const config = await readToml(configFile);
    const { exists, pinned, hostLines } = await patchMcpEntry(config, {
      ...opts,
      source: configFile,
    });
    await writeTomlIfChanged(configFile, config, { backupFirst: true });
    return [
      formatMigrationLine(configFile, exists, pinned),
      ...hostLines,
      'Codex project trust required: restart Codex and trust this project config if prompted.',
    ];
  }

  projectConfigFiles(_projectDir) {
    return ['.codex/config.toml'];
  }

  /**
   * Fresh when midbrain hooks reference the current stable codex-hook shim
   * (and the shim exists). Canonical since PRD-017 — never compares
   * REPO_ROOT. Legacy direct-script commands trigger a migration repair.
   */
  async isFresh() {
    try {
      const data = (await readJson(hooksPath())) || {};
      let hasMidbrainHook = false;
      let missingEvent = false;
      for (const [event, { role }] of Object.entries(HOOK_EVENTS)) {
        const groups = data.hooks?.[event];
        const commands = (Array.isArray(groups) ? groups : []).flatMap((group) => group.hooks || [])
          .map((hook) => typeof hook?.command === 'string' ? hook.command : '');
        if (!commands.some((command) => isMidbrainHook({ command }))) {
          // An install that predates an event (e.g. SessionStart, #61) is
          // stale once any MidBrain hook is present.
          missingEvent = true;
          continue;
        }
        hasMidbrainHook = true;
        if (commands.some((command) => isLegacyHookCommand(command))) return false;
        if (!commands.some((command) => command === buildHookCommand(role))) return false;
      }
      if (!hasMidbrainHook) return true;
      if (missingEvent) return false;
      return (await shimStatus('codex')).fresh;
    } catch { return true; }
  }

  /**
   * Repair stale hooks: rewrite midbrain hook entries to the canonical shim
   * command and reinstall the shim when missing or stale. Dev-marked shim
   * bodies are preserved; content-compared writes keep mtimes stable.
   */
  async repairHooks() {
    const hp = hooksPath();
    let data;
    try {
      data = (await readJson(hp)) || {};
    } catch { return []; } // unreadable config: fail open, skip
    patchHooks(data);
    const shim = await installShim('codex', { mode: 'repair' });
    const wrote = await writeJsonIfChanged(hp, data);
    if (!wrote && !shim.written) return [];
    return ['  ~ Codex hooks repaired (stable Codex hook shim installed)'];
  }
}
