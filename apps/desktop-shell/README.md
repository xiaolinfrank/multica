# BayClaw Desktop Shell

A small Electron shell that loads the live BayClaw web UI directly from your
server and adds one native capability a browser cannot provide: opening NAS
folders in Finder (macOS) or Explorer (Windows) with the correct parent volume
mounted.

It contains **no frontend bundle**. A web deploy is picked up on the next
reload; shipping a new desktop build is only needed when the shell itself
changes.

## Why a separate package

`apps/desktop/` is the full Multica desktop client: React, the shared views,
bundled daemons, and a local renderer build. This package is deliberately the
opposite — two preload scripts, a handful of main-process modules, and `tsc`.
It exists as `apps/desktop-shell/` so upstream desktop work can merge cleanly.

## Architecture

```text
apps/desktop-shell/
  src/shared/url-protocol.ts   URL normalization + bayclaw-open:// parsing
  src/main/config.ts           CLI/env > user config > bundled defaults
  src/main/server-config.ts    Reads collab_space_host from /api/config
  src/main/electron-net.ts     electron.net transport for main-process HTTP
  src/main/window-security.ts  Navigation, origin, certificate, and URL guards
  src/main/permissions.ts      Scoped session permission allowlist
  src/main/window-state.ts     Window bounds persistence across launches
  src/main/window-foreground.ts Native foreground signal for the web UI
  src/main/notifications.ts    Banner validation, dedupe, and click routing
  src/main/tray.ts             System tray icon, tooltip, and menu template
  src/main/downloads.ts        Attachment download URL guard + save naming
  src/main/context-menu.ts     Native right-click menu for unhandled clicks
  src/main/menu.ts             Application menu template
  src/main/updater.ts          Self-hosted update check, download, and apply
  src/main/update-scheduler.ts Startup, 4h periodic, and wake-from-sleep update scheduler
  src/main/nas-path.ts         macOS mount/stat and Windows UNC handling
  src/main/setup-page.ts       Self-contained first-run settings screen
  src/main/index.ts            Lifecycle, protocol registration, IPC, menus
  src/preload/index.ts         window.desktopAPI for the remote web UI
  src/preload/setup.ts         window.shellSetupAPI for the local settings page
```

- The main window loads `serverUrl` with `contextIsolation: true`,
  `nodeIntegration: false`, `sandbox: true`, and `webSecurity: true`.
- The remote page receives exactly these IPC calls — `shell:open-local-path`,
  `shell:open-external`, `shell:download-url`, `shell:get-info`,
  `shell:show-notification`, `shell:set-unread-badge`,
  `shell:get-window-foreground`, and `shell:inbox-open-ready` — and the main
  process re-checks the caller's origin against `serverUrl` on every one. The
  local settings window gets two more (`shell:setup-get`, `shell:setup-save`)
  that every other window is refused.
- The window remembers its size, position, and maximized/full-screen state in
  `window-state.json` and restores them on the attached displays at launch.
- Closing the main window hides it to the system tray instead of quitting, so
  the realtime connection keeps delivering new inbox items and chat replies.
- The settings page is a local `file://` document with a strict CSP. Only that
  window gets the settings preload; a served page can never rewrite the server
  URL or turn on certificate trust.

## Unified desktop shell (Star / BayClaw)

When Star is enabled and the user is signed in to BayClaw, a 76 px vertical
segmented switcher provides access to both destinations in the same window.

| View | Source | Preload |
| --- | --- | --- |
| Star (星舵 / HelixHelm) | Managed local runtime, attached local instance, or a remote HTTPS deployment | `star.js` |
| BayClaw (贝壳 / Team Space) | The configured BayClaw `serverUrl` | `index.js` |

- Monitor local execution from Star’s built-in 本机执行 page, backed by Herdr (`hc`).
- The rail and Star status screen are local `file://` documents with a strict
  CSP (`default-src 'none'`), no remote assets, and `textContent`-only rendering.
- `star` configuration: `enabled`, `mode` (`local` / `attached` / `remote`),
  `defaultLanding`, optional `instanceDir`, optional `remoteUrl`, and an
  optional `runtimeManifestPath`.
- `herdr` configuration: `enabled` and `autoDiscoverAgents`. The bundled `hc`
  binary is found through the packaged resources or `BAYCLAW_HC_BINARY_PATH`.
