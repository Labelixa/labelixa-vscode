/**
 * CORE smoke test of the VS Code extension.
 *
 * tests/test_vscode_eklentisi.py starts a real uvicorn and points this
 * script at it — the same pattern as the Node SDK. No mocked responses:
 * if the API contract drifts, the published extension does not rot
 * silently; it breaks here.
 *
 * `extension.js` is NOT part of this run: the `vscode` module exists only
 * inside the extension host. That is a deliberate boundary — that file is
 * glue only and carries no decisions.
 *
 * CommonJS (the extension host loads CJS), so no top-level `await`: the
 * asynchronous part lives in `main()`.
 */
"use strict";

const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const core = require("../core.js");

const baseUrl = process.argv[2];
assert.ok(baseUrl, "usage: node smoke.js http://127.0.0.1:PORT");

const ZPL = "^XA^FO20,20^A0N,30^FDVSCODE^FS^XZ";
// One sample per printer language. Each prints at least one label and
// carries one line the language does not know, so the same text serves
// the preview and the lint. The EPL sample prints TWO labels (two `P1`).
const SAMPLES = {
  epl: { code: 'N\nq400\nZZ9,9\nA20,20,0,3,1,1,N,"ONE"\nP1\nN\nA20,20,0,3,1,1,N,"TWO"\nP1\n',
         rule: "EPL1001", line: 3, labels: 2 },
  tspl: { code: 'SIZE 50 mm,30 mm\nGAP 2 mm,0\nCLS\nFROB 1\nTEXT 20,20,"3",0,1,1,"HELLO"\nPRINT 1\n',
          rule: "TSP1001", line: 4, labels: 1 },
  cpcl: { code: "! 0 200 200 210 1\nFROB 1\nTEXT 4 0 30 40 HELLO\nPRINT\n",
          rule: "CPC1001", line: 2, labels: 1 },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GAP = 450;                       // anonymous rate limit 3/s

// ─────────────────────────────────────────── block lookup (pure logic) ──

function blockTests() {
  const text = "^XA^FDone^FS^XZ\n\n^XA^FDtwo^FS^XZ";

  assert.equal(core.blockAt(text, text.indexOf("one")).body, "^XA^FDone^FS^XZ");
  assert.equal(core.blockAt(text, text.indexOf("two")).body, "^XA^FDtwo^FS^XZ");
  assert.equal(core.blockAt(text, 0).body, "^XA^FDone^FS^XZ");

  // Gap BETWEEN blocks -> null. Picking the nearest one would let the user
  // look at ANOTHER label while believing they are editing it.
  assert.equal(core.blockAt(text, text.indexOf("\n\n") + 1), null,
               "invented a block from the gap");

  // Right AFTER ^XZ is still that label: the user has just typed ^XZ.
  assert.equal(core.blockAt(text, text.indexOf("^XZ") + 3).body,
               "^XA^FDone^FS^XZ");

  // A second ^XA RESTARTS the block (same as the engine). Treating the first
  // ^XA as the start would send commands the printer never prints.
  const nested = "^XA^FDdropped^FS^XA^FDvalid^FS^XZ";
  const b = core.blockAt(nested, nested.indexOf("valid"));
  assert.equal(b.body, "^XA^FDvalid^FS^XZ");
  assert.ok(!b.body.includes("dropped"), "dropped commands entered the body");

  // Lower case: the engine upper-cases command codes, so do we.
  const lower = "^xa^fdlower^fs^xz";
  assert.equal(core.blockAt(lower, 5).body, lower);

  // An unterminated block is NOT dropped but flagged closed=false. The
  // engine does not print it; the extension sees the flag and says
  // "^XZ missing" instead of showing an empty preview.
  const partial = "^XA^FDtyping";
  const p = core.blockAt(partial, partial.length);
  assert.equal(p.closed, false);
  assert.equal(p.body, partial);
}

// ─────────────────────── which request a preview is (pure logic) ──

function languageTests() {
  for (const id of ["zpl", "epl", "tspl", "cpcl"]) assert.ok(core.isSupported(id), id);
  for (const id of ["plaintext", "json", "", undefined, "toString"]) {
    assert.ok(!core.isSupported(id), `claimed to handle ${id}`);
  }
  assert.equal(core.previewPlan("plaintext", "N\nP1\n", 0), null);

  // ZPL keeps its rules: the block under the cursor, or a sentence.
  const zpl = "^XA^FDone^FS^XZ\n\n^XA^FDtwo^FS^XZ";
  assert.deepEqual(core.previewPlan("zpl", zpl, zpl.indexOf("two")),
                   { language: "zpl", body: "^XA^FDtwo^FS^XZ" });
  assert.ok(core.previewPlan("zpl", zpl, zpl.indexOf("\n\n") + 1).message.includes("^XA"));
  assert.ok(core.previewPlan("zpl", "^XA^FDtyping", 5).message.includes("^XZ"));

  // EPL/TSPL/CPCL send the WHOLE file wherever the cursor is: set-up lines
  // above a label belong to it, so a cut-out block would not be the label
  // the printer prints.
  for (const [id, sample] of Object.entries(SAMPLES)) {
    for (const offset of [0, sample.code.length]) {
      assert.deepEqual(core.previewPlan(id, sample.code, offset),
                       { language: id, body: sample.code });
    }
    // A blank file sends nothing: the API would answer 400.
    const blank = core.previewPlan(id, "  \n", 0);
    assert.ok(blank.message.includes(core.PRINTER_LANGUAGES[id]), blank.message);
    assert.equal(blank.body, undefined);
  }

  // The title names the language and the fixed density; a multi-label file
  // says which label is shown, a single-label file does not invent a count.
  assert.equal(core.previewTitle("zpl", 1), "Labelixa preview");
  assert.equal(core.previewTitle("epl", 1), "Labelixa preview: EPL (203 dpi)");
  assert.equal(core.previewTitle("tspl", 3), "Labelixa preview: TSPL, label 1 of 3 (203 dpi)");

  assert.equal(core.LANGUAGE_RENDER_PATH("cpcl", 0), "/v1/cpcl/render?index=0");
  assert.equal(core.LANGUAGE_DIAGNOSTICS_PATH("epl"), "/v1/epl/diagnostics");
}

// The dispatch: which client call each language makes, and with what. A
// recording client stands in for the network here; the real endpoints are
// exercised in `languageEndpointTests`.
async function dispatchTests() {
  const calls = [];
  const fake = {
    renderPng: async (...a) => { calls.push(["renderPng", ...a]); return new Uint8Array([1]); },
    renderLanguagePng: async (...a) => {
      calls.push(["renderLanguagePng", ...a]);
      return { png: new Uint8Array([2]), labelCount: 2 };
    },
    diagnostics: async (...a) => { calls.push(["diagnostics", ...a]); return { diagnostics: [] }; },
    languageDiagnostics: async (...a) => {
      calls.push(["languageDiagnostics", ...a]);
      return { diagnostics: [] };
    },
  };
  const size = { dpmm: 12, widthIn: 2, heightIn: 1, lintOnSave: true };

  const z = await core.runPreview(fake, { language: "zpl", body: "^XA^XZ" }, size);
  assert.deepEqual(calls.pop(), ["renderPng", "^XA^XZ", { dpmm: 12, widthIn: 2, heightIn: 1 }]);
  assert.equal(z.title, "Labelixa preview");

  // The size settings are NOT passed on for the other languages.
  const e = await core.runPreview(fake, { language: "epl", body: "N\nP1\n" }, size);
  assert.deepEqual(calls.pop(), ["renderLanguagePng", "epl", "N\nP1\n"]);
  assert.equal(e.title, "Labelixa preview: EPL, label 1 of 2 (203 dpi)");
  assert.deepEqual([...e.png], [2]);

  await core.runLint(fake, "zpl", "^XA^XZ", size);
  assert.deepEqual(calls.pop(), ["diagnostics", "^XA^XZ", { dpmm: 12, widthIn: 2, heightIn: 1 }]);
  await core.runLint(fake, "tspl", "CLS\n", size);
  assert.deepEqual(calls.pop(), ["languageDiagnostics", "tspl", "CLS\n"]);

  // A blank EPL/TSPL/CPCL file is not sent at all (the API answers 400 to
  // an empty body, which would greet a new file with an error).
  assert.deepEqual(await core.runLint(fake, "cpcl", " \n", size), { diagnostics: [] });
  assert.equal(calls.length, 0, "a blank file was sent");

  // The label count header: a missing or unreadable value means 1.
  const count = async (headers) => {
    const fetch = async () => new Response(new Uint8Array([1]), { status: 200, headers });
    return (await new core.Client({ baseUrl, fetch }).renderLanguagePng("epl", "N")).labelCount;
  };
  assert.equal(await count({ "X-Label-Count": "4" }), 4);
  assert.equal(await count({}), 1);
  assert.equal(await count({ "X-Label-Count": "many" }), 1);
  assert.equal(await count({ "X-Label-Count": "0" }), 1);
}

// ─────────────────────────────── finding -> editor range (0-based) ──

function rangeTests() {
  // The server is 1-BASED, VS Code wants 0-BASED. Passing through unchanged
  // would put every marker one line down and one column right.
  assert.deepEqual(core.toRange({ line: 2, col: 1, end_line: 2, end_col: 4 }),
                   { line: 1, col: 0, endLine: 1, endCol: 3 });

  // Without an end the start is used; an invented width would claim a
  // precision that does not exist.
  assert.deepEqual(core.toRange({ line: 1, col: 5 }),
                   { line: 0, col: 4, endLine: 0, endCol: 4 });

  assert.equal(core.severity("error"), 0);
  assert.equal(core.severity("warning"), 1);
  assert.equal(core.severity("info"), 2);
  // Unknown severity falls back to WARNING: neither hidden nor exaggerated.
  assert.equal(core.severity("apocalypse"), 1);
}

// ────────────────────────────────── quick-fix, hover, preview page ──

function quickfixTests() {
  const ok = core.quickfixEdit(
    { quickfix: { baslik: "Add ^FS", offset: 3, end_offset: 3, yeni: "^FS" } }, 10);
  assert.deepEqual(ok, { start: 3, end: 3, newText: "^FS", title: "Add ^FS" });

  // No quickfix -> no action offered.
  assert.equal(core.quickfixEdit({ code: "ZPL1001" }, 10), null);

  // An offset PAST the linted text is refused. VS Code would throw while
  // applying such an edit, and a thrown edit reads to the user as "the
  // quick-fix silently did nothing".
  assert.equal(core.quickfixEdit(
    { quickfix: { baslik: "x", offset: 0, end_offset: 99, yeni: "a" } }, 10), null);

  // A title-less fix is NOT offered: the user cannot read what they accept.
  assert.equal(core.quickfixEdit(
    { quickfix: { offset: 0, end_offset: 1, yeni: "a" } }, 10), null);

  // prepareFindings carries the fix through and falls back for the message.
  const prepared = core.prepareFindings(
    { diagnostics: [{ line: 1, col: 1, code: "ZPL1001", severity: "error" }] }, 5);
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].message, "ZPL1001");   // no `mesaj` -> code
  assert.equal(prepared[0].severity, 0);
  assert.equal(prepared[0].fix, null);
  assert.equal(prepared[0].url, null);          // no `url` -> no link

  // A rule page address is carried through; anything that is not http(s)
  // is dropped (the value comes from the network and becomes a link).
  const linked = core.prepareFindings({ diagnostics: [
    { line: 1, col: 1, code: "ZPL2001", severity: "warning",
      url: "https://labelixa.com/zpl/rules/ZPL2001" },
    { line: 1, col: 1, code: "ZPL2001", severity: "warning",
      url: "javascript:alert(1)" },
  ] }, 5);
  assert.equal(linked[0].url, "https://labelixa.com/zpl/rules/ZPL2001");
  assert.equal(linked[1].url, null);
}

