import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpdir } from "./helpers/zipbuild.js";

// A state folder saved by 1.0.4 must send exactly what 1.0.4 sent. Each case is a fresh state folder with a hand-written voice-guide.json
// in 1.0.4's shape, read by a fresh Node process (a server's first read: the store's in-memory guard copy starts empty), which builds a
// batch the way src/session.js does (guide: voiceGuide()). The expected strings are written out here, not computed by the code under test.
// Never touches ~/.onionskin: HOME and ONIONSKIN_STATE_DIR point into a temp folder, and no voice.md file is read.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = tmpdir();
after(() => fs.rmSync(root, { recursive: true, force: true }));

const TEXT = "## In short\nBe brief. Use plain words.\n\n## Humor\nNo jokes.";
const SHORT = "## In short\nBe brief. Use plain words.";
let n = 0;

/** What a batch built from a state folder holding `guide` (an object written as voice-guide.json, or null for no file) carries. */
function batchFrom(guide) {
  const state = path.join(root, `s${++n}`);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  if (guide) fs.writeFileSync(path.join(state, "voice-guide.json"), JSON.stringify(guide, null, 2) + "\n", { mode: 0o600 });
  const code = `
    import { buildBatch } from ${JSON.stringify(path.join(repo, "src/batch.js"))};
    import { voiceGuide } from ${JSON.stringify(path.join(repo, "src/voice-store.js"))};
    const b = buildBatch({ file: "/tmp/x/a.docx", format: "docx", baseSha: "a".repeat(64), note: "", comments: [], edits: [], guide: voiceGuide() });
    process.stdout.write(JSON.stringify({ has: Object.hasOwn(b.instructions, "voice_guide"), voice_guide: b.instructions.voice_guide ?? null }));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, ONIONSKIN_STATE_DIR: state, ONIONSKIN_VOICE_FILE: "" },
  });
  const raw = fs.existsSync(path.join(state, "voice-guide.json")) ? fs.readFileSync(path.join(state, "voice-guide.json"), "utf8") : null;
  return { ...JSON.parse(out), raw, wrote: guide ? JSON.stringify(guide, null, 2) + "\n" : null };
}

test("a 1.0.4 state folder sends exactly what 1.0.4 sent, and reading it changes nothing", () => {
  const cases = [
    // [what 1.0.4 saved, what its batch carried as voice_guide (null: no voice_guide field)]
    [null, null], // no guide saved
    [{ v: 1, text: TEXT, on: true }, TEXT], // no `send` field: the full guide, even though it has an "In short" section
    [{ v: 1, text: TEXT, on: true, send: "short" }, SHORT], // the short form, chosen in 1.0.4
    [{ v: 1, text: TEXT, on: false }, null], // switched off
    [{ v: 1, text: TEXT, on: false, send: "short" }, null], // switched off, short chosen: off is off
    [{ v: 1, text: "Write like a neighbor.", on: true, send: "short" }, "Write like a neighbor."], // short chosen, no "In short" section: the full guide
  ];
  for (const [guide, expected] of cases) {
    const got = batchFrom(guide);
    assert.equal(got.has, expected !== null, `voice_guide present for ${JSON.stringify(guide)}`);
    assert.equal(got.voice_guide, expected, JSON.stringify(guide));
    assert.equal(got.raw, got.wrote, "the stored file is left exactly as it was");
  }
});
