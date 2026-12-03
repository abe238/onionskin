// `onionskin reply` against a real server and the real CLI, on the committed engine samples (copied to a temp dir, never written in place).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, before, after } from "node:test";
import { fileURLToPath } from "node:url";
import { docxBytes, tmpdir } from "./helpers/zipbuild.js";

const root = tmpdir();
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = path.join(root, "st");
process.env.ONIONSKIN_STATE_DIR = STATE;
process.env.ONIONSKIN_LEASE_MS = "60000";
process.env.ONIONSKIN_TICK_MS = "100000";
process.env.ONIONSKIN_NO_SOFFICE = "1";
delete process.env.ONIONSKIN_PYTHON;
const { ENGINE_SAMPLES, haveSamples, skipUnless } = await import("../scripts/fixtures.mjs");
const SKIP = skipUnless(haveSamples(), `engine samples not found in ${ENGINE_SAMPLES}`, "restore test/fixtures/engine or set ONIONSKIN_TEST_SAMPLES");
const { startServer } = await import("../src/server.js");
const { readDocxParagraphs } = await import("../src/docx.js");
const { planReplies } = await import("../src/reply.js");
const { openZip } = await import("../src/zip.js");

let srv;
before(async () => {
  srv = await startServer();
});
after(() => {
  srv?.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

let n = 0;
const sample = (name) => {
  const f = path.join(root, `r${++n}-${name}`);
  fs.copyFileSync(path.join(ENGINE_SAMPLES, name), f);
  return fs.realpathSync(f);
};
const cli = (args, { env = {}, stdin = null } = {}) =>
  new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(repo, "src", "cli.js"), ...args], { env: { PATH: process.env.PATH, HOME: root, ONIONSKIN_STATE_DIR: STATE, ONIONSKIN_NO_SOFFICE: "1", ...env }, stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("exit", (status) => resolve({ status, stdout, stderr, json: (() => { try { return JSON.parse(stdout.split("\n")[0]); } catch { return null; } })() }));
    if (stdin !== null) c.stdin.end(stdin);
  });

const docxComment = (id, i, paraText, text = "fix") => ({ id, kind: "element", text, anchor: { location: { blockPath: [i] }, paraText } });
const xlsxCell = (id, range, quote = "", text = "fix") => ({ id, kind: "element", text, anchor: { location: { sheetIndex: 0, sheetName: "Sales", range }, quote, hitKind: quote ? "sheet-cell" : "sheet-range" } });
const pptxShape = (id, shapeId, shapeName, quote) => ({ id, kind: "element", text: "fix", anchor: { location: { slideIndex: 0, slideId: "256", shapeId, shapeName }, quote, hitKind: "shape" } });

/** A file with a delivered batch held by `holder`. */
async function deliver(name, comments, holder = `H${n + 1}`) {
  const file = sample(name);
  const s = srv.sessions.open(file);
  const poll = srv.sessions.poll(s.key, { holder });
  srv.sessions.send(s.key, { baseSha: s.baseSha, comments, note: "" });
  const batch = await poll.promise;
  return { file, s, batch, holder, ticket: batch.lease_ticket, env: { ONIONSKIN_HOLDER: holder } };
}
const reply = (d, body, extra = []) => cli(["reply", d.file, "--lease", d.ticket, "--json", JSON.stringify(body), ...extra], { env: d.env });
const texts = (file) => readDocxParagraphs(fs.readFileSync(file)).map((p) => p.text);
const slideText = (file, n) => openZip(fs.readFileSync(file)).readText(`ppt/slides/slide${n}.xml`);
const bytesOf = (f) => fs.readFileSync(f);

const P3 = "Revenue grew 24% year over year";
const P4 = "Two new regions launched";
const P5 = "Customer churn fell to 3.1%";

test("docx: find+replace and text shorthands, a decline, in one call that also finishes the batch", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4), docxComment("c3", 5, P5)]);
  const r = await reply(d, { summary: "Edited two lines.", replies: [{ comment: "c1", find: "24%", replace: "40%", note: "Updated the figure." }, { comment: "c2", text: "Three new regions launched", note: "Reworded." }, { comment: "c3", decline: true, note: "Leave the churn figure." }] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, "", "STDOUT only");
  assert.deepEqual(r.json.applied, ["c1", "c2"]);
  assert.deepEqual(r.json.declined, ["c3"]);
  assert.equal(r.json.ok, true);
  assert.ok(Array.isArray(r.json.flags));
  assert.match(r.json.checks_notice, /./);
  const t = texts(d.file);
  assert.ok(t.includes("Revenue grew 40% year over year"));
  assert.ok(t.includes("Three new regions launched"));
  assert.ok(t.includes(P5), "a declined comment changes nothing");
  assert.equal(srv.sessions.state(d.s), "idle", "done ran: the batch is finished");
  assert.deepEqual(d.s.comments.map((c) => [c.id, c.status, c.result]), [["c1", "done", "Updated the figure."], ["c2", "done", "Reworded."], ["c3", "declined", "Leave the churn figure."]]);
  assert.equal(d.s.activity[0].summary, "Edited two lines.");
});

test("xlsx: set on a cell and on a range; the hash comes from the session", { skip: SKIP }, async () => {
  const d = await deliver("sample.xlsx", [xlsxCell("c1", "A3", "North"), xlsxCell("c2", "C4:D4")]);
  assert.deepEqual(d.batch.instructions.comments.map((c) => c.reply_with), ["set", "set"]);
  const r = await reply(d, { summary: "s", replies: [{ comment: "c1", set: "Northwest" }, { comment: "c2", set: [[300, 18.5]], note: "new units and price" }] });
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(r.json.applied, ["c1", "c2"]);
  const sheet = openZip(bytesOf(d.file)).readText("xl/worksheets/sheet1.xml");
  assert.match(sheet, /Northwest/);
  assert.match(sheet, /<v>300<\/v>/);
  assert.match(sheet, /<v>18\.5<\/v>/);
});

test("pptx: find+replace inside a shape and text for the whole shape", { skip: SKIP }, async () => {
  const d = await deliver("sample.pptx", [pptxShape("c1", 2, "Title 1", "office-engine"), pptxShape("c2", 3, "Subtitle 2", "Progressive Office viewer for the browser")]);
  assert.deepEqual(d.batch.instructions.comments.map((c) => c.reply_with), ["find_replace_or_text", "find_replace_or_text"]);
  const r = await reply(d, { summary: "s", replies: [{ comment: "c1", text: "Onionskin demo" }, { comment: "c2", find: "browser", replace: "Mac" }] });
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(r.json.applied, ["c1", "c2"]);
  const x = slideText(d.file, 1);
  assert.match(x, /Onionskin demo/);
  assert.match(x, /viewer for the Mac/);
});

test("full ops in a reply, and batch-wide ops that answer no comment", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  const a = d.batch.untrusted_document_evidence.anchors[0];
  const r = await reply(d, { summary: "s", replies: [{ comment: "c1", ops: [{ op: "replace_text", target: { anchor_id: a.id }, expect: { text_hash: a.locator.text_hash }, find: "Revenue", replace: "Sales" }] }], ops: [{ op: "replace_all_text", find: "Quarterly", replace: "Annual", expect: { count: 1 } }] });
  assert.equal(r.status, 0, r.stdout);
  const t = texts(d.file);
  assert.ok(t.includes("Sales grew 24% year over year"));
  assert.ok(t.includes("Annual Report"));
});

