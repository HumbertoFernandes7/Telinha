# Unit-test harness

Lets any module in `src/plugins/telinha` run in plain Node, without Discord, Vencord or a browser.

```sh
pnpm test:unit                                  # every src/**/*.test.ts(x) and test/**/*.test.ts(x)
pnpm test:file src/plugins/telinha/core/quality/controller.test.ts   # one file
pnpm test:coverage                              # unit + add-on tests with coverage (coverage/)
pnpm test:coverage:go                           # Go installer (coverage/go/)

# coverage of one area while writing its tests (only files the test loaded):
pnpm exec c8 --include "src/plugins/telinha/core/quality/**" --exclude "**/*.test.ts" --reporter text pnpm test:file src/plugins/telinha/core/quality/controller.test.ts
```

A new test file is picked up by name (`*.test.ts` / `*.test.tsx` next to the code): never edit `package.json`.
Each test file runs in its own process, so plugin module state (the core's `rt`, the store, timers) is fresh per
file but shared by the tests inside it: stop what you start (`stopSession()`, `stopStreaming()`...).

## How it works

- `tsconfig.test.json` (used only at runtime by `tsx`) maps every Vencord/Discord import to `test/fakes/`:
  `@webpack/common`, `@webpack`, `@api/*`, `@components/*`, `@utils/*`, `@main/*`, plus `trystero` and
  `electron`. Type checking still uses `tsconfig.json`, so tests are checked against the real Vencord types (cast a
  fake with `as unknown as RTCRtpSender` where the plugin wants the real type).
- `test/setup.ts` is preloaded in every test process: JSX globals (`VencordCreateElement` = React's), an empty
  `VencordNative`, `.css` imports as empty modules, **no network** (`fetch` rejects, `new WebSocket` throws), and the core's
  `[Telinha] ...` console lines (every call whose first argument starts with `[Telinha]`) silenced (read the core's with
  `getEventLog()` from `store.ts`; `TELINHA_TEST_ECHO=1` prints them).
- Tests import the controls from `@test/...` (the same module instances the plugin gets).
- CI runs the unit and add-on tests once, under coverage (`pnpm test:coverage`); `pnpm check` runs them without coverage.

## The fakes

| Import | What it gives |
|---|---|
| `@test/fakes/vencord` | Stores (`UserStore`, `ChannelStore`, `SelectedChannelStore`, `VoiceStateStore`, `RelationshipStore`, `PopoutWindowStore`, `ChannelRTCStore`: the call's focused tile, which follows a dispatched `CHANNEL_RTC_SELECT_PARTICIPANT`) with setters, `FluxDispatcher` (sync `dispatch`, `dispatched` log, `listenerCount`), `ChannelRouter` (`transitions`; `transitionToChannel` also shows the channel in `SelectedChannelStore.getChannelId()`) and `NavigationRouter` (`paths`), `joinVoice()` / `setVoiceMembers()` (Discord's whole sequence), `pluginSettings` (`load`/`set`/`get`, `onChange` fires like Vencord's; `load(values, { lazy: true })` = Vencord's disk, `settings.plain` has only what was written and defaults show on read), `dataStoreData`/`dataStoreImpl`, `toasts`, `modals` + `ModalHost` (one modal layer, as in Discord: with several hosts mounted only the oldest draws; the Modal's own "×" is `MODAL_CLOSE_LABEL`, "Fechar janela", so a "Fechar" action is the only button named "Fechar"), `Tooltip` (the child gets `aria-label` = its `aria-label` prop, else its text when a string), `contextMenu.current` (what `ContextMenuApi.openContextMenu` opened: point, options, `render()`), `pluginModalImpl` (`openPluginModal`), `notifications`, `clipboard`, `loggerLines`, `caughtErrors` (ErrorBoundary), `webpackModules.provide*` (what `find*`/`find*Lazy` return), `resetVencordFakes()`. Ids: `ME_ID`, `FRIEND_ID`, `OTHER_ID`, `GUILD_ID`, `VOICE_CHANNEL_ID`. |
| `@test/fakes/webrtc` | `installWebRtc()` → `RTCPeerConnection` (+ senders/receivers/transceivers/DTLS, `addSendingTrack`, `setConnectionState`), `RTCCertificate`, `MediaStream`/`MediaStreamTrack` (`end()`, `setSettings()`, `emitRemoveTrack()`), `navigator.mediaDevices` (`getDisplayMediaImpl`), `navigator.mediaCapabilities` (`hwEncode`/`hwDecode`), `rtpCapabilities`. Stats: `videoSenderStats()` (`{ omit: ["codecId", "frameWidth"...] }` leaves outbound-rtp fields out, as an old Chromium does), `videoReceiverStats()`, `audioReceiverStats()` (the counters only the stats log reads come with `extra` / `remoteInbound`, left out by default), and `EncoderSim` (cumulative encoder counters that follow the fake clock; `link` adds loss, RTT, retransmissions, pacer and feedback). |
| `@test/fakes/trystero` | `trystero.lastRoom`: `connectPeer(id, { hello })` (handshake + join), `receive(action, data, from)`, `sentOn(action, to)`, `emitStream`, `disconnectPeer`, `addStreamMode` (resolve/reject/manual + `settleStreams`), `trystero.relaySockets`. |
| `@test/fakes/clock` | `useFakeClock(t)`: mock timers + `performance.now()` in one clock (`tick`, `tickAsync`); `eventually(check)` polls until truthy, with real timers or the fake clock on (the one wait to use: no `setImmediate` loops of your own); `flushPromises()`. |
| `@test/fakes/native` | `installNative(overrides)`: `VencordNative.pluginHelpers.Telinha` (native.ts as the renderer sees it) and `TelinhaAddon` (updater); `calls`; `updateStatus()` builder. |
| `@test/fakes/audio` | `installWebAudio()`: `AudioContext`, `AudioWorkletNode` (`port.posted`/`emit`), `MediaStreamTrackGenerator` + `AudioData` (`{ generator: true }`). |
| `@test/fakes/dom` | happy-dom globals; `media` (`played`, `playImpl`, `setFrame`), `canvas2d` (`pixels`), `layout.setSize`, `resizeObservers.resize`, `fullscreen`, `resetMedia()`. |
| `@test/fakes/render` | testing-library/react (`render`, `screen`, `fireEvent`, `act`, `waitFor`, `within`...), loads the DOM, unmounts after each test; `settle()` lets the core's microtask-published state land inside `act`. Import testing-library **only from here**. |
| `@test/fakes/fetch` | `installFetch(handler)` + `jsonResponse()`; everything else is blocked. |
| `@test/fakes/relays` | `installRelays()`: the global `WebSocket` talks to 8 fake Nostr relays (`at(i).connect` / `receive` make one bad, `onEvent`, `sockets` with what each one got in `sent`); without it `new WebSocket` throws. `FakeLiveRelay.serve(relays)` (`@test/helpers/live-relay`) is the live server behind them. Tests run with no Telinha server (`PROJECT_SERVER` is ""); import `@test/helpers/project-server` before the plugin to have one. The cipher is real and runs outside the fake clock: `cipherDone()` (`@test/helpers/cipher`) waits for it before the next tick. |
| `@test/fakes/childProcess` | `mockSpawn(t, onSpawn)` → `FakeChildProcess` (`writeStdout`, `exit`, `fail`) for the main-process code. |
| `@test/fakes/electron` | `desktopCapturer` (`sources`, `getSourcesImpl`), `FakeSession.requestDisplayMedia()`, `ipcEvent()`, `app.getGPUInfo` (`gpuInfo`, `getGPUInfoImpl`), `screen.getAllDisplays` (`displays`, `getAllDisplaysImpl`), `sharedTexture` (the test plays the page: `sends[n].answer()` / `expire()`, `tex.pageRelease()`). |
| `@test/fakes/captureCopy` | `fakeCopyEnv()`: the browser side of `core/captureCopy.ts` (a scriptable Worker with `addEventListener`, `MediaStreamTrackProcessor`/`MediaStreamTrackGenerator`); the copy is off in the product (`COPY_ON_ARRIVAL`), this is for its own tests. |
| `test/fakes/vendor.ts` | loads happy-dom and other big test-only packages from one esbuild bundle in `node_modules/.cache/telinha-tests/` (rebuilt when `pnpm-lock.yaml` changes): ~0.1 s per test process instead of ~2 s. |
| `@test/fakes/worker` | `installWorker(script)`: a dedicated `Worker` whose worker side is the test's `script` (`emit`, `fail`; `terminated`, `posted`, `refuse` for a CSP); `healthyProbe()` / `stuckProbe()` play the WebCodecs probe worker (core/encoderProbe.ts). |

`test/helpers/wp*-*.ts`: shared setup of the bigger test groups (quality controller and the NVENC model, streaming, session,
identity, audio, viewing...), imported by the test files of that area. Reuse them before writing a new harness.

Per-test overrides: every fake is a plain object or class with public fields. Replace a method with node:test's
`t.mock.method(UserStore, "getUser", ...)` / `t.mock.method(dataStoreImpl, "get", ...)`, or set the `*Impl` hooks
(`getDisplayMediaImpl`, `setParametersImpl`, `sendImpl`, `joinRoomImpl`...). The `*Impl` objects exist because a
module namespace (`import * as DataStore`) cannot be mocked directly. The same goes for the plugin's own modules:
their exports cannot be replaced (tsx compiles them to CommonJS getters), so drive them through the fakes they call.
Node built-ins can be (`t.mock.method(os, "release", ...)`, `mockSpawn`): the plugin reads them at call time.

## Patterns

```ts
// core, real timers: see test/harness.test.ts (join a call, a friend arrives, stream, approve, stop)
installWebRtc(); installNative();
startSession();
joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
const room = await eventually(() => trystero.lastRoom);
await room.connectPeer("peerA", { hello: buildHello(FRIEND_ID, "amigo") });

// fake time: see src/plugins/telinha/core/quality/controller.test.ts
const clock = useFakeClock(t);
const sim = new EncoderSim({ availableKbps: 500 });   // create after the clock

// component: see src/plugins/telinha/ui/VoiceUserTag.test.tsx
act(() => setState({ ...state, peers: [...] }));       // plugin store changes go inside act()
render(<VoiceUserTag userId={FRIEND_ID} />);
fireEvent.click(screen.getByRole("button"));
await settle();
```

- A fake-clock `tick(2000)` moves the clock first and then runs the due timers: timers due at 500, 1000 and 1500 all read
  `Date.now()` / `performance.now()` as the END of the tick (+2000). When the code measures time from inside a timer,
  use `clock.tick(2000, { stepwise: true })` (1 ms at a time: each timer sees the instant it was due) or
  `await clock.tickAsync(2000, 1)` (the same, flushing promises between steps).
- Code that calls `document`/`window` at call time (session's CSP listener, viewer windows, update notices) needs
  `@test/fakes/dom` (or `render`) loaded; import order does not matter.
- `stopSession()` / `stopStreaming()` at the end of a file; `closeAllViewers()` after UI tests that open viewers.
- Never `assert.equal` / `deepEqual` / `notEqual` DOM nodes (or an object holding one): when they differ, node:assert
  walks the whole happy-dom tree to build its message, which hangs for a minute and eats the process's memory. Compare
  identity with `assert.ok(a === b)`, or compare what you mean (`id`, `textContent`, `tagName`).
- `test/harness.test.ts` and `test/fakes.test.tsx` test the harness itself: keep them green when changing a fake.

## Coverage floor

CI fails when coverage falls below the numbers committed in `coverage-floor.json` (repo root), and the floor only ever
goes up (a ratchet). `scripts/check-coverage.mjs` compares, and its own tests are `test/check-coverage.test.ts` (on
the fixtures in `test/fixtures/`: a c8 summary and the `go test -cover` output of a green CI run).

| Floor | Measured by |
|---|---|
| `js`: `lines`, `statements`, `functions`, `branches` of the whole run | `pnpm test:coverage`, total of `coverage/coverage-summary.json` |
| `go`: statement coverage of each package that has tests | `go test -count=1 -cover ./...` in `installer/`, the `coverage: X% of statements` line of each package (not `internal/testutil`: it has no tests) |
| `server`: the same, of the live server | `go test -count=1 -cover ./...` in `servidor/` (`coverage/server-go-test.txt`, or `--server <file>`); CI measures it on Linux, in the `server` job |

- A floor is the measured coverage rounded down to 0.1, minus 0.1 (noise margin). CI runs the check as its last gate
  (step "Coverage floor") and puts the table of current against floor in the job summary.
- **Check:** `pnpm test:coverage && pnpm coverage:check --only js` (TypeScript only: the Go numbers come from a plain
  `go test -cover`, see below). It exits 1 when anything is below its floor, or when a package that has a floor has
  no coverage line any more. It hints "raise the floor: pnpm coverage:ratchet" for whatever is more than 0.5 points
  above its floor, and notes a Go package that has no floor yet. A whole side without
  any floor fails.
- **Ratchet:** when coverage went up (CI's hint, or after a test push): `pnpm test:coverage`, then
  `pnpm coverage:ratchet`, and commit `coverage-floor.json` in the same PR. It raises every floor to the current
  value (never lowers one) and adds new Go packages. For Go it reads the text of `go test -count=1 -cover ./...`
  from `coverage/go-test.txt` (or `--go <file>`): run it with `go test -count=1 -cover ./... > ../coverage/go-test.txt`
  in `installer/` where fresh test binaries run, or save the log of a green CI run (`gh run view <id> --log`; the
  line prefixes are ignored). A side whose file is missing is skipped, so `pnpm coverage:ratchet --only js` raises
  just the TypeScript floor.
- Do not feed it `pnpm test:coverage:go`: that one counts code run by any package's tests, so its numbers are higher
  than CI's per-package ones and would raise the floor out of CI's reach.
- A deliberate drop (deleted code, a package removed): lower or delete that number in `coverage-floor.json` by hand
  in the PR that causes it, so a reviewer sees it. The ratchet never does it for you.
