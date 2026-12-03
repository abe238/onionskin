// Typing in an element that holds more than one text (a label in a `span` and then plain text; a label, a bold heading, a line break
// and then text), in a real browser with real key and mouse input. What the person does is an edit, or it is put back AND said:
//  - words typed in the plain text are an edit;
//  - the text after a label deleted is an edit that empties it; all of the part deleted (the label's element with it) is put back;
//  - a change that is more than text (it joins the heading and the text under it) is put back, and a line says so;
//  - Send right after such a change does not fail (the page's flush used to throw when a refused change set the version again).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import "../src/html-parser.js";
import { launch, until } from "./helpers/harness.mjs";
import { startViewerPage } from "./helpers/html-viewer/serve.mjs";

const MOD = process.platform === "darwin" ? "Meta" : "Control";
const STYLE = "body{font:15px/1.4 sans-serif;margin:12px}.cols{display:grid;grid-template-columns:1fr 1fr;gap:12px}.col{border:1px solid #ccc;padding:8px}.tag{display:block;font:600 12px/1 monospace;text-transform:uppercase;margin-bottom:8px}";
const A = "Plain text here for option one, long enough to wrap onto a second line in its column.";
const B = "Body text here for option two, under a bold heading and a line break.";
const MIXED = `<!doctype html><html lang="en"><head><title>T</title><style>${STYLE}</style></head><body><div class="cols"><div class="col" id="a"><span class="tag">A</span>${A}</div><div class="col" id="b"><span class="tag">B</span><b>Heading here</b><br>${B}</div></div><p id="tail">Tail line</p></body></html>`;

let demo;
let b;
before(async () => {
  demo = await startViewerPage({ mixed: { bytes: Buffer.from(MIXED) } });
  b = await launch();
});
after(async () => {
  await b?.close();
  demo?.close();
});

async function open() {
  const p = await b.page();
  await p.goto(demo.url("mixed"));
  await p.waitForFunction(() => window.__h && document.querySelector('[data-testid="html-viewer"]')?.dataset.phase === "ready", null, { timeout: 20000 });
  return p;
}
const nap = (ms = 350) => new Promise((r) => setTimeout(r, ms)); // a person's pause between the mouse and the key
/** Page coordinates of character `i` of the text node of frame element `sel` that starts with `starts`. */
const charAt = (p, sel, starts, i) =>
  p.evaluate(([sel, starts, i]) => {
    const f = document.querySelector('[data-testid="html-frame"]');
    const d = f.contentDocument;
    const w = d.createTreeWalker(d.querySelector(sel), NodeFilter.SHOW_TEXT);
    let t;
    while ((t = w.nextNode())) if (t.data.startsWith(starts)) break;
    const r = d.createRange();
    r.setStart(t, i);
    r.setEnd(t, i + 1);
    const bb = r.getBoundingClientRect();
    const fr = f.getBoundingClientRect();
    return { x: bb.left + fr.left + f.clientLeft, y: bb.top + fr.top + f.clientTop + bb.height / 2 };
  }, [sel, starts, i]);
/** What the frame element `sel` holds now: its child nodes as "tag:text" or "#text". */
const kids = (p, sel) =>
  p.evaluate((sel) => {
    const el = document.querySelector('[data-testid="html-frame"]').contentDocument.querySelector(sel);
    return [...el.childNodes].map((n) => (n.nodeType === 3 ? `#${n.data}` : `${n.tagName.toLowerCase()}:${n.textContent}`));
  }, sel);
const state = (p) => p.evaluate(() => ({ edits: window.__h.edits().map((e) => e.newText), blocked: window.__ev.blocked.map((e) => e.reason), hint: document.querySelector('[data-testid="html-hint"]')?.textContent ?? null }));