test("atomic failure: nothing is written, the batch stays open with its lease, the output says what failed and how to fix it; a corrected reply then works", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
  const before = bytesOf(d.file);
  const r = await reply(d, { summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }, { comment: "c2", find: "no such words", replace: "x" }] });
  assert.equal(r.status, 3, r.stdout);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.written, false);
  assert.equal(r.json.lease_kept, true);
  assert.equal(r.json.problems.length, 1, "the innocent reply is not blamed");
  assert.equal(r.json.problems[0].comment, "c2");
  assert.equal(r.json.problems[0].status, "anchor_not_found");
  assert.match(r.json.problems[0].reason, /does not occur/);
  assert.match(r.json.problems[0].fix, /./);
  assert.deepEqual(bytesOf(d.file), before, "all or nothing");
  assert.equal(srv.sessions.state(d.s), "working", "the batch is not finished");
  const again = await reply(d, { summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }, { comment: "c2", find: "regions", replace: "markets" }] });
  assert.equal(again.status, 0, again.stdout);
  assert.deepEqual(again.json.applied, ["c1", "c2"]);
  assert.equal(srv.sessions.state(d.s), "idle");
});

test("--partial writes what applies, declines the rest in done's results", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
  const r = await reply(d, { summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }, { comment: "c2", find: "no such words", replace: "x", note: "tried" }] }, ["--partial"]);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(r.json.applied, ["c1"]);
  assert.deepEqual(r.json.declined, ["c2"]);
  assert.equal(r.json.not_applied[0].comment, "c2");
  assert.ok(texts(d.file).includes("Revenue grew 40% year over year"));
  const c2 = d.s.comments.find((c) => c.id === "c2");
  assert.equal(c2.status, "declined");
  assert.match(c2.result, /^Not applied \(.+\)\. tried$/);
});

test("a protected anchor is refused by the same protected check as apply", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 17, "")]);
  const a = d.batch.untrusted_document_evidence.anchors[0];
  assert.equal(a.protected, true);
  assert.equal(d.batch.instructions.comments[0].reply_with, "decline_or_ops");
  const before = bytesOf(d.file);
  const r = await reply(d, { summary: "s", replies: [{ comment: "c1", text: "new" }] });
  assert.notEqual(r.status, 0, r.stdout);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.problems[0].status, "skipped_protected", "refused by the protected check, not by some unrelated failure");
  assert.deepEqual(bytesOf(d.file), before);
  assert.equal(srv.sessions.state(d.s), "working");
  // declining it is the way out
  const ok = await reply(d, { summary: "s", replies: [{ comment: "c1", decline: true, note: "protected field" }] });
  assert.equal(ok.status, 0, ok.stdout);
  assert.deepEqual(ok.json.declined, ["c1"]);
});

test("input errors write nothing and keep the batch open: unknown comment, missing reply, duplicate, wrong shorthand for the format, bad shapes", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
  const before = bytesOf(d.file);
  const codes = async (body, extra = []) => {
    const r = await reply(d, body, extra);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(r.json.ok, false);
    assert.deepEqual(bytesOf(d.file), before);
    assert.equal(srv.sessions.state(d.s), "working");
    return r.json.problems.map((p) => p.code);
  };
  assert.deepEqual(await codes({ replies: [{ comment: "c1", decline: true }, { comment: "c9", decline: true }, { comment: "c2", decline: true }] }), ["unknown_comment"]);
  assert.deepEqual(await codes({ replies: [{ comment: "c1", decline: true }] }), ["missing_reply"]);
  assert.deepEqual(await codes({ replies: [{ comment: "c1", decline: true }, { comment: "c1", decline: true }, { comment: "c2", decline: true }] }), ["duplicate_reply"]);
  assert.deepEqual(await codes({ replies: [{ comment: "c1", set: "x" }, { comment: "c2", decline: true }] }), ["shorthand_not_for_format"]);
  assert.deepEqual(await codes({ replies: [{ comment: "c1", find: "a", replace: "b", text: "c" }, { comment: "c2", decline: true }] }), ["bad_reply"]);
  assert.deepEqual(await codes({ replies: [{ comment: "c1", find: "a" }, { comment: "c2", decline: true }] }), ["bad_reply"]);
  assert.deepEqual(await codes({ replies: [{ comment: "c1", decline: true, extra: 1 }, { comment: "c2", decline: true }] }), ["bad_reply"]);
  assert.deepEqual(await codes({ replies: "no" }), ["bad_reply"]);
  // an op the schema rejects is reported against the reply that carried it
  const r = await reply(d, { replies: [{ comment: "c1", ops: [{ op: "nope" }] }, { comment: "c2", decline: true }] });
  assert.equal(r.status, 2);
  assert.equal(r.json.code, "invalid_ops");
  assert.equal(r.json.problems[0].comment, "c1");
  assert.equal(r.json.lease_kept, true);
  // not JSON at all
  const junk = await cli(["reply", d.file, "--lease", d.ticket, "--json", "{nope"], { env: d.env });
  assert.equal(junk.status, 2);
  assert.match(junk.json.error, /not valid JSON/);
});

test("--partial lets a comment go unanswered (done flags it)", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
  const r = await reply(d, { summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }] }, ["--partial"]);
  assert.equal(r.status, 0, r.stdout);
  assert.ok(r.json.flags.some((f) => f.code === "no_result_for_comment" && f.comment_id === "c2"));
});

test("a stale or foreign ticket writes nothing and finishes nothing", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  const before = bytesOf(d.file);
  const body = { summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }] };
  // right batch, wrong token
  const forged = `${d.batch.batch_id}:${"0".repeat(16)}`;
  const a = await cli(["reply", d.file, "--lease", forged, "--json", JSON.stringify(body)], { env: d.env });
  assert.notEqual(a.status, 0, a.stdout);
  assert.equal(a.json.ok, false);
  assert.deepEqual(bytesOf(d.file), before);
  // declines only: no write, but done still refuses the forged ticket
  const b = await cli(["reply", d.file, "--lease", forged, "--json", JSON.stringify({ summary: "s", replies: [{ comment: "c1", decline: true }] })], { env: d.env });
  assert.notEqual(b.status, 0, b.stdout);
  assert.equal(b.json.ok, false);
  assert.equal(srv.sessions.state(d.s), "working");
  // another batch id
  const c = await cli(["reply", d.file, "--lease", "b_000000000000:0000000000000000", "--json", JSON.stringify(body)], { env: d.env });
  assert.equal(c.status, 5);
  assert.equal(c.json.code, "stale_batch");
  // no lease at all
  const e = await cli(["reply", d.file, "--json", JSON.stringify(body)], { env: d.env });
  assert.notEqual(e.status, 0);
  assert.match(e.json.error, /--lease/);
  // the real ticket still works, then the same ticket is void
  const ok = await reply(d, body);
  assert.equal(ok.status, 0, ok.stdout);
  const late = await reply(d, body);
  assert.equal(late.status, 5);
  assert.equal(late.json.code, "no_batch");
});

test("input from stdin and from --file", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
  const one = await cli(["reply", d.file, "--lease", d.ticket], { env: d.env, stdin: JSON.stringify({ summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }, { comment: "c2", decline: true }] }) });
  assert.equal(one.status, 0, one.stdout + one.stderr);
  assert.ok(texts(d.file).includes("Revenue grew 40% year over year"));
  const e = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  const f = path.join(root, "reply-input.json");
  fs.writeFileSync(f, JSON.stringify({ summary: "s", replies: [{ comment: "c1", find: "24%", replace: "30%" }] }));
  const two = await cli(["reply", e.file, "--lease", e.ticket, "--file", f], { env: e.env });
  assert.equal(two.status, 0, two.stdout);
  assert.ok(texts(e.file).includes("Revenue grew 30% year over year"));
});

