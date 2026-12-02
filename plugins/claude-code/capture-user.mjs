#!/usr/bin/env node
/**
 * Claude Code hook: UserPromptSubmit
 * Captures user prompts as episodic memory. Automatic procedural-knowledge
 * injection is disabled by default and only runs when explicitly opted in.
 *
 * Stdin JSON: { prompt: "...", session_id, cwd, ... }
 * Prompts Claude Code delivers itself (task notifications, subagent reports,
 * messages from other sessions or the coordinator) are saved with role "tool",
 * not as the user's; scheduled prompts look typed and are saved as "user".
 * Cursor also runs this hook (Third-Party Imports) with its own payload; that
 * run is skipped when the MidBrain Cursor hooks capture the turn (#100).
 * session_id and cwd are forwarded into episodic memory_metadata for scoping.
 * Stdout JSON (on opted-in PK match): { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "..." } }
 * Persona and profile are added once per session by the SessionStart hook
 * (session-context.mjs), not here.
 * Capture failures are non-fatal. Capture completes before finishHook(), whose
 * throttled self-update check may delay hook exit by up to UPDATE_FETCH_TIMEOUT_MS.
 *
 * Note: Claude Code does not provide conversation history in the hook payload,
 * so exclude_ids is always empty. The same PK entry may appear on subsequent
 * turns within one session. min_score=0.5 limits repetition to relevant entries.
 */

import {
  readStdinJSON, createApi, captureClientLabel, shouldWaitForKey, isNoKeyError, log, finishHook,
  cursorCapturesTurn,
} from "./common.mjs";
import { appendToSpool } from "../../shared/claude-spool.mjs";
import { buildCaptureMetadata } from "../../shared/capture-metadata.mjs";
import { formatPkContext, isPkInjectionEnabled } from "../../shared/pk-inject.mjs";

// UserPromptSubmit also runs on messages Claude Code delivers itself (#125):
// a background task's result, a background subagent's report, a message from
// another session or from the coordinator of a subagent. The hook input has no
// field for this, so the text is matched: each starts with its tag, sometimes
// after a sentence Claude Code adds (the transcript stores peer messages with
// it). They are saved with role "tool": nobody typed them, so they must not
// start a dream as the user's words, and Claude's reply keeps what it answered.
// A prompt someone types or pastes starting with one of these is saved as
// "tool" too.
const SELF_SENT_PREFIX = /^\s*(Another Claude session|The coordinator) sent a message(?: while you were working)?:\s*/;
const SELF_SENT_TAG = /^\s*<(task-notification|agent-message|cross-session-message)[\s>]/;

/** The kind of message Claude Code delivered itself, or null for a typed prompt. */
function selfSentPromptSource(prompt) {
  const prefix = SELF_SENT_PREFIX.exec(prompt);
  const tag = SELF_SENT_TAG.exec(prefix ? prompt.slice(prefix[0].length) : prompt);
  if (tag) return tag[1];
  if (!prefix) return null;
  return prefix[1] === "The coordinator" ? "coordinator-message" : "cross-session-message";
}

async function captureUser() {
  const input = await readStdinJSON();
  if (!input?.prompt) return;
  if (await cursorCapturesTurn(input)) {
    log.debug("CURSOR HOST: prompt left to the MidBrain Cursor hooks");
    return;
  }

  const client = await captureClientLabel();
  const metadata = buildCaptureMetadata({
    client,
    cwd: input.cwd,
    sessionId: input.session_id,
  });
  const promptSource = selfSentPromptSource(input.prompt);
  const role = promptSource ? "tool" : "user";
  if (promptSource) {
    metadata.prompt_source = promptSource;
    log.debug(`NOT TYPED: ${promptSource} saved with role tool`);
  }

  let api;
  try {
    api = await createApi(input.cwd, {
      waitForKey: shouldWaitForKey(client),
      clientLabel: client,
    });
  } catch (error) {
    // No key even after the bounded wait (issue #52): spool the opener to the
    // durable ~/.claude surface so a later authenticated server-start flush
    // recovers it, instead of dropping it.
    if (client === "nanoclaw" && isNoKeyError(error) && appendToSpool({
      text: input.prompt,
      role,
      memory_metadata: metadata,
    })) log.warn("NO KEY — spooling for recovery");
    return;
  }

  // Episodic capture must complete before default-off exits.
  await api.storeEpisodic(input.prompt, role, log, metadata);

  // Procedural context answers what the user asked, not a delivered message.
  if (promptSource || !isPkInjectionEnabled()) return;

  // Opt-in legacy PK injection — 2s timeout inside searchProcedural.
  const entries = await api.searchProcedural({ query: input.prompt, excludeIds: [] });
  if (entries.length > 0) {
    const ctx = formatPkContext(entries);
    log.debug(`PK: injected ${entries.length} entries ids=${entries.map((e) => e.id).join(",")}`);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: ctx,
      },
    }));
  }
}

try {
  await captureUser();
} catch { /* fail silently */ }

await finishHook(0);