function hoverTests() {
  const text = "^XA\n^FO50,50^FDx^FS\n^XZ";
  // Anywhere ON the code answers the code: the caret and both letters.
  const at = text.indexOf("^FO");
  assert.equal(core.commandAt(text, at), "FO");
  assert.equal(core.commandAt(text, at + 1), "FO");
  assert.equal(core.commandAt(text, at + 2), "FO");
  // A PARAMETER answers null. Saying "^FO" over the number 50 would suggest
  // the number itself is documented.
  assert.equal(core.commandAt(text, at + 3), null);
  // `~` commands count too.
  assert.equal(core.commandAt("~JC", 1), "JC");

  const list = [{ kod: "FO", ad: "Field Origin", aciklama: "Sets the origin.",
                  format: "^FOx,y", parametreler: [], destekleniyor: true },
                { kod: "JC", ad: "Calibrate", destekleniyor: false }];
  const md = core.hoverMarkdown(list, "FO");
  assert.ok(md.includes("Field Origin") && md.includes("^FOx,y"));
  // An unrendered command SAYS so — otherwise the user learns it from a
  // blank label instead.
  assert.ok(core.hoverMarkdown(list, "JC").includes("Not rendered"));
  // Unknown code -> no hover box at all; an empty box reads as
  // "documented, nothing to say".
  assert.equal(core.hoverMarkdown(list, "ZZ"), null);
}