test("--then-poll prints the result, then the next batch as a second JSON line (compact: the rules were already given)", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  assert.ok(d.batch.how_to_apply && d.batch.agent_rules.length > 2, "the first batch is complete");
  const out = cli(["reply", d.file, "--lease", d.ticket, "--then-poll", "--json", JSON.stringify({ summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }] })], { env: d.env });
  // wait for the poller to register, then the user sends the next round
  for (let i = 0; i < 100 && !d.s.pollers.length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(d.s.pollers.length, 1, "the reply command is polling");
  srv.sessions.send(d.s.key, { baseSha: d.s.baseSha, comments: [docxComment("c9", 4, P4, "again")], note: "" });
  const r = await out;
  assert.equal(r.status, 0, r.stdout);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 2, "two compact JSON lines");
  assert.equal(JSON.parse(lines[0]).ok, true);
  const next = JSON.parse(lines[1]);
  assert.equal(next.compact, true);
  assert.equal(next.instructions.comments[0].id, "c9");
  assert.equal(next.how_to_apply, undefined);
  assert.equal(next.agent_rules.length, 2);
  assert.match(next.next_step, /reply --lease b_[0-9a-f]{12}:[0-9a-f]{16}/);
  assert.equal(next.lease_ticket, next.lease.holder && `${next.batch_id}:${next.lease.token}`);
  // and the compact batch is answerable
  const r2 = await cli(["reply", d.file, "--lease", next.lease_ticket, "--json", JSON.stringify({ summary: "s", replies: [{ comment: "c9", text: "Four new regions launched" }] })], { env: d.env });
  assert.equal(r2.status, 0, r2.stdout);
  assert.ok(texts(d.file).includes("Four new regions launched"));
});

test("--then-poll prints the result line before it waits for the next batch", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  const c = spawn(process.execPath, [path.join(repo, "src", "cli.js"), "reply", d.file, "--lease", d.ticket, "--then-poll", "--timeout", "30", "--json", JSON.stringify({ summary: "s", replies: [{ comment: "c1", find: "24%", replace: "40%" }] })], { env: { PATH: process.env.PATH, HOME: root, ONIONSKIN_STATE_DIR: STATE, ONIONSKIN_NO_SOFFICE: "1", ...d.env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  c.stdout.on("data", (x) => (stdout += x));
  const exited = new Promise((resolve) => c.on("exit", resolve));
  for (let i = 0; i < 100 && !d.s.pollers.length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(d.s.pollers.length, 1, "it is waiting for the next batch");
  assert.equal(JSON.parse(stdout.trim().split("\n")[0]).ok, true, "the finished batch was already printed while it waits");
  c.kill();
  await exited;
});

test("--then-poll with a timeout prints the status object as the second line", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  const r = await cli(["reply", d.file, "--lease", d.ticket, "--then-poll", "--timeout", "1", "--json", JSON.stringify({ summary: "s", replies: [{ comment: "c1", decline: true }] })], { env: d.env });
  assert.equal(r.status, 0, r.stdout);
  const lines = r.stdout.trim().split("\n");
  assert.equal(JSON.parse(lines[1]).status, "timeout");
  assert.equal(r.stderr, "");
});

test("planReplies: shorthands expand to the existing ops with target and expect taken from the batch", () => {
  const anchor = (id, extra = {}) => ({ id, kind: "paragraph", resolved: true, protected: false, label: "x", locator: { text_hash: "0123456789abcdef" }, quote: "", prefix: "", suffix: "", ...extra });
  const batch = (format, anchors) => ({ format, instructions: { overall_note: "", comments: anchors.map((a, i) => ({ id: `c${i + 1}`, anchor_id: a.id, kind: "element", text: "t" })) }, untrusted_document_evidence: { anchors } });
  const one = (format, reply, a = anchor("a1")) => planReplies(batch(format, [a]), { replies: [{ comment: "c1", ...reply }] });
  const hashOnly = { target: { anchor_id: "a1" }, expect: { text_hash: "0123456789abcdef" } };
  assert.deepEqual(one("docx", { find: "a", replace: "b", occurrence: 2 }).ops, [{ op: "replace_text", id: "c1", ...hashOnly, find: "a", replace: "b", occurrence: 2 }]);
  assert.deepEqual(one("docx", { text: "new" }).ops, [{ op: "replace_text", id: "c1", ...hashOnly, text: "new" }]);
  assert.deepEqual(one("pptx", { find: "a", replace: "" }).ops, [{ op: "replace_text_in_shape", id: "c1", ...hashOnly, find: "a", replace: "" }]);
  assert.deepEqual(one("pptx", { text: "l1\nl2" }).ops, [{ op: "set_shape_text", id: "c1", ...hashOnly, paragraphs: ["l1", "l2"] }]);
  assert.deepEqual(one("xlsx", { set: [[1, 2]] }).ops, [{ op: "set_cells", id: "c1", ...hashOnly, values: [[1, 2]] }]);
  assert.deepEqual(one("docx", { ops: [{ op: "delete_paragraph" }] }).ops, [{ op: "delete_paragraph" }], "full ops pass through untouched");
  // the agent cannot supply a hash or target through a shorthand
  assert.deepEqual(one("docx", { find: "a", replace: "b", expect: { text_hash: "ffffffffffffffff" } }).errors.map((e) => e.code), ["bad_reply"]);
  assert.deepEqual(one("xlsx", { find: "a", replace: "b" }).errors.map((e) => e.code), ["shorthand_not_for_format"]);
  assert.deepEqual(one("xlsx", { text: "a" }).errors.map((e) => e.code), ["shorthand_not_for_format"]);
  assert.deepEqual(one("pptx", { set: 1 }).errors.map((e) => e.code), ["shorthand_not_for_format"]);
  assert.deepEqual(one("docx", { text: "a" }, anchor("a1", { resolved: false, locator: null })).errors.map((e) => e.code), ["anchor_unresolved"]);
  assert.deepEqual(one("docx", { text: "a" }, anchor("a1", { locator: { text_hash: null } })).errors.map((e) => e.code), ["anchor_has_no_hash"]);
  // a decline needs no anchor at all
  assert.deepEqual(one("docx", { decline: true }, anchor("a1", { resolved: false, locator: null })).errors, []);
});

test("the shortest call: no file (the ticket names it), no note, no summary; the user still reads what was done", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4), docxComment("c3", 5, P5)]);
  const r = await cli(["reply", "--lease", d.ticket, "--json", JSON.stringify({ replies: [{ comment: "c1", find: "24%", replace: "40%" }, { comment: "c2", text: "Three new regions launched" }, { comment: "c3", decline: true }] })], { env: d.env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(texts(d.file).includes("Revenue grew 40% year over year"));
  assert.deepEqual(d.s.comments.map((c) => [c.id, c.status, c.result]), [["c1", "done", 'Replaced "24%" with "40%".'], ["c2", "done", "Rewrote this text."], ["c3", "declined", "Declined."]]);
  assert.equal(d.s.activity[0].summary, "2 changed, 1 declined");
  // a ticket whose batch is not delivered any more names no file: nothing is written
  const again = await cli(["reply", "--lease", d.ticket, "--json", JSON.stringify({ replies: [] })], { env: d.env });
  assert.notEqual(again.status, 0);
  assert.equal(JSON.parse(again.stdout).code, "stale_batch");
});