/** Selects from inside the bold heading of #b into the text under it, with the keyboard (a caret in the heading, Shift+Right). */
async function acrossHeading(p, pause) {
  const at = await charAt(p, "#b", "Heading", 8);
  await p.mouse.click(at.x + 1, at.y);
  if (pause) await nap();
  for (let i = 0; i < 10; i++) await p.keyboard.press("Shift+ArrowRight");
  if (pause) await nap();
}

test("words typed in the plain text after a label are an edit", async () => {
  const p = await open();
  for (const [sel, starts, text] of [["#a", "Plain", A], ["#b", "Body", B]]) {
    const at = await charAt(p, sel, starts, 5);
    await p.mouse.click(at.x + 1, at.y);
    await p.keyboard.type("XYZ");
    await until(async () => (await state(p)).edits.some((t) => t.includes("XYZ") && t.replace("XYZ", "") === text), `the typed words in ${sel} are an edit`);
  }
  assert.deepEqual((await state(p)).blocked, []);
  await p.close();
});

test("the text after a label deleted is an edit that empties it; all of the part deleted (the label's element with it) is put back and said", async () => {
  const p = await open();
  // only the text: a caret at its start, select to the end of the part, Delete
  let at = await charAt(p, "#a", "Plain", 0);
  await p.mouse.click(at.x - 0.5, at.y);
  await nap();
  await p.keyboard.press(`Shift+${MOD}+ArrowDown`);
  await nap();
  await p.keyboard.press("Backspace");
  await until(async () => (await state(p)).edits.length === 1, "the text is emptied").catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await state(p))} ${JSON.stringify(await kids(p, "#a"))}`));
  assert.deepEqual((await state(p)).edits, [""]);
  assert.equal((await kids(p, "#a"))[0], "span:A", "the label is as it was");
  assert.deepEqual((await state(p)).blocked, []);
  // the label and the text of the other part: select all of it, Delete. More than text, so it is put back, and a line says so
  const was = await kids(p, "#b");
  at = await charAt(p, "#b", "Body", 5);
  await p.mouse.click(at.x + 1, at.y);
  await nap();
  await p.keyboard.press(`${MOD}+a`);
  await nap();
  await p.keyboard.press("Backspace");
  await until(async () => (await state(p)).blocked.length === 1, "the deletion is refused");
  await until(async () => JSON.stringify(await kids(p, "#b")) === JSON.stringify(was), "the part is as it was");
  await until(async () => /^That change was put back/.test((await state(p)).hint || ""), "the line that says so is on screen");
  assert.deepEqual((await state(p)).edits, [""], "nothing more was recorded");
  await p.close();
});

test("a change that joins the heading and the text under it is put back, and a line says so", async () => {
  const p = await open();
  const was = await kids(p, "#b");
  await acrossHeading(p, true);
  await p.keyboard.press("Backspace");
  await until(async () => (await state(p)).blocked.length === 1, "the change is refused");
  await until(async () => JSON.stringify(await kids(p, "#b")) === JSON.stringify(was), "the part is as it was");
  const s = await state(p);
  assert.deepEqual(s.edits, [], "nothing was recorded");
  assert.match(s.hint || "", /^That change was put back/, "the line that says so is on screen");
  await nap(4800);
  assert.match((await state(p)).hint || "", /^That change was put back/, "and still is after the time a passing hint stays");
  await p.close();
});

test("Send right after a refused change does not fail: flush answers, and the refusal is said", async () => {
  const p = await open();
  await acrossHeading(p, false);
  await p.keyboard.press("Backspace"); // no pause: the view has not looked at the part yet
  const flushed = await p.evaluate(() => window.__h.flush().then(() => "ok", (e) => `threw: ${e.message}`));
  assert.equal(flushed, "ok");
  await until(async () => (await state(p)).blocked.length === 1, "the change is refused");
  assert.deepEqual((await state(p)).edits, []);
  await until(() => p.evaluate(() => document.querySelector('[data-testid="html-viewer"]')?.dataset.phase === "ready"), "the view is ready again");
  await until(async () => /^That change was put back/.test((await state(p)).hint || ""), "the line that says so is on screen once the view is back");
  assert.ok((await kids(p, "#b")).includes(`#${B}`), "the text is as it was");
  await p.close();
});