- Star installs the managed runtime automatically on first use and retries a local
  startup error once. If an inactive attached configuration has a managed runtime
  available, Star switches to it automatically. A failed background update rolls
  back when a previous working release is available.
- The local Star status screen shows startup and install progress. If recovery
  requires input, it offers one primary action, such as retrying startup or
  switching an inactive attachment to the managed runtime.
- In Settings, **Unified Account** shows the handshake for managed local Star.
  It waits for startup, then shows **Synced** once the owner and local session
  are ready. If the handshake fails, follow the reason shown beside **Star**
  and choose **Sync now** to retry. A retry for the same signed-in account
  reuses its valid CLI profile. Attached and remote instances skip this step.
- A manual update reports success only after the requested local version starts.
  If installation succeeds but startup fails, retry it from the Star status screen.
  On Windows, the gateway has up to seven minutes to become ready. The
  workbench has its own five-minute startup timeout.

### Star floating orb and chat

With a signed-in local Star runtime that supports floating windows v2, enable
**Star Floating Orb** from the View menu or **显示星舵浮窗** from the tray. Drag the
orb to move it, click it to open chat nearby, or right-click it for Star actions.
Opening chat leaves the main window in place. Use the arrow in the chat header
to bring Star forward. Drag a blank part of either header to move its window.

Chat opens at 520 × 760 device-independent pixels, limited to the display's
work area. Resize it to taste. Collapsing to the orb keeps the conversation and
your chosen size for the next click.

With voice input enabled, click the microphone to dictate, then click it again
to finish. Review the transcript in your draft before sending. Collapsing chat
ends recording. The orb itself has no microphone access.

### Managed Star runtime layout

```text
<runtimeRoot>/
  current.json                      # { schemaVersion: 1, version, runtimeDir, sha256, installedAt, previous… }
  releases/<version>/
    runtime-manifest.json           # entry: { node, gateway, workbench }
    node/ openclaw/ application/
    bin/openclaw-gateway.mjs
    bin/workbench.mjs
```

The layout contains **no symbolic links**, so Windows works without
Administrator or Developer Mode. Installs verify the SHA-256 (and an optional
Ed25519 signature) of the archive, reject absolute paths, `..` traversal, and
symlinks before switching `current.json`. Declared Node and OpenClaw versions
must agree across the feed and archive. The installer checks the actual host
package and any channel SDK copy. An overlay can reuse only a matching base
with the same components. A base change needs the full download.

Before a managed OpenClaw schema upgrade the shell waits for the old gateway
to stop. It copies the local state and agent SQLite stores, write-ahead logs,
seals, configuration and available client credentials to a private directory
under `star-data/openclaw-backups/`. The shell checks file digests and opens the
copied stores read-only before starting the new gateway. On Windows, a failed
SQLite read or open during inspection can be retried twice. If verification
still fails, the new gateway stays stopped. Treat these files as
credentials. Keep a separate, verified backup of the complete profile, including
workspaces and any external stores.

The previous runtime stays installed. Manual and automatic rollback recheck
database compatibility before switching. Once a migration exceeds the older
runtime's supported schema, keep the new data and use a compatible runtime.
For recovery, stop both processes, preserve the current profile including any
new messages, and verify a matching backup in an isolated profile first.
The shell never overwrites a live profile with an older snapshot.

### Dual-track update feeds

| Track | Manifest | Artifact |
| --- | --- | --- |
| Shell | `/downloads/shell/latest.json` | macOS zip / Windows NSIS |
| Star runtime | `/downloads/star-runtime/latest.json` | per-platform `tar.gz` / `zip` |

Both feeds are fetched through the same `electron.net` transport, follow at most
three same-origin redirects, and never trust a cross-origin URL.

When an update reuses an installed base, the installer copies OpenClaw plugin
directories independently so the new and rollback releases can both load them.

### Cross-origin IPC isolation

`star.js` is attached to the Star view and is the only preload that can raise
Star notifications, set its unread badge, open team links, or start the CLI
consent login; every call re-checks the sender's exact loopback/remote origin.
The local status screen uses a separate `star-status.js` preload whose channels
are accepted only from that exact `file://` view, so a remote or loopback Star
page never receives install, rollback, or settings capabilities.

### Star voice input

`window.starDesktopAPI.voice` streams PCM s16le mono audio at 16 kHz through the
shell main process to the configured BayClaw server. The main process applies
its managed AI upstream transport settings and keeps the device PAT in the main
process. The managed config supplies ASR availability and session limits.