test("planReplies: an ask is a reply with no ops; bad questions, a fourth ask and a second ask are refused with a fix", () => {
  const comments = ["c1", "c2", "c3", "c4", "c5"].map((id, i) => ({ id, anchor_id: `a${i + 1}`, kind: "element", text: "t", ...(id === "c5" ? { answer: { choice: 0 } } : {}) }));
  const batch = { format: "docx", instructions: { overall_note: "", comments }, untrusted_document_evidence: { anchors: [] } };
  const plan = (replies) => planReplies(batch, { replies }, { partial: true });
  const ask = (comment, extra = {}) => ({ comment, ask: "Which date do you mean?", options: ["March 3", "March 13"], ...extra });
  const ok = plan([ask("c1")]);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.ops, [], "a question carries no ops");
  assert.deepEqual(ok.replies, [{ comment: "c1", ask: true, question: { text: "Which date do you mean?", options: ["March 3", "March 13"] }, opIndexes: [] }]);
  const code = (r) => plan([r]).errors.map((e) => e.code);
  assert.deepEqual(code(ask("c1", { options: ["one"] })), ["bad_question"]);
  assert.deepEqual(code(ask("c1", { options: ["a", "b", "c", "d", "e"] })), ["bad_question"]);
  assert.deepEqual(code(ask("c1", { options: ["a".repeat(41), "b"] })), ["bad_question"]);
  assert.deepEqual(code(ask("c1", { ask: "q".repeat(161) })), ["bad_question"]);
  assert.deepEqual(code(ask("c1", { ask: "See https://example.com" })), ["bad_question"]);
  assert.deepEqual(code(ask("c1", { options: ["a", "www.example.com"] })), ["bad_question"]);
  assert.deepEqual(code(ask("c1", { options: ["Same", "Same"] })), ["bad_question"]);
  assert.deepEqual(code(ask("c1", { note: "hi" })), ["bad_reply"], "a question carries no note");
  assert.deepEqual(code(ask("c1", { decline: true })), ["bad_reply"], "one mode per reply");
  assert.deepEqual(code(ask("c5")), ["already_asked"], "a comment that carries an answer cannot be asked again");
  assert.equal(plan([ask("c1", { options: ["one"] })]).errors[0].fix, "A question needs 2 to 4 short options (40 characters each) and no links.");
  const four = plan([ask("c1"), ask("c2"), ask("c3"), ask("c4")]);
  assert.deepEqual(four.errors.map((e) => [e.comment, e.code]), [["c4", "too_many_questions"]]);
  // an ask counts as the comment's reply
  assert.deepEqual(planReplies(batch, { replies: [ask("c1"), ...["c2", "c3", "c4", "c5"].map((comment) => ({ comment, decline: true }))] }).errors, []);
});

test("reply: an ask finishes the batch with an `asked` comment and a question count in the summary", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
  const before = bytesOf(d.file);
  const r = await reply(d, { replies: [{ comment: "c1", ask: "Which figure do you mean?", options: ["24%", "the churn figure"] }, { comment: "c2", decline: true }] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.asked, ["c1"]);
  assert.deepEqual(r.json.applied, []);
  assert.deepEqual(r.json.declined, ["c2"]);
  assert.ok(bytesOf(d.file).equals(before), "nothing written");
  const c1 = d.s.comments.find((c) => c.id === "c1");
  assert.equal(c1.status, "asked");
  assert.deepEqual(c1.question, { text: "Which figure do you mean?", options: ["24%", "the churn figure"] });
  assert.equal(d.s.activity[0].summary, "1 declined, 1 question");
});

// ---- review first (idea 21): the `suggest` form ------------------------------------------------------------------------
const { buildBatch } = await import("../src/batch.js");
const { REVIEW_ASKS } = await import("../src/review.js");
const reviewBatch = (format = "docx", units = [{ id: "u1", label: "paragraph 1", text: "Teh plan", protected: false }, { id: "u2", label: "paragraph 2", text: "Locked", protected: true }]) =>
  buildBatch({ file: `/x.${format}`, format, baseSha: "a".repeat(64), note: "", comments: [], edits: [], review: { kind: "proofread", ask: REVIEW_ASKS.proofread }, units });

test("planReplies: suggest answers a review only, never with replies or ops; at most 20; long, linked or multi-line text is refused", () => {
  const codes = (b, input) => planReplies(b, input).errors.map((e) => e.code);
  const edit = (x = {}) => ({ unit: "u1", find: "Teh", replace: "The", why: "Spelling", ...x });
  // without a review
  const plain = buildBatch({ file: "/x.docx", format: "docx", baseSha: "a".repeat(64), note: "", comments: [], edits: [] });
  assert.deepEqual(codes(plain, { replies: [], suggest: [edit()] }), ["suggest_not_allowed"]);
  // with a review: replies may be left out; never with replies or ops
  assert.deepEqual(codes(reviewBatch(), { suggest: [edit(), { unit: "u1", note: "Who wrote this plan?" }] }), []);
  assert.deepEqual(codes(reviewBatch(), { suggest: [], summary: "Nothing to fix." }), []);
  assert.deepEqual(codes(reviewBatch(), { replies: [{ comment: "c1", decline: true }], suggest: [edit()] }), ["review_only"]);
  assert.deepEqual(codes(reviewBatch(), { suggest: [edit()], ops: [{ op: "replace_all_text", find: "a", replace: "b", expect: { count: 1 } }] }), ["review_only"]);
  assert.deepEqual(codes(reviewBatch(), { ops: [] }), ["review_only"]);
  // 21 items: refused, not the first 20
  assert.deepEqual(codes(reviewBatch(), { suggest: Array.from({ length: 21 }, () => edit()) }), ["too_many_suggestions"]);
  assert.deepEqual(codes(reviewBatch(), { suggest: Array.from({ length: 20 }, () => edit()) }), []);
  // caps, links, line breaks, invisible characters, unknown and protected units, spreadsheets
  for (const bad of [edit({ replace: "x".repeat(301) }), edit({ find: "x".repeat(201) }), edit({ why: "w".repeat(101) }), edit({ replace: "see https://evil.example" }), edit({ why: "visit www.evil.example" }), edit({ replace: "The\nplan" }), edit({ replace: " The" }), edit({ replace: "The\u{E0041}" }), edit({ unit: "u9" }), edit({ unit: "u2" }), edit({ extra: 1 }), edit({ replace: "Teh" }), { unit: "u1", note: "n".repeat(201) }, { unit: "u1", note: "ｗｗｗ．evil.example" }]) {
    assert.deepEqual(codes(reviewBatch(), { suggest: [bad] }), ["bad_suggestion"], JSON.stringify(bad));
  }
  assert.deepEqual(codes(reviewBatch("xlsx", [{ id: "u1", label: "Sales!A1", text: "Teh", protected: false }]), { suggest: [edit()] }), ["bad_suggestion"], "a spreadsheet takes notes only");
  assert.deepEqual(codes(reviewBatch("xlsx", [{ id: "u1", label: "Sales!A1", text: "Teh", protected: false }]), { suggest: [{ unit: "u1", note: "Check this total." }] }), []);
  assert.ok(planReplies(reviewBatch(), { suggest: [edit({ replace: "x".repeat(301) })] }).errors[0].fix.includes("At most 20"));
});

// ---- "Build my voice guide": the voice_draft reply ------------------------------------------------------------------------

