<!--
SITE COPY — not deployed from this repo.
Publish later on the public site (for example /rescue and /zh/rescue).
Do not deploy a Worker from this change.
This page is an unofficial third-party note. It is not a harness product page.
-->

# Out-of-host rescue

Unofficial third-party tool, compatible with dsh. Not affiliated with the harness authors.

When the desktop app will not open, a plugin inside it cannot run either. `npx undohaven rescue` and `undohaven rescue` read the profile and the startup log from outside the host. The free command only reports. It does not change files. Disabling a suspect row is part of UndoHaven Pro / Guard, not a separate product and not a separate price.

```bash
npx undohaven rescue
undohaven rescue disable
undohaven rescue undo
undohaven rescue list
undohaven rescue --to SNAPSHOT_ID
```

Quit the app before a disable or a rollback. These notes quote the report. They are one more way to try, not a promise that the app will open.

## The desktop does not name the two plugins

Report: [harness discussion 14671](https://github.com/deepseek-ai/deepseek-harness/discussions/14671)

Startup stopped with:

```
startup failed: 2 required plugins did not activate
```

The window did not open, so nothing in the app could disable a plugin, and the message did not say which two. The same report says a third-party plugin had declared `@deepseek-ai/dsh-tools` as its own dependency. The installer then hoisted an older copy over the host package, and the tools service was missing.

The host's own longer diagnostic, when it is still in the log, names each required id:

```
tool-registry-native (required)
tool-registry-ptc (required)
```

Rescue reads that log. It prints those ids when they are there. It also names every installed plugin whose `package.json` lists `@deepseek-ai/dsh-*` under `dependencies` or `optionalDependencies`, including when the versions currently match and the host is fine. A matching version is still a warning: the next install can hoist over the host copy.

The same log can show a plugin write taking the whole process down:

```
EPERM: operation not permitted, open
```

Rescue keeps the package name from that path and does not print the rest of the path.

`undohaven doctor` already reports an official `@deepseek-ai/dsh-*` copy in the profile whose version is not the host, and which bundle brought it in. Rescue uses that same check. It does not run `dsh plugin remove`, because that command needs a host that can start.

## Disable and roll back

Pro `undohaven rescue disable` encrypts a snapshot of the profile first, then sets `disabled: true` on the suspect plugin row in `cordis.patch.yml`. It does not delete `node_modules`, and it does not need dsh to be running. `undohaven rescue undo` writes that snapshot back.

`undohaven rescue --to SNAPSHOT_ID` is the older profile rollback: it writes that snapshot's `package.json`, `pnpm-lock.yaml`, and `cordis.patch.yml` back. `undohaven rescue list` lists snapshots. Both of those still run when dsh is not running.

A disable does not remove a hoisted package from disk. If the host still resolves that copy, roll back with `--to`, or run `undohaven doctor repair` when a `dsh` binary is available to remove the bundle.

## A plugin wrote the session so it will not open

`undohaven rescue sessions` and `undohaven guard sessions` are read-only. They do not start the host. A broken record that says `source.kind` is `plugin:<id>` is attributed to that plugin, and to the installed package when the id matches one.

Pro repair is `undohaven guard repair`, then `undohaven guard undo` if you want the snapshot back. Before a plugin is installed, `undohaven guard preflight <plugin-dir>` blocks the `agent/pre-step` surface-append pattern, and it flags in red a plugin that appends an event type outside the framework vocabulary. The exam also names a `tool/result` written outside an open turn. Repair rewrites that row to `session/title`, keeping `seq` and `time`, under the same snapshot and `.corrupt` contract. A hard-linked path is unlinked before the write, or the write is skipped. `undohaven guard update` waits for idle and records in-flight turns before an update that restarts dsh. `undohaven guard resume` prompts to continue them. This is part of UndoHaven Pro / Guard, not a separate product and not a separate price.