| IPC channel | Purpose |
| --- | --- |
| `star:voice-get-availability` | Read managed ASR availability |
| `star:voice-get-mic-permission` | Read system microphone permission |
| `star:voice-request-mic-permission` | Request microphone permission on macOS |
| `star:voice-open-mic-settings` | Open system microphone privacy settings |
| `star:voice-start` | Start a session and wait for readiness |
| `star:voice-audio` | Send audio to the active session |
| `star:voice-stop` | Finish audio and wait for a terminal result |
| `star:voice-cancel` | Cancel the active session |
| `star:voice-event` | Deliver recognition and terminal events to the session owner |

The Star session grants microphone capture to the trusted origin for audio-only
requests. Camera, mixed audio/video, and display capture are denied. Team Space
continues to deny microphone capture. On macOS, the packaged app declares the
microphone purpose through `NSMicrophoneUsageDescription` in Info.plist and
includes the `com.apple.security.device.audio-input` entitlement.

### Star speech synthesis and window attention

The local AI proxy forwards `POST /v1/audio/speech` to the managed AI gateway,
exchanging the loopback token for the device PAT and streaming the audio and
its response headers without caching. Star can read the current foreground
state and subscribe to changes through `window.starDesktopAPI.window`. Star is
attended when the main window is visible, unminimized, and focused, and Star
is the active view.

### Team CLI profile sync

"Link Star to Team Workspace…" (tray) runs `multica`'s browser consent login
against the configured server. It non-destructively aligns
`~/.multica/profiles/helixhelm-<instance>/config.json` with the shell's server
and enterprise CA while preserving an existing token and workspace, and never
copies a token from the global `~/.multica/config.json`. The first same-origin
consent URL opens inside the Team Space view, reusing the user's signed-in
session.

## Native notifications, badges, and background keepalive

The web UI calls `window.desktopAPI.showNotification(payload)` for a new inbox
item or chat reply; the main process validates the payload, applies app-wide
dedupe, and raises an Electron `Notification`.

- **Foreground policy.** Banners appear in the background *and* in the
  foreground, except when a foreground content window already shows the exact
  destination: `/{slug}/inbox` for inbox items (unless `?view=archived` or
  `?view=snoozed`) or `/{slug}/chat` for a chat reply (with no `?session=` or
  the matching one). Any other page, workspace, or filter still shows the
  banner. The same `itemId` is deduplicated across all windows, including
  suppressed ones.
- **Click routing.** A click restores, shows, and focuses the main window
  (macOS also steals app focus). When the page is on the configured origin and a
  newer web UI has announced `shell:inbox-open-ready`, the click sends
  `shell:inbox-open` for instant in-app navigation; an older deployment gets a
  same-origin `loadURL` to the inbox item or chat session instead. An unresolved
  `slug` only focuses the app.
- **Windows.** The shell sets `app.setAppUserModelId("ai.bayclaw.shell")` so
  Action Center shows BayClaw, and flashes the taskbar entry when the window is
  not foreground.

`window.desktopAPI.setUnreadBadge(count)` mirrors the unread total onto the
macOS dock badge (`N` / `99+`) or Linux badge count and the tray tooltip/menu.
The main window's count is authoritative; child windows only fill in until it
reports. The badge clears on a server switch, a `/login` navigation, and when
every reporting window closes.

`getWindowForeground()` / `onWindowForegroundChanged(cb)` expose the real
native focus state, so the web UI never treats a hidden or backgrounded window
as reading incoming messages.

**Hide to tray.** Closing the main window (X, red button, `Cmd+W`/`Ctrl+W`)
saves its geometry and hides it with `backgroundThrottling` enabled. Hidden
or occluded views pause GPU rendering and animations while open WebSockets
continue receiving realtime events. On macOS a native
fullscreen window leaves fullscreen before hiding. Child and settings windows
close normally. The tray (`assets/tray/`) offers Open BayClaw, Open Inbox,
Check for Updates, Server Settings, and Quit; Quit, updates, and quitting the
app all set the quit flag so the window closes for real. A window that failed
to load is destroyed instead of hidden.

## Local development

Start the web app (default port `13000`) and point the shell at it:

```bash
pnpm dev:shell -- --url=http://localhost:13000
```

Or use the environment variable:

```bash
BAYCLAW_SHELL_URL=http://localhost:13000 pnpm dev:shell
```