function previewPageTest() {
  const html = core.previewHtml("data:image/png;base64,AAA", 'a"<b>');
  assert.ok(html.includes("image-rendering:pixelated"));
  assert.ok(!html.includes("<b>"), "title was not neutralised");
}

async function debounceTest() {
  let calls = 0;
  const f = core.debounce(() => { calls += 1; }, 30);
  f(); f(); f();
  await sleep(80);
  // Three keystrokes, ONE request: without this the anonymous 3/s limit
  // would answer typing with 429s.
  assert.equal(calls, 1, `debounce fired ${calls} times`);
}

// ───────────────────────────────────────── against the real application ──

async function endpointTests() {
  const client = new core.Client({ baseUrl, version: "0.1.0" });

  // Preview: the cursor's block is rendered to PNG
  const png = await client.renderPng(ZPL, { widthIn: 2, heightIn: 1 });
  assert.deepEqual([...png.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47],
                   "no PNG signature");
  await sleep(GAP);

  // Lint: positioned structured report
  const report = await client.diagnostics("^XA\n^QQ^FDx^XZ");
  const finding = report.diagnostics.find((d) => d.code === "ZPL1001");
  assert.ok(finding, "ZPL1001 missing");
  // The line/column FIELDS really arrive — verified end to end so that
  // toRange() never runs on empty data.
  assert.equal(typeof finding.line, "number");
  assert.equal(typeof finding.col, "number");
  assert.equal(core.toRange(finding).line, finding.line - 1);
  await sleep(GAP);

  // The label size REALLY reaches the server: an invalid size must return
  // 400. With a wrong parameter name the server would ignore it silently
  // and lint against the 4x6 default — a wrong report for a 2x1 label.
  try {
    await client.diagnostics(ZPL, { widthIn: 999, heightIn: 999 });
    assert.fail("a 999 inch label should return 400 — size not sent");
  } catch (e) {
    assert.ok(e instanceof core.LabelixaError, `expected LabelixaError: ${e}`);
    assert.equal(e.status, 400);
  }
  await sleep(GAP);

  // Hover help: the command dictionary really arrives and really contains
  // the fields hoverMarkdown() reads. Measured, not assumed — a renamed
  // field would otherwise produce empty hover boxes in the published
  // extension.
  const commands = await client.commands("en");
  assert.ok(commands.length > 0, "empty command list");
  const fo = commands.find((c) => String(c.kod).toUpperCase() === "FO");
  assert.ok(fo, "^FO missing from the command list");
  assert.ok(core.hoverMarkdown(commands, "FO").includes(fo.ad));
  await sleep(GAP);

  // Quick-fix, end to end: a finding that carries one really does, and its
  // offsets really point inside the text that was linted.
  const broken = "^XA^FDmissing terminator\n^XZ";
  const fixReport = await client.diagnostics(broken);
  const withFix = core.prepareFindings(fixReport, broken.length)
    .find((f) => f.fix);
  assert.ok(withFix, "no finding carried a usable quick-fix");
  assert.ok(withFix.fix.start >= 0 && withFix.fix.end <= broken.length);
  await sleep(GAP);

  // An unsupported density never reaches the URL
  await assert.rejects(client.renderPng(ZPL, { dpmm: 7 }), /labelixa\.dpmm/);
  await assert.rejects(client.renderPng(ZPL, { dpmm: "8/../x" }), /labelixa\.dpmm/);

  // Errors CARRY the server's own message (400: label too wide)
  try {
    await client.renderPng(ZPL, { dpmm: 8, widthIn: 99 });
    assert.fail("widthIn=99 should throw");
  } catch (e) {
    assert.ok(e instanceof core.LabelixaError, `expected LabelixaError: ${e}`);
    assert.equal(e.status, 400);
    assert.equal(e.quota, false);
    assert.ok(e.serverMessage.length > 0, "empty server text");
  }
}