// ---- the same in the whole app: the real server, the real page, Send -------------------------------------------------------------
test("the whole app: the text after a label deleted shows as an unsent edit, and Send writes exactly that (the label stays in the file)", async () => {
  const fs = await import("node:fs");
  const { makeWorld, waitDoc } = await import("./helpers/harness.mjs");
  const q = (id) => `[data-testid="${id}"]`;
  const w = makeWorld({ ONIONSKIN_NO_SOFFICE: "1" });
  const page = await b.page();
  try {
    const made = w.doc("options.html");
    fs.writeFileSync(made, MIXED);
    const file = fs.realpathSync(made);
    await page.goto(await w.open(file));
    await waitDoc(page, q("html-frame"));
    await page.waitForFunction(() => document.querySelector('[data-testid="html-viewer"]')?.dataset.phase === "ready", null, { timeout: 30000 });
    const at = await charAt(page, "#a", "Plain", 0);
    await page.mouse.click(at.x - 0.5, at.y);
    await nap();
    await page.keyboard.press(`Shift+${MOD}+ArrowDown`);
    await nap();
    await page.keyboard.press("Backspace");
    await page.locator(q("html-edits-bar")).waitFor();
    assert.match(await page.locator(q("html-edits-bar")).textContent(), /1 unsent text edit/);
    assert.doesNotMatch(await page.locator("#send-hint").textContent(), /Nothing to send yet/);
    assert.equal(await page.locator(q("comment-card")).count(), 0, "no comment was opened: nothing was refused");
    await page.locator(q("send")).click();
    const want = MIXED.replace(`<span class="tag">A</span>${A}</div>`, '<span class="tag">A</span></div>');
    await until(() => fs.readFileSync(file, "utf8") === want, "the file holds the emptied part and nothing else changed").catch((e) => assert.fail(`${e.message}: ${fs.readFileSync(file, "utf8").slice(0, 900)}`));
    await until(async () => (await page.locator(q("html-edits-bar")).count()) === 0, "the edits are no longer unsent");
  } finally {
    await page.close();
    await w.cleanup();
  }
});

// ---- round two: what the adversarial review of the first fix found --------------------------------------------------------------
const NESTED = `<!doctype html><html lang="en"><head><title>N</title><style>${STYLE}</style></head><body><p id="n"><span id="lab"><b>X</b>Label</span>Body words that stay</p><p id="h">Shown first <span id="hid">secret middle</span> shown last</p><p id="ah">Seen first <span style="display:none">private draft</span> seen last</p><p id="t1">First tail line</p><p id="t2">Second tail line</p></body></html>`;
let demo2;
before(async () => {
  demo2 = await startViewerPage({ nested: { bytes: Buffer.from(NESTED) } });
});
after(() => demo2?.close());
async function openNested() {
  const p = await b.page();
  await p.goto(demo2.url("nested"));
  await p.waitForFunction(() => window.__h && document.querySelector('[data-testid="html-viewer"]')?.dataset.phase === "ready", null, { timeout: 20000 });
  return p;
}
/** The pending edits as [the source text the edited node holds in `src`, its new text]. */
async function editsOf(p, src = NESTED) {
  const H = await import("../src/html.js");
  const r = H.readHtml(Buffer.from(src));
  return (await p.evaluate(() => window.__h.edits().map((e) => [e.nodeId, e.newText]))).map(([id, text]) => [r.nodes[id]?.value ?? null, text]);
}