`http://` is accepted only for `localhost`, `127.0.0.1`, and `[::1]`. Everything
else must be `https://`.

Other environment variables:

| Variable | Effect |
| --- | --- |
| `BAYCLAW_SHELL_URL` | Server URL override (same as `--url=`). |
| `BAYCLAW_ALLOW_SELF_SIGNED_CERT` | `1` / `true` trusts a self-signed certificate for that host only. |
| `BAYCLAW_COLLAB_SPACE_HOST` | Pins the trusted NAS host instead of discovering it. |

Command-line and environment values are not persisted. Clearing them returns
the shell to the saved configuration.

## Configuration

Resolution order:

1. `--url=<url>` or `BAYCLAW_SHELL_URL` (plus the two optional variables above)
2. `shell-config.json` in the app's per-user data directory
3. A bundled `shell-defaults.json` in the app resources directory
4. The first-run settings screen

The saved file looks like this:

```json
{
  "serverUrl": "https://bayclaw.example.com",
  "allowSelfSignedCert": false,
  "collabSpaceHostOverride": "nas.example.internal"
}
```

It is written atomically with `0600` permissions.

### IT preconfiguration

To ship an organization default, copy
[`shell-defaults.example.json`](./shell-defaults.example.json) to
`shell-defaults.json` (gitignored), fill in the real server and optional NAS
host, and run the package script — or pass any external file with
`BAYCLAW_DEFAULTS_FILE=/path/to/shell-defaults.json` (or `-- --defaults=/path/to/file.json`).

`scripts/package.mjs` and the `electron-builder` `afterPack` hook
(`scripts/bundle-defaults.cjs`) strictly validate the JSON and bundle the
normalized `shell-defaults.json` directly into the packaged resources directory
(`BayClaw.app/Contents/Resources/` on macOS, `resources/` next to `BayClaw.exe`
on Windows) before signing and archiving. The file is read-only; the user's
saved config always wins. Never commit a real internal URL or host.

The NAS host is normally discovered from `${serverUrl}/api/config`
(`collab_space_host`). The override exists for deployments that expose it at a
different address or block the discovery request.

#### Enterprise CA certificate

An enterprise build can also bundle the public root CA certificate of an
internal HTTPS deployment (for example a mkcert `rootCA.pem`):

- Copy it to `apps/desktop-shell/ca-cert.pem` (gitignored), pass
  `BAYCLAW_CA_CERT_FILE=/path/to/rootCA.pem`, or use `-- --ca-cert=/path/to/rootCA.pem`.
- The file must contain at least one `CERTIFICATE` PEM block and is limited to
  256 KiB. Every block is parsed as a real X.509 certificate.
- A file containing a `PRIVATE KEY` block is rejected outright: bundle only the
  public root CA, never a signing key.
- The normalized certificate is written to the packaged
  `Resources/certs/bayclaw-ca.pem` and recorded under `caCert` in
  `bundle-manifest.json`.

At runtime the shell installs it non-destructively to
`~/.multica/certs/bayclaw-ca.pem` and wires it into the CLI config:

- A symlinked certificate or config file is never touched.
- A certificate the user replaced is left alone unless the user explicitly
  chooses `Overwrite Custom…`.
- `~/.multica/config.json` is created with `0600` permissions for a fresh user,
  setting `server_url`, `app_url`, and `ca_cert_file`.
- An existing profile is only extended with `ca_cert_file` when it already
  points at the same host and port, and only when it has no custom
  `ca_cert_file`. Tokens, workspaces, unknown fields, and profiles for other
  servers are preserved untouched.

## Packaging

```bash
pnpm --filter @bayclaw/desktop-shell package:mac
pnpm --filter @bayclaw/desktop-shell package:win

# Enterprise preconfigured build (file validated and bundled into Resources/)
BAYCLAW_DEFAULTS_FILE=/path/to/shell-defaults.json pnpm --filter @bayclaw/desktop-shell package:mac

# Preconfigured build with an internal root CA as well
pnpm --filter @bayclaw/desktop-shell package:mac -- --defaults=/path/to/shell-defaults.json --ca-cert=/path/to/rootCA.pem
```

Artifacts land in `release/` (`bayclaw-shell-<version>-mac-<arch>.{dmg,zip}`,
`bayclaw-shell-<version>-win-<arch>-{setup,portable}.exe`). `notarize: false`
in `electron-builder.yml` keeps local builds unsigned; release pipelines can
override it through the usual electron-builder environment variables.

