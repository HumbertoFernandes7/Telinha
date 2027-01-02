# Telinha add-on payload: install layout and installer contract

Status: **format 1**. Producer: `pnpm build:addon` (`addon/build/build-addon.mjs`). Consumers: the Go installer
(`installer/`), the add-on's own automatic updater (`addon/loader/updater.js`, section 8) and the Node dev installer
(`addon/installer/install.js`, tests and the real-Discord test only).

The user keeps the **official Vencord** untouched (and self-updating). Telinha is added by replacing only Vencord's
one-line stub `resources\app.asar` with our own stub, which chains:

```
Discord.exe -> resources\app.asar (Telinha stub) -> %APPDATA%\Telinha\addon\main.js (loader)
            -> official %APPDATA%\Vencord\dist\patcher.js -> Discord (resources\_app.asar)
```

Anything not written here is not part of the contract. If something here is ambiguous, the Node dev installer
(`addon/installer/install.js` + `addon/installer/asar.js`) is the reference implementation and the offline tests
(`addon/test/`) pin its behaviour.

---

## 1. Build output (what the installer ships)

```
dist/addon/
  payload/                                  <- exactly the files of %APPDATA%\Telinha\addon\ (flat, no subfolders)
  Telinha-addon-<commit>.zip                <- the same files, flat at the zip root (no folder inside the zip)
  Telinha-addon-<commit>.zip.sha256         <- "<64 hex>  Telinha-addon-<commit>.zip\n" (sha256sum format)
```

`<commit>` is `git rev-parse --short=8 HEAD`, with `-dirty` appended when the working tree had changes.

### Payload files (`%APPDATA%\Telinha\addon\`)

