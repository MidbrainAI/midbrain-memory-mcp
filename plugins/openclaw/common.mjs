/**
 * Removes the text OpenClaw is known to add to a user message (#117). Shared
 * by live capture (index.js) and the OpenClaw history reader.
 *
 * `agent_end` gives the prompt OpenClaw prepared for the model, so this is a
 * cleanup of known formats: text another plugin adds, for example, stays.
 * Removed:
 * - an inbound envelope with the time: "[Mon 2026-10-05 09:00 GMT+2] text";
 * - runtime context between <<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> and
 *   <<<END_OPENCLAW_INTERNAL_CONTEXT>>> lines, which OpenClaw itself marks
 *   "runtime context for the user request they follow, not user-authored
 *   text". It can sit inside the prompt or be a user message of its own;
 * - a note before the prompt when OpenClaw resumes a CLI session whose system
 *   prompt or tools changed.
 */

// OpenClaw's inbound envelope: "[Mon 2026-10-05 09:00 ...] text".
const TIMESTAMP_ENVELOPE = /^\[[^\]\n]*\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*\]\s*/;

// A delimited block: each delimiter on its own line, as OpenClaw writes it
// (buildRuntimeContextMessageContent always writes both). Only a complete block
// is removed: a begin line without an end line is the user's text (pasted code,
// for example), so it and everything after it stay. OpenClaw's own cleanup drops
// the rest of the text there because it hides context; this keeps what the user
// wrote. An end line left over is removed, as OpenClaw strips them. Not handled
// (OpenClaw does not write them today): nested blocks, and the legacy "OpenClaw
// runtime context (internal):" format.
const INTERNAL_CONTEXT_BLOCK =
  /(?:^|\r?\n)[ \t]*<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>[ \t]*\r?\n(?:[\s\S]*?\r?\n)?[ \t]*<<<END_OPENCLAW_INTERNAL_CONTEXT>>>[ \t]*(?=\r?\n|$)/g;
const LEFTOVER_END = /(?:^|\r?\n)[ \t]*<<<END_OPENCLAW_INTERNAL_CONTEXT>>>[ \t]*(?=\r?\n|$)/g;

// The three notes OpenClaw writes (its CLI_SESSION_DRIFT_NOTE_PREFIXES), each
// followed by a blank line, or alone when the turn has no text (an image).
const SESSION_RESUMED_NOTE =
  /^OpenClaw resumed this CLI session after prompt content changed\. Follow the current turn's instructions; changed=(?:system-prompt|prompt-tools|system-prompt,prompt-tools)\.(?:\r?\n\r?\n|$)/;

/** An OpenClaw user message without the known text OpenClaw adds to it. */
export function openclawTypedText(text) {
  return text.replace(INTERNAL_CONTEXT_BLOCK, "").replace(LEFTOVER_END, "").trim()
    .replace(SESSION_RESUMED_NOTE, "").trim()
    .replace(TIMESTAMP_ENVELOPE, "").trim();
}