test("one label deleted next to other text empties that label, never its neighbor", async () => {
  const p = await openNested();
  const at = await charAt(p, "#n", "Label", 0);
  await p.mouse.click(at.x - 0.5, at.y); // the caret before "L"
  await nap();
  for (let i = 0; i < 5; i++) await p.keyboard.press("Shift+ArrowRight");
  await nap();
  await p.keyboard.press("Backspace");
  await until(async () => (await editsOf(p)).length + (await state(p)).blocked.length > 0, "the deletion is taken or refused");
  const edits = await editsOf(p);
  const s = await state(p);
  // taken: exactly the label is emptied. Refused: nothing recorded and the part as it was. Never Body emptied or moved.
  if (edits.length) assert.deepEqual(edits, [["Label", ""]], JSON.stringify(edits));
  else assert.equal(s.blocked.length, 1);
  assert.equal(await p.evaluate(() => document.querySelector('[data-testid="html-frame"]').contentDocument.querySelector("#n").lastChild.data), "Body words that stay");
  assert.ok(!edits.some(([base]) => base === "Body words that stay"), "the neighbor has no edit");
  await p.close();
});

test("text hidden in the view is never emptied by deleting the part around it", async () => {
  const H = await import("../src/html.js");
  const r = H.readHtml(Buffer.from(NESTED));
  const hid = r.nodes.find((x) => x.attrs?.some((a) => a.name === "id" && a.value === "hid")).__id;
  const p = await openNested();
  assert.equal(await p.evaluate((id) => window.__h.hide(id), hid), true);
  const at = await charAt(p, "#h", "Shown first", 3);
  await p.mouse.click(at.x + 1, at.y);
  await nap();
  await p.keyboard.press(`${MOD}+a`);
  await nap();
  await p.keyboard.press("Backspace");
  await until(async () => (await state(p)).blocked.length === 1, "the deletion is refused").catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await editsOf(p))}`));
  assert.deepEqual(await editsOf(p), [], "nothing is recorded: the hidden words stay in the file");
  assert.match((await state(p)).hint || "", /^That change was put back/);
  await p.close();
});

test("text the page itself does not display is never emptied by deleting the part around it", async () => {
  const p = await openNested();
  const at = await charAt(p, "#ah", "Seen first", 3);
  await p.mouse.click(at.x + 1, at.y);
  await nap();
  await p.keyboard.press(`${MOD}+a`);
  await nap();
  await p.keyboard.press("Backspace");
  await until(async () => (await state(p)).blocked.length === 1, "the deletion is refused").catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await editsOf(p))}`));
  assert.deepEqual(await editsOf(p), [], "nothing is recorded: the undisplayed words stay in the file");
  assert.equal(await p.evaluate(() => document.querySelector('[data-testid="html-frame"]').contentDocument.querySelector("#ah").textContent), "Seen first private draft seen last");
  assert.match((await state(p)).hint || "", /^That change was put back/);
  await p.close();
});

test("Send right after a refused change still carries what was typed in another part", async () => {
  const p = await open();
  // a refused change in #b (the heading joined with the text under it), then words in #tail at once, then flush at once: the view has
  // looked at neither part yet. #b comes first in the page, so it is refused before #tail is compared
  await acrossHeading(p, false);
  await p.keyboard.press("Backspace");
  const at = await charAt(p, "#tail", "Tail", 2);
  await p.mouse.click(at.x + 1, at.y, { clickCount: 3 });
  await p.keyboard.type("Kept words");
  const flushed = await p.evaluate(() => window.__h.flush().then(() => "ok", (e) => `threw: ${e.message}`));
  assert.equal(flushed, "ok");
  const edits = await editsOf(p, MIXED);
  assert.ok(edits.some(([base, text]) => base === "Tail line" && text === "Kept words"), `the words typed in the other part are an edit when flush answers: ${JSON.stringify(edits)}`);
  await until(() => p.evaluate(() => document.querySelector('[data-testid="html-viewer"]')?.dataset.phase === "ready"), "the view is ready again");
  await until(async () => (await p.evaluate(() => document.querySelector('[data-testid="html-frame"]').contentDocument.querySelector("#tail").textContent)) === "Kept words", "and they are shown again after the version was set again");
  assert.equal((await state(p)).blocked.length, 1);
  await p.close();
});
