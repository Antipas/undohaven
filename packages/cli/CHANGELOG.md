# Changelog

## 0.1.20

Package description and keywords now name backup, rollback, rescue, upgrade, and migration for dsh. The README leads with the plugin install command and the unofficial third-party notice.

After a local `undohaven snapshot` that is not uploaded, human-readable output adds one line: a local snapshot will not survive `DSH_HOME` deletion (Discussion #15923), and `undohaven login && undohaven trial` starts the 14-day no-card Pro trial for an off-machine encrypted copy. `--json` output is unchanged.

## 0.1.19

`undohaven guard repair quarantine --session <id> --yes` and `undohaven guard undo quarantine` are the Pro poison-message quarantine. `guard sessions` and `guard fault` stay free and only name the event and the error class. `undohaven upgrade` flags config keys the target version ignores. `undohaven guard config` lists patch backups by time and differing key names, not file contents.

`undohaven restore` and `undohaven migrate-machine` accept `--remap old=new` and `--yes`. Pro uses them to point restored sessions at directories on this machine. A free restore still writes the original paths.

## 0.1.18

`undohaven guard preflight` blocks an official plugin that declares other platforms. `undohaven doctor repair` force-removes host packages a plugin replaced when uninstall is refused, strips a UTF-8 BOM from the profile `package.json`, and drops one stale workspace id without hiding the others. `undohaven guard repair` re-frames a single-frame v4 zstd session and leaves a session id in `workspace.json` when that session does not parse.

## 0.1.17

`undohaven doctor` reports a read-only startup checkup, including shadowed official packages and a 0.2.3-alpha.3 hint. `undohaven doctor repair` and `undohaven doctor undo` are the Pro repair. `undohaven rescue` scans from outside the host; `rescue disable` and `rescue undo` are the Pro row disable. `undohaven drop` and `undohaven take`.

`undohaven rescue sessions` and `undohaven guard sessions` are the read-only bad-session exam, including a `tool/result` outside an open turn and an unknown event type attributed to a plugin. `undohaven guard preflight <plugin-dir>` blocks a plugin that would append a surface message from `agent/pre-step`, and it flags in red a plugin that appends an event type outside the framework. `undohaven guard repair` and `undohaven guard undo sessions` are the v4 Pro repair: snapshot first, keep the original, then the host session restore, or roll back. The outside-turn `tool/result` is part of that repair. `undohaven guard update` waits for idle and records in-flight turns. `undohaven guard resume` prints the continuation prompt. Restore tells you when a hard link was skipped.

`undohaven guard repair 400` (also `--error` or `--force`) cleans a session that repeats the same 400, after an encrypted snapshot. `undohaven guard undo 400` puts that session back from `repair-undo.json`. With no subcommand, `undohaven guard undo` uses whichever journal is newer. `undohaven guard config` reports a profile the startup recovery button moved aside, and `config-restore` puts entries back. A hard link on those writes is unlinked first, or the write is refused.

## 0.1.14

Plugin restore reads the plugin list from the encrypted manifest when the local record no longer carries it. Depends on undohaven-core 0.1.15.

## 0.1.13

`undohaven rescue` lists snapshots and restores a profile when dsh will not start. `undohaven guard history` and `guard rollback --to` pick any earlier plugin point. Install and update scans show declared capabilities and the diff. Depends on undohaven-core 0.1.14.

## 0.1.12

`undohaven restore --scope tasks` puts scheduled tasks back. `--scope session --session <id>` restores one session. Depends on undohaven-core 0.1.13.

## 0.1.11

Paid prompts use `https://undohaven.com/zh/pricing` in Chinese and `https://undohaven.com/pricing` in English.

## 0.1.10

`undohaven guard scan|diff|rollback|block`. Free gets the baseline and the weekly blocklist. Pro gets pre-change snapshots, diff, and rollback. `dsh-trust-check` 0.2.6 is a direct dependency (MIT).

## 0.1.9

Paid and upgrade prompts, including bring-your-own storage, now link to `https://undohaven.com/pricing?utm_source=cli`.

## 0.1.8

Repository URLs point at github.com/Antipas/undohaven. Restore follows dsh 0.2.2-rc.5 session workspace roots.
