<!--
SITE COPY — not deployed from this repo.
Publish later on the public site (for example /doctor and /zh/doctor).
Do not deploy a Worker from this change.
This page is an unofficial third-party note. It is not a harness product page.
-->

# Startup checkup

Unofficial third-party tool, compatible with dsh. Not affiliated with the harness authors.

When the desktop app cannot open, a plugin installed inside it cannot run either. `npx undohaven doctor` and `undohaven doctor` run outside the app and read the profile on disk. The free checkup only reports. It does not change files. Repair is part of UndoHaven Pro / Guard, not a separate product and not a separate price. Repair encrypts a snapshot of the profile before it writes. `undohaven doctor undo` puts that profile back.

```bash
npx undohaven doctor
undohaven doctor repair
undohaven doctor undo
npx undohaven rescue
```

When the desktop will not open at all, `undohaven rescue` is the out-of-host scan. See `docs/rescue.md`. It names a third-party plugin that declared `@deepseek-ai/dsh-*` as its own dependency, and it names required plugins from the startup log when the screen only says `startup failed: 2 required plugins did not activate`.

Quit the app before repair. These notes quote the reports. They are one more way to try, not a promise that the app will open.

## New sessions fail after an auto-update

Report: [harness discussion 14408](https://github.com/deepseek-ai/deepseek-harness/discussions/14408)

After each desktop auto-update, creating a session kept failing with:

```
active Service "sessionController" is unavailable
```

Restarting did not help. The desktop profile had pinned two official bundles to the previous release:

- `@deepseek-ai/dsh-experimental-session-search`
- `@deepseek-ai/dsh-experimental-terminal-bundle`

The app's `dsh/desktop-runtime.json` (`release.version`, inside `resources/app.asar`) had moved on. `profiles/desktop/node_modules/.ignored/` still held half-extracted `*_tmp_*` directories from the interrupted sync.

The checkup compares those pinned versions and the installed package versions with `release.version`. Pro repair writes the shipped version into both pins, deletes the `*_tmp_*` directories under `node_modules/.ignored`, and, when the app's bundled pnpm is on disk, reinstalls that profile. Pass `--runtime` or `--app-root` if the checkup cannot see the installed app. `--no-install` updates the pins and skips pnpm.

## Startup crash on a profile package.json

Report: [harness discussion 14459](https://github.com/deepseek-ai/deepseek-harness/discussions/14459)

The host crashed in `readProfileManifest` with:

```
Unexpected token '﻿', "﻿{
  "name"... is not valid JSON
```

The first three bytes were a UTF-8 BOM (`EF BB BF`). `JSON.parse` was called on the raw text. The same crash is reported again in [harness discussion 14851](https://github.com/deepseek-ai/deepseek-harness/discussions/14851): Windows PowerShell 5.1 `-Encoding UTF8` writes that BOM, and the desktop shows `Unexpected token '\uFEFF'`. The checkup reports that BOM on `package.json` and on `cordis.patch.yml`. Pro repair removes those three bytes and leaves the rest of the file as it was. A UTF-16 BOM is reported and left alone.

The same checkup reports an empty template standing in for the real config, and a sibling `.bak-*` file. The official "disable plugins / backup profile / restart" button renames `cordis.patch.yml` to `cordis.patch.yml.bak-<ms>` and the next launch writes `[]`. See [harness discussion 14400](https://github.com/deepseek-ai/deepseek-harness/discussions/14400). Pro repair copies the newest backup back. Host rows come back. Third-party plugin rows stay disabled until you turn each one on. A `.bak-*` next to a file that still parses is listed and not deleted.

`undohaven upgrade` is the pre-upgrade snapshot for a runtime install. This tree has no `undohaven guard preflight`. Plugin realignment after a runtime change is `undohaven guard align` on a separate change that is not merged here. Doctor does not call it.

## A failed tool, or an old plugin message, sticks until restart

Report: [harness discussion 14411](https://github.com/deepseek-ai/deepseek-harness/discussions/14411)

A tool failure, and a third-party message that still uses the old `source: { kind: "plugin" }` shape, both end the turn with:

```
SessionFormatError: format v4 message requires a producer-owned source kind
```

The comment on that report says the same throw happens for plugin messages that still use that shape. Nothing is written to the session file. The session works again after a restart, and the failure comes back if the same message is sent again. Doctor tells you to restart. It does not rewrite the log.

## An older official package shadows the host

Reports: [harness discussion 14486](https://github.com/deepseek-ai/deepseek-harness/discussions/14486), [harness discussion 14515](https://github.com/deepseek-ai/deepseek-harness/discussions/14515)

The app can look fine while six services stay pending. Creating a workspace fails with:

```
active Service "workspaceController" is unavailable
```

The startup log, which the next launch may truncate, says:

```
waiting for service: storageDomain
```

```
6 entries did not activate
```

```
disabling profile plugin row
```

A third-party bundle had installed `@deepseek-ai/dsh-storage-domain@0.2.2-alpha.2` into the profile. The loader used that copy instead of the host's `0.2.2-rc.5` copy. The bundle itself can be skipped on the wrong platform:

```
UnsupportedBundlePlatformError: Bundle supports Host platforms darwin; the DSH Host is running win32
```

The skipped bundle's dependencies stay in the profile and still shadow core packages. A similar new-session failure is:

```
waiting for skills
```

The free checkup lists each `@deepseek-ai/dsh-*` package in the profile whose version is not the host version, and the direct bundle whose dependency tree brought it in. The two official bundles that the existing pin check already repairs are left to that check. Pro repair encrypts the profile first, including those package files and the recent startup log, then runs the official command:

```bash
dsh plugin --profile desktop remove @deepseek-ai/dsh-cua-bundle
```

If `dsh plugin remove` is missing, or the marketplace answers `not-removable` ("the desktop manages this plugin"), repair does not stop there. See [harness discussion 14924](https://github.com/deepseek-ai/deepseek-harness/discussions/14924). It drops that dependency from `package.json` and moves profile copies of `@deepseek-ai/*` that are not the host version into `profiles/<profile>/.undohaven-aside/`. Packages that already match the host stay. Session files stay. The host's own copies then load again, which is what brings workspaces and history back. `undohaven doctor undo` writes the snapshot back, including the startup log and the official packages that were in it.

## One stale workspace id hides every workspace

Report: [harness discussion 14873](https://github.com/deepseek-ai/deepseek-harness/discussions/14873)

`storages/workspace.json` can list an id in `global.workspaceIds` that is not in `tables.workspaces`. Startup then reports `registry order references missing workspace` and the UI hides every workspace, including the ones that are still valid. `workspaceController is unavailable` can show up at the same time.

The checkup names the unmatched id. Pro `undohaven doctor repair` snapshots the file, removes only that id from `global.workspaceIds`, and leaves every workspace row and its `sessionIds` in place. `undohaven doctor undo` writes the file back.

## Already-installed plugins and 0.2.3-alpha.3

Reports: [dsh-v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3), [harness discussion 14497](https://github.com/deepseek-ai/deepseek-harness/discussions/14497)

The release says custom plugins have to migrate. Tool executors move to a Native/PTC registry:

```
Custom plugins and configurations need to migrate to the new APIs.
```

Web and desktop clients move to React 19. `ui-slots`, `ui-primitives`, and `ui-dockkit` become plugin packages, and selectors that depend on the old slot DOM hierarchy need an update. Desktop installs can still be on 0.2.2-rc.5 while that pre-release is out, which is why some people are waiting to update.

Doctor prints a hint when an installed plugin's `peerDependencies` or `engines.dsh` is an exact `0.2.2` pre-release pin, or when its source still mentions a tool executor or a slot DOM selector. The hint links the release. Doctor does not rewrite that plugin.

## A renamed config key is ignored after an upgrade

Report: [harness discussion 15031](https://github.com/deepseek-ai/deepseek-harness/discussions/15031)

`@deepseek-ai/dsh-tool-subagent` used to read `modelSelectionSettings`. From 0.2.3-alpha.3 the host reads `modelSelection` and ignores the old name with no warning. The switch can still look on.

`undohaven upgrade <version>` checks the profile before the install and again after it. `undohaven doctor` checks the installed version. A hit names the old key, the new key, and where it sits. The value is not printed.

## MCP env and headers in the profile patch

Report: [harness discussion 15025](https://github.com/deepseek-ai/deepseek-harness/discussions/15025)

MCP `env` and `headers` are stored in plaintext in `cordis.patch.yml`. A restore list for `cordis.patch.yml.bak-*` shows the timestamp and the names of keys that differ. It does not show the file. The same rule covers logs, diffs, and telemetry. `undohaven guard config` is that list.

## What undo puts back

Repair stores an encrypted copy of the profile directory, except `node_modules`, `.ignored`, and secret files (`.env`, credentials, and private keys). It also stores recent startup logs, the package directories of official packages a shadow repair may remove, and `storages/workspace.json` when a stale workspace id is removed. Undo writes those files back. Directories that repair deleted under `node_modules/.ignored` stay deleted. Copies moved under `.undohaven-aside/` stay there; undo puts the original files back beside them.

dsh-checkpoint saves a local Git snapshot of the workspace before a turn. That copy is not encrypted, it stays on this machine, and it does not move with you to another computer. The doctor snapshot is an encrypted copy of the profile so the repair itself can be undone.
