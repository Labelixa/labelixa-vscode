# Changelog

All notable changes to the Labelixa ZPL extension are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.1] - 2026-12-24

### Security
- `labelixa.dpmm` accepts only 6, 8, 12 and 24. The value is part of the
  request address, and a repository's workspace settings could point the
  request at another API endpoint.

## [0.2.0] - 2026-11-18

### Added
- EPL, TSPL and CPCL files (`.epl`, `.epl2`, `.tspl`, `.cpcl`) are linted
  while you type and on save, with findings at their real line and column
  in the Problems panel.
- **Labelixa: Preview the label under the cursor** works in EPL, TSPL and
  CPCL files. The whole file is sent and its first label is shown; when
  the file prints more than one label the panel title says so
  ("label 1 of 3"). These previews are always rendered at 203 dpi; the
  `labelixa.dpmm`, `labelixa.widthIn` and `labelixa.heightIn` settings
  apply to ZPL only.

### Changed
- The lint command is now titled **Labelixa: Lint this label file** (it
  was "Lint this ZPL file"). Its identifier is unchanged, so key bindings
  keep working.
- The preview panel's title names the language for EPL, TSPL and CPCL.

Hover help and quick-fixes remain ZPL only: the API has no command
dictionary and no fixes for the other three languages.

## [0.1.8] - 2026-10-20

### Changed
- API error messages are shown as the server's sentence only. The API
  answers an error with a small JSON object; the extension used to show
  that JSON as it came (`Labelixa: HTTP 400: {"...": "..."}`). A body that
  is not JSON is still shown as it came.

## [0.1.7] - 2026-10-19

### Fixed
- Trailing slashes in `labelixa.baseUrl` are stripped with a loop instead
  of the `/\/+$/` pattern, which backtracked polynomially on a long run of
  slashes.

## [0.1.6] - 2026-09-28

### Security
- `labelixa.baseUrl` is machine-scoped: a workspace's
  `.vscode/settings.json` can no longer change where requests, and the
  API key, are sent.
- The API key is sent without asking only to `https://api.labelixa.com`,
  `https://labelixa.com` and `https://staging.labelixa.com`. Any other
  `https` address needs a one-time confirmation per address; without it
  requests go out without the key. Over plain `http` the key is never
  sent.
- Redirects are no longer followed. fetch removes only `Authorization`
  when a redirect changes host; the `X-API-Key` header would have been
  carried along.

## [0.1.5] - 2026-09-22

### Added
- Finding codes in the Problems panel link to their rule page
  (`https://labelixa.com/zpl/rules/<code>`): what the code means, why it
  matters and a label that shows the fix. The address comes from the
  API's `url` field; findings without one keep a plain code.

## [0.1.4] - 2026-09-18

### Security
- The API key is kept in the editor's secret store instead of a settings
  file. Until 0.1.3 it was an ordinary setting, which meant it could be
  written into a workspace's `.vscode/settings.json` and committed, or
  carried to other machines by Settings Sync. A key already present in
  settings is moved into the secret store once and the setting is then
  cleared; `labelixa.apiKey` is deprecated and machine-scoped.
- Nothing is sent to the API from an untrusted workspace. A file opened
  only to read it is not shipped to a network service.

### Added
- Quick-fixes for lint findings, from the fix the API already returns.
- Hover help for ZPL commands, from the same command dictionary the
  website's reference pages are built from. Commands the preview engine
  does not render say so.
- `labelixa.lintWhileTyping` (default on): lint 700 ms after you stop
  typing. Linting does not consume label quota. The delay is not cosmetic
  — a request per keystroke would exceed the anonymous rate limit.
- Command **Labelixa: Set the API key**, which stores the key as a secret.

## [0.1.3] - 2026-09-13

### Changed
- Internal identifiers, file names and comments translated to English;
  no change to commands, settings or behaviour.

### Added
- Publish guard (`vscode:prepublish`): packaging fails when a shipped
  file contains internal ticket ids, non-English text or unreleased
  markers.

## [0.1.2] - 2026-09-10

### Fixed
- The MIT license text now ships with the extension (the Marketplace
  displays the `LICENSE` file). No change to behaviour, commands or
  settings.

## [0.1.1] - 2026-08-31

### Changed
- Metadata only: `repository.url` points at the current repository.

## [0.1.0] - 2026-08-27

### Added
- First release.
- Preview the `^XA … ^XZ` label under the cursor, rendered by the
  Labelixa API.
- Lint on save; findings land in the Problems panel with real
  line/column.
- Anonymous free tier, or your own key via `labelixa.apiKey`.
