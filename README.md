# UndoHaven

Unofficial third-party tool for dsh. Compatible with dsh. Not affiliated with DeepSeek. 非官方第三方，兼容 dsh，与 DeepSeek 没有隶属关系。

Before a dsh 0.3.0 upgrade, take an encrypted snapshot. UndoHaven also covers rollback, rescue when dsh will not start, and cross-machine migration. Free keeps local encrypted snapshots (1 GB / 7 days / 1 device). An off-machine encrypted copy is Pro ($6/mo, $48/yr, 14-day no-card trial).

## Install

```bash
dsh plugin --profile web add dsh-undohaven
```

CLI alternative: `npx undohaven init`

```bash
dsh plugin --profile web add dsh-log-gate
```

```bash
npm i -g undohaven
```

`pi-undohaven` is a separate package for the pi coding agent. It is an unofficial third-party package, not affiliated with pi's authors or with DeepSeek. Node >= 22.19.

```bash
pi install npm:pi-undohaven
```

`opencode-undohaven` is a plugin for OpenCode 1.x and 2.x: encrypted local snapshots of the OpenCode config, `.opencode/` and project `opencode.json`/`AGENTS.md`, with `undohaven_snapshot`, `undohaven_list` and `undohaven_undo` tools. It is an unofficial third-party plugin, not affiliated with OpenCode. Add `"plugin": ["opencode-undohaven"]` to `opencode.json` (OpenCode 2.x: `opencode plugin add opencode-undohaven`). See `packages/opencode`.

`dsh.bundle` lives in `packages/plugin` (`dsh-undohaven`) and `packages/log-gate` (`dsh-log-gate`). The repository root also declares `dsh.bundle`, pointing at the main plugin in `packages/plugin`, so directory scanners and `dsh plugin --profile web add github:Antipas/undohaven` resolve to UndoHaven. Prefer the npm package names above. This monorepo cannot expose two root bundles; install `dsh-log-gate` and `pi-undohaven` from npm.

## Packages

Versions in this tree:

- `packages/core` — `undohaven-core` 0.1.20
- `packages/cli` — `undohaven` 0.1.20 (`npx undohaven` also works)
- `packages/plugin` — `dsh-undohaven` 0.1.20
- `packages/pi` — `pi-undohaven` 0.1.3
- `packages/opencode` — `opencode-undohaven` 0.1.2
- `packages/log-gate` — `dsh-log-gate` 0.1.11

`npx undohaven init` creates a local key and the first encrypted snapshot. Local snapshots need no account; keys stay on the machine. Compatibility declared in the dsh plugin packages: dsh `>=0.2.1-rc.5 <0.4.0`, Node.js `>=24.9`. `undohaven-core` and `pi-undohaven` also run on Node >= 22.19.

## Encrypted drop

`undohaven drop <file>` is the one-command stand-in for a public temp host. It seals the file on this machine with the same AES-256-GCM as `packages/core/src/crypto.js`, uploads ciphertext only, and prints a link whose key is in the fragment (`#k=`). No account. Default life is 1 hour. `undohaven take <url>` writes the file back. The download request does not include the key.

```bash
node scripts/drop-dev.mjs
node packages/cli/bin/undohaven.js drop ./notes.txt --api http://127.0.0.1:8787
node packages/cli/bin/undohaven.js take 'http://127.0.0.1:8787/d/drop_…#k=…'
```

Quote the take URL so the shell keeps the fragment. Hours can be `1`, `6`, `24`, or `48`. Those windows are free. They are not a new plan. Stored ciphertext is at most 100 MB, padded to 64 KiB. One network can upload 8 drops and 100 MB per hour, and keep 200 MB live.

`dsh-undohaven`, `pi-undohaven`, and `opencode-undohaven` call the same `dropFile` / `takeDrop`. OpenCode refuses a tool call that would send `~/.dsh`, `.env`, keys, or session logs to a public temp host and points at `undohaven drop`. `dsh-log-gate` does not see shell HTTP, and `undohaven doctor` does not either. The check is `inspectPublicUpload` in `undohaven-core`.

The Worker handler is `packages/core/src/drop-worker.js`. Mount it on the existing Worker. Do not deploy a second Worker from this repo. Apply `migrations/drops.sql` by hand. `AUTO_MIGRATE` is off. Ciphertext uses the existing R2 bucket `undohaven-chunks` under `drops/<id>`.

When dsh will not start, `undohaven rescue` reads the profile and the startup log without loading the host. It names a plugin that declared `@deepseek-ai/dsh-*` as its own dependency, and it names required plugins when the log has their ids. Pro can run `undohaven rescue disable` after an encrypted snapshot; `undohaven rescue undo` writes that snapshot back. `undohaven rescue list` and `undohaven rescue --to <id>` still list snapshots and write that profile's `package.json`, `pnpm-lock.yaml`, and `cordis.patch.yml` back. `undohaven guard history <plugin>` lists recorded points. Pro can run `undohaven guard rollback <plugin> --to <snapshot-or-version>` to put one package spec back.