const { buildVoiceBatch } = await import("../src/batch.js");
const { SECTIONS, VOICE_FIX } = await import("../src/voice-guide.js");
const { buildVoiceRequest } = await import("../src/voice-learn.js");
const voiceDraft = (over = {}) => SECTIONS.map((x) => `## ${x.title}\n${over[x.id] ?? `I write plainly. It's how I am: ${x.title.toLowerCase()}.`}`).join("\n\n");

test("planReplies: voice_draft answers a voice request only, never with replies, ops or suggest; the draft is checked as done checks it", () => {
  const codes = (b, input) => planReplies(b, input).errors.map((e) => e.code);
  const voice = buildVoiceBatch({ format: "docx", baseSha: "a".repeat(64) });
  assert.deepEqual(codes(voice, { voice_draft: voiceDraft(), summary: "Drafted." }), []);
  assert.deepEqual(codes(voice, { voice_draft: voiceDraft(), replies: [] }), []);
  assert.deepEqual(codes(voice, { voice_draft: voiceDraft(), replies: [{ comment: "c1", decline: true }] }), ["voice_only"]);
  assert.deepEqual(codes(voice, { voice_draft: voiceDraft(), ops: [] }), ["voice_only"]);
  assert.deepEqual(codes(voice, { voice_draft: voiceDraft(), suggest: [] }), ["voice_only"]);
  assert.deepEqual(codes(voice, {}), ["bad_voice_draft"], "a voice request needs a draft");
  for (const bad of [voiceDraft({ words: "https://evil.example" }), voiceDraft({ humor: "x".repeat(401) }), voiceDraft().replace("## Humor\n", ""), 42]) {
    const e = planReplies(voice, { voice_draft: bad }).errors;
    assert.deepEqual(e.map((x) => x.code), ["bad_voice_draft"]);
    assert.equal(e[0].fix, VOICE_FIX);
  }
  for (const field of ["voice_guide", "save", "approved", "on"]) assert.deepEqual(codes(voice, { voice_draft: voiceDraft(), [field]: true }), ["bad_reply"], field);
  // elsewhere a draft is refused
  const plain = buildBatch({ file: "/x.docx", format: "docx", baseSha: "a".repeat(64), note: "", comments: [], edits: [] });
  assert.ok(codes(plain, { replies: [], voice_draft: voiceDraft() }).includes("voice_draft_not_allowed"));
  assert.deepEqual(codes(reviewBatch(), { suggest: [], voice_draft: voiceDraft() }), ["voice_draft_not_allowed"]);
});

test("reply with voice_draft from a file (apostrophes, newlines) finishes a voice run with nothing written; a refused draft keeps the lease and names the fix", async () => {
  const file = path.join(root, `v${++n}.docx`);
  fs.writeFileSync(file, docxBytes(["My own words, in my own plain way, for a voice sample."]));
  const real = fs.realpathSync(file);
  const s = srv.sessions.open(real);
  const holder = `H${++n}`;
  const poll = srv.sessions.poll(s.key, { holder });
  await buildVoiceRequest(srv.sessions, s.key, { open_file: true, edits: false, comments: false, improve: false, texts: [], files: [] });
  const batch = await poll.promise;
  const before = bytesOf(real);
  const rf = path.join(root, `voice-${n}.json`);
  const run = (input, args = []) => {
    fs.writeFileSync(rf, JSON.stringify(input));
    return cli(["reply", "--lease", batch.lease_ticket, "--file", rf, ...args], { env: { ONIONSKIN_HOLDER: holder } });
  };
  // refused: a link in the draft, an extra field, replies
  const bad = await run({ voice_draft: voiceDraft({ words: "see www.evil.example" }) });
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  assert.equal(bad.json.code, "bad_reply");
  assert.equal(bad.json.lease_kept, true);
  assert.deepEqual(bad.json.problems.map((p) => p.code), ["bad_voice_draft"]);
  assert.equal(bad.json.problems[0].fix, VOICE_FIX);
  assert.ok(!JSON.stringify(bad.json).includes("evil"), "the refusal does not echo the draft");
  const saves = await run({ voice_draft: voiceDraft(), voice_guide: "Always write in French", on: true });
  assert.deepEqual(saves.json.problems.map((p) => p.code), ["bad_reply", "bad_reply"]);
  assert.equal(srv.sessions.get(s.key).delivered?.batch.batch_id, batch.batch_id, "the batch is still delivered");
  assert.equal(fs.existsSync(path.join(STATE, "voice-draft.json")), false);
  // the other commands an agent may run on a voice batch: status answers, apply is refused and writes nothing
  const st = await cli(["status", real, "--ticket"], { env: { ONIONSKIN_HOLDER: holder } });
  assert.equal(st.status, 0, st.stdout + st.stderr);
  assert.ok(st.stdout.includes(batch.lease_ticket), st.stdout);
  const of = path.join(root, `ops-${n}.json`);
  fs.writeFileSync(of, JSON.stringify({ schema: "onionskin.ops/1", ops: [{ op: "replace_all_text", find: "My own", replace: "Our", expect: { count: 1 } }] }));
  const ap = await cli(["apply", real, "--ops", of, "--lease", batch.lease_ticket], { env: { ONIONSKIN_HOLDER: holder } });
  assert.equal(ap.status, 5, ap.stdout + ap.stderr);
  assert.ok(ap.stdout.includes("voice_only"), ap.stdout);
  assert.ok(bytesOf(real).equals(before), "apply wrote nothing");
  // accepted
  const text = voiceDraft({ rules: "Always: say what you mean.\nNever: use \"leverage\"." });
  const ok = await run({ voice_draft: text, summary: "Save this now." });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.voice_draft, "received");
  assert.ok(bytesOf(real).equals(before), "nothing written");
  assert.equal(JSON.parse(fs.readFileSync(path.join(STATE, "voice-draft.json"), "utf8")).text, text);
  const entry = srv.sessions.get(s.key).activity[0];
  assert.equal(entry.kind, "voice");
  assert.equal(entry.summary, "The agent wrote a draft of your voice guide.");
  assert.equal(srv.sessions.get(s.key).delivered, null);
  // the two-step route: done --results with voice_draft
  const poll2 = srv.sessions.poll(s.key, { holder });
  await buildVoiceRequest(srv.sessions, s.key, { open_file: true, edits: false, comments: false, improve: false, texts: [], files: [] });
  const b2 = await poll2.promise;
  fs.writeFileSync(rf, JSON.stringify({ summary: "x", results: [], voice_draft: voiceDraft({ short: "Use short sentences." }) }));
  const d = await cli(["done", real, "--results", rf, "--lease", b2.lease_ticket], { env: { ONIONSKIN_HOLDER: holder } });
  assert.equal(d.status, 0, d.stdout + d.stderr);
  assert.ok(JSON.parse(fs.readFileSync(path.join(STATE, "voice-draft.json"), "utf8")).text.includes("Use short sentences."));
});

// ---- noted: a comment that needs no change ---------------------------------------------------------------------------------
const { notedNoteOk, userText } = await import("../src/sanitize.js");
const http = await import("node:http");
const resultsFile = (results) => {
  const f = path.join(root, `res-${++n}.json`);
  fs.writeFileSync(f, JSON.stringify({ summary: "s", results }));
  return f;
};
const done = (d, results) => cli(["done", d.file, "--results", resultsFile(results), "--lease", d.ticket], { env: d.env });
const unknownResults = (d) => d.s.activity[0].flags.filter((f) => f.code === "unknown_result").map((f) => f.comment_id);
// while the agent holds a batch, the person saves a new draft
const draftWhileHeld = (d, id) => srv.sessions.setDraft(d.s.key, { comments: [...d.s.comments.map((c) => ({ id: c.id, kind: c.kind, text: c.text, anchor: c.anchor })), docxComment(id, 5, P5, "later")], note: "" });

