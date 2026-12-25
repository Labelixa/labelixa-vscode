/**
 * The CORE of the Labelixa VS Code extension.
 *
 * This file does NOT know about, and never imports, the `vscode` module.
 * The reason is testability: every decision the extension makes (which
 * label the cursor is in, which editor range a server finding maps to,
 * which endpoint is called) lives here and can be run against the real
 * API. `extension.js` is glue only: it binds the VS Code API to these
 * functions and makes no decisions of its own.
 *
 * Why there is no dependency on the `labelixa` npm SDK: the SDK is ESM
 * (`"type": "module"`) while the VS Code extension host loads CommonJS;
 * taking the dependency would mean adding a bundler to the repository. The
 * price is a second client, kept small in two ways: (1) only the endpoints
 * the editor needs live here; (2) the repository tests lock the path
 * strings to the SDK's (and, for the EPL/TSPL/CPCL endpoints the SDK does
 * not wrap, to the API's own routes), so a contract drift breaks a test
 * instead of silently rotting the published extension.
 */
"use strict";

const wire = require("./contract");   // the API's own field names

const DEFAULT_BASE_URL = "https://api.labelixa.com";

/** Path templates SHARED with the SDK (locked by the repository tests). */
const RENDER_PATH = (dpmm, w, h, i) => `/v1/printers/${dpmm}dpmm/labels/${w}x${h}/${i}`;
/** Densities the API renders. */
const DPMM_VALUES = [6, 8, 12, 24];

/**
 * The density as a number the API knows. The setting can come from a
 * repository's `.vscode/settings.json` and hold anything; as part of the
 * request path, text such as `../` would address another endpoint.
 */
function checkDpmm(value) {
  const n = Number(value);
  if (DPMM_VALUES.includes(n)) return n;
  throw new Error(`labelixa.dpmm must be one of ${DPMM_VALUES.join(", ")}`);
}
const DIAGNOSTICS_PATH = "/v1/diagnostics";
const COMMANDS_PATH = "/v1/commands";

/**
 * The printer languages handled besides ZPL: VS Code language id -> the
 * name shown to the user. The id is also the path segment of that
 * language's endpoints (https://labelixa.com/docs/api).
 *
 * What these languages get is deliberately less than ZPL, because the API
 * offers less for them: a preview and positioned findings. There is no
 * command dictionary (so no hover help) and findings carry no quick-fix.
 */
const PRINTER_LANGUAGES = { epl: "EPL", tspl: "TSPL", cpcl: "CPCL" };

/** Endpoints of one printer language (not wrapped by the SDK). */
const LANGUAGE_RENDER_PATH = (language, index) => `/v1/${language}/render?index=${index}`;
const LANGUAGE_DIAGNOSTICS_PATH = (language) => `/v1/${language}/diagnostics`;

/** The API renders EPL, TSPL and CPCL at one fixed density. */
const LANGUAGE_PREVIEW_DPI = 203;

/** Is this VS Code language id one the extension lints and previews? */
function isSupported(languageId) {
  return languageId === "zpl" || Object.hasOwn(PRINTER_LANGUAGES, String(languageId));
}

/**
 * Hosts the API key is sent to without asking: the hosted API and the
 * site. Any other address is somebody's own installation, or an address a
 * third party slipped into the configuration; the key goes there only
 * after the user has confirmed that exact origin (see `keyPolicy`).
 */
const TRUSTED_KEY_HOSTS = ["api.labelixa.com", "labelixa.com", "staging.labelixa.com"];

/**
 * May the API key be sent to `baseUrl`?
 *
 * - "trusted": https on a Labelixa host with the default port.
 * - "confirm": another https address — only after an explicit, remembered
 *   confirmation of that origin by the user.
 * - "refuse": plain http, credentials in the URL, or not a URL. The key
 *   would travel readable on the network (or to a host the URL hides), so
 *   it is never sent; requests go out anonymously instead.
 *
 * @param {string} baseUrl
 * @returns {"trusted"|"confirm"|"refuse"}
 */