## Bundled CLI & Agent skill

Every packaged build ships the BayClaw-customized `multica` CLI for the target
OS/arch and the `multica-cli` Agent skill:

```text
BayClaw.app/Contents/Resources/     (or resources/ next to BayClaw.exe)
  cli/multica[.exe]                 compiled from server/cmd/multica
  skills/multica-cli/               SKILL.md, agents/, references/
  certs/bayclaw-ca.pem              optional enterprise root CA
  bundle-manifest.json              versions, SHA-256 digests, file counts
```

Packaging builds the CLI from `server/cmd/multica` with the same ldflags as the
root `Makefile` (cached under `server/bin/desktop-shell/<goos>-<goarch>/`), and
ad-hoc signs it on macOS. The `afterPack` hook (`scripts/after-pack.cjs`) writes
the manifest; its digest algorithm is shared verbatim with the runtime seeder.

On launch a packaged build seeds both into the user's machine, off the window
path and without popups:

- The CLI goes to `~/.local/bin/multica` (macOS/Linux) or
  `%LOCALAPPDATA%\BayClaw\bin\multica.exe` (Windows).
- The skill goes to the open-standard `~/.agents/skills/multica-cli` and every
  detected installed Agent's global skill directory: WorkBuddy, 千问办公
  (QwenWork), Grok Build, OpenClaw, Hermes, Kimi Code, Kimi CLI, Pi, Kilo Code,
  Claude Code, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Windsurf,
  CodeBuddy, Trae/Trae CN, Roo Code, Cline, Kiro, Qoder, Qwen Work, Qwen Code,
  and GitHub Copilot.
- The bin directory is registered on `PATH` once, by appending a marked block to
  the user's shell profile. A later edit or removal of that block is respected.
  On Windows the directory is prepended to the User `PATH`, so BayClaw's
  `multica.exe` wins over an older user-scoped binary.
- When an older `multica` earlier in `PATH` shadows the bundled CLI, the prompt
  and the menu can move BayClaw's bin directory to the front (`Prioritize CLI in
  PATH`), appending the block at the end of each shell profile so it runs after
  `brew shellenv` and other earlier assignments.

On the first launch after an update, the shell shows a one-time, non-intrusive
prompt when an unmanaged legacy CLI, an unmanaged/modified `multica-cli` skill
folder, or a shadowing `multica` binary is detected. Accepting it upgrades the
unmanaged files and/or prioritizes the bundled CLI; dismissing it leaves
everything untouched. Symlink-managed skills (such as `skills-hub`) never
trigger this prompt, and the prompt is not shown again for the same legacy state
until the bundled app version changes or a new conflict appears.

`Sync CLI & Agent Skills…` in the app menu runs the same seed on demand and can
add or prioritize the CLI in `PATH`, reveal the installed binary, or replace
custom installations after an explicit confirmation.

Guardrails — the seeder is non-destructive by design:

- **Symlinks are never touched**, even with a forced overwrite; this keeps
  `skills-hub` and developer symlinks intact.
- Unmanaged skill directories and foreign CLI binaries are skipped until the
  user chooses `Overwrite Custom…`.
- A BayClaw-managed skill the user edited is skipped (`skipped_user_modified`);
  an untouched managed skill upgrades automatically on the next app update.
- A bundled CLI binary is hashed on disk at runtime (after macOS `codesign` /
  Windows `signtool` runs post-`afterPack`) and must be a non-empty regular file;
  an optional manifest `sha256` is enforced when supplied.
- Config roots are not created for Agents that are not installed, except
  `~/.agents/skills`.
- The enterprise CA certificate and `~/.multica/config.json` follow the same
  rules: symlinks, custom certificates, other-server profiles, and malformed
  JSON are never overwritten. `config.json` is written with `0600` because it
  may hold a token.

Packaging flags:

| Variable | Effect |
| --- | --- |
| `BAYCLAW_SKIP_CLI_BUNDLE` | `1` packages without the CLI (skill and manifest still ship). |
| `BAYCLAW_CLI_BINARY_PATH` | Copies a prebuilt CLI instead of compiling one; optional `BAYCLAW_CLI_VERSION` / `BAYCLAW_CLI_COMMIT` label the manifest. |
| `BAYCLAW_CA_CERT_FILE` | Bundles a public root CA PEM (also `--ca-cert=…` or an implicit `ca-cert.pem`); private keys are rejected. |

Runtime flags:

| Variable | Effect |
| --- | --- |
| `BAYCLAW_AUTO_SEED` | `1` runs the startup seed from a development build. |
| `BAYCLAW_NO_PATH_UPDATE` | `1` disables automatic `PATH` registration (the menu action can still force it). |
| `BAYCLAW_NO_LEGACY_PROMPT` | `1` suppresses the one-time legacy CLI/skill migration prompt. |

## Auto-update (self-hosted)

The shell checks its own server for updates. Nothing phones home: the feed lives
at `${serverUrl}/downloads/shell/latest.json`, and every artifact must resolve to
the same origin as `serverUrl`.

```bash
# Write latest.json next to the packaged artifacts (default directory).
pnpm --filter @bayclaw/desktop-shell manifest

