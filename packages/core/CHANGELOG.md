# Changelog

## Unreleased

Poison-message quarantine sits on the existing session snapshot, host `restoreReleasedV4Artifact`, and one-step rollback. Free diagnosis names the event and the class (missing role/id, content-less tool-addition, moderation rejection of a web tool result). Pro `quarantinePoisonSessions` writes only after confirmation. A tool-result replacement changes what the model sees; the original stays in the snapshot. Guard flags renamed config keys such as `modelSelectionSettings`, and a `cordis.patch.yml.bak-*` view returns timestamps and differing key names only. No version bump in this change.

Pro cross-machine restore can remap session paths. `planPathRemap` / `applyPathRemap` run after a restore when a stored `header.cwd` or workspace path is not a directory on this machine. The user confirms with a mapping. Only the first log frame is rewritten, `storages/workspace.json` is updated, and the session directory follows the host `projectKey`. A pre-remap snapshot is written first. The host session load has to accept the file, or that snapshot is restored. `PLANS.pro.pathRemap` is true. `PLANS.free.pathRemap` is false.

## 0.1.19

`guard preflight` blocks an official plugin whose `dsh.bundle.platforms` omit this host. `repairStartup` force-removes a profile overlay of `@deepseek-ai/*` when `dsh plugin remove` is missing or returns `not-removable`, and it drops a `global.workspaceIds` entry that is not in `tables.workspaces`. `repairBrokenSessions` splits a single-frame `session.v4.jsonl.zstd` so the first frame is only the header line, and it does not drop a session id that failed to parse.

## 0.1.18

`startupCheckup`, `repairStartup`, and `undoStartupRepair` add the external startup checkup behind `undohaven doctor`. The checkup also reports official `@deepseek-ai/dsh-*` packages that shadow the host, names the bundle that installed them, and keeps a static 0.2.3-alpha.3 hint. `rescueScan` and `rescueDisable` name required plugins from the startup log and disable the suspect row without starting the host. Encrypted temporary drops: `dropFile` / `takeDrop`, fragment key, and `inspectPublicUpload`.

Bad-session first aid stays inside Pro / Guard. `inspectSessionHome` reads v4 session logs and names the plugin when a broken record's `source.kind` is `plugin:<id>`. It also reports a `tool/result` outside an open turn, and it attributes an event type outside the framework vocabulary to the plugin that appends it. `preflightPlugin` blocks a package that appends a surface message from `agent/pre-step`, and it flags in red a package that `session.append`s a type outside that vocabulary. `repairBrokenSessions` fixes a surface event that ran ahead of the protected system head, a `turn/end` whose `reason` is null, and an outside-turn `tool/result` (rewritten to `session/title` with the same `seq` and `time`). It encrypts a snapshot and keeps the original as `.corrupt-<time>` before writing. A hard link is copied and unlinked, not written through. The host `restoreReleasedV4Artifact` has to accept the file; otherwise the snapshot is written back. `undoBrokenSessionRepair` uses `session-repair-undo.json`. Restore skips a hard link it cannot unlink and reports it. `prepareGuardUpdate` waits until no turn is open, then records any turn still running. `resumeAfterGuardUpdate` prompts to continue those turns after the restart, and stops after three cutoffs in a row. `watchStorages().stop()` waits until an in-flight storage capture finishes, so a following delete does not race that write.

A repeated 400 at the same message slot is a separate repair (`repairSession`). Known cases are a lone UTF-16 surrogate, an interrupted reasoning-only assistant message, and a literal image token. Anything else rolls the log back to the event before that message. That path keeps its own journal, `repair-undo.json`. A wiped `cordis.patch.yml` (empty `[]` beside a `.bak-*` file) is reported on startup. Each real change to that file keeps an encrypted version so one entry can be put back. Host rows from the backup are restored; third-party rows stay disabled. Those writes unlink a hard link first and refuse the write if the link cannot be removed.

## 0.1.15

A bring-your-own index stores only the snapshot id, time, encrypted manifest, and chunk ids. Plugin specs and the other metadata sit inside the manifest, which is padded to 64 KiB. The byte total sent with a snapshot is that padded size. Older unpadded manifests and older full index records still open.

## 0.1.14

Snapshots skip symlinks, junctions, model-weight files, and files over 64 MB. Guard keeps a per-plugin history and reads declared `dshhub.permissions.network` domains.

## 0.1.13

Before a `storages/*.json` file changes, the previous bytes are kept as a local snapshot. A dsh version change also takes a storage-only snapshot at startup. Restore can merge scheduled tasks, or write one session back, without `includesCredentials`.

## 0.1.12

`undohaven-core` runs on Node >= 22.19. File snapshots share the same encryption as dsh snapshots.

## 0.1.11

Chinese upgrade prompts link to `https://undohaven.com/zh/pricing`. English prompts stay on `https://undohaven.com/pricing`.

## 0.1.10

UndoHaven Guard: baseline hashes, capability diff via dsh-trust-check 0.2.6 (MIT), pre-change snapshots for Pro, and rollback of the plugin spec plus the dsh config directory. Rollback cannot remove OS-level persistence.

## 0.1.9

Upgrade prompts for a successful rollback, cloud quota, and a second device now include `https://undohaven.com/pricing?utm_source=cli`.

## 0.1.8

Restore compatibility with dsh 0.2.2-rc.5: session bytes stay intact, and the removed `working_directory` model tool is stripped on restore.