function keyPolicy(baseUrl) {
  let u;
  try { u = new URL(String(baseUrl)); } catch { return "refuse"; }
  if (u.protocol !== "https:" || u.username || u.password) return "refuse";
  if (TRUSTED_KEY_HOSTS.includes(u.hostname) && u.port === "") return "trusted";
  return "confirm";
}

/** The origin a confirmation is remembered for ("" when not a URL). */
function keyOrigin(baseUrl) {
  try { return new URL(String(baseUrl)).origin; } catch { return ""; }
}

/** globalState key: origins the user agreed to send the key to. */
const CONFIRMED_ORIGINS = "labelixa.keyOrigins";
const SEND_KEY = "Send the key";

/**
 * Asks, once per origin, before the API key goes to an address that is not
 * a Labelixa host, and remembers a "yes" per machine. Returns the value for
 * `Client`'s `keyConfirmed`.
 *
 * A "no" (or a closed dialog) is remembered only for the session in
 * `asked`, so linting while typing does not reopen the dialog on every
 * keystroke. For a refused (non-https) address the user is told once that
 * requests go out anonymously.
 *
 * @param {string} baseUrl
 * @param {string} key
 * @param {{get(k:string, d:any):any, update(k:string, v:any):any}} store
 *   VS Code `globalState` (a plain object with the same methods in tests)
 * @param {{showWarningMessage(...a:any[]):any}} ui VS Code `window`
 * @param {Set<string>} asked origins already asked about this session
 * @returns {Promise<boolean>}
 */
async function keyConsent(baseUrl, key, store, ui, asked) {
  const policy = keyPolicy(baseUrl);
  if (!key || policy === "trusted") return false;
  const origin = keyOrigin(baseUrl);
  if (policy === "refuse") {
    if (!asked.has(origin)) {
      asked.add(origin);
      ui.showWarningMessage(
        `Labelixa: your API key is not sent to ${origin || baseUrl}: it is ` +
        "not an https address. Requests go out anonymously.");
    }
    return false;
  }
  const confirmed = store.get(CONFIRMED_ORIGINS, []);
  if (confirmed.includes(origin)) return true;
  if (asked.has(origin)) return false;
  asked.add(origin);
  const choice = await ui.showWarningMessage(
    `Labelixa: send your API key to ${origin}? This is not a Labelixa ` +
    "address. Only agree if it is your own self-hosted Labelixa; " +
    "otherwise requests go there without the key.",
    { modal: true }, SEND_KEY);
  if (choice !== SEND_KEY) return false;
  await store.update(CONFIRMED_ORIGINS, [...confirmed, origin]);
  return true;
}

/** Python `:g` format: 4.0 -> "4", 2.25 -> "2.25" (same rule as the SDK). */
const g = (n) => String(Number(n));

// ─────────────────────────────────────────────── the cursor's block ──

/**
 * Returns the ^XA…^XZ blocks in the text WITH their source offsets.
 *
 * Two rules match the rendering engine, both deliberate:
 *
 * 1. **A second ^XA RESTARTS the block.** `^XA…^XA…^XZ` is one block whose
 *    start is the LAST ^XA. Treating the first ^XA as the start would send
 *    a preview body containing commands the printer would never print.
 * 2. **The caret is fixed (`^`).** The engine's tokenizer works the same
 *    way and does not support changing the caret with ^CC, so searching
 *    for the literal `^XA` here adds no second source of truth.
 *
 * ONE deliberate difference: an unterminated last block. The engine drops
 * it (nothing is emitted before ^XZ). Here it is returned with
 * `closed: false` instead — the user may still be TYPING the label, and
 * answering "nothing here" would leave the preview silently dead while
 * writing. The extension sees the flag and says "^XZ missing" rather than
 * attempting a preview.
 *
 * @param {string} text document body
 * @returns {{start:number, end:number, closed:boolean}[]}
 */