# Or point at another directory / version, and choose a base path.
node apps/desktop-shell/scripts/generate-update-manifest.mjs \
  --dir=release/enterprise-preconfigured \
  --version=0.2.0 \
  --base-path=/downloads/shell \
  --notes="Release notes"
```

The generated manifest records the real SHA-256 and byte size of every artifact:

```json
{
  "version": "0.2.0",
  "targets": {
    "darwin-arm64": {
      "url": "/downloads/shell/bayclaw-shell-0.2.0-mac-arm64.zip",
      "sha256": "<64 lowercase hex chars>",
      "size": 123456789,
      "kind": "macos-zip",
      "fallbackUrl": "/downloads/shell/bayclaw-shell-0.2.0-mac-arm64.dmg"
    }
  }
}
```

Behavior:

- **Same-origin only.** The manifest URL, every artifact URL, and every HTTP
  redirect hop must stay on the configured server origin. Cross-origin and
  protocol-relative URLs are refused, so a compromised feed cannot send the shell
  to another host.
- **Verified before applied.** The download is streamed while hashing and the
  SHA-256 must match (`crypto.timingSafeEqual`) before anything is extracted or
  executed. A size mismatch, checksum mismatch, or oversized payload removes the
  partial file and aborts.
- **macOS.** A packaged `.app` in a writable location downloads the zip, unpacks
  it, and a detached helper script swaps the bundle after the app quits, clears
  the quarantine attribute, and relaunches. Read-only volumes and Gatekeeper
  App Translocation cannot be replaced in place, so the shell offers the
  browser download from `fallbackUrl` instead.
- **Windows.** A packaged install runs the NSIS installer silently
  (`--updated --force-run /S`) and relaunches. Portable builds open the
  interactive installer so the user can choose the destination.
- **No downgrades.** The advertised version must be strictly newer than the
  running `app.getVersion()`.

Every request the main process makes — `/api/config` discovery, the update feed,
and the artifact download — runs on Electron's `net` stack (Chromium's
`NetworkService`), not Node's raw sockets. That reaches internal servers in the
cases where main-process sockets fail: macOS Local Network Privacy, and
corporate proxy/PAC environments. macOS packages additionally rewrite every
Mach-O `LC_UUID` deterministically per `appId` + binary + architecture in the
`afterPack` hook, before code signing, so macOS 15+/26 Local Network Privacy
sees one stable BayClaw identity instead of colliding with stock Electron
binaries' UUIDs, and the user's permission choice survives upgrades.

A packaged build checks silently 8 seconds after launch and then every 4 hours
(including a debounced catch-up after system sleep/resume so tray-resident
sessions pick up new releases without restarting). When an update is discovered
while the main window is hidden in the tray, the shell updates the tray menu
label, raises a single OS notification banner, and defers the update dialog
until the window is shown again. Clicking `Later` suppresses automatic prompts
for that version until a newer one ships. Set `BAYCLAW_CHECK_UPDATES_ON_START=1`
to enable automatic checks in a development build (and optionally
`BAYCLAW_UPDATE_CHECK_INTERVAL_MS` to tune the periodic cadence, minimum
`60000` ms).

When the shell is up to date, the same startup, periodic, and wake checks can
update an already installed, managed local Star runtime in the background.
Background Star updates respect the automatic-update setting and skip downloads
over a DERP relay. After a shell upgrade, Star also gets a check once the
startup network setup finishes.

`Check for Updates…` in the app or tray menu checks on demand. When the shell
is up to date, it also checks the installed, managed local Star runtime and
asks before downloading an update and restarting Star. On-demand checks are
available even if automatic Star updates are disabled or the connection uses a
DERP relay.

## `bayclaw-open://` protocol

