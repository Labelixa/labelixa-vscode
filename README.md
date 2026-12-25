# Labelixa ZPL for VS Code

See the Zebra **ZPL** label you are editing — rendered, without a printer —
and get the label linted in the Problems panel while you work. **EPL**,
**TSPL** and **CPCL** files are previewed and linted too, with the limits
listed [below](#epl-tspl-and-cpcl).

## Install

```
ext install labelixa.labelixa-zpl
```

Or from the command line:

```
code --install-extension labelixa.labelixa-zpl
```

Also on [Open VSX](https://open-vsx.org/extension/labelixa/labelixa-zpl)
for Cursor, VSCodium, Gitpod, Theia and other editors that use the Open VSX
registry — search for "Labelixa ZPL" in the extensions view.

## What it does

**Preview the label under your cursor.** Put the caret anywhere inside a
`^XA … ^XZ` block and run **Labelixa: Preview the label under the cursor**.
The block is rendered by the [Labelixa](https://labelixa.com) API and shown
beside your code.

If the cursor is *between* labels, nothing is rendered and the extension
says so. Showing the nearest label instead would let you edit one label
while looking at another — a quiet way to ship the wrong thing.

**Lint while you type.** 700 ms after you stop typing — and on save — the
file is checked and the findings land in the Problems panel with their real
line and column: unknown commands, unterminated fields, out-of-range
parameters, RFID notes, and more. Each finding code is a link to its rule
page (`labelixa.com/zpl/rules/<code>`): what it means, why it matters and a
label that shows the fix. The delay is not cosmetic: a request per
keystroke would exceed the rate limit and answer your typing with errors.

**Fix it from the marker.** Where the API returns a fix, the finding offers
it as a quick-fix (Ctrl+. / Cmd+.) — a missing `^FS`, a parameter put back
in range. Only fixes that carry a readable title are offered; you are never
asked to accept a change you cannot read.

**Hover a command to see what it does.** Hovering `^FO`, `^BY`, `~JC` and
the rest shows the command's name, format and parameters, from the same
dictionary the [command reference](https://labelixa.com/zpl-commands) is
built from. A command the preview engine does not render says so — better
to read it here than to discover it on a blank label.

## EPL, TSPL and CPCL

Files ending in `.epl` / `.epl2`, `.tspl` and `.cpcl` are recognised as
their own languages. (`.prn` stays ZPL; pick the language by hand in the
status bar if your `.prn` file holds something else.)

| | ZPL | EPL, TSPL, CPCL |
|---|---|---|
| Lint while typing and on save | yes | yes |
| Preview | the `^XA … ^XZ` block under the cursor | the file's first label |
| Preview resolution and size | from the settings | always 203 dpi; size from the code |
| Quick-fixes | yes | no |
| Hover help | yes | no |
| Link from a finding to its rule page | yes | no |

**Preview.** The same command, **Labelixa: Preview the label under the
cursor**, sends the *whole file* and shows its first label. A label in
these languages is not a self-contained block — set-up lines above it
(size, gap, stored forms) apply to every label that follows — so the
extension does not cut one label out of the file. When the file prints
more than one label, the panel title says so (for example "label 1 of 3"):
you are looking at the first, not at all of them.

**203 dpi, always.** The API renders these three languages at 203 dpi and
takes the label size from the code itself (`q`/`Q` in EPL, `SIZE` in TSPL,
the `!` line in CPCL). `labelixa.dpmm`, `labelixa.widthIn` and
`labelixa.heightIn` are not sent and have no effect on them.

**Findings without quick-fixes, and no hover help.** The API returns
positioned findings for these languages but no fixes and no command
dictionary, so the extension offers neither. Both stay ZPL only.

**The preview is an interpretation of the language manual.** It has not
been verified against every printer model; treat it as a layout check, not
as a proof.

## Quota, plainly

- **Linting does not consume label quota.** It only shares the rate limit.
  That is why it can run on every save.
- **Rendering a ZPL preview does consume quota.** EPL, TSPL and CPCL
  previews share the rate limit instead.
- **No preview is ever automatic**, in any language. It happens only when
  you run the preview command.

Quick-fixes and hover help do not consume quota either: both are served
from data the extension already has or from a free endpoint.

Anonymous use is free and rate limited. To use your own quota, run
**Labelixa: Set the API key** and paste your key (`lbx_…` from
[labelixa.com/panel](https://labelixa.com/panel?intent=api&ref=sdk); a free account is enough).

**The key is stored as a secret, not in a settings file.** Until 0.1.3 it
was an ordinary setting, which meant it could end up in a workspace's
`.vscode/settings.json` and be committed, or be carried to other machines
by Settings Sync. A key already in settings is moved into the secret store
the first time 0.1.4 runs, and the setting is then cleared.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `labelixa.apiKey` | *empty* | **Deprecated.** Use **Labelixa: Set the API key**; a value left here is moved into the secret store once and then cleared. |
| `labelixa.baseUrl` | `https://api.labelixa.com` | Change only for a self-hosted Labelixa. User settings only (see below). |
| `labelixa.dpmm` | `8` | Printer resolution (8 dpmm = 203 dpi). ZPL only. |
| `labelixa.widthIn` / `labelixa.heightIn` | `4` / `6` | Label size in inches. ZPL only. |
| `labelixa.lintOnSave` | `true` | Lint on save. |
| `labelixa.lintWhileTyping` | `true` | Lint 700 ms after you stop typing. |

### Where your API key goes

- `labelixa.baseUrl` can only be set in your **user** settings. A value in
  a workspace's `.vscode/settings.json` is ignored, so a repository you
  open cannot point the extension, and your key, at another server.
- The key is sent without asking only to `https://api.labelixa.com`,
  `https://labelixa.com` and `https://staging.labelixa.com`.
- For any other `https` address (your own self-hosted Labelixa) the
  extension asks once, per address, before it sends the key. If you say
  no, requests go to that address **without** the key. A "yes" is
  remembered on this machine.
- Over plain `http` the key is **never** sent; requests go out anonymously.
- Redirects are not followed, so a server cannot forward your key to
  another host.

## What it does not do

- **It does not print.** It renders what a printer *would* produce, from
  our own ZPL engine — a simulation, not a device.
- **It is not a substitute for a test print.** Fonts, media calibration and
  darkness live in the printer; the preview cannot see them.
- **The caret character is fixed to `^`.** `^CC` (change caret) is not
  handled — the Labelixa engine does not handle it either, so the preview
  is exactly as capable as the renderer behind it, no more.
- **It sends nothing from an untrusted workspace.** A folder you opened
  only to read is not shipped to a network service; trust it first.
- **It does not pick "the label under the cursor" in EPL, TSPL or CPCL.**
  The first label of the file is shown; see above for why.
- **It has no AI rewriting of your ZPL.** Quick-fixes come from the rules
  that found the problem, so they are the same every time.

## Privacy

Your label code (ZPL, EPL, TSPL or CPCL) is sent to the Labelixa API to
be rendered and checked. The
diagnostics endpoint is stateless: the label is not written to disk and not
logged, and the response carries positions and codes rather than your label
text. See [labelixa.com/security](https://labelixa.com/security).

The extension collects **no telemetry**: nothing about your editing, your
files or your usage is sent anywhere except the label text you ask it to
render or check. Your API key is kept in the editor's secret store and is
never written to a settings file, a log or a request URL.

## Support

Bug reports and questions: support@labelixa.com (API reference:
[labelixa.com/docs/api](https://labelixa.com/docs/api)).
Labelixa on GitHub: [github.com/Labelixa](https://github.com/Labelixa)
(examples, cheatsheets and the `labelixa-mcp` package source).

MIT licensed.