function labelBlocks(text) {
  const re = /\^(XA|XZ)/gi;
  const out = [];
  let start = -1;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1].toUpperCase() === "XA") {
      start = m.index;                       // restart (same as the engine)
    } else if (start !== -1) {
      out.push({ start, end: m.index + m[0].length, closed: true });
      start = -1;
    }
  }
  if (start !== -1) out.push({ start, end: text.length, closed: false });
  return out;
}

/**
 * Returns the block the cursor is INSIDE; `null` when it is in none.
 *
 * `null` is deliberate: picking the nearest block would let the user look
 * at ANOTHER label while believing they are editing it. Between two blocks
 * the honest answer is "I do not know which one".
 *
 * The upper bound is INCLUSIVE (`offset <= end`): a user who has just
 * typed `^XZ` with the cursor right after it is still inside that label.
 *
 * @param {string} text
 * @param {number} offset cursor character offset
 * @returns {{start:number, end:number, closed:boolean, body:string}|null}
 */
function blockAt(text, offset) {
  for (const b of labelBlocks(text)) {
    if (offset >= b.start && offset <= b.end) {
      return { ...b, body: text.slice(b.start, b.end) };
    }
  }
  return null;
}

// ──────────────────────────────────────────── what a preview sends ──

/**
 * Decides what the preview command sends, or what it tells the user
 * instead. Returns `null` for a document the extension does not handle,
 * `{ message }` when nothing must be sent, and `{ language, body }` when a
 * request is due.
 *
 * ZPL sends the `^XA…^XZ` block the cursor is in (see `blockAt`).
 *
 * EPL, TSPL and CPCL send the WHOLE file and ask for its first label. A
 * label in those languages is not a self-contained block: set-up lines
 * above it (label size, gap, density, stored forms) apply to every label
 * that follows, so cutting "the label under the cursor" out of the file
 * would preview something the printer never prints. The API reports how
 * many labels the file prints, and `previewTitle` shows that number, so a
 * multi-label file is never mistaken for a single label.
 *
 * @param {string} languageId
 * @param {string} text document body
 * @param {number} offset cursor character offset
 */
function previewPlan(languageId, text, offset) {
  if (!isSupported(languageId)) return null;
  if (languageId !== "zpl") {
    const name = PRINTER_LANGUAGES[languageId];
    // An empty body is a 400 on the API; the request would be wasted.
    if (!String(text).trim()) {
      return { message: `Labelixa: this ${name} file is empty; nothing to preview.` };
    }
    return { language: languageId, body: text };
  }
  const block = blockAt(text, offset);
  if (!block) {
    // Not "the nearest label": the user would look at ANOTHER label while
    // believing they are editing it.
    return { message: "Labelixa: the cursor is not inside a ^XA…^XZ label." };
  }
  if (!block.closed) {
    return { message: "Labelixa: this label has no ^XZ yet — the printer would not print it." };
  }
  return { language: "zpl", body: block.body };
}

/**
 * The preview panel's title. For EPL, TSPL and CPCL it names the fixed
 * density and, when the file prints more than one label, which one is
 * shown — the user must not read label 1 as "the file".
 */
function previewTitle(language, labelCount) {
  if (language === "zpl") return "Labelixa preview";
  const which = labelCount > 1 ? `, label 1 of ${labelCount}` : "";
  return `Labelixa preview: ${PRINTER_LANGUAGES[language]}${which} (${LANGUAGE_PREVIEW_DPI} dpi)`;
}

/**
 * Runs the request `previewPlan` decided on. Returns the PNG and the panel
 * title. The dpmm and label-size settings are sent for ZPL only: the other
 * languages state their size in the code itself and the API has no such
 * parameters for them.
 */
async function runPreview(client, plan, { dpmm, widthIn, heightIn } = {}) {
  if (plan.language === "zpl") {
    const png = await client.renderPng(plan.body, { dpmm, widthIn, heightIn });
    return { png, title: previewTitle("zpl", 1) };
  }
  const { png, labelCount } = await client.renderLanguagePng(plan.language, plan.body);
  return { png, title: previewTitle(plan.language, labelCount) };
}