```text
bayclaw-open://open?path=<encodeURIComponent(path)>
```

Examples:

```text
bayclaw-open://open?path=%2FVolumes%2FTeam%20Space%2FDesign
bayclaw-open://open?path=%5C%5Cnas.example.internal%5CShare%5CDesign
```

Rules:

- Only the `open` action and the `path` parameter are read. A `host` or any
  other parameter in the URL is ignored; the trusted host always comes from
  configuration.
- Paths are limited to 1024 UTF-8 bytes, must be absolute, and may not contain
  control characters or `..` segments.
- A deep link is stricter than an in-app click: it may only name
  `/Volumes/<share>/...` or a UNC path on the configured host. Arbitrary local
  paths and drive letters are refused.

Paths clicked inside BayClaw issue descriptions and comments use the in-app
bridge. A path starting with `~/` is resolved in the current user's home
directory.

## Security model

- **Host whitelist.** UNC paths are compared case-insensitively against the
  configured NAS host before any mount, stat, or open. An unconfigured host
  returns `untrusted_host` and touches nothing.
- **Root-share mounts only.** macOS reuses an existing `smbfs` mount of the
  share root, and mounts `smb://host/<share>` when none exists. Leaf submounts
  (`//host/share/sub`) are ignored so no orphaned volume is created. The SMB URL
  is passed to `osascript` through `argv`; there is no shell interpolation.
- **No executable launches.** `shell.openPath` is called only for a real
  directory that is not a macOS bundle and does not end in a Windows
  executable/shortcut extension. Both the clicked path and the `realpath`
  result are checked. Files, bundles, symlinks into bundles, `.app`, `.pkg`,
  `.exe`, `.lnk`, `.ps1`, and similar are revealed in the file manager instead.
- **Same-origin IPC.** BayClaw path requests are restricted to the configured
  `serverUrl`. Star message links use a separate channel restricted to the local
  Star workbench's main frame and floating chat. It opens local folders and
  reveals files in the file manager, including on already mounted volumes.
  On Windows, Star also accepts UNC paths on the configured NAS host.
- **Scoped session permissions.** `notifications`, `clipboard-read`,
  `clipboard-sanitized-write`, and `fullscreen` are granted only to the
  configured origin (including any embedding frame). Star also permits
  audio-only microphone capture as described above. Camera, location, USB,
  serial, file system, and display capture are denied.
- **Guarded downloads.** `shell:download-url` accepts root-relative proxy
  capabilities resolved against the configured server, and absolute `http(s)`
  URLs; `file:`, `smb:`, `javascript:`, `data:`, `bayclaw-open:`, and
  protocol-relative URLs are rejected. `webContents.downloadURL` is called only
  through that wrapper, and save dialogs default inside the Downloads folder.
- **Native context menus.** Only right-clicks the page did not handle reach the
  native menu. Link and page actions are limited to `http(s)` URLs; the page
  copy/open actions appear only for the configured origin.
- **Navigation guard.** Same-origin navigation stays in the window; other
  `http:`/`https:` URLs go to the default browser; `file:`, `smb:`,
  `javascript:`, `data:`, and `bayclaw-open:` are blocked.
- **Scoped certificate trust.** The self-signed opt-in covers only `/api/config`
  and update manifest/download requests whose URL host and port match the
  configured server. Those requests run through Electron's `net` stack in
  isolated memory-only sessions (no `persist:` partition, no disk cache); the
  opt-in host gets its own session whose certificate verifier approves only that
  exact hostname, so turning the opt-in off or switching servers can never reuse
  cached trust. `NODE_TLS_REJECT_UNAUTHORIZED` is never modified.
- **Single instance.** A second launch forwards its deep link to the running
  window instead of starting a second shell.

## Tests

```bash
pnpm --filter @bayclaw/desktop-shell build
pnpm --filter @bayclaw/desktop-shell typecheck
pnpm --filter @bayclaw/desktop-shell lint
pnpm --filter @bayclaw/desktop-shell test
```

The NAS module takes its filesystem, command, and Electron access through
dependency injection, so both the macOS and Windows branches run deterministically
on any operating system without mounting a real share.
