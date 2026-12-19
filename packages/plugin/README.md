# dsh-undohaven

![dsh-plugin](https://img.shields.io/badge/dsh--plugin-181717)

```bash
dsh plugin --profile web add dsh-undohaven
```

Need a backup before a dsh 0.3.0 upgrade, a rollback after a bad plugin update, or a rescue when dsh will not start? This unofficial third-party plugin keeps encrypted snapshots of the dsh home. Compatible with dsh `>=0.2.1-rc.5 <0.4.0`. Not affiliated with DeepSeek. Free keeps those snapshots on this machine. An off-machine encrypted copy is Pro.

It takes encrypted snapshots on start, on a timer, and when the plugin is disposed. While dsh is running it also watches `storages/*.json` and keeps the previous copy locally before the file is overwritten or deleted, so an archive that removes scheduled tasks still has a copy. It does not wait for a session-stop event. When the installed dsh version changes, startup also stores a snapshot of those storage files. The settings tab can show status, take a snapshot, and print a restore command for everything, for scheduled tasks only (`undohaven restore --to <id> --scope tasks`), or for one session (`undohaven restore --to <id> --scope session --session <id>`). Restore itself runs from the `undohaven` CLI after dsh has quit.

On startup the tab also reports a profile whose `cordis.patch.yml` is the empty template `[]` next to a `cordis.patch.yml.bak-*` file, which is what the harness startup recovery button leaves behind. Each real change to that file is stored as an encrypted version. A session that keeps returning the same 400 is `undohaven guard repair 400`, and `undohaven guard undo 400` puts that session back. v4 first aid stays `undohaven guard repair` and `undohaven guard undo sessions`. Both run from the CLI after you quit dsh.

Free keeps those copies on this machine. Pro, on the same account and the same prices, uploads them with the existing snapshot timer. `.env` and `.credentials.yaml` stay out unless you turn credential backup on. `auth.json`, `*.key`, `*.pem`, and private keys named `id_rsa` or `id_ed25519` are never included. `includesCredentials` defaults to false.

`cordis.patch.yml` inserts the `undohaven` row. A bare `- id:` looks for an entry that is not in the base profile, and dsh prints `entry "undohaven" not found`.

An agent that would have curled a public temp host can run `undohaven drop <file>` with no login. This package re-exports `dropFile` and `takeDrop` from `undohaven-core`. It does not upload on its own, and it does not add a host literal.

The launcher forwards `add` to pnpm in that profile. Before Guard itself is updated, `POST /api/undohaven/guard/update` waits until the flushed session logs show no open turn and records any turn that is still running. The update restarts dsh. The next boot prompts to continue those turns. `undohaven guard update` and `undohaven guard resume` are the same gate from the CLI. Homepage: https://undohaven.com/

## Capabilities a trust scan will see

UndoHaven is an unofficial third party, compatible with dsh, and not affiliated with DeepSeek.

- **Network.** Settings calls are same-origin paths under `/api/undohaven/`. The trust scan does not list those as outbound network. The only external host literal is `https://undohaven.com/pricing?utm_source=plugin`, a link in the settings tab. The server side, through `undohaven-core`, talks only to the API base you set, which the product uses as `https://undohaven.com`.
- **Environment.** The plugin reads the process environment only to resolve `DSH_HOME`, the agents home, and `UNDOHAVEN_HOME` / `UNDOHAVEN_DATA`. It does not read credential environment variables.
- **Files.** It reads and writes the dsh home that snapshots already cover (sessions, profile package files, skills) and the local UndoHaven data directory. The route token is `route-token` in that data directory, mode `0600`. A browser call must send it in `x-undohaven-token`. `GET /api/undohaven/token` is answered only for a same-origin loopback request.
- **Settings injection.** It registers one settings page through `settings.section` (id `undohaven`). dsh 0.2.2-rc.3 removed `settings.plugins.tab`. The page is listed in Settings, and the Plugins page shows it on the `dsh-undohaven` row. It does not inject a system prompt and it does not override a `@deepseek-ai` bundle. `cordis.patch.yml` only inserts the `undohaven` row.

`engines.dsh` is `>=0.2.1-rc.5 <0.4.0`. Checked against dsh 0.2.2-rc.5 and session-workspace-root. The settings page follows the `settings.section` contract published in `@deepseek-ai/dsh-client-ui-settings` 0.2.3-alpha.4 and 0.3.0-rc.1. The plugin does not call the removed `working_directory` tool. Restore from the CLI drops a leftover `tool-working-directory` patch entry and leaves session bytes, including `workspace-root/change`, unchanged. The Host moves the workspace root.

## 0.2.3-alpha.3 source review

Release [dsh-v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3) says custom plugins must migrate tool executors to the Native/PTC registry, move with React 19, and update selectors that depend on the old slot DOM hierarchy. `ui-slots`, `ui-primitives`, and `ui-dockkit` are now plugin packages.

This package was reviewed against that note. It was not executed on 0.2.3-alpha.3 in this environment.

Unchanged, because the source does not use those old surfaces:

- No tool executor (`registerToolExecutor`, `ToolExecutor`, or `toolExecutors`). The host entry uses cordis `ctx.inject(['connection'])` for loopback routes, which is not the tool registry.
- The settings page is `ctx.slots.inject('settings.section')` plus `ctx.slots.register`. `@deepseek-ai/dsh-client-ui-settings` 0.2.3-alpha.4 and 0.3.0-rc.1 declare that list slot; the shell renders it through `settings.section.view` and passes `{ close }`. The component does not read `close`. It does not query slot DOM (`querySelector` / `[data-slot`) and it does not import `@deepseek-ai/dsh-client-ui-settings` as a stylesheet. The client inject in `package.json` is still `@deepseek-ai/dsh-client-ui-settings`. This package does not register `plugins.bundle.config`, so the Plugins page keeps the page on the bundle row instead of replacing it.
- The page is `React.createElement` with `useState` and `useEffect`, and inline `style` objects. There is no stylesheet whose selectors walk the old slot tree.
- `engines.dsh` is `>=0.2.1-rc.5 <0.4.0`, which is not an exact `0.2.2` pre-release pin.
- Loopback routes use `peekConnection`: a direct `ctx.connection` read throws `cannot get property "connection" without inject` when the service was not declared. The probe catches that, tries `ctx.reflect.get('connection', false)`, and otherwise `ctx.inject(['connection'])`. A profile with no connection service skips the routes.
