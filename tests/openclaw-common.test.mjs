/**
 * openclawTypedText (#117): a user message without the known text OpenClaw
 * adds. Inputs mirror OpenClaw 2026.9.6: its inbound time envelope, its
 * runtime-context delimiters (src/agents/internal-runtime-context.ts) and its
 * note on a resumed CLI session (CLI_SESSION_DRIFT_NOTE_PREFIXES).
 */

import { describe, it, expect } from "vitest";

import { openclawTypedText } from "../plugins/openclaw/common.mjs";

const BEGIN = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>";
const END = "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
const resumed = (changed) => "OpenClaw resumed this CLI session after prompt content changed. "
  + `Follow the current turn's instructions; changed=${changed}.`;

describe("openclawTypedText", () => {
  it("keeps only the typed line of a live agent_end prompt (seen 2026-10-16, #117)", () => {
    const live = [
      "[Fri 2026-10-16 12:02 GMT+2] Without tools: say your codename once more and the number 2, or NONE.",
      "",
      BEGIN,
      "## Media Generation Tasks",
      "- tool=image_generate; none",
      "- tool=video_generate; none",
      END,
    ].join("\n");
    expect(openclawTypedText(live)).toBe("Without tools: say your codename once more and the number 2, or NONE.");
  });

  it("removes the time envelope OpenClaw 2026.9.6 adds to every prompt", () => {
    expect(openclawTypedText("[Wed 2026-11-25 17:00 GMT-3] reply with just BASELINE")).toBe("reply with just BASELINE");
  });

  it("removes a context block placed before the prompt, and several blocks", () => {
    expect(openclawTypedText(`${BEGIN}\nctx\n${END}\n\n[Wed 2026-11-25 17:00 GMT-3] hello`)).toBe("hello");
    expect(openclawTypedText(`a\n${BEGIN}\nx\n${END}\nb\n${BEGIN}\ny\n${END}`)).toBe("a\nb");
  });

  it("removes an empty block and keeps what follows it", () => {
    expect(openclawTypedText(`${BEGIN}\n${END}\ntyped text`)).toBe("typed text");
  });

  it("removes an end line left over, as OpenClaw does", () => {
    expect(openclawTypedText(`typed text\n${END}`)).toBe("typed text");
  });

  it("keeps a begin line without an end line and everything after it: OpenClaw always writes both", () => {
    expect(openclawTypedText(`hello\n${BEGIN}\nunfinished context`)).toBe(`hello\n${BEGIN}\nunfinished context`);
  });

  it("keeps pasted code that contains a begin marker on its own line", () => {
    const pasted = `Why does this parser stop here?\n\nconst marker = [\n${BEGIN}\n];\nparse(marker);`;
    expect(openclawTypedText(pasted)).toBe(pasted);
  });

  it("removes a complete block and keeps a later begin line without an end line", () => {
    expect(openclawTypedText(`${BEGIN}\nruntime\n${END}\nsee this:\n${BEGIN}\nmore`))
      .toBe(`see this:\n${BEGIN}\nmore`);
  });

  it("returns empty text for a message that is only runtime context", () => {
    expect(openclawTypedText(`${BEGIN}\nOpenClaw runtime event.\n${END}`)).toBe("");
  });

  it.each(["system-prompt", "prompt-tools", "system-prompt,prompt-tools"])(
    "removes the resumed-session note (changed=%s), with and without an envelope (seen 2026-11-30)",
    (changed) => {
      const note = resumed(changed);
      expect(openclawTypedText(`${note}\n\n[Mon 2026-11-30 21:15 GMT-3] hello`)).toBe("hello");
      expect(openclawTypedText(`${note}\n\nhello`)).toBe("hello");
      expect(openclawTypedText(`${note}\r\n\r\nhello`)).toBe("hello");
    },
  );

  it("removes the resumed-session note before or after a context block", () => {
    const note = resumed("prompt-tools");
    expect(openclawTypedText(`${note}\n\n${BEGIN}\nctx\n${END}\n\n[Mon 2026-11-30 21:15 GMT-3] hello`)).toBe("hello");
    expect(openclawTypedText(`${BEGIN}\nctx\n${END}\n\n${note}\n\nhello`)).toBe("hello");
  });

  it("returns empty text for a message that is only the resumed-session note", () => {
    expect(openclawTypedText(resumed("prompt-tools"))).toBe("");
  });

  it("leaves typed text alone, including lookalikes", () => {
    for (const text of [
      "plain prompt",
      "[draft] my notes",
      "The marker <<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> is mid-line here",
      "see [Wed 2026-11-25 17:00 GMT-3] later in the line",
      "line one\n[Wed 2026-11-25 17:00 GMT-3] second line",
      `What does this mean? ${resumed("prompt-tools")}\n\nhello`,
      `${resumed("prompt-tools")} Why do I see this?`,
      `${resumed("prompt-tools")}\nWhy do I see this?`,
      `${resumed("something-else")}\n\nhello`,
      "OpenClaw resumed this CLI session after prompt content changed. Why?",
    ]) expect(openclawTypedText(text)).toBe(text);
  });
});