| File | What it is | Who uses it |
|---|---|---|
| `main.js` | main-process loader; the stub requires it and calls `boot()` | stub |
| `payload.js` | pure helpers for `main.js` (PluginMeta patch, renderer wrapper, CSP merge) | `main.js` |
| `preload.js` | dormant fallback preload (only if Vencord renames its IPC channels) | `main.js` |
| `preload-images.js` | the page's side of the pictures `telinha-live.exe` captures for the direct stream, registered with `session.registerPreloadScript` (section 6) | `main.js` |
| `register.js` | renderer-side late plugin registration, prepended to the renderer bundle at serve time | `main.js` |
| `updater.js` | automatic updates: GitHub check, download, verification, staging; swap/rollback at startup (section 8) | `main.js` |
| `addon.json` | runtime manifest (below) | `main.js` |
| `telinha.renderer.js` | the Telinha plugin, renderer side (built from `src/plugins/telinha`, CSS inlined; **no `telinha.css`**) | `main.js` |
| `telinha.main.js` | the Telinha plugin natives (`native.ts`), CommonJS | `main.js` |
| `telinha-audio.exe` | whole-screen audio helper (`native-audio/`), spawned by `telinha.main.js`; also its one-shot `--gpu-priority` mode (Discord's GPU priority while streaming, section 6.1) | `telinha.main.js` |
| `telinha-live.exe` | the program of the live through the server (`native-capture/`), spawned by `telinha.main.js`; **optional**: an antivirus may delete it (below) | `telinha.main.js` |
| `stub-template.js` | template of the stub's `index.js` (section 3) | installers |
| `version.json` | build identity + SHA-256 of every other file (below) | installers |

The installer must copy **every file listed in `version.json.files` plus `version.json`**, the files of
`version.json.optional` that check out (below), and nothing else. It must not rename files: `main.js` resolves its
siblings by these names.

### `version.json`

```json
{
  "name": "Telinha",
  "payloadFormat": 1,
  "version": "0.1.0",
  "commit": "a6e4044d-dirty",
  "vencordBaseCommit": "443688b5",
  "vencordVersion": "1.15.13",
  "builtAt": "2026-10-29T12:00:00.000Z",
  "pluginName": "Telinha",
  "loaderEntry": "main.js",
  "stubTemplate": "stub-template.js",
  "stubFormat": 1,
  "files": {
    "main.js": { "size": 15873, "sha256": "<64 lowercase hex>" },
    "telinha-audio.exe": { "size": 123456, "sha256": "<64 lowercase hex>" }
  }
}
```

- `files` lists every payload file except `version.json` itself and the `optional` ones. The installer verifies size +
  SHA-256 of each extracted file and aborts (leaving the previous install intact) on any mismatch.
- `vencordBaseCommit`: the upstream Vencord commit the plugin was compiled against. The plugin uses only
  `window.Vencord` exports that are stable across releases, so a newer official Vencord is expected to work; the
  installer may show this value but must not refuse on a mismatch.
- `payloadFormat` / `stubFormat`: bumped only on incompatible changes to this document.

#### `optional` (a file an antivirus may delete)

```json
"optional": {
  "telinha-live.exe": { "size": 283648, "sha256": "<64 lowercase hex>", "warning": "O antivírus removeu o programa da live" }
}
```

`build-addon.mjs` lists exactly this file; packages up to 0.4.19 have no `optional`. It sits outside `files` because every
file in `files` is mandatory (a missing one refuses the update); an optional file is checked the same way (size +
SHA-256) and copied next to the others, but **nothing that happens to it stops an install, an update, a rollback or
Discord's start** (the one exception is in 8.3):

- Missing from the zip, different from `version.json`, or not writable: the install / update goes on without it, and it is
  logged. Only a verified copy is ever put in `addon\`.
- Its name must match `^[a-z0-9][a-z0-9._-]*$` (lowercase only: on Windows `MAIN.JS` is `main.js`), be an ordinary file name
  and not be `version.json` or a name in `files`. `size` is above 0, and the limits of the payload (500 files, 256 MiB) count
  `files` and `optional` together. An entry that breaks a rule is left out and the others still count; an `optional` that
  is not an object counts as absent. An optional file never makes `version.json` invalid.
- `warning` is the pt-BR text for the user (one line, cut at 200 characters; a default one when it is not a text).
- `payloadFormat` stays 1: readers up to 0.4.19 ignore the field and the file (an unlisted zip entry). Someone who updates
  from one of them gets the new version without the file, and that version's own updater fetches it (section 8.7). The
  Node dev installer does not copy it either.

### `addon.json` (runtime manifest, read by `main.js`; installers treat it as opaque)

```json
{
  "format": 1,
  "pluginName": "Telinha",
  "renderer": "telinha.renderer.js",
  "main": "telinha.main.js",
  "meta": { "folderName": "telinha-addon", "userPlugin": true },
  "helperDirEnv": "TELINHA_HELPER_DIR",
  "preloadFallback": true,
  "csp": {}
}
```

---

## 2. Machine layout after install

```
%LOCALAPPDATA%\Discord\app-<ver>\resources\      (same for DiscordPTB / DiscordCanary / DiscordDevelopment)
    app.asar        <- Telinha stub (section 3)  [was: Vencord's 1-line stub]
    _app.asar       <- Discord's original, renamed by the OFFICIAL Vencord installer. NEVER touched by us.
%APPDATA%\Vencord\dist\                           <- official Vencord. NEVER touched by us.
%APPDATA%\Vencord\settings\settings.json          <- Vencord's settings; Telinha's settings live here (plugins.Telinha)
%APPDATA%\Telinha\
    addon\          <- the payload (section 1), replaced as a whole on install/update
    addon.new\      <- a verified payload waiting to be activated (installer staging; automatic update, section 8)
    addon.prev\     <- the version before the last update (installer --rollback; automatic rollback, section 8)
    backup\<FlavorDir>\<app-ver>.app.asar          <- Vencord's stub exactly as found, before we replaced it
    install.json    <- what the installer did (section 4.7); kept in step by automatic updates (section 8.5)
    update\         <- automatic-update state (section 8): state.json, run\<pid>, swap.lock, staging-* (transient)
    logs\main.log   <- loader log (main-process stdout is invisible on Windows); rotates to main.log.1 at 256 KiB
    logs\renderer.log <- the plugin's own log lines, written only while "Compartilhar diagnóstico" is on (native.ts
                       appendDiagLog, core/diagLogMain.ts): the previous session's tail for a friend who asks for the
                       diagnostics; rotates to renderer.log.1 at 100 KiB; both deleted (clearDiagLog) when the
                       option is turned off
    gpu-priority.json <- the main-side `"realtime"` mode's lock ("blocked", "armed"), next to capture-flags.json
                       (written by the main process, core/captureBoostMain.ts); the plugin never calls that mode:
                       "Tempo real" goes through Discord's GPU boost (since 0.3.9, default since 0.4.0)
    capture-flags.json <- Chromium features the user turned on in the plugin, for the NEXT Discord start (section 6.1);
                       written by the plugin's natives (native.ts setGpuCapture), read by main.js; absent = all off
                       (on Windows the loader's own fix, a new encoder for each picture size, does not need it)
```

`<FlavorDir>` is the folder name under `%LOCALAPPDATA%` (`Discord`, `DiscordPTB`, `DiscordCanary`,
`DiscordDevelopment`). `%APPDATA%` is the user's Roaming folder (resolve it with the Known Folder API, not by
string concatenation).

---

## 3. The stub (`resources\app.asar`)

### 3.1 `index.js` content

Take `stub-template.js` from the payload **byte for byte** (UTF-8, no BOM; use its line endings as they are, do not normalize) and
replace each of these tokens, which occur exactly once:

| Token | Replace with |
|---|---|
| `__TELINHA_LOADER__` | a JSON string literal of the absolute path of `%APPDATA%\Telinha\addon\main.js` |
| `__VENCORD_PATCHER__` | a JSON string literal of Vencord's patcher path, **read from Vencord's current stub** (3.3) |

"JSON string literal" = what `JSON.stringify(path)` gives: double quotes, `\\` for each backslash, `\"` for a quote,
other characters as UTF-8. Go: `json.Marshal` is acceptable (its `\u003c`-style HTML escaping is still valid JS),
but prefer an encoder with `SetEscapeHTML(false)` to match the Node installer byte for byte.

The rendered `index.js` starts with the line `// Telinha stub v1` and contains exactly one line each of:

```
const TELINHA_LOADER = "C:\\Users\\<user>\\AppData\\Roaming\\Telinha\\addon\\main.js";
const VENCORD_PATCHER = "C:\\Users\\<user>\\AppData\\Roaming\\Vencord\\dist\\patcher.js";
```

What the stub does at Discord start (it never lets a Telinha problem keep Discord from opening):

1. loader file exists and loads → `loader.boot({ vencordPatcher, vanilla })`;
2. loader missing or throws while loading → `require(VENCORD_PATCHER)` (plain Vencord);
3. Vencord's patcher missing too → starts Discord vanilla from `_app.asar` (Vencord's own stub would crash here).

### 3.2 asar container (identical to Vencord's installer, `app_asar.go` `WriteAppAsar`)

Two files, `index.js` (above) and `package.json` = the 43 bytes `{\n\t"name": "discord",\n\t"main": "index.js"\n}`
(LF, one TAB of indentation, no trailing newline).

```
header = {"files":{"index.js":{"size":<len(index.js)>,"offset":"0"},"package.json":{"size":<len(package.json)>,"offset":"<len(index.js)>"}}}
         (compact JSON, keys in exactly this order, offsets as strings, sizes as numbers)
headerStringSize = len(header)
alignedSize      = headerStringSize rounded up to a multiple of 4
header          += "0" * (alignedSize - headerStringSize)          (ASCII '0' characters, not NUL)

bytes:
  [0..4)    uint32 LE  4                      (data size)
  [4..8)    uint32 LE  alignedSize + 8        (header size)
  [8..12)   uint32 LE  alignedSize + 4        (header object size)
  [12..16)  uint32 LE  headerStringSize
  [16..)    header (padded) | index.js | package.json
```

The Go installer can reuse Vencord installer's `WriteAppAsar` code as is, passing our `index.js` instead of
`require("<patcher>")`. The Node writer (`addon/installer/asar.js buildStubAsar`) reproduces the user's real
219-byte Vencord stub byte for byte, which is what makes uninstall exact (section 5).

### 3.3 Reading an existing `app.asar` (classification)

Read `index.js` from the asar: `headerSize = u32le@4`, `headerStringSize = u32le@12`, header JSON at
`[16, 16+headerStringSize)`, file data base = `8 + headerSize`, `index.js` at `base + offset`, `size` bytes.

| `resources\app.asar` | kind | action |
|---|---|---|
| missing, or a directory | `missing` / `unknown` | refuse |
| larger than 64 KiB, or not a parseable asar | `discord-original` | refuse: Vencord not installed |
| `index.js`, trimmed, matches `^require\(("(?:[^"\\]\|\\.)*")\)$` | `vencord-stub` | patcher = JSON-decode of group 1 |
| `index.js` starts with `// Telinha stub` | `telinha-stub` | patcher = JSON-decode of the `const VENCORD_PATCHER = (...);` line |
| anything else | `unknown` | refuse (OpenAsar, other mods, a future Vencord stub format) |

Install also requires `resources\_app.asar` to exist (that is how Vencord itself detects "patched") and the patcher
path to exist as a file. Never guess the patcher path; if the stub can't be read, refuse and tell the user to run
Vencord's installer (Repair) first.

---

## 4. Install / update / repair (one idempotent operation)

1. **Discord must not be running**: no `Discord.exe`, `DiscordPTB.exe`, `DiscordCanary.exe`, `DiscordDevelopment.exe`
   processes (tray included). Refuse otherwise (`telinha-audio.exe`, `telinha-live.exe` and `main.log` may also be held
   open; the installer closes those two programs when they run from `%APPDATA%\Telinha`).
2. For each flavor root the user picked (default: every `%LOCALAPPDATA%\Discord*` root that has Vencord installed),
   take the **newest** `app-*` folder (compare the dotted version numerically) that has a `resources` folder. That is
   the folder Discord runs and the one Vencord's installer patches. Older `app-*` folders are left alone.
3. Classify `resources\app.asar` (3.3). Proceed only for `vencord-stub` or `telinha-stub`, with `_app.asar` present and
   the patcher file present.
4. **Payload**: extract the zip to `%APPDATA%\Telinha\addon.new\` (removing any `addon.new` left there, e.g. one staged
   by the automatic updater), verify `version.json.files` (size + SHA-256), then swap: rename `addon` → `addon.old` (if
   present), `addon.new` → `addon`, then `addon.old` → `addon.prev` (replacing an older one; it is what `--rollback`
   restores). On any failure delete `addon.new` and keep the previous `addon`. The `optional` files are copied last, and
   only the ones that check out (section 1). When the installed payload already has the same `files` nothing is swapped;
   an optional file missing from `addon` is then put back on its own (a swap would replace `addon.prev` with this same
   version).
5. **Backup** (only when the kind was `vencord-stub`): copy `app.asar` to
   `%APPDATA%\Telinha\backup\<FlavorDir>\<app-ver>.app.asar`, overwriting an older backup for the same folder.
   Never back up a `telinha-stub` (we would lose the real Vencord stub).
6. **Stub**: render the stub (3.1, 3.2) with the patcher path from step 3, write it to
   `resources\app.asar.telinha-tmp`, then atomically replace `resources\app.asar` (`MoveFileEx` with
   `MOVEFILE_REPLACE_EXISTING`). Re-read and re-classify: it must now be `telinha-stub` with the same patcher.
7. Write `%APPDATA%\Telinha\install.json`:
   ```json
   { "installedAt": "<ISO>", "version": "0.1.0", "commit": "a6e4044d",
     "targets": [ { "flavor": "Discord", "app": "app-1.0.9266", "resources": "<abs>", "vencordPatcher": "<abs>",
                    "previous": "vencord-stub", "backup": "<abs or null>" } ] }
   ```

Running install again is the **repair/update** path (new payload, stub refreshed), including after the Vencord
installer's Repair/Install replaced our stub with its own (kind `vencord-stub` again → backed up → replaced).

---

## 5. Uninstall (byte-identical restore)

1. Discord must not be running (4.1).
2. For **every** `app-*` folder of **every** `%LOCALAPPDATA%\Discord*` root (not only the newest: after a Discord
   update Vencord copies our stub into the new folder too) whose `app.asar` is a `telinha-stub`:
   - if `backup\<FlavorDir>\<app-ver>.app.asar` exists, is a `vencord-stub` and its patcher equals the one in our
     stub → write those exact bytes back;
   - otherwise → regenerate Vencord's stub: asar (3.2) with `index.js` = `require(` + JSON string of the patcher
     path + `)`. That is exactly what Vencord's installer writes, so the result is the same bytes either way (the
     dev installer's `status` command checks this per folder: `vencordStubCanonical: true`).
   - atomic write as in 4.6, then re-classify: must be `vencord-stub` with the same patcher.
3. Delete `%APPDATA%\Telinha\addon\`, `addon.new\`, `addon.old\`, `addon.prev\`, `update\`, `backup\` and `install.json`.
   Keep `logs\` (small, useful for support) unless the user asked for a full removal. `capture-flags.json` is kept
   too: nothing reads it without the loader, and it matches the plugin's options that stay in Vencord's
   `settings.json` (step 4), so a reinstall comes back with the same choice.
4. Leave Vencord and `%APPDATA%\Vencord\settings\settings.json` alone (it keeps a harmless `plugins.Telinha` entry).

---

## 6. Runtime behaviour (what happens at Discord start)

| Situation | Result |
|---|---|
| normal | Vencord + Telinha. `main.log`: `boot`, `loaded {"version":…,"commit":…,"rendererHooked":true,"ipcMapHooked":true,"natives":37,…,"errors":0}` (`natives` = the exports of the plugin's `native.ts`; see `PLUGIN_NATIVES` in `addon/test/common.mjs`), then `CSP: added 8 sources (chained)` and `renderer served {"metaPatched":true,…}` |
| `%APPDATA%\Telinha\addon\` missing | stub requires Vencord directly: plain Vencord |
| `main.js` throws while loading | stub logs `[Telinha] loader failed` to stderr and requires Vencord: plain Vencord |
| `addon.json` broken / unreadable | logged; no hooks installed; plain Vencord |
| `telinha.main.js` throws | logged; renderer part still loads; `pluginHelpers.Telinha` is left out, so the plugin reports "a parte nativa do Telinha não está carregada" |
| `preload-images.js` missing, or Electron refuses `registerPreloadScript` | logged `images: preload not registered: …` and kept in `globalThis.__TelinhaAddon.images.reason`; **not** a boot problem. The page has no `window.TelinhaImages`, `startImages` answers why, and the direct stream keeps Chromium's own capture |
| `telinha-audio.exe` missing / quarantined | everything works except whole-screen audio and "Prioridade da captura na placa de vídeo" (the plugin says the helper is missing) |
| Vencord's `patcher.js` missing or throws before loading Discord | logged; Discord starts **vanilla** |
| Discord itself throws | rethrown (not ours to hide), same as with Vencord's stub |
| Vencord renamed its IPC channels | dormant fallback preload takes over (logged `preload fallback`) |
| Vencord's `PluginMeta` literal not found | logged `metaPatched:false`; plugin works, only its settings modal / `/vencord-plugins` may error |
| `%APPDATA%\Vencord\dist` is a Vencord build that already contains Telinha (our fork) | addon stays passive: the bundled Telinha wins, ours refuses the duplicate (logged) |
| `--vanilla` command-line flag | handed to Vencord unchanged; no update swap or rollback either; `capture-flags.json` is not read |
| `capture-flags.json` asks for the GPU capture | `WebRtcAllowWgcUsingTexture` added to `enable-features` before ready (Windows 11 24H2+), logged `capture: …` (section 6.1) |
| any start on Windows without `--vanilla`, with or without `capture-flags.json` | `KeepEncoderInstanceOnRelease` added to `disable-features` before ready, unless that file has `"keepEncoderInstance": true` (section 6.1) |
| `addon.new` holds a newer, verified version | swapped in before anything of ours runs, then the new loader boots (section 8.3) |
| the version swapped in at the previous start never confirmed a good start | rolled back to `addon.prev` and marked bad (section 8.4) |
| the swapped-in loader throws while loading | rolled back in that same start; the previous version boots (section 8.4) |

On Windows the loader registers `preload-images.js` on the default session before Discord opens its window, next to Vencord's
and Discord's preloads. It only acts on the main frame of `discord.com`: it exposes `window.TelinhaImages` (`{ problem,
receive(callback) }`) and answers the main process through the plugin's native `imageGot`, which goes through the same sender
check as every other native (`core/server/imagesMain.ts` is the other side).

The loader sets `process.env.TELINHA_HELPER_DIR` to its own folder before loading `telinha.main.js`; the plugin's
native code looks for `telinha-audio.exe` there (and next to its own bundle when the variable is absent, which is
the fork build's case: next to `patcher.js`).

### 6.1 Capture flags (`capture-flags.json`)

Chromium only takes features from the command line before `app` is ready, so an option that needs one is saved for the
next Discord start. Today there are two. "Captura pela placa de vídeo" (the plugin's `gpuCapture` setting, on by default since 0.4.0;
an explicit off is kept) turns on Chromium's `WebRtcAllowWgcUsingTexture`, and "AV1" pinned in "Formato de vídeo" (the `codec`
setting) turns on `WebRtcAV1HWEncode` (below). Chromium's WGC screen capturer then keeps each frame on
the GPU instead of copying it to the CPU with a blocking `Map`, which waits behind a game that uses the whole GPU (with
Chromium's 50 % rule on top, the capture fell to ~10 fps). WGC screen capture, and this path, only exist on Windows 11
24H2 (build 26100) or newer.

- **File**: `%APPDATA%\Telinha\capture-flags.json` = `{ "format": 1, "wgcTexture": true | false, "av1HwEncode": true |
  false }`. The plugin's natives write it (temporary file + rename) when either option changes, and again at plugin start
  if it disagrees with the settings. Each option writes its own key and keeps the other one as it is (a file from before
  `av1HwEncode` reads as AV1 off). Missing, unreadable or anything but `true` = off.
- **`screenAudioInChromium`** (optional, written only while `true`): the screen's sound captured by Chromium's own
  `loopbackWithoutChrome` device (process loopback excluding the process tree where the audio service runs). For the
  exclusion to cover all of Discord (the call's voice plays in the renderer) the audio service must run inside the main
  process, so the loader appends `AudioServiceOutOfProcess,RestrictOwnAudioAddChromiumBack` to **`disable-features`**,
  merged with the value Discord already passes (never replacing it, no duplicates), and the same wrapper keeps them in
  `disable-features` against a later replacing append (`telinhaKeepsDisabled`, next to `telinhaKeeps`). State:
  `capture.screenAudioInChromium = { asked, applied, disableFeatures, reason }` (`applied` = both were in `disable-features` at
  ready; `null` = not asked for; `reason` = why it could not be turned on, kept apart from `capture.reason`). `main.log`: `capture: screen audio in Chromium asked for: … added to disable-features`,
  and `-> screen audio in Chromium applied` / `NOT applied` in the `app ready` line. The optional key
  **`screenAudioInChromiumUserOff`** (written only while `true`, by the plugin when the user turns the option off in the
  settings, removed when they turn it on) is plugin-only: the loader ignores it; it stops the plugin's automatic
  turn-on after a blocked helper. Plugin side:
  `core/screenAudioFlagMain.ts` (`screenAudioFlagStatus` / `setScreenAudioFlag` natives).
- **Loader** (`main.js` `applyCaptureFlags`, first thing in `prepare()`, so never with `--vanilla`): it appends
  `enable-features` = the current value (`app.commandLine.getSwitchValue`) + the features asked for
  (`WebRtcAllowWgcUsingTexture` only on build 26100+; `WebRtcAV1HWEncode` on any build), and wraps
  `app.commandLine.appendSwitch` so that every later `enable-features` value keeps them. Discord's bootstrap appends its
  own `enable-features` without merging, and a later append replaces the value. There is one wrapper per process, with
  every feature it keeps in `telinhaKeeps`: a hand-off to another loader version finds it there, and one that asks for more
  replaces it with a wider one (never a second wrapper on top). At `app.whenReady()` it records the final value.
- **State** (`globalThis.__TelinhaAddon.capture`, read by the plugin's natives): `{ file, build, wgcTexture, applied,
  enableFeatures, reason, av1HwEncode, av1Applied }`, where `wgcTexture` / `av1HwEncode` = the file asked for it at this
  start and `applied` / `av1Applied` = the feature was in `enable-features` at ready (`null` = not asked for). The plugin
  takes a boolean `av1HwEncode` as "this loader knows the AV1 key"; an older loader has no such field, and the plugin then
  treats the AV1 feature as unknown.
- **`main.log`**: nothing of these options when the file is absent (the new encoder for each size has its own two lines,
  below). When the GPU capture is on, `capture: GPU capture asked for:
  WebRtcAllowWgcUsingTexture added to enable-features (Windows build N)`; when AV1 is pinned, `capture: AV1 hardware
  encode asked for: WebRtcAV1HWEncode added to enable-features`. Then one `capture: enable-features at app ready: … ->
  GPU capture applied; AV1 hardware encode applied` line, with only the parts that were asked for (or `NOT applied`). On an
  older Windows, `capture: GPU capture asked for but not applied (Windows build N: …)`. A broken file logs `capture:
  capture-flags.json ignored (…)`.
- Nothing here is a boot problem: a broken file or a failure leaves the option off and never counts against the boot
  marker (section 8.4).
- **Known cost:** with the texture path, Chromium 152 has no fallback when delivering a texture fails (GPU process
  restart or TDR, adapter change on a hybrid laptop). `desktop_capture_device.cc` calls
  `OnError(kDesktopCaptureDeviceGpuAdapterChanged)`, the track ends, and the stream stops. The plugin says so in the
  option's description. When the track ends while the option is applied, it logs `A captura terminou sozinha com a
  captura pela placa de vídeo ligada: …` and asks the user to stream again. It does not restart the capture by itself,
  because `getDisplayMedia` needs a fresh click.

The plugin shows the result next to the option: on, "restart Discord", or "does nothing on this PC". It also logs the
capture mode at the start of every stream (`Modo da captura: …`), and "Copiar diagnóstico" has a line for it.

**`KeepEncoderInstanceOnRelease` off (a new encoder for each picture size).** The one flag nobody has to ask for: on Windows the
loader always adds it to `disable-features` (`applyFreshEncoder`), even with no `capture-flags.json` or a broken one.

- **Why:** with the feature on (Chromium 152's default), a change of the picture size does not create an encoder. The running one
  is drained and restarted with bigger output buffers (`rtc_video_encoder.cc`, `DrainEncoderAndUpdateFrameSize`). The renderer may
  have just sent one of the old buffers back (`UseOutputBitstreamBuffer`); when it reaches the GPU process after the change,
  `mojo_video_encode_accelerator_service.cc` finds it smaller than it needs, reports `kInvalidOutputBuffer`
  (`bitstream_buffer_id=2 has a size of 1384448B, different from expected 3112448B`) and the encoder is gone. WebRTC then looks for
  another codec, and H.265 has no software encoder (`Encoder failed but no fallback codec is available`): the video stops for good,
  with no event the plugin could see. Only going **up** in size does it. Reproduced in Chrome with the same H.265 encoder, NVIDIA,
  720p to 1080p; a live stopped the same way on 2027-01-01. With the feature off, `RTCVideoEncoder` destroys the old encoder
  (`ReleaseImpl`) and creates another one with its own buffers, the same path as the start of a stream.
- **Scope:** every codec of the GPU's encoders (H.264, H.265, AV1, VP9), and only the sending side.
- **Cost:** creating an encoder at every size change instead of restarting one. Creating one also waits for the driver (the first
  `METransformNeedInput`), as every stream start already does. Measured on 2027-01-01 (RTX 3070, 720p to 1080p and back): 0 stops in
  699 changes (2 in 700 without it), and about 0.2 s without a new picture per change instead of 0.02 s; the other viewers wait
  those 0.2 s too (the encoders share the GPU process), and four viewers changing at once wait about 0.9 s. GPU and system memory
  stay flat. Dragging a window's border is ~30 sizes per second, so the plugin holds the size until it settles
  (`core/evenTrack.ts`, `SIZE_SETTLE_MS`).
- **Way out:** `"keepEncoderInstance": true` in `capture-flags.json` leaves Chromium as it comes, from the next Discord start. It is
  written by hand: the plugin has no option for it, and keeps it when it writes the file for one of the options above
  (`writeCaptureFlags`).
- **State:** `capture.freshEncoder = { asked, applied, disableFeatures, reason }`, like `screenAudioInChromium`: `asked` = Windows and
  no way out; `applied` = the feature was in `disable-features` at ready (`null` = not asked for, or not ready yet); `reason` = why it
  is not applied, or that the way out is on. An older loader has no such field.
- **`main.log`:** `capture: new encoder for each size asked for: KeepEncoderInstanceOnRelease added to disable-features`, then
  `capture: disable-features at app ready: … -> new encoder for each size applied` (or `NOT applied`); with the way out,
  `capture: new encoder for each size not asked for (…)`. Chromium hands `disable-features` to its child processes: the command
  line of Discord's `--type=renderer` process, where WebRTC reads the feature, shows it too.

**`WebRtcAV1HWEncode` (the GPU's AV1 encoder).** Chromium 152's WebRTC only uses the GPU's AV1 encoder with this feature.
It is off by default on Windows and on elsewhere (`media/webrtc/webrtc_features.cc`). While it is off,
`RTCVideoEncoderFactory` drops the AV1 hardware profiles (`rtc_video_encoder_factory.cc`), so WebRTC's AV1 is libaom, in
software: far too heavy for 1080p60 next to a game. Telinha never sends that. The same factory answers
`mediaCapabilities.encodingInfo`, so with the feature off the plugin's probe sees `powerEfficient: false` for AV1 and the
pinned AV1 falls back to "Automático" with a reason. Decoding needs nothing: `WebRtcHwAv1Decoding` is on by default.

- **Only while "AV1" is pinned**, not always on. Chromium keeps the feature off on Windows on purpose (it lists GPU AV1
  encoder driver bugs), and it only matters when AV1 is the send codec, which today happens only with AV1 pinned
  ("Automático" never picks AV1). The plugin's `core/av1Flag.ts` asks for it from `hwOnlyWanted("av1", codec)`. If AV1
  is ever promoted into "Automático" (`AUTO_HW_ONLY` in `core/codec.ts`), the same function asks for the feature
  without AV1 pinned.
- **Takes effect from the next Discord start.** Pinning AV1 saves the key; until Discord restarts, AV1 is not sent and
  the plugin says why ("reinicie o Discord…") under "Formato de vídeo", in the voice bar when a stream starts, and in
  the log. The option's line has a "Reiniciar o Discord agora" button.
- No Windows build gate: whether the GPU has an AV1 encoder MFT (RTX 40/50, Radeon RX 7000+, Intel Arc) is the probe's
  job (`encodingInfo` and a WebCodecs `VideoEncoder` in `prefer-hardware`).

The other option of the same group, "Prioridade da captura na placa de vídeo" (`gpuPriorityMode`, "Tempo real" by
default since 0.4.0), needs no restart and no file. While a stream is live, the plugin's natives (`core/captureBoostMain.ts`) run
`telinha-audio.exe --gpu-priority <Discord main pid>,<GPU process pid> --class high --raise` once. The GPU process pid
comes from `app.getAppMetrics()`. These are the two processes that do the capture work: in Chromium 152 a
`getDisplayMedia` capture runs in the browser process (`InProcessVideoCaptureProvider` → `DesktopCaptureDevice` on its
`desktopCaptureThread`, where WGC creates its own D3D11 device and copies each frame), and the GPU process converts and
encodes it. The "Video Capture" utility process only serves cameras (`DEVICE_VIDEO_CAPTURE`), so it is not a target. The
helper calls `D3DKMTSetProcessSchedulingPriorityClass`, accepts only processes in its caller's own process tree, and
exits. It refuses `--class realtime` unless `--allow-realtime` is also given (version 4; `--allow-realtime` is refused
with any other class). That is the main-side mode `"realtime"` in `captureBoostMain.ts`, which the plugin never calls.
The helper never enables any privilege. **"Tempo real"** (the
default since 0.4.0) asks **Discord itself**: after the `high` step, the renderer calls
`discord_utils.setGPUBoostEnabledByPid(pid, true)` (`DiscordNative.nativeModules.requireModule`, `core/discordGpuBoost.ts`),
the same path as Discord's own GPU boost, which goes through Discord's `DiscordSystemHelper` service, so no admin rights
are needed. Only the processes the `high` step raised are asked for; one already at REALTIME (Discord's GPU process) is
never touched, and the classes are read again ~2 s later. `setGPUBoostEnabledByPid(pid, false)` leaves NORMAL, not the
previous class, so undoing sends `false` and then `high` again before the usual restore. What was asked for is recorded
in the main process (`core/discordGpuBoostMain.ts`, natives `readGpuBoostRecord` / `writeGpuBoostRecord`, at most 16
entries), which outlives a renderer reload or crash; at the next plugin start `recoverDiscordGpuBoost` undoes what is
left. Every call has a timeout (3 s for the module, 5 s for the request) and never throws: a failure is only logged and
the stream goes on at HIGH.
Back to the helper: with `--raise` it never lowers a class: a process already at HIGH
or above is left alone and reported as `keep pid=<pid> class=<CLASS>`. Discord's GPU process can already be at REALTIME (set by Discord itself).
Lowering it to HIGH made NVENC go from ~7 ms to ~400 ms per frame under a heavy game (RTX 3070, HAGS on, 02/11/2026).
When the stream stops, only the processes the plugin raised go back to the class they had before, with `--if-class
high`: a process whose class someone else changed in the meantime is left alone (`keep`). The log line lists every
process, with `NORMAL→HIGH` or `já estava REALTIME`. A restore that fails for any reason other than "the process is
gone" stays pending: the next restore, the next stream and the next plugin start retry it, and a repeated failure is
logged only once. The helper reports `gone`
for a process that exited, and `tree` for a pid that now belongs to a process outside the caller's tree. It re-checks
this with a second snapshot taken while it holds the process handles, so a recycled pid is never touched. If Discord's
GPU process restarts mid-stream (`app` `child-process-gone`, type `GPU`), its old pid is dropped and the new GPU process
is raised as soon as `getAppMetrics()` shows it. The renderer gets a note about it with the next report.
For the `high` step, without admin rights this works on most PCs. It was checked on Windows 11 build 26300 (medium integrity, HAGS on, a
`PROCESS_SET_INFORMATION` handle) against a normal child process of the same user, not against Discord's sandboxed GPU
process, and the line under the option says whether it worked. If Windows refuses, the plugin only logs it and shows
"não foi possível: o Windows recusou (talvez precise de administrador)". It never asks for elevation.

## 7. Interplay with Vencord and Discord updates

- **Discord update**: Vencord's `persistAfterDiscordUpdates` copies the *current* `app.asar` (our stub) into the new
  `app-*` folder. Nothing to do.
- **Vencord update** (in-app updater or installer re-download): only `%APPDATA%\Vencord\dist\*` changes; our loader
  reads the new `renderer.js` on every window load.
- **Vencord installer Repair/Install**: replaces our stub with its own → Telinha off, Vencord fine. Re-run our
  install (repair).
- **Vencord installer Uninstall**: restores Discord's original `app.asar` → both off. Our install then refuses
  (`discord-original`) until Vencord is back. Our uninstall finds no `telinha-stub` and only deletes our folder.

---

## 8. Automatic updates (`updater.js`, driven by the plugin)

No code-signing key: integrity is the SHA-256 GitHub publishes for the zip (same rules as the installer) plus the
payload's own `version.json`. Discord and Vencord must always start, whatever an update does.

### 8.1 Check and download (main process, never touches `addon\`, except for 8.7)

- The plugin asks for a check ~15 s after it starts and every 6 h, through the loader's own IPC natives
  `VencordNative.pluginHelpers.TelinhaAddon.{updateStatus, updateCheck({ autoDownload, manual }), updateDownload,
  updateLog, bootOk}` (next to the plugin's natives, so they work even when `telinha.main.js` failed to load;
  `updateLog` = the last 10 `update` lines of `main.log` for "Copiar diagnóstico", with the Telinha home, `%APPDATA%`,
  `%LOCALAPPDATA%`, `%USERPROFILE%` and the home folder as placeholders and IPv4 addresses masked). The requests run
  in the main process with Electron `net.fetch` (Chromium's network stack: system proxy, redirects to GitHub's asset
  CDN; the renderer's CSP is not involved).
- `GET https://api.github.com/repos/HumbertoFernandes7/Telinha/releases/latest` (normal releases only, never drafts or
  pre-releases), with `If-None-Match` from the previous answer (a 304 does not count against GitHub's 60 requests/h).
  The tag (`v0.1.1`) is the version. Newer than the installed `version.json.version` (semver) and not marked bad: with
  "Atualizar automaticamente" (`plugins.Telinha.autoUpdate`, default on) it is downloaded right away; off, the status is
  `available` and the plugin shows a notice with "Atualizar".
- Asset: `Telinha-addon-*.zip` (the greatest name if several), only from
  `https://github.com/HumbertoFernandes7/Telinha/releases/download/`. Expected SHA-256 values: the asset's GitHub
  `digest`, `<zip>.sha256`, a `version.json` release asset (manifest: same files; or a small JSON with the hash) and the
  release notes, exactly as `installer/internal/payload/github.go`. The download must match **all** of them, and at
  least one must exist (unlike the installer, an unattended update never relies on HTTPS alone).
- The zip is checked in memory before anything is written: every entry a flat, safe file name (a path, `..`, a drive
  or a device name refuses the whole zip: Zip Slip), no duplicates, `version.json` valid (section 1, plus `main.js` and
  `addon.json` present), every listed file with its size, CRC and SHA-256, `version.json.version` equal to the tag and
  newer than the installed version (never a downgrade). Unlisted safe entries are ignored, like the installer does.
- Staging: the files go to `update\staging-<pid>-<ms>\`, are verified again from disk, then that folder is renamed to
  `addon.new` (replacing an older staged one). `telinha-audio.exe` may be running from `addon\`: it is never touched.
  The `optional` files that check out are written into `addon.new` only after that rename, so an antivirus busy with one of
  them cannot hold the update back.
- Network errors, offline, GitHub's rate limit (403/429: no automatic request until `x-ratelimit-reset`), 5xx and a
  missing release are quiet: logged in `main.log`, shown only on the settings page's status line, retried at the next
  check. No error ever becomes a toast or a notice.

### 8.2 Notices (renderer)

`Telinha X.Y.Z pronto` (Reiniciar agora / Depois) once a version is staged; `Telinha X.Y.Z disponível` (Atualizar /
Depois) when automatic updates are off. Never while the user is streaming or watching a stream (shown after it ends),
only while Discord has focus, once per version per session. "Reiniciar agora" is Vencord's own relaunch
(`DiscordNative.app.relaunch()`, as in Vencord's `src/utils/native.ts`). When the staged version did not go in when
this Discord started (`status().waiting`, 8.5), the notice and the settings line say why and what to do instead
(another Discord was open, a file in use, the swap lock, an old lock stuck, the trial not confirmed yet); with another
Discord open the button reads "Fechei os outros, reiniciar".

### 8.3 Swap at the next Discord start

The stub on users' PCs is fixed (section 3) and always requires `addon\main.js`, so the swap is done by the loader that
is running, first thing in `boot()`, before any hook, native or plugin code of the add-on (`updater.js startup()`):

1. Not with `--vanilla`, not while another live process uses the add-on (`update\run\<pid>` markers, refreshed every
   5 min, removed at exit: a second `Discord.exe` boots our stub before Discord's single-instance check makes it quit,
   and other flavors share `addon\`), not while the running version's own trial is unconfirmed (8.4). A marker
   survives a Discord that ends without `exit` (crash, End task, Windows shutting down) and Windows soon reuses its pid,
   so a marker whose pid answers only counts when `tasklist` says that pid is a Discord program (`Discord.exe`,
   `DiscordPTB.exe`, `DiscordCanary.exe`, `DiscordDevelopment.exe`, the installer's list); any other program means a
   stale marker, which is deleted (`main.log` gets its pid only, never the other program's name). If the program list
   cannot be read, the marker counts (the old rule).
2. `addon.new` fully verified again (every file), newer, not bad; otherwise it is deleted.
3. Under `update\swap.lock`: `addon` → `addon.old`, `addon.new` → `addon` (if this fails, `addon.old` goes back), then
   `addon.old` → `addon.prev`. Each rename retries briefly (antivirus, a process that just exited); a locked folder
   means "next start". These are the installer's own moves (4.4). An optional file that does not check out is deleted from
   `addon.new` first. Windows does not move a folder with an open file in it, so when a rename fails the `optional` files are
   taken out, the rename is tried again, and they go back in; the same in a rollback (8.4) and in the installer. Only a program
   that opened one of them without sharing deletion still holds the folder, like any other file of the add-on: next start.
4. `update\state.json` gets the trial (`version`, `commit`, `previous`, boot marker `armed: false`) and `install.json`
   is updated (8.5).
5. The running loader forgets every module loaded from `addon\` and requires the new `addon\main.js`, then calls its
   `boot()` with the same options plus `telinhaHandoff` (a depth counter: a loader that was handed the boot twice does
   not move folders again) and `telinhaUpdate`. Contract for every future `main.js`: export `boot(opts)` and
   `updaterLoadError` (set when its `updater.js` does not load), and keep this section's behaviour.

### 8.4 Boot marker and automatic rollback

- When the renderer is first served in a start, the trial's boot marker is set (`armed: true`). `register.js` reports a
  good start (`bootOk`) once the plugin is registered and, if enabled, Vencord started it; the main side confirms only
  if Vencord and the plugin natives loaded with no loader errors. A confirmed trial is removed (and the version, if it
  was marked bad, is no longer skipped).
- **Next start with the marker still set**: rollback before anything runs. `addon` → `addon.old` (deleted),
  `addon.prev` → `addon` (verified first), the failed version recorded in `state.json.bad` (never downloaded again),
  `install.json` restored, `ROLLED BACK` in `main.log`; then the restored loader boots (8.3 step 5).
- **The new loader cannot even start** (its `main.js` throws while loading, has no `boot()`, its `updater.js` does not
  load, or its `boot()` throws before Discord): the old loader rolls back in that same start, then boots itself (its
  files are back), or plain Vencord if the new loader had already started installing hooks.
- A trial whose renderer never loaded in 5 starts is dropped (the version is kept). A trial for a version that is no
  longer in `addon\` (the installer replaced it) is dropped.

### 8.5 `update\state.json` and `install.json`

`state.json` (owned by `updater.js`; installers only delete it on uninstall): `format`, `bad`
(`{ "<version>": { commit, at, reason } }`), `trial`, `staged` (`{ version, commit, tag, asset, sha256, at }` for
`addon.new`), `lastCheck` (`{ at, etag, release }`), `lastRollback`, `optional` (`{ version, commit, tries, at }`: the
repairs tried for this version, 8.7), `waiting` (`{ version, reason, detail, at, starts,
pid }`: why the staged version did not go in at a start, and the pid of that start; `reason` is `others` (detail:
`pids`, `exes`), `in-use` / `activate-failed` (detail: the error `code`), `locked` (a fresh `swap.lock`), `lock-stuck`
(an old `swap.lock` that cannot be removed) or `trial`; `starts` counts the starts in a row; cleared by a swap, a
rollback or `addon.new` going away). It is a raw record for diagnostics: `state.json` is shared by every Discord using
the add-on, so `status().waiting` only reports what `startup()` of the same process recorded (kept in memory), and a
record whose `pid` is a Discord still open is left alone by other starts (a second `Discord.exe` that Discord's
single-instance check closes neither takes it over nor counts as a try).

`install.json` is only updated when it exists (never created): on a swap `version`, `commit`, `installedAt` (RFC 3339,
seconds) and `source` = `{ "kind": "github", "release": "<tag>", "asset": "<zip>", "sha256": "<hex>" }`, plus
`updatedBy: "telinha-auto-update"`; on a rollback the previous values come back (`updatedBy: "telinha-auto-rollback"`).
`targets` and `installerVersion` are kept, so the installer's status, Atualizar, Desinstalar and `--rollback` keep
working (`installer/internal/core` `TestAfterAutomaticUpdate`).

### 8.6 What a release must look like

A normal (not pre-release) GitHub release tagged `vX.Y.Z`, with `Telinha-addon-<commit>.zip` whose `version.json` says
`"version": "X.Y.Z"` (`TELINHA_VERSION` when `build-addon.mjs` runs, else `package.json`'s version) and
`Telinha-addon-<commit>.zip.sha256` (GitHub adds the asset `digest` itself), plus a line in the release notes naming the
zip with its SHA-256. CI publishes exactly that on every product change merged into `main` and checks it with this
updater before publishing (`scripts/release.mjs verify`, [docs/releases.md](../docs/releases.md)). The installer's
default is the same release (`releases/latest`); `--prerelease` lets it take a pre-release for testing, which installed
copies never update to on their own.

### 8.7 An optional file that is missing

- `updateStatus().optionalMissing` is the notice for the plugin: one entry per `optional` file of the installed version
  that is not in `addon\` as `version.json` says, `[]` when all is well. `{ name, reason, warning, tries, gaveUp }`;
  `reason` is `missing`, `invalid` (another size or SHA-256: **do not run it**) or `blocked` (Windows does not let it be
  read). It is computed at every call, so a file deleted while Discord is open shows up.
- **Repair**: at the end of a check that found nothing newer (automatic updates on, or the user asked for the check), the
  updater downloads the zip of the **installed** version again (the `releases/latest` it just read, or
  `releases/tags/v<version>` when the latest is another one), checks it like any update (8.1) and puts only the missing file
  in `addon\`, with the SHA-256 the installed `version.json` lists. With a newer version on the way there is no repair: it
  brings its own file.
- The automatic check repairs at most **once per 24 hours and 3 times per installed version**, whether it works or not (an
  antivirus that deletes it every time must not cost a download at every check). The try is written to `state.json` before the
  download starts; if it cannot be written, nothing is downloaded. After the third, `gaveUp` is `true`. A try that failed
  because of the network (offline, download cut, GitHub error or limit) is taken back, but the 24 hours still count.
- A check the user asked for (`manual: true`) always tries, even after `gaveUp`. It counts too, so the automatic one then
  waits its 24 hours.
- A failed repair only goes to `main.log` (`update: optional file not put back`): the check's result does not change.