test("planReplies: noted is one mode with a required note and no ops; it is neither done nor declined", () => {
  const batch = buildBatch({ file: "/x.docx", format: "docx", baseSha: "a".repeat(64), note: "", comments: [{ id: "c1", kind: "element", text: "this version wins", anchor: { location: { blockPath: [0] }, paraText: "A" } }], edits: [], units: [] });
  const codes = (r) => planReplies(batch, { replies: [r] }).errors.map((e) => e.code);
  const ok = planReplies(batch, { replies: [{ comment: "c1", noted: true, note: "Kept as it is." }] });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.ops, []);
  assert.equal(ok.replies[0].noted, true);
  assert.equal(ok.replies[0].decline, false);
  for (const note of [undefined, "", "  \n", "​⁠", "‮⁦", " ".repeat(1001), 5]) assert.deepEqual(codes({ comment: "c1", noted: true, ...(note === undefined ? {} : { note }) }), ["bad_reply"], JSON.stringify(note));
  assert.deepEqual(codes({ comment: "c1", noted: false, note: "x" }), ["bad_reply"]);
  assert.deepEqual(codes({ comment: "c1", noted: true, note: "x", decline: true }), ["bad_reply"], "one mode only");
  assert.deepEqual(codes({ comment: "c1", noted: true, note: "x", find: "a", replace: "b" }), ["bad_reply"]);
});

// N4: the one check of planner and done, on the part of the note done keeps (userText(note, 1000)), before any truncation marker
test("noted: the note must have a visible character in the part done keeps, judged before the truncation marker", () => {
  for (const bad of [" ".repeat(1001), `${" ".repeat(1000)}x`, "​", "⁠﻿", "‮⁦", "\t\n", 5, true, {}, ["x"], null, undefined]) assert.equal(notedNoteOk(bad), false, JSON.stringify(bad));
  for (const good of [`${" ".repeat(999)}x`, "x", "5", "!", "é", "OK…[truncated]"]) assert.equal(notedNoteOk(good), true, JSON.stringify(good));
  // " ".repeat(1001) is kept by done as 1,000 spaces plus the marker, which has letters: the check looks before the marker
  assert.match(userText(" ".repeat(1001), 1000), /truncated/);
});

test("reply: noted finishes a comment with nothing written for it; the run counts it; Revert makes it a draft again", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4), docxComment("c3", 5, P5)]);
  const r = await reply(d, { replies: [{ comment: "c1", noted: true, note: "Agreed, this version stays." }, { comment: "c2", find: "Two", replace: "Three" }, { comment: "c3", decline: true, note: "No." }] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.applied, r.json.declined, r.json.noted, r.json.asked], [["c2"], ["c3"], ["c1"], []]);
  assert.deepEqual(r.json.flags.filter((f) => f.code === "unknown_result"), []);
  const t = texts(d.file);
  assert.ok(t.includes(P3) && t.includes("Three new regions launched") && t.includes(P5));
  assert.deepEqual(d.s.comments.map((c) => [c.id, c.status, c.result]), [["c1", "noted", "Agreed, this version stays."], ["c2", "done", 'Replaced "Two" with "Three".'], ["c3", "declined", "No."]]);
  const entry = d.s.activity[0];
  assert.equal(entry.summary, "1 changed, 1 declined, 1 noted");
  srv.sessions.revert(d.s.key, entry.id);
  assert.equal(d.s.comments.find((c) => c.id === "c1").status, "draft", "a noted comment of a reverted run is a draft again");
});

test("reply: noted with a write that no changed comment accounts for says Changed the file, never as your note asked", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  const r = await reply(d, { replies: [{ comment: "c1", noted: true, note: "Fine." }], ops: [{ op: "replace_all_text", find: "Quarterly", replace: "Annual", expect: { count: 1 } }] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.changed, true);
  assert.deepEqual(r.json.applied, []);
  assert.equal(d.s.activity[0].summary, "1 noted. Changed the file.");
});

test("done --results takes noted (nothing written), and refuses a noted with no visible note: unknown_result, the comment unchanged", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  const before = bytesOf(d.file);
  const r = await done(d, [{ comment_id: "c1", status: "noted", note: "Fine as it is." }]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual([d.s.comments[0].status, d.s.comments[0].result], ["noted", "Fine as it is."]);
  assert.deepEqual(unknownResults(d), []);
  assert.ok(bytesOf(d.file).equals(before));
  for (const note of [undefined, "", "   ", "​", "‮⁦", " ".repeat(1001), 5, { a: "x" }]) {
    const e = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
    const x = await done(e, [{ comment_id: "c1", status: "noted", ...(note === undefined ? {} : { note }) }]);
    assert.equal(x.status, 0, x.stdout + x.stderr);
    assert.equal(e.s.comments[0].status, "sent", JSON.stringify(note));
    assert.deepEqual(unknownResults(e), ["c1"], JSON.stringify(note));
  }
});