/**
 * Lints `text` in the document's language; returns the API's report.
 *
 * A blank EPL/TSPL/CPCL document answers with an empty report WITHOUT a
 * request: the API rejects an empty body, and linting while typing would
 * otherwise greet a new, still empty file with an error message.
 */
async function runLint(client, languageId, text, { dpmm, widthIn, heightIn } = {}) {
  if (languageId === "zpl") return client.diagnostics(text, { dpmm, widthIn, heightIn });
  if (!String(text).trim()) return { [wire.FINDINGS]: [] };
  return client.languageDiagnostics(languageId, text);
}

// ─────────────────────────────────────────── finding → editor range ──

/**
 * Converts a server finding's position to what VS Code expects.
 *
 * The server reports 1-BASED line/column, VS Code wants 0-BASED. Passing
 * the numbers through unchanged would paint every finding one line down
 * and one column right — a defect nobody would report as an error, but
 * every marker would sit in the wrong place.
 *
 * When `end_line`/`end_col` are absent the start is used: a zero-length
 * range is still visible in VS Code, whereas an invented width would
 * claim a precision that does not exist.
 */
function toRange(finding) {
  const line = Math.max(0, (finding.line || 1) - 1);
  const col = Math.max(0, (finding.col || 1) - 1);
  const endLine = Math.max(0, (finding.end_line || finding.line || 1) - 1);
  const endCol = Math.max(0, (finding.end_col || finding.col || 1) - 1);
  return { line, col, endLine, endCol };
}

/**
 * Maps the server severity to the numeric VS Code `DiagnosticSeverity`.
 *
 * A number is returned because this file does not import `vscode`. An
 * unknown severity falls back to WARNING, not error: if the server adds a
 * new class one day the extension must neither over-dramatise it nor hide
 * it.
 */
function severity(value) {
  switch (String(value || "").toLowerCase()) {
    case "error": return 0;         // vscode.DiagnosticSeverity.Error
    case "warning": return 1;       // Warning
    case "info": return 2;          // Information
    default: return 1;
  }
}

// ───────────────────────────────────────────────────── quick-fix edit ──

/**
 * Normalises a finding's `quickfix` into one editor edit; `null` when the
 * finding carries none.
 *
 * The server's model is deliberately small: replace the character range
 * `[offset, end_offset)` with `yeni` (an insertion is `offset ===
 * end_offset`). Two rules are enforced HERE rather than trusted:
 *
 * 1. **Offsets are validated against the text that was linted.** The
 *    extension sends the WHOLE document, so a server offset is a document
 *    offset — but an out-of-range offset would make VS Code throw while
 *    applying the edit, and a thrown edit looks to the user like the
 *    quick-fix silently did nothing. An unusable range yields `null`.
 * 2. **A missing title is not invented.** The title is localised by the
 *    server (`contract.js` names the field); when it is absent the caller gets `null` and shows no action,
 *    because an unlabelled quick-fix asks the user to accept a change they
 *    cannot read.
 */
function quickfixEdit(finding, textLength) {
  const q = finding && finding[wire.FIX];
  if (!q || !q[wire.FIX_TITLE]) return null;
  const start = Number(q[wire.FIX_START]);
  const end = Number(q[wire.FIX_END]);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end < start) return null;
  if (Number.isInteger(textLength) && end > textLength) return null;
  return { start, end, newText: String(q[wire.FIX_TEXT] ?? ""),
           title: q[wire.FIX_TITLE] };
}

/**
 * Turns a diagnostics response into the normalised list the editor draws.
 *
 * Everything that is a DECISION happens here, so it is tested: which text
 * the marker carries, where it sits, how severe it is, and whether it has a
 * usable quick-fix. `extension.js` only converts these plain objects into
 * `vscode.Diagnostic` / `vscode.CodeAction`.
 *
 * The message falls back to the key and then the rule code (the field
 * names are in `contract.js`). The last two are
 * not pretty, but an empty marker would be worse: the user would see a
 * squiggle with nothing to read and could not even search for the rule.
 */