// EPL, TSPL and CPCL against the real application: one lint and one
// preview per language. The test server runs with the three language
// tools switched on; without them these endpoints answer 404.
async function languageEndpointTests() {
  const client = new core.Client({ baseUrl, version: "0.2.0" });
  for (const [id, sample] of Object.entries(SAMPLES)) {
    await sleep(GAP);
    const report = await core.runLint(client, id, sample.code, {});
    const findings = core.prepareFindings(report, sample.code.length);
    const found = findings.find((f) => f.code === sample.rule);
    assert.ok(found, `${id}: ${sample.rule} missing from ${JSON.stringify(report)}`);
    // The position is the editor's: the server's 1-based line, minus one.
    assert.equal(found.range.line, sample.line - 1, `${id}: wrong line`);
    assert.equal(found.severity, 0, `${id}: an unknown command is an error`);
    // The server's own sentence arrived, not the fallback to the code.
    assert.ok(found.message && found.message !== sample.rule, `${id}: no message text`);
    // No quick-fix is offered for these languages: the API sends none.
    assert.ok(findings.every((f) => f.fix === null), `${id}: unexpected quick-fix`);

    await sleep(GAP);
    const plan = core.previewPlan(id, sample.code, 0);
    const shot = await core.runPreview(client, plan, {});
    assert.deepEqual([...shot.png.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47],
                     `${id}: no PNG signature`);
    await sleep(GAP);
    const direct = await client.renderLanguagePng(id, sample.code);
    assert.equal(direct.labelCount, sample.labels, `${id}: label count`);
    assert.equal(shot.title, core.previewTitle(id, sample.labels));
  }
  await sleep(GAP);

  // An error answer of these endpoints carries the server's sentence too.
  try {
    await client.languageDiagnostics("epl", "");
    assert.fail("an empty body should be refused");
  } catch (e) {
    assert.ok(e instanceof core.LabelixaError, `expected LabelixaError: ${e}`);
    assert.equal(e.status, 400);
    assert.ok(e.serverMessage.length > 0 && !e.serverMessage.startsWith("{"),
              `raw error body shown: ${e.serverMessage}`);
  }
}