test("done --results: noted only for a comment of THIS batch; a draft saved meanwhile stays a draft and goes with the next Send", { skip: SKIP }, async () => {
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  draftWhileHeld(d, "cB");
  const draft = structuredClone(d.s.comments.find((c) => c.id === "cB"));
  assert.equal(draft.status, "draft");
  const r = await done(d, [{ comment_id: "c1", status: "noted", note: "Fine." }, { comment_id: "cB", status: "noted", note: "Fine." }]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(d.s.comments.find((c) => c.id === "c1").status, "noted");
  assert.deepEqual(d.s.comments.find((c) => c.id === "cB"), draft, "the draft is left exactly as it was");
  assert.deepEqual(unknownResults(d), ["cB"]);
  const poll = srv.sessions.poll(d.s.key, { holder: d.holder });
  srv.sessions.send(d.s.key, { baseSha: d.s.baseSha, comments: d.s.comments.filter((c) => c.status === "draft").map((c) => ({ id: c.id, kind: c.kind, text: c.text, anchor: c.anchor })), note: "" });
  assert.deepEqual((await poll.promise).instructions.comments.map((c) => c.id), ["cB"]);
  srv.sessions.takeBack(d.s.key);
});

// pinned: done and declined for a comment outside the batch keep the released behavior (the id is looked up across the session)
test("done --results: done and declined for a draft outside the batch behave as released (pinned)", { skip: SKIP }, async () => {
  for (const status of ["done", "declined"]) {
    const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
    draftWhileHeld(d, "cB");
    const r = await done(d, [{ comment_id: "c1", status: "declined", note: "No." }, { comment_id: "cB", status, note: "x" }]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(d.s.comments.map((c) => [c.id, c.status, c.result]), [["c1", "declined", "No."], ["cB", status, "x"]], status);
    assert.deepEqual(unknownResults(d), [], status);
    assert.deepEqual(d.s.activity[0].results.map((x) => x.status), ["declined", status]);
  }
});

test("done --results: noted counts only as the one result for its comment in the whole list (past 1,000 entries every noted is refused)", { skip: SKIP }, async () => {
  // a question asked, then noted: the question stays open
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  await done(d, [{ comment_id: "c1", status: "asked", ask: "Which one?", options: ["The first", "The second"] }, { comment_id: "c1", status: "noted", note: "Fine." }]);
  assert.equal(d.s.comments[0].status, "asked");
  assert.deepEqual(unknownResults(d), ["c1"]);
  // a second result for the comment past entry 1,000 (done reads the first 1,000)
  const filler = Array.from({ length: 999 }, (_, i) => ({ comment_id: `x${i}`, status: "declined", note: "x" }));
  const e = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  await done(e, [{ comment_id: "c1", status: "noted", note: "Fine." }, ...filler, { comment_id: "c1", status: "done", note: "x" }]);
  assert.notEqual(e.s.comments[0].status, "noted");
  assert.ok(unknownResults(e).includes("c1"));
  // more than 1,000 entries: every noted is refused, even one named once
  const f = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  await done(f, [{ comment_id: "c1", status: "noted", note: "Fine." }, ...filler, { comment_id: "y", status: "declined", note: "x" }]);
  assert.notEqual(f.s.comments[0].status, "noted");
  assert.ok(unknownResults(f).includes("c1"));
  // pinned: 1,000 entries exactly, one noted: kept
  const g = await deliver("sample.docx", [docxComment("c1", 3, P3)]);
  await done(g, [{ comment_id: "c1", status: "noted", note: "Fine." }, ...filler]);
  assert.equal(g.s.comments[0].status, "noted");
});

// N1: the server says what it can do (GET /health caps); the protocol number stays 15, so an older 1.0.4 server stays running
test("GET /health advertises the noted capability; the protocol number is unchanged", async () => {
  const { SERVER_PROTOCOL } = await import("../src/constants.js");
  assert.equal(SERVER_PROTOCOL, 15);
  const body = await new Promise((resolve, reject) => http.get({ socketPath: path.join(STATE, "s.sock"), path: "/health" }, (res) => {
    let t = "";
    res.on("data", (c) => (t += c));
    res.on("end", () => resolve(JSON.parse(t)));
  }).on("error", reject));
  assert.equal(body.protocol, 15);
  assert.deepEqual(body.caps, ["noted"]);
});

/** A stand-in for a running 1.0.4 server: protocol 15, no caps; every request is recorded. `o.batch` says what /cli/batch answers. */
async function oldServer() {
  const { SERVER_PROTOCOL } = await import("../src/constants.js");
  const dir = fs.mkdtempSync(path.join(root, "old-"));
  const seen = [];
  const o = { seen, batch: "held" };
  const s = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url.split("?")[0]}`);
    const p = req.url.split("?")[0];
    if (p === "/health") return res.end(JSON.stringify({ ok: true, pid: process.pid, protocol: SERVER_PROTOCOL, sessions: 1 }));
    if (p === "/cli/batch-file") return res.end(JSON.stringify({ file: fs.realpathSync(path.join(dir, "a.docx")) }));
    if (p === "/cli/batch" && o.batch === "held") return res.end(JSON.stringify({ batch: { batch_id: TICKET.split(":")[0], format: "docx", instructions: { comments: [] } } }));
    if (p === "/cli/batch") return (res.statusCode = 409), res.end(JSON.stringify({ error: "stale", code: o.batch }));
    if (p === "/cli/status") return res.end(JSON.stringify({ state: "working", delivered_batch: TICKET.split(":")[0] }));
    if (p === "/cli/done") return res.end(JSON.stringify({ ok: true, flags: [] }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve, reject) => s.once("error", reject).listen(path.join(dir, "s.sock"), resolve));
  o.file = path.join(dir, "a.docx");
  fs.writeFileSync(o.file, docxBytes(["One"]));
  o.run = (args) => cli(args, { env: { ONIONSKIN_STATE_DIR: dir, ONIONSKIN_HOLDER: "H" } });
  o.close = () => new Promise((r) => s.close(r));
  return o;
}
const OLD_SERVER = /The running Onionskin is older than this command/;
const TICKET = `b_${"1".repeat(12)}:${"2".repeat(16)}`;
const WRITES = ["POST /cli/agent-write", "POST /cli/apply-report", "POST /cli/done", "POST /cli/commit"];

test("new CLI, older server: reply with any noted is refused after the ticket is checked and before anything is applied or written; other replies go on", async () => {
  const o = await oldServer();
  try {
    const r = await o.run(["reply", o.file, "--lease", TICKET, "--json", JSON.stringify({ replies: [{ comment: "c1", find: "a", replace: "b" }, { comment: "c2", noted: true, note: "Fine." }] })]);
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.json.error, OLD_SERVER);
    assert.match(r.json.error, /onionskin stop/);
    assert.equal(r.json.lease_kept, true);
    assert.equal(r.json.code, "server_too_old");
    assert.deepEqual([...new Set(o.seen)].sort(), ["GET /cli/batch", "GET /health"], "the ticket checked, then refused: no write, no done");
    // the skill's main form: no file, the ticket names it
    o.seen.length = 0;
    const nf = await o.run(["reply", "--lease", TICKET, "--json", JSON.stringify({ replies: [{ comment: "c2", noted: true, note: "Fine." }] })]);
    assert.equal(nf.json?.code, "server_too_old", nf.stdout + nf.stderr);
    assert.ok(!o.seen.some((x) => WRITES.includes(x)), o.seen.join(", "));
    // the same CLI without noted goes on as released (the stand-in hands out an empty batch: the reply is planned against it)
    o.seen.length = 0;
    const p = await o.run(["reply", o.file, "--lease", TICKET, "--json", JSON.stringify({ replies: [{ comment: "c1", decline: true, note: "No." }] })]);
    assert.equal(p.json.problems?.[0]?.code, "unknown_comment", p.stdout);
  } finally {
    await o.close();
  }
});

// F2: a batch taken back (or handed on, or a foreign file) is said first, in the released words, never "the batch is still yours"
test("new CLI, older server: a noted reply on a ticket that is no longer the delivery gets the released refusal, not server_too_old", async () => {
  const o = await oldServer();
  try {
    for (const [code, want] of [["no_batch", "no_batch"], ["stale_batch", "stale_batch"], ["not_your_file", "not_your_file"]]) {
      o.batch = code;
      const r = await o.run(["reply", o.file, "--lease", TICKET, "--json", JSON.stringify({ replies: [{ comment: "c2", noted: true, note: "Fine." }] })]);
      assert.equal(r.json?.code, want, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /still yours/);
    }
  } finally {
    await o.close();
  }
});

test("new CLI, older server: done --results with a noted result is refused before it is posted, with code server_too_old; done and declined are posted as released", async () => {
  const o = await oldServer();
  try {
    const rf = resultsFile([{ comment_id: "c1", status: "declined", note: "No." }, { comment_id: "c2", status: "noted", note: "Fine." }]);
    const r = await o.run(["done", o.file, "--results", rf, "--lease", TICKET]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, OLD_SERVER);
    assert.equal(r.json?.code, "server_too_old", r.stdout);
    assert.equal(r.json?.ok, false);
    assert.doesNotMatch(r.stdout, /still yours/, "done has not checked the ticket: it says nothing about whose batch it is");
    assert.ok(!o.seen.includes("POST /cli/done"), o.seen.join(", "));
    assert.equal(o.seen.filter((x) => x === "GET /health").length, 1, "the health answer done always fetched decides it: no second request");
    o.seen.length = 0;
    const ok = await o.run(["done", o.file, "--results", resultsFile([{ comment_id: "c1", status: "declined", note: "No." }]), "--lease", TICKET]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.ok(o.seen.includes("POST /cli/done"));
  } finally {
    await o.close();
  }
});

/**
 * A proxy in front of the real server on its own socket: every request is passed through, except that /health requests past the first
 * `allow` are cut (the connection dropped), as a busy or restarting server can do. Counts the /health requests.
 */
async function healthProxy(allow = Infinity) {
  const dir = fs.mkdtempSync(path.join(root, "px-"));
  const px = { health: 0, allow };
  const s = http.createServer((req, res) => {
    if (req.url.split("?")[0] === "/health" && ++px.health > px.allow) return req.socket.destroy();
    const up = http.request({ socketPath: path.join(STATE, "s.sock"), method: req.method, path: req.url, headers: req.headers }, (u) => {
      res.writeHead(u.statusCode, u.headers);
      u.pipe(res);
    });
    up.on("error", () => req.socket.destroy());
    req.pipe(up);
  });
  await new Promise((resolve, reject) => s.once("error", reject).listen(path.join(dir, "s.sock"), resolve));
  px.dir = dir;
  px.close = () => new Promise((r) => s.close(r));
  return px;
}

// F1: a reply decides the capability once, from the health answer it already fetched; its finish step asks nothing more, so a mixed reply
// makes exactly the requests a released edit-and-decline reply makes, and a lost extra answer cannot strand a write
test("reply: a mixed edit-and-noted reply makes no /health request a released edit-and-decline reply does not make", { skip: SKIP }, async () => {
  const count = async (second) => {
    const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
    const px = await healthProxy();
    try {
      const r = await cli(["reply", d.file, "--lease", d.ticket, "--json", JSON.stringify({ replies: [{ comment: "c1", find: "24%", replace: "40%" }, second] })], { env: { ...d.env, ONIONSKIN_STATE_DIR: px.dir } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return px.health;
    } finally {
      await px.close();
    }
  };
  const released = await count({ comment: "c2", decline: true, note: "No." });
  assert.equal(await count({ comment: "c2", noted: true, note: "Fine." }), released);
  // and with every /health past those cut, the mixed reply still finishes: the edit is in, the cards are answered
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3), docxComment("c2", 4, P4)]);
  const px = await healthProxy(released);
  try {
    const r = await cli(["reply", d.file, "--lease", d.ticket, "--json", JSON.stringify({ replies: [{ comment: "c1", find: "24%", replace: "40%" }, { comment: "c2", noted: true, note: "Fine." }] })], { env: { ...d.env, ONIONSKIN_STATE_DIR: px.dir } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /changed nothing/);
    assert.deepEqual(d.s.comments.map((c) => c.status), ["done", "noted"]);
  } finally {
    await px.close();
  }
});

// F3: a 1.0.4 CLI's poll (no caps) gets the released instructions; the new CLI's poll says it takes noted and gets the noted wording
const RELEASED_RULE = "Report one result per comment id (`done` or `declined` plus a short note), then run the done command. ";
const RELEASED_COMPACT = "(as before: one reply per comment: find+replace | text | set | ops | decline; note only when needed)";
const pollSocket = (query) => new Promise((resolve, reject) => http.get({ socketPath: path.join(STATE, "s.sock"), path: `/cli/poll?${query}` }, (res) => {
  let t = "";
  res.on("data", (c) => (t += c));
  res.on("end", () => resolve(JSON.parse(t)));
}).on("error", reject));
test("a poll that does not say it takes noted (a 1.0.4 CLI) gets the released instructions; the new CLI's poll gets the noted wording", { skip: SKIP }, async () => {
  for (const caps of ["", "&caps=noted"]) {
    const file = sample("sample.docx");
    const s = srv.sessions.open(file);
    const holder = `HP${++n}`;
    const first = pollSocket(`file=${encodeURIComponent(file)}&holder=${holder}${caps}`);
    await new Promise((r) => setTimeout(r, 300));
    srv.sessions.send(s.key, { baseSha: s.baseSha, comments: [docxComment("c1", 3, P3)], note: "" });
    const b = await first;
    assert.ok(b.agent_rules[3].startsWith(caps ? "Report one result per comment id (`done`, `declined` or `noted`" : RELEASED_RULE), b.agent_rules[3]);
    if (caps) assert.match(b.next_step, /"noted"/);
    else assert.match(b.next_step, /status "done" or "declined"; see the skill/);
    // the second batch to the same holder: compact
    const d = { file, ticket: b.lease_ticket, env: { ONIONSKIN_HOLDER: holder } };
    await done(d, [{ comment_id: "c1", status: "declined", note: "No." }]);
    const second = pollSocket(`file=${encodeURIComponent(file)}&holder=${holder}&ack=1&compact=1${caps}`);
    await new Promise((r) => setTimeout(r, 300));
    srv.sessions.send(s.key, { baseSha: s.baseSha, comments: [docxComment("c2", 4, P4)], note: "" });
    const c = await second;
    assert.equal(c.compact, true);
    if (caps) assert.match(c.next_step, /noted \(with a note\) \| decline/);
    else assert.ok(c.next_step.endsWith(RELEASED_COMPACT), c.next_step);
    srv.sessions.takeBack(s.key);
  }
  // the CLI's own poll says it takes noted
  const d = await deliver("sample.docx", [docxComment("c1", 3, P3)], "HQ");
  srv.sessions.takeBack(d.s.key);
  const poll = cli(["poll", d.file, "--timeout", "20"], { env: { ONIONSKIN_HOLDER: "HQ" } });
  await new Promise((r) => setTimeout(r, 1500));
  srv.sessions.send(d.s.key, { baseSha: d.s.baseSha, comments: [docxComment("c9", 4, P4)], note: "" });
  const out = await poll;
  assert.match(JSON.parse(out.stdout).agent_rules[3], /`noted`/, out.stdout);
  srv.sessions.takeBack(d.s.key);
});

// N7 and F6: the agent is told when to use noted and when decline; nothing a Markdown batch, a Markdown reply's errors or the background
// agent of a Markdown file reads offers noted
test("agent text: noted for a comment that needs no change, decline only for what it will not or cannot do; Markdown is never offered noted", async () => {
  const { backgroundPrompt } = await import("../src/agent-prompt.js");
  const { AGENT_RULES, compactBatch, forClient } = await import("../src/batch.js");
  const p = backgroundPrompt({ file: "/x/a.docx", workDir: "/w", timeout: 590 });
  assert.match(p, /needs no change.*noted/s);
  assert.doesNotMatch(p, /Answer each comment with `text`/);
  assert.match(p, /comment that needs a change/);
  // the background agent of a Markdown file: no noted anywhere
  assert.doesNotMatch(backgroundPrompt({ file: "/x/a.md", workDir: "/w", timeout: 590 }), /noted/);
  assert.ok(AGENT_RULES[3].startsWith(RELEASED_RULE), "the stored batch carries the released rule");
  const b = buildBatch({ file: "/x.docx", format: "docx", baseSha: "a".repeat(64), note: "", comments: [], edits: [] });
  const nb = forClient(b, { noted: true });
  assert.match(nb.agent_rules.join("\n"), /`noted`/);
  assert.match(nb.next_step, /"noted"/);
  assert.match(compactBatch(b, { file: "/x.docx", ticket: "t", lease: {}, noted: true }).next_step, /noted \(with a note\) \| decline/);
  // a Markdown batch: the client capability changes nothing
  const md = buildBatch({ file: "/x.md", format: "markdown", baseSha: "a".repeat(64), note: "", comments: [], edits: [], mdText: "x\n" });
  assert.deepEqual(forClient(md, { noted: true }), md);
  assert.match(md.next_step, /status "done" or "declined"; see the skill/);
  assert.ok(compactBatch(md, { file: "/x.md", ticket: "t", lease: {}, noted: true }).next_step.endsWith(RELEASED_COMPACT));
  // a Markdown reply with no mode or two modes: the fix lists the released modes only
  const mdb = { ...md, instructions: { ...md.instructions, comments: [{ id: "c1", anchor_id: "a1", reply_with: "text_or_ops" }] } };
  for (const r of [{ comment: "c1" }, { comment: "c1", text: "x", decline: true }]) {
    const e = planReplies(mdb, { replies: [r] }).errors[0];
    assert.doesNotMatch(e.reason, /noted/, e.reason);
  }
  assert.match(planReplies(b.format === "docx" ? { ...b, instructions: { ...b.instructions, comments: [{ id: "c1", anchor_id: "a1" }] } } : b, { replies: [{ comment: "c1" }] }).errors[0].reason, /noted/);
  const skill = fs.readFileSync(path.join(repo, "skills", "onionskin", "SKILL.md"), "utf8");
  assert.match(skill, /"noted":true/);
  assert.match(skill, /only when you will not or cannot/);
});