function prepareFindings(report, textLength) {
  return ((report && report[wire.FINDINGS]) || []).map((f) => ({
    range: toRange(f),
    message: f[wire.MESSAGE] || f[wire.MESSAGE_KEY] || f.code || "",
    code: f.code,
    // Rule page address when the server sends one; the extension turns it
    // into a clickable code in the Problems panel. Only http(s) is
    // accepted: the value comes from the network and becomes a link.
    url: /^https?:\/\//.test(String(f[wire.RULE_URL] || "")) ? f[wire.RULE_URL] : null,
    severity: severity(f.severity),
    fix: quickfixEdit(f, textLength),
  }));
}

// ────────────────────────────────────────────── command under cursor ──

/** Command codes are `^XX` or `~XX` — the caret/tilde plus TWO characters. */
const CODE_RE = /[\^~][0-9A-Za-z]{2}/g;

/**
 * Returns the command code the offset sits on, upper-cased, or `null`.
 *
 * Why a scan and not a regex anchored at the cursor: the user hovers
 * anywhere over `^FO50,50` — on the caret, on the `F`, on the `O` — and all
 * three must answer `FO`. A parameter (`50,50`) answers `null` rather than
 * the preceding command: hovering a number and being told about `^FO` would
 * suggest the number itself is documented.
 *
 * The code is returned WITHOUT its prefix because that is how the API's
 * command list keys them (`kod: "XA"`), measured, not assumed.
 */
function commandAt(text, offset) {
  CODE_RE.lastIndex = 0;
  let m;
  while ((m = CODE_RE.exec(text)) !== null) {
    if (offset >= m.index && offset < m.index + m[0].length) {
      return m[0].slice(1).toUpperCase();
    }
  }
  return null;
}

/**
 * Builds the hover text for one command record.
 *
 * Returns `null` for an unknown code — an empty hover box is worse than no
 * hover at all, because it reads as "documented, but nothing to say".
 *
 * `destekleniyor: false` is printed EXPLICITLY. The command list covers the
 * ZPL dictionary, not only what the renderer draws; a user hovering a
 * command the preview ignores must learn that here rather than from a blank
 * label later.
 */
function hoverMarkdown(commands, code) {
  const c = (commands || []).find((x) => String(x[wire.COMMAND_CODE] || "")
    .toUpperCase() === String(code || "").toUpperCase());
  if (!c) return null;
  const lines = [`**^${c[wire.COMMAND_CODE]}** — ${c[wire.COMMAND_NAME]}`];
  if (c[wire.COMMAND_TEXT]) lines.push("", c[wire.COMMAND_TEXT]);
  if (c[wire.COMMAND_FORMAT]) lines.push("", "`" + c[wire.COMMAND_FORMAT] + "`");
  const params = (c[wire.COMMAND_PARAMS] || []).map(
    (p) => `- \`${p[wire.COMMAND_NAME] || p}\`` +
           (p[wire.COMMAND_TEXT] ? " — " + p[wire.COMMAND_TEXT] : ""));
  if (params.length) lines.push("", ...params);
  if (c[wire.COMMAND_RENDERED] === false) {
    lines.push("", "_Not rendered by the preview engine._");
  }
  return lines.join("\n");
}

// ───────────────────────────────────────────────────────── preview page ──

/**
 * The preview webview's HTML.
 *
 * It lives here, away from the `vscode` module, for the same reason as
 * everything else in this file: it is a decision (pixelated scaling so the
 * user sees the printer's real dots, white paper behind the label, the
 * editor's own background around it) and decisions are tested.
 *
 * The image is a `data:` URL, so the webview needs no network and no local
 * resource roots.
 */