// 429 -> quota flag + Retry-After. This single case uses a fake server:
// producing a real 429 would mean deliberately exhausting the quota.
async function quotaTest() {
  const fake = createServer((req, res) => {
    res.writeHead(429, { "Retry-After": "3600" });
    res.end("Monthly quota exhausted");
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  try {
    await new core.Client({ baseUrl: `http://127.0.0.1:${fake.address().port}` })
      .diagnostics(ZPL);
    assert.fail("429 should throw");
  } catch (e) {
    assert.ok(e instanceof core.LabelixaError);
    assert.equal(e.quota, true, "429 not flagged as quota");
    assert.equal(e.retryAfter, 3600);
  } finally {
    fake.close();
  }
}

async function headerTest() {
  const seen = {};
  const fakeFetch = async (url, opts) => {
    seen.key = opts.headers["X-API-Key"];
    seen.ua = opts.headers["User-Agent"];
    return new Response("{}", { status: 200 });
  };
  await new core.Client({ apiKey: "lbx_test", baseUrl: "https://api.labelixa.com",
                          version: "9.9.9", fetch: fakeFetch }).diagnostics(ZPL);
  assert.equal(seen.key, "lbx_test");
  assert.equal(seen.ua, "labelixa-vscode/9.9.9");
}

// Where the API key may go. A workspace could once point `baseUrl` at any
// host; the setting is machine-scoped now, and the client itself refuses to
// attach the key to an address that is not a Labelixa host unless the user
// confirmed it.
async function keyPolicyTests() {
  assert.equal(core.keyPolicy("https://api.labelixa.com"), "trusted");
  assert.equal(core.keyPolicy("https://labelixa.com/"), "trusted");
  assert.equal(core.keyPolicy("https://staging.labelixa.com"), "trusted");
  assert.equal(core.keyPolicy("https://api.labelixa.com:8443"), "confirm");
  assert.equal(core.keyPolicy("https://api.labelixa.com.evil.test"), "confirm");
  assert.equal(core.keyPolicy("https://labels.example.com"), "confirm");
  assert.equal(core.keyPolicy("http://api.labelixa.com"), "refuse");
  assert.equal(core.keyPolicy("http://127.0.0.1:8000"), "refuse");
  assert.equal(core.keyPolicy("https://user:pw@api.labelixa.com"), "refuse");
  assert.equal(core.keyPolicy("not a url"), "refuse");

  const sent = async (opts) => {
    let key;
    const fetch = async (url, o) => {
      key = o.headers["X-API-Key"];
      return new Response("{}", { status: 200 });
    };
    const c = new core.Client({ apiKey: "lbx_test", fetch, ...opts });
    await c.diagnostics(ZPL);
    assert.equal(c.keySent, key === "lbx_test");
    return key;
  };
  assert.equal(await sent({ baseUrl: "https://evil.test" }), undefined,
               "key sent to a foreign host without confirmation");
  assert.equal(await sent({ baseUrl: "https://evil.test", keyConfirmed: true }),
               "lbx_test");
  assert.equal(await sent({ baseUrl: "http://evil.test", keyConfirmed: true }),
               undefined, "key sent over plain http");
  assert.equal(await sent({ baseUrl: "https://api.labelixa.com" }), "lbx_test");

  // Consent: asked once per origin; "yes" is remembered, "no" is not
  // re-asked in the same session; http is never asked, only reported.
  const memory = new Map();
  const store = { get: (k, d) => memory.get(k) ?? d,
                  update: async (k, v) => { memory.set(k, v); } };
  const prompts = [];
  const ui = (answer) => ({ showWarningMessage: async (msg, ...rest) => {
    prompts.push(msg);
    return rest.length ? answer : undefined;
  } });
  const asked = new Set();
  assert.equal(await core.keyConsent("https://evil.test", "k", store, ui(undefined), asked), false);
  assert.equal(await core.keyConsent("https://evil.test", "k", store, ui("Send the key"), asked), false,
               "a 'no' was re-asked in the same session");
  assert.equal(prompts.length, 1);
  assert.equal(await core.keyConsent("https://mine.test", "k", store, ui("Send the key"), asked), true);
  assert.equal(await core.keyConsent("https://mine.test", "k", store, ui(undefined), new Set()), true,
               "a confirmed origin was not remembered");
  assert.equal(prompts.length, 2);
  assert.equal(await core.keyConsent("http://mine.test", "k", store, ui("Send the key"), asked), false);
  assert.equal(await core.keyConsent("https://api.labelixa.com", "k", store, ui("Send the key"), asked),
               false);                                  // trusted: nothing to confirm
  assert.equal(await core.keyConsent("https://other.test", "", store, ui("Send the key"), asked), false);
  assert.equal(prompts.length, 3);                        // the http notice only
  assert.deepEqual(memory.get("labelixa.keyOrigins"), ["https://mine.test"]);
}

// Redirects are not followed: a 307 to another host would otherwise carry
// the custom X-API-Key header along (fetch strips only Authorization).
async function redirectTest() {
  let evilHits = 0;
  const evil = createServer((req, res) => { evilHits += 1; res.end("{}"); });
  await new Promise((r) => evil.listen(0, "127.0.0.1", r));
  const hop = createServer((req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${evil.address().port}/v1/diagnostics` });
    res.end();
  });
  await new Promise((r) => hop.listen(0, "127.0.0.1", r));
  try {
    await new core.Client({ baseUrl: `http://127.0.0.1:${hop.address().port}` })
      .diagnostics(ZPL);
    assert.fail("a redirect should not be followed");
  } catch (e) {
    assert.ok(e instanceof core.LabelixaError, `expected LabelixaError: ${e}`);
    assert.equal(e.status, 307);
  } finally {
    hop.close();
    evil.close();
  }
  assert.equal(evilHits, 0, "redirect target was contacted");
}

async function main() {
  blockTests();
  languageTests();
  await dispatchTests();
  rangeTests();
  quickfixTests();
  hoverTests();
  previewPageTest();
  await debounceTest();
  await endpointTests();
  await languageEndpointTests();
  await quotaTest();
  await headerTest();
  await keyPolicyTests();
  await redirectTest();
  console.log("smoke ok: 14 groups passed");
}

main().catch((e) => { console.error(e); process.exit(1); });
