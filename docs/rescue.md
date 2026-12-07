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

Pro repair is `undohaven guard repair`, then `undohaven guard undo` if you want the snapshot back. Before a plugin is installed, `undohaven guard preflight <plugin-dir>` blocks the `agent/pre-step` surface-append pattern. The same check flags a plugin that calls `followup()`, `steer()`, `inject()`, or `send()` without `role` and `id`. It does not hard-block that second pattern. This is part of UndoHaven Pro / Guard, not a separate product and not a separate price.

## A persisted message with no role

Report: [harness discussion 15005](https://github.com/deepseek-ai/deepseek-harness/discussions/15005)

A plugin called the inbox API and left out `role` and `id`. The event was stored as a `user/message`. Every later turn failed at the same slot:

```
422 INVALID_REQUEST: messages[635]: missing field `role`
```

After a restart the session would not open: `stored session ... failed validation`.

`undohaven guard sessions` names that event. It does not change the file. Pro `undohaven guard repair quarantine --session <id> --yes` encrypts a snapshot first, writes `role: "user"` and a fresh id, packs sequence numbers, and loads the file with the host's `restoreReleasedV4Artifact`. If that load fails, the snapshot is written back. `undohaven guard undo quarantine` writes it back later. The original bytes stay in the snapshot and in the `.corrupt` file beside the log.

The same command lists recently installed plugins that call the inbox API. For writes that have not happened yet, Guard can point at `dsh plugin add github:argszero/dsh-message-shape-guard#v0.1.0`. UndoHaven does not include that plugin's code. A session that is already broken still needs this quarantine.

## A tool-addition message with no content

Report: [harness discussion 15024](https://github.com/deepseek-ai/deepseek-harness/discussions/15024)

After a tool was added mid-session, the request carried a system message with `tools` and no `content`. Some OpenAI-compatible gateways answered:

```
HTTP 400 {"type":"upstream_error","code":"upstream_error"}
```

The same body with `content: ""` was accepted. Quarantine looks for an official reshape on the host session module (`reshapeToolAddition`, `toolAdditionContent`, or `TOOL_ADDITION_CONTENT`). The hosts in that report do not export one, so the message gets an empty content string. The tools array stays.

## A web tool result the provider rejects

Report: [harness discussion 15039](https://github.com/deepseek-ai/deepseek-harness/discussions/15039)

`web_fetch` pulled a large page into a tool result. Every later turn was rejected:

```
Content Exists Risk
```

The wording is matched loosely, because providers change it. The same error at the same `messages[N]`, twice, marks that event. Quarantine does not run until you pass `--yes`. It replaces the tool result the model would see with a short note. The original text stays in the encrypted snapshot and the `.corrupt` file. It is not deleted from that copy. Replacing a tool result changes what the model sees.

The free commands (`undohaven guard sessions`, `undohaven guard fault`, `undohaven rescue sessions`) only report which event and which class. Fix and rollback are Pro. This is not a separate product and not a separate price.