function previewHtml(dataUrl, title) {
  const safe = String(title).replace(/[<>"&]/g, "");
  return `<!doctype html><meta charset="utf-8">
<style>body{margin:0;display:grid;place-items:center;min-height:100vh;
background:var(--vscode-editor-background)}
img{max-width:100%;image-rendering:pixelated;background:#fff}</style>
<img alt="${safe}" src="${dataUrl}">`;
}

/**
 * Calls `fn` only after `ms` of quiet — the lint-while-typing gate.
 *
 * Without it every keystroke is a request, and the anonymous tier's limit
 * is 3 requests per second: the user would collect 429 warnings instead of
 * findings, i.e. a feature that punishes typing. The timer handle is kept
 * in a closure so a later call cancels the pending one.
 */
function debounce(fn, ms) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...args); }, ms);
  };
  wrapped.cancel = () => { if (timer) clearTimeout(timer); timer = null; };
  return wrapped;
}

// ──────────────────────────────────────────────────────────── client ──

/**
 * The text of an error answer, ready to show. The API answers an error with
 * `{"<wire.ERROR>": "sentence"}`; showing that raw JSON put a wire field
 * name in front of the user ("Labelixa: {...}"). Only the sentence is kept.
 * A body that is not that shape (plain text, a proxy's HTML page) is shown
 * as it came. Capped at 500 characters either way.
 */
function serverText(raw) {
  let text = raw;
  try {
    const body = JSON.parse(raw);
    if (body && typeof body === "object" && typeof body[wire.ERROR] === "string") {
      text = body[wire.ERROR];
    }
  } catch {
    // Not JSON: keep the raw text.
  }
  return text.slice(0, 500);
}

class LabelixaError extends Error {
  constructor(status, serverMessage) {
    super(`HTTP ${status}: ${serverMessage}`);
    this.name = "LabelixaError";
    this.status = status;
    this.serverMessage = serverMessage;
    /** 402/429: quota or rate limit — callers must be able to tell. */
    this.quota = status === 402 || status === 429;
    this.retryAfter = 0;
  }
}