Pro cross-machine restore can remap session paths. dsh keeps the original project in the first frame of the session log (`header.cwd`). If that directory is not on this computer, a turn fails with `WORKING_DIRECTORY_UNAVAILABLE`, and a session forked with Continue inherits the same path. `undohaven restore` and `undohaven migrate-machine` still write the snapshot back unchanged unless the account is Pro and the user confirms. Confirmation is `--remap old=new` (repeatable), `--yes` when a home-directory substitution is obvious, or an interactive `y`. After that, only the first frame of each affected log is rewritten, `storages/workspace.json` paths are updated, and the session directory moves with the host's `projectKey`. An encrypted snapshot is taken first. The host has to load the session; if it does not, that snapshot is written back. A path that already exists, including a different-case match on Windows or macOS and a linked git worktree that is still present, is left alone. A mapping of a repository does not swallow a checkout under `.worktrees`. Later frames, including `workspace-root/change`, are not rewritten.

`undohaven rescue sessions` and `undohaven guard sessions` read v4 session logs without changing them. When a broken record's `source.kind` is `plugin:<id>`, the exam names that plugin. A `tool/result` that sits outside an open turn is reported too, and an event type outside the framework vocabulary is attributed to the plugin that appends it when that plugin is installed. `undohaven guard preflight <plugin-dir>` is the before-install check. It blocks a package that appends a `user/message`, `assistant/message`, `developer/message`, or `tool/result` from `agent/pre-step`. It also flags in red a package that `session.append`s an event type outside the framework vocabulary. Pro `undohaven guard repair` is the same product, not a separate price. It encrypts a snapshot, keeps the original log as `.corrupt-<time>` (a copy when the path is a hard link), then applies three repairs: a surface event that landed before the protected system head is moved after that head and sequence numbers are packed, a `turn/end` with `reason: null` becomes `{kind:"interrupted"}` in that frame only, and a `tool/result` outside an open turn becomes `session/title` with the same `seq` and `time`. The host's `restoreReleasedV4Artifact` has to accept the file. If it does not, or it cannot be loaded, the snapshot is written back. `undohaven guard undo` writes that snapshot back later. Empty tool-call ids, string `agent/inbox/spliced` inserts, and unknown event types are reported and left unchanged. Restore and repair do not write through a hard link: when `nlink` is greater than 1 the path is unlinked first, or the write is skipped and reported. `undohaven guard update` waits until no turn is open, records any turn that is still running, and `undohaven guard resume` (also the plugin after the restart) prompts to continue those turns. A session that was cut off again after each of its last three resumes is left alone.

`npx undohaven doctor` (and `undohaven doctor`) is a startup checkup that does not need dsh to be running. Without Pro it only reports. Pro repair takes an encrypted snapshot of the profile first; `undohaven doctor undo` writes that snapshot back. See `docs/doctor.md`.

Pro Guard can also try a session that keeps failing with the same 400. `undohaven guard repair 400 --session <id>` takes an encrypted snapshot of that session first. `undohaven guard undo 400` puts it back from `repair-undo.json`. With no subcommand, `undohaven guard undo` uses whichever repair journal is newer, so the v4 first-aid journal `session-repair-undo.json` still works. If the startup recovery button leaves `cordis.patch.yml` as `[]` beside a `.bak-*` file, startup asks before restoring: host settings come back, and third-party plugin rows stay disabled until you turn each one on. A backup list shows the time and the names of differing keys. It does not show the file. `cordis.patch.yml` holds MCP env and headers in plaintext, so that file is treated as sensitive in logs, diffs, and telemetry. Copy for a later site page is in `docs/session-repair.md`. This is not a separate product.

`undohaven guard sessions` and `undohaven guard fault` also name a poison message: a persisted event with no `role`/`id` (422 `missing field role`), a tool-addition system message with no `content` (400 `upstream_error`), or a `web_fetch` / `web_search` result the provider rejects as content risk. The free commands only say which event and which class. Pro `undohaven guard repair quarantine --session <id> --yes` takes the same encrypted snapshot, rewrites the log (one header line in the first frame, then event frames, sequence numbers packed), and asks the host `restoreReleasedV4Artifact` to load it. If that load fails, the snapshot is written back. Replacing a tool result changes what the model sees. The original stays in the snapshot and the `.corrupt` file. Nothing is deleted without that confirmation. After a missing-role fix, Guard lists recently installed plugins that call `followup` / `steer` / `inject` / `send`. Write-side prevention is `dsh plugin add github:argszero/dsh-message-shape-guard#v0.1.0`. UndoHaven does not include that plugin's code. `undohaven guard undo quarantine` puts the snapshot back. `undohaven upgrade` and `undohaven doctor` flag config keys a newer host ignores, such as `modelSelectionSettings` after 0.2.3-alpha.3. Only the key name is printed.

A bring-your-own index stores only the snapshot id, time, encrypted manifest, and chunk ids. Plugin specs stay inside the encrypted manifest. The server can see the account id, optional display name, device id, device label, snapshot time, snapshot kind, dsh version, the credential flag, padded byte total, chunk count, manifest size, and HMAC chunk ids. It cannot see paths or per-file sizes (`packages/core/src/crypto.js`, `packages/core/src/byo.js`).

`auth.json`, `*.key`, `*.pem`, and private keys named `id_rsa` or `id_ed25519` are never included in a dsh snapshot. `.env` and `.credentials.yaml` stay out unless credential backup is turned on.

Homepage: https://undohaven.com  
log-gate: https://undohaven.com/log-gate

## License

MIT