class Client {
  /**
   * @param {object} [opts]
   * @param {string} [opts.apiKey] `lbx_…`; omit for anonymous (free, rate limited) use
   * @param {string} [opts.baseUrl]
   * @param {boolean} [opts.keyConfirmed] the user confirmed sending the key
   *   to this base URL's origin; only consulted when `keyPolicy` says
   *   "confirm"
   * @param {typeof fetch} [opts.fetch] test hook
   * @param {string} [opts.version] extension version written to the User-Agent
   */
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, keyConfirmed = false,
                fetch: fetchImpl, version = "0.0.0" } = {}) {
    // A loop, not /\/+$/: that regex backtracks polynomially on a long run
    // of slashes and the base URL comes from user settings.
    let base = String(baseUrl);
    while (base.endsWith("/")) base = base.slice(0, -1);
    this._baseUrl = base;
    this._fetch = fetchImpl || globalThis.fetch;
    this._headers = { "User-Agent": `labelixa-vscode/${version}` };
    const policy = keyPolicy(this._baseUrl);
    /** Whether requests carry the key (false = anonymous). */
    this.keySent = Boolean(apiKey)
      && (policy === "trusted" || (policy === "confirm" && keyConfirmed === true));
    if (this.keySent) this._headers["X-API-Key"] = apiKey;
  }

  /**
   * Redirects are NOT followed. fetch drops only `Authorization` when a
   * redirect crosses origins; a custom `X-API-Key` header would be carried
   * to wherever the redirect points, plain http included. The API never
   * redirects, so a 3xx surfaces as an error instead.
   */
  _request(path, init) {
    return this._fetch(this._baseUrl + path, { ...init, redirect: "manual" });
  }

  async _get(path) {
    const res = await this._request(path, {
      method: "GET", headers: this._headers,
    });
    if (res.status !== 200) {
      throw new LabelixaError(res.status, serverText(await res.text()));
    }
    return res;
  }

  async _post(path, body, extra = {}) {
    const res = await this._request(path, {
      method: "POST",
      headers: { ...this._headers, "Content-Type": "text/plain", ...extra },
      body,
    });
    if (res.status !== 200) {
      const err = new LabelixaError(res.status, serverText(await res.text()));
      if (err.quota) {
        const raw = res.headers.get("Retry-After");
        const n = Number.parseInt(raw || "60", 10);
        err.retryAfter = Number.isNaN(n) ? 60 : n;
      }
      throw err;
    }
    return res;
  }

  /**
   * Renders a single label to PNG. This CONSUMES label quota — which is
   * why the extension calls it only when the user explicitly asks, never
   * on a keystroke (see `extension.js`).
   */
  async renderPng(zpl, { dpmm = 8, widthIn = 4, heightIn = 6, index = 0 } = {}) {
    const res = await this._post(
      RENDER_PATH(checkDpmm(dpmm), g(widthIn), g(heightIn), Number(index)), zpl);
    return new Uint8Array(await res.arrayBuffer());
  }

  /**
   * Lints ZPL; returns the positioned findings.
   *
   * Does NOT consume label quota (only the rate limit) — the API contract
   * says so explicitly, so an editor can lint on every save.
   */
  async diagnostics(zpl, { dpmm = 8, widthIn = 4, heightIn = 6 } = {}) {
    const q = `?dpmm=${checkDpmm(dpmm)}&w=${g(widthIn)}&h=${g(heightIn)}`;
    const res = await this._post(DIAGNOSTICS_PATH + q, zpl);
    return JSON.parse(await res.text());
  }

  /**
   * Renders one label of an EPL, TSPL or CPCL file to PNG.
   *
   * The whole file is the body; `index` picks which of its labels is
   * drawn. `labelCount` is how many labels the file prints (copies
   * included), read from the response header named in `contract.js`; 1
   * when the header is absent or unreadable. The density is fixed by the
   * API (203 dpi), so there is no dpmm or size option here.
   *
   * Like every preview, this is sent only when the user asks for it.
   */
  async renderLanguagePng(language, code, { index = 0 } = {}) {
    const res = await this._post(LANGUAGE_RENDER_PATH(language, index), code);
    const n = Number.parseInt(res.headers.get(wire.LABEL_COUNT_HEADER) || "1", 10);
    return {
      png: new Uint8Array(await res.arrayBuffer()),
      labelCount: Number.isInteger(n) && n > 0 ? n : 1,
    };
  }

  /**
   * Lints EPL, TSPL or CPCL; same report shape as `diagnostics`, without
   * quick-fixes. Does NOT consume label quota (only the rate limit).
   */
  async languageDiagnostics(language, code) {
    const res = await this._post(LANGUAGE_DIAGNOSTICS_PATH(language), code);
    return JSON.parse(await res.text());
  }

  /**
   * The ZPL command dictionary, for hover help.
   *
   * Does NOT consume label quota. The list is the same one the website's
   * command pages are built from, so hover help and the public reference
   * cannot drift apart.
   *
   * `locale` is passed explicitly rather than left to the server's
   * `Referer`/cookie guess: an editor has neither, and the server would
   * silently answer in English while the user reads Turkish elsewhere.
   */
  async commands(locale = "en") {
    const res = await this._get(`${COMMANDS_PATH}?lang=${encodeURIComponent(locale)}`);
    const data = JSON.parse(await res.text());
    return data[wire.COMMAND_LIST] || [];
  }
}

module.exports = {
  DEFAULT_BASE_URL, TRUSTED_KEY_HOSTS, keyPolicy, keyOrigin, keyConsent, RENDER_PATH, DIAGNOSTICS_PATH, COMMANDS_PATH,
  PRINTER_LANGUAGES, LANGUAGE_RENDER_PATH, LANGUAGE_DIAGNOSTICS_PATH, LANGUAGE_PREVIEW_DPI,
  isSupported, previewPlan, previewTitle, runPreview, runLint,
  labelBlocks, blockAt, toRange, severity,
  quickfixEdit, prepareFindings, commandAt, hoverMarkdown,
  previewHtml, debounce,
  Client, LabelixaError, serverText,
};
