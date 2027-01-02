/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Adapted from Vencord (src/main/patcher.ts: the BrowserWindow subclass and require-cache swap), with changes by Telinha.
 */

/*
 * Telinha add-on - main-process loader (%APPDATA%\Telinha\addon\main.js).
 *
 * Required by our resources/app.asar stub, BEFORE the official Vencord patcher.js. Everything here only prepares
 * hooks; Vencord and Discord then load exactly as with Vencord's own stub:
 *
 *   0. Updates (updater.js, PAYLOAD.md section 8), before anything else: a staged update (addon.new) is swapped in,
 *      or a version that never confirmed a good start is rolled back; then the boot is handed to the loader now in
 *      this folder. The stub is fixed on users' PCs and only ever requires addon\main.js, so this is the one place
 *      where future versions can be activated.
 *   1. ipcMain.on wrapper (removed once both hooks fired):
 *      - "VencordPreloadGetRendererJs"  -> Vencord's renderer (+ PluginMeta entry) + our renderer appended
 *      - "VencordGetPluginIpcMethodMap" -> Vencord's map + our natives, so the plugin's unchanged
 *                                          VencordNative.pluginHelpers.Telinha.<method>() calls work
 *   2. ipcMain.handle for our natives (own channel prefix, so no clash with Vencord's handlers)
 *   3. CSP: wraps webRequest.onHeadersReceived before Vencord's initCsp() runs, chaining our sources after
 *      Vencord's own rewrite (Electron keeps a single listener; Vencord then replaces the method by a noop)
 *   4. Dormant fallback: a BrowserWindow subclass under Vencord's, which swaps in our preload only when
 *      the renderer hook never fired (e.g. a future Vencord renamed the channel)
 *   5. preload-images.js on Discord's pages (session.registerPreloadScript): the pictures telinha-live.exe captures reach the
 *      page through it. Missing or refused = the plugin keeps Chromium's own capture
 *   6. Chromium features the user turned on in the plugin (capture-flags.json, PAYLOAD.md section 6.1: the GPU capture and
 *      the GPU's AV1 encoder), which only take effect when they are on the command line before app ready; and, on Windows
 *      with or without that file, a new encoder for each picture size (KEEP_ENCODER_FEATURE)
 *
 * Any failure in our part is logged and Vencord/Discord still load. If Vencord itself fails before Discord was
 * required, Discord is started vanilla instead of not starting at all. Contract: addon/PAYLOAD.md.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const { buildRendererPayload, wrapAddonRenderer, addCspSources } = require("./payload");

// A broken updater.js must not cost the user Telinha: the loader then runs without updates (and an older loader that
// would hand the boot to this version sees updaterLoadError and keeps its own version instead).
let updaterModule = null;
let updaterLoadError = null;
try {
    updaterModule = require("./updater");
} catch (err) {
    updaterLoadError = err;
}

// Vencord internals we key on (src/shared/IpcEvents.ts:47,55; registered in src/main/ipcPlugins.ts:40 and
// src/main/ipcMain.ts:178). Both are synchronous ipcMain.on + event.returnValue.
const CH_RENDERER_JS = "VencordPreloadGetRendererJs";
const CH_PLUGIN_IPC_MAP = "VencordGetPluginIpcMethodMap";
// Ours, used only by the fallback preload.
const CH_PRELOAD_INFO = "TelinhaAddonPreloadInfo";
// The loader's own natives (updates, boot confirmation): VencordNative.pluginHelpers.TelinhaAddon.<method>, next to
// (not inside) the plugin's natives, so they work even when telinha.main.js failed to load.
const ADDON_HELPERS = "TelinhaAddon";
const TAG = "[Telinha]";

const state = {
    format: 1,
    version: null,
    commit: null,
    bootedAt: null,
    vencordLoaded: false,
    vanillaFallback: false,
    rendererHooked: false,
    ipcMapHooked: false,
    rendererServed: 0,
    metaPatched: null,
    metaReason: null,
    vencordBundlesPlugin: false,
    nativesLoaded: false,
    nativeChannels: [],
    addonChannels: [],
    helperDir: null,
    cspMode: null, // "chained" (inside Vencord's listener) | "standalone" (our own listener) | null
    cspApplied: 0,
    preloadFallback: false,
    update: null, // what startup() changed in this start: { kind: "swapped" | "rolledBack", from, to }
    bootConfirmed: false,
    // what capture-flags.json asked for at this start and what was applied (applyCaptureFlags); read by the plugin's natives
    capture: null,
    // preload-images.js on Discord's pages (registerImagesPreload); read by the plugin's natives to say why it is missing
    images: null,
    errors: []
};

/** updater.js instance for this loader (null with --vanilla, or if updater.js itself failed to load). */
let updater = null;

// Discord's main-process stdout goes nowhere on Windows, so also keep a small log file: %APPDATA%\Telinha\logs\main.log
const LOG_FILE = path.join(__dirname, "..", "logs", "main.log");
const LOG_MAX_BYTES = 256 * 1024;
function writeLog(line) {
    try {
        fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
        if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + ".1");
        fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${line}\n`);
    } catch { }
}

const log = (...args) => {
    console.log(TAG, ...args);
    writeLog(args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" "));
};

function fail(where, err) {
    state.errors.push(`${where}: ${err?.stack ?? err}`);
    console.error(`${TAG} addon: ${where} failed`, err);
    writeLog(`ERROR ${where}: ${err?.stack ?? err}`);
}

function step(where, fn) {
    try {
        fn();
        return true;
    } catch (err) {
        fail(where, err);
        return false;
    }
}

const channelFor = (pluginName, method) => `TelinhaAddon_${pluginName}_${method}`;

const readJson = file => JSON.parse(fs.readFileSync(path.join(__dirname, file), "utf8"));

/** register.js (the late-registration helper) + the plugin's renderer bundle, read fresh on every window load. */
function readAddonRenderer(manifest) {
    return fs.readFileSync(path.join(__dirname, "register.js"), "utf8") + "\n;\n" + fs.readFileSync(path.join(__dirname, manifest.renderer), "utf8");
}

/** Lets a sync ipcMain listener answer through a stand-in event, then replies with transform(answer). */
function afterSyncReply(listener, transform) {
    return function (event, ...args) {
        let value;
        let answered = false;
        const standIn = Object.create(event, {
            returnValue: {
                configurable: true,
                get: () => value,
                set: v => {
                    value = v;
                    answered = true;
                }
            }
        });

        listener.call(this, standIn, ...args);
        if (!answered) return; // not a sync answer: leave it alone

        let out = value;
        try {
            out = transform(value);
        } catch (err) {
            fail("transform reply", err);
        }
        event.returnValue = out;
    };
}

let restoreIpcOn = () => { };

/** Vencord's plugin IPC map + our plugin's natives + the loader's own natives. */
function extendIpcMap(map, manifest, methodMap, addonMap) {
    let out = map;
    if (map && Object.prototype.hasOwnProperty.call(map, manifest.pluginName)) {
        // This Vencord build already bundles the plugin (e.g. the Telinha fork): its natives win, ours stay idle.
        if (!state.vencordBundlesPlugin) log(`Vencord already bundles ${manifest.pluginName}; the add-on stays passive`);
        state.vencordBundlesPlugin = true;
    } else if (Object.keys(methodMap).length) {
        // No natives loaded: leave the plugin's entry out, so its own "native part not loaded" message shows
        // instead of calls on an empty object.
        out = { ...out, [manifest.pluginName]: methodMap };
    }
    if (Object.keys(addonMap).length) out = { ...out, [ADDON_HELPERS]: addonMap };
    return out;
}

function installIpcHooks(manifest, methodMap, addonMap) {
    const { ipcMain } = require("electron");
    const ownOn = Object.getOwnPropertyDescriptor(ipcMain, "on");
    const ownAdd = Object.getOwnPropertyDescriptor(ipcMain, "addListener");
    const originalOn = ipcMain.on;

    const wrap = (channel, listener) => {
        if (typeof listener !== "function") return listener;

        if (channel === CH_RENDERER_JS) {
            state.rendererHooked = true;
            return afterSyncReply(listener, vencordJs => {
                const payload = buildRendererPayload(String(vencordJs), readAddonRenderer(manifest), manifest);
                state.rendererServed++;
                state.metaPatched = payload.metaPatched;
                state.metaReason = payload.metaReason;
                if (state.rendererServed === 1) {
                    log("renderer served", { metaPatched: payload.metaPatched, metaReason: payload.metaReason });
                    updater?.markServed();
                }
                return payload.code;
            });
        }

        if (channel === CH_PLUGIN_IPC_MAP) {
            state.ipcMapHooked = true;
            return afterSyncReply(listener, map => extendIpcMap(map, manifest, methodMap, addonMap));
        }

        return listener;
    };

    const on = function on(channel, listener) {
        return originalOn.call(this, channel, wrap(channel, listener));
    };
    ipcMain.on = on;
    ipcMain.addListener = on;

    restoreIpcOn = () => {
        for (const [key, desc] of [["on", ownOn], ["addListener", ownAdd]]) {
            if (desc) Object.defineProperty(ipcMain, key, desc);
            else delete ipcMain[key];
        }
        restoreIpcOn = () => { };
    };

    // Only used by the fallback preload (preload.js)
    originalOn.call(ipcMain, CH_PRELOAD_INFO, event => {
        let rendererJs = "";
        try {
            rendererJs = wrapAddonRenderer(readAddonRenderer(manifest), { via: "preload-fallback", metaPatched: false, metaReason: "renderer hook not active" });
            if (rendererJs) updater?.markServed();
        } catch (err) {
            fail("preload info", err);
        }
        event.returnValue = {
            pluginName: manifest.pluginName, methods: methodMap, ipcMapHooked: state.ipcMapHooked, rendererJs,
            addonHelpers: ADDON_HELPERS, addonMethods: addonMap
        };
    });
}

/** Renderer frames allowed to call our natives (Discord's own pages). */
function assertDiscordSender(event) {
    const url = event?.senderFrame?.url ?? "";
    if (!/^https:\/\/(?:[a-z0-9-]+\.)*discord\.com\//i.test(url))
        throw new Error(`Telinha add-on: refused IPC from ${url || "unknown frame"}`);
}

function registerNatives(natives, methodMap, channels = state.nativeChannels) {
    const { ipcMain } = require("electron");
    for (const [method, channel] of Object.entries(methodMap)) {
        ipcMain.handle(channel, (event, ...args) => {
            assertDiscordSender(event);
            return natives[method](event, ...args);
        });
        channels.push(channel);
    }
}

/** Problems that make this start a bad one for the boot marker (the renderer side reports its own). */
function bootProblems() {
    const problems = [];
    if (!state.vencordLoaded) problems.push("Vencord not loaded");
    if (!state.nativesLoaded) problems.push("plugin natives not loaded");
    if (state.errors.length) problems.push(...state.errors.map(e => e.split("\n")[0]));
    return problems;
}

/** The loader's own natives (VencordNative.pluginHelpers.TelinhaAddon.*), for the plugin's update UI and boot report. */
function addonNatives() {
    if (!updater) return {};
    const opts = o => (o && typeof o === "object" ? { autoDownload: o.autoDownload === true, manual: o.manual === true } : {});
    return {
        updateStatus: () => updater.status(),
        updateLog: () => updater.recentLog(),
        updateCheck: (_event, o) => updater.check(opts(o)),
        updateDownload: () => updater.download(),
        bootOk: (_event, info) => {
            const problems = bootProblems();
            const result = updater.confirmBoot({
                healthy: !problems.length,
                problems,
                info: info && typeof info === "object" ? { enabled: !!info.enabled, started: !!info.started, via: String(info.via ?? "") } : null
            });
            state.bootConfirmed = result.confirmed;
            return result;
        }
    };
}

function installCspChain(manifest) {
    // manifest.csp + whatever the plugin's native module added at load time: Telinha's native.ts does
    // `CspPolicies[url] = ConnectSrc`, and the add-on build shims "@main/csp" to globalThis.__TelinhaAddonCsp.
    const sources = () => ({ ...(manifest.csp ?? {}), ...(globalThis.__TelinhaAddonCsp ?? {}) });
    if (!Object.keys(sources()).length) return;

    const { app, session } = require("electron");

    const patchResponse = (details, response) => {
        response ??= { cancel: false, responseHeaders: details.responseHeaders };
        if (details.resourceType === "mainFrame") {
            const headers = response.responseHeaders ?? details.responseHeaders;
            if (headers && addCspSources(headers, sources())) {
                response.responseHeaders = headers;
                if (++state.cspApplied === 1) log(`CSP: added ${Object.keys(sources()).length} sources (${state.cspMode})`);
            }
        }
        return response;
    };

    // Registered before Vencord's app.whenReady().then(... initCsp()) (src/main/index.ts:33-79), so it runs first.
    app.whenReady().then(() => {
        const webRequest = session.defaultSession.webRequest;
        const original = webRequest.onHeadersReceived;

        webRequest.onHeadersReceived = function onHeadersReceived(...args) {
            const i = args.findIndex(a => typeof a === "function");
            if (i !== -1) {
                const inner = args[i];
                args[i] = (details, callback) => inner(details, response => {
                    let out = response;
                    try {
                        out = patchResponse(details, response);
                    } catch (err) {
                        if (!state.errors.some(e => e.startsWith("csp response"))) fail("csp response", err);
                    }
                    callback(out);
                });
                state.cspMode = "chained";
            }
            return original.apply(this, args);
        };

        // Vencord's then() callback is the next reaction on the same promise; a macrotask later it has run.
        setImmediate(() => {
            if (state.cspMode || !state.vencordLoaded) return;
            original.call(webRequest, (details, callback) => callback(patchResponse(details, null)));
            state.cspMode = "standalone";
            log("Vencord did not install a CSP listener; installed our own");
        });
    }).catch(err => fail("csp", err));
}

function installPreloadFallback() {
    const electron = require("electron");
    const Base = electron.BrowserWindow;

    // Vencord's subclass (src/main/patcher.ts:71-121) extends whatever require("electron").BrowserWindow is when
    // patcher.js loads, i.e. this class. Its constructor has already put Vencord's preload in options by the time
    // it calls super(options) into ours.
    class BrowserWindow extends Base {
        constructor(options) {
            const webPreferences = options?.webPreferences;
            if (webPreferences?.preload && options.title && state.vencordLoaded && !state.rendererHooked) {
                process.env.TELINHA_VENCORD_PRELOAD = webPreferences.preload;
                webPreferences.preload = path.join(__dirname, "preload.js");
                if (!state.preloadFallback) log("preload fallback active (Vencord's renderer IPC hook did not fire)");
                state.preloadFallback = true;
            }
            super(options);
        }
    }
    Object.assign(BrowserWindow, Base);
    Object.defineProperty(BrowserWindow, "name", { value: "BrowserWindow", configurable: true });

    // Same technique Vencord uses (src/main/patcher.ts:123-128)
    const electronPath = require.resolve("electron");
    const exportsWithOurs = { ...electron, BrowserWindow };
    delete require.cache[electronPath].exports;
    require.cache[electronPath].exports = exportsWithOurs;
}

/**
 * preload-images.js on every page of the default session, before Discord opens its window (the script itself only acts on
 * discord.com's main frame). Next to Vencord's and Discord's preloads, never instead of them. Own try, own log line, and
 * never a boot problem: without it the plugin only keeps Chromium's own capture.
 */
function registerImagesPreload() {
    const images = state.images = { registered: false, reason: null };
    const no = reason => {
        images.reason = reason;
        log(`images: preload not registered: ${reason}`);
    };
    const filePath = path.join(__dirname, "preload-images.js");
    if (process.platform !== "win32") return no("Windows only");
    if (!fs.existsSync(filePath)) return no("preload-images.js is missing");
    try {
        const { app, session } = require("electron");
        app.whenReady().then(() => {
            session.defaultSession.registerPreloadScript({ type: "frame", id: "telinha-images", filePath });
            images.registered = true;
        }).catch(err => no(firstLine(err)));
    } catch (err) {
        no(firstLine(err));
    }
}

// ------------------------------------------------------------------------------------------- capture flags (PAYLOAD.md 6.1)

/**
 * %APPDATA%\Telinha\capture-flags.json, written by the plugin's natives when the user changes "Captura pela placa de vídeo"
 * (core/captureBoostMain.ts) or pins/unpins "AV1" in "Formato de vídeo" (core/av1FlagMain.ts). Read here, once per start:
 * Chromium only takes features from the command line before app ready, so both need a Discord restart. Missing or
 * unreadable = everything off.
 */
const CAPTURE_FLAGS_FILE = path.join(__dirname, "..", "capture-flags.json");
/**
 * Chromium's WGC screen capturer keeps each frame on the GPU (a shared texture handed to the GPU process) instead of copying
 * it to the CPU with a blocking Map. With a game using the whole GPU, that Map waits behind the game's frames, and Chromium's
 * capture loop (it sleeps so it is busy at most 50 % of the time) falls to ~10 fps. Off by default in Chromium 152.
 */
const WGC_TEXTURE_FEATURE = "WebRtcAllowWgcUsingTexture";
/** Windows 11 24H2: Chromium only captures the screen with WGC (and this path only exists) from this build on. */
const WGC_TEXTURE_MIN_BUILD = 26100;
/**
 * Chromium's WebRTC only uses the GPU's AV1 encoder (NVENC on RTX 40/50, AMF on Radeon RX 7000+, Intel Arc) with this
 * feature: off by default on Windows in Chromium 152 (third_party/blink/renderer/platform/peerconnection/
 * rtc_video_encoder_factory.cc; on by default elsewhere), and without it WebRTC's AV1 is libaom, in software. The plugin
 * only asks for it while "AV1" is pinned (core/av1Flag.ts): Chromium keeps it off on Windows on purpose, and it only matters
 * when AV1 is the send codec. No Windows build requirement: the GPU's AV1 encoder MFT decides on its own.
 */
const AV1_HW_ENCODE_FEATURE = "WebRtcAV1HWEncode";
/**
 * "Som da tela pelo Chromium": the screen's sound is captured by Chromium's own `loopbackWithoutChrome` device (process
 * loopback EXCLUDING the process tree of the process running the audio service). For that to exclude all of Discord (the
 * call's voice plays in the renderer), the audio service has to run INSIDE the main process: these two go into
 * `disable-features` (not enable-features), merged with the value Discord already passes.
 */
const SCREEN_AUDIO_DISABLE_FEATURES = ["AudioServiceOutOfProcess", "RestrictOwnAudioAddChromiumBack"];

/**
 * By default Chromium 152 keeps the running encoder when the picture size changes (the automatic quality going 720p -> 1080p) and
 * asks for bigger output buffers. An old, smaller buffer can still be on its way back to the GPU process at that moment: it arrives
 * after the change, MojoVideoEncodeAcceleratorService reports it as an error ("has a size of 1384448B, different from expected
 * 3112448B") and the encoder is dropped. H.265 has no software encoder to fall back to, so the video stops for good. Reproduced
 * outside Discord on 2027-01-01. With this feature in `disable-features` each size gets a new encoder with its own buffers.
 */
const KEEP_ENCODER_FEATURE = "KeepEncoderInstanceOnRelease";

/**
 * Linux under Wayland: Chromium only reaches screens and windows through PipeWire (the system's xdg-desktop-portal picker),
 * and Discord does not turn that capturer on, so desktopCapturer.getSources() finds nothing. Vesktop turns it on too.
 */
const PIPEWIRE_CAPTURER_FEATURE = "WebRTCPipeWireCapturer";

const isWayland = () => process.platform === "linux" && (process.env.XDG_SESSION_TYPE === "wayland" || !!process.env.WAYLAND_DISPLAY);

function windowsBuild() {
    if (process.platform !== "win32") return 0;
    return Number(String(require("os").release()).split(".")[2]) || 0;
}

/** The feature names in an enable-features value: "A,*B<Trial,C:p/v" -> A, B, C. */
const featureNames = value => String(value ?? "").split(",").map(f => f.trim().replace(/^\*/, "").split(/[<:]/)[0]).filter(Boolean);

/** `value` with `feature` added at the end, unless it is already there. */
function withFeature(value, feature) {
    const list = String(value ?? "").split(",").map(f => f.trim()).filter(Boolean);
    return featureNames(value).includes(feature) ? list.join(",") : [...list, feature].join(",");
}

/**
 * A later appendSwitch("enable-features", x) REPLACES the value (Chromium keeps the last one), and Discord's bootstrap sets
 * its own feature that way without merging: every later value gets ours too. One wrapper per process, with every feature
 * asked for (`telinhaKeeps`): a hand-off to another loader version finds it there and only widens it if it asks for more.
 */
function keepFeaturesOnAppend(commandLine, features, disableFeatures = []) {
    const current = commandLine.appendSwitch;
    const kept = Array.isArray(current.telinhaKeeps) ? current.telinhaKeeps : [];
    const keptDisabled = Array.isArray(current.telinhaKeepsDisabled) ? current.telinhaKeepsDisabled : [];
    if (features.every(f => kept.includes(f)) && disableFeatures.every(f => keptDisabled.includes(f))) return;
    // our own wrapper is replaced by a wider one, never stacked
    const original = Array.isArray(current.telinhaKeeps) && typeof current.telinhaOriginal === "function" ? current.telinhaOriginal : current;
    const all = [...new Set([...kept, ...features])];
    const allDisabled = [...new Set([...keptDisabled, ...disableFeatures])];
    const appendSwitch = function appendSwitch(name, value, ...rest) {
        const switchName = String(name).replace(/^-+/, "").toLowerCase();
        if (switchName === "enable-features" && value != null) for (const feature of all) value = withFeature(value, feature);
        if (switchName === "disable-features" && value != null) for (const feature of allDisabled) value = withFeature(value, feature);
        return original.call(this, name, value, ...rest);
    };
    appendSwitch.telinhaKeeps = all;
    appendSwitch.telinhaKeepsDisabled = allDisabled;
    appendSwitch.telinhaOriginal = original;
    commandLine.appendSwitch = appendSwitch;
}

/**
 * Windows: asks for a new encoder for each picture size (KEEP_ENCODER_FEATURE), with or without capture-flags.json. Way out,
 * for a driver that does worse with it: `"keepEncoderInstance": true` in that file leaves Chromium as it comes. Apart from the
 * other options (own try, own lines in main.log): a failure on either side does not touch the other. Never throws, and never a
 * boot problem.
 */
function applyFreshEncoder(fresh, flags) {
    if (process.platform !== "win32") return;
    if (flags?.keepEncoderInstance === true) {
        fresh.reason = "keepEncoderInstance is true in capture-flags.json";
        log(`capture: new encoder for each size not asked for (${fresh.reason})`);
        return;
    }
    fresh.asked = true;
    try {
        const { app } = require("electron");
        const commandLine = app.commandLine;
        commandLine.appendSwitch("disable-features", withFeature(commandLine.getSwitchValue("disable-features"), KEEP_ENCODER_FEATURE));
        keepFeaturesOnAppend(commandLine, [], [KEEP_ENCODER_FEATURE]);
        log(`capture: new encoder for each size asked for: ${KEEP_ENCODER_FEATURE} added to disable-features`);
        app.whenReady().then(() => {
            fresh.disableFeatures = String(commandLine.getSwitchValue("disable-features") ?? "");
            fresh.applied = featureNames(fresh.disableFeatures).includes(KEEP_ENCODER_FEATURE);
            if (!fresh.applied) fresh.reason = "disable-features was replaced after the loader added the feature";
            log(`capture: disable-features at app ready: ${fresh.disableFeatures || "(empty)"} -> new encoder for each size ${fresh.applied ? "applied" : "NOT applied"}`);
        }).catch(() => { });
    } catch (err) {
        fresh.applied = false;
        fresh.reason = `could not turn it on (${firstLine(err)})`;
        log(`capture: new encoder for each size not applied: ${fresh.reason}`);
    }
}

/**
 * Turns on what capture-flags.json asks for. Never throws, and nothing here is a boot problem (state.errors would make the
 * updater roll a good version back): a broken file only means the option stays off, and that is logged.
 */
function applyCaptureFlags() {
    const capture = {
        file: CAPTURE_FLAGS_FILE,
        build: windowsBuild(),
        // the file asked for the GPU capture at this start
        wgcTexture: false,
        // the feature was in enable-features when the app got ready; null = not asked for (or not ready yet)
        applied: null,
        enableFeatures: null,
        reason: null,
        // the same two for the GPU's AV1 encoder (AV1_HW_ENCODE_FEATURE); the plugin reads av1HwEncode as "this loader knows it"
        av1HwEncode: false,
        av1Applied: null,
        // "Som da tela pelo Chromium": asked = the file asked for it at this start; applied = both features were in
        // disable-features at app ready (null = not asked for); disableFeatures = the final value
        screenAudioInChromium: { asked: false, applied: null, disableFeatures: null, reason: null },
        // a new encoder for each picture size (applyFreshEncoder): the same four fields; asked = Windows, without the way out
        freshEncoder: { asked: false, applied: null, disableFeatures: null, reason: null }
    };
    state.capture = capture;
    try {
        let flags = null;
        try {
            flags = JSON.parse(fs.readFileSync(CAPTURE_FLAGS_FILE, "utf8"));
        } catch (err) {
            if (err?.code !== "ENOENT") capture.reason = `capture-flags.json ignored (${firstLine(err)})`;
        }
        applyFreshEncoder(capture.freshEncoder, flags);
        capture.wgcTexture = flags?.wgcTexture === true;
        capture.av1HwEncode = flags?.av1HwEncode === true;
        capture.screenAudioInChromium.asked = flags?.screenAudioInChromium === true;
        const screenAudio = capture.screenAudioInChromium;
        const features = [];
        if (capture.wgcTexture && capture.build < WGC_TEXTURE_MIN_BUILD) {
            capture.applied = false;
            capture.reason = `Windows build ${capture.build || "?"}: ${WGC_TEXTURE_FEATURE} needs Windows 11 24H2 (build ${WGC_TEXTURE_MIN_BUILD}) or newer`;
            log(`capture: GPU capture asked for but not applied (${capture.reason})`);
        } else if (capture.wgcTexture) {
            features.push(WGC_TEXTURE_FEATURE);
        }
        if (capture.av1HwEncode) features.push(AV1_HW_ENCODE_FEATURE);
        if (isWayland()) features.push(PIPEWIRE_CAPTURER_FEATURE);
        if (!features.length && !screenAudio.asked) {
            if (capture.reason && !capture.wgcTexture) log(`capture: ${capture.reason}`);
            return;
        }
        const { app } = require("electron");
        const commandLine = app.commandLine;
        let value = commandLine.getSwitchValue("enable-features");
        if (features.length) {
            for (const feature of features) value = withFeature(value, feature);
            commandLine.appendSwitch("enable-features", value);
        }
        if (screenAudio.asked) {
            let disabled = commandLine.getSwitchValue("disable-features");
            for (const feature of SCREEN_AUDIO_DISABLE_FEATURES) disabled = withFeature(disabled, feature);
            commandLine.appendSwitch("disable-features", disabled);
        }
        keepFeaturesOnAppend(commandLine, features, screenAudio.asked ? SCREEN_AUDIO_DISABLE_FEATURES : []);
        if (capture.wgcTexture && features.includes(WGC_TEXTURE_FEATURE)) log(`capture: GPU capture asked for: ${WGC_TEXTURE_FEATURE} added to enable-features (Windows build ${capture.build})`);
        if (capture.av1HwEncode) log(`capture: AV1 hardware encode asked for: ${AV1_HW_ENCODE_FEATURE} added to enable-features`);
        if (features.includes(PIPEWIRE_CAPTURER_FEATURE)) log(`capture: Wayland: ${PIPEWIRE_CAPTURER_FEATURE} added to enable-features`);
        if (screenAudio.asked) log(`capture: screen audio in Chromium asked for: ${SCREEN_AUDIO_DISABLE_FEATURES.join(",")} added to disable-features`);
        // Electron builds Chromium's feature list from the command line after this script ran, before "ready"
        app.whenReady().then(() => {
            capture.enableFeatures = String(commandLine.getSwitchValue("enable-features") ?? "");
            const names = featureNames(capture.enableFeatures);
            const outcome = [];
            if (features.includes(WGC_TEXTURE_FEATURE)) {
                capture.applied = names.includes(WGC_TEXTURE_FEATURE);
                if (!capture.applied) capture.reason = "enable-features was replaced after the loader added the feature";
                outcome.push(`GPU capture ${capture.applied ? "applied" : "NOT applied"}`);
            }
            if (capture.av1HwEncode) {
                capture.av1Applied = names.includes(AV1_HW_ENCODE_FEATURE);
                outcome.push(`AV1 hardware encode ${capture.av1Applied ? "applied" : "NOT applied"}`);
            }
            if (features.includes(PIPEWIRE_CAPTURER_FEATURE)) outcome.push(`PipeWire capturer ${names.includes(PIPEWIRE_CAPTURER_FEATURE) ? "applied" : "NOT applied"}`);
            if (screenAudio.asked) {
                screenAudio.disableFeatures = String(commandLine.getSwitchValue("disable-features") ?? "");
                const disabledNames = featureNames(screenAudio.disableFeatures);
                screenAudio.applied = SCREEN_AUDIO_DISABLE_FEATURES.every(f => disabledNames.includes(f));
                outcome.push(`screen audio in Chromium ${screenAudio.applied ? "applied" : "NOT applied"}`);
            }
            log(`capture: enable-features at app ready: ${capture.enableFeatures || "(empty)"} -> ${outcome.join("; ")}`);
        }).catch(() => { });
    } catch (err) {
        if (capture.wgcTexture && capture.applied === null) capture.applied = false;
        if (capture.av1HwEncode) capture.av1Applied = false;
        if (capture.screenAudioInChromium.asked && capture.screenAudioInChromium.applied === null) capture.screenAudioInChromium.applied = false;
        const failure = `could not turn it on (${firstLine(err)})`;
        // each option keeps its own reason: the screen audio one never lands in capture.reason (read by the GPU capture diagnostics)
        if (capture.wgcTexture || capture.av1HwEncode) capture.reason = failure;
        if (capture.screenAudioInChromium.asked) capture.screenAudioInChromium.reason = failure;
        const names = [capture.wgcTexture && "GPU capture", capture.av1HwEncode && "AV1 hardware encode", capture.screenAudioInChromium.asked && "screen audio in Chromium"].filter(Boolean);
        log(`capture: ${names.join(" + ") || "capture flags"} not applied: ${failure}`);
    }
}

/** Everything that happens before Vencord loads. Never throws. */
function prepare() {
    applyCaptureFlags();
    step("version", () => {
        const v = readJson("version.json");
        state.version = v.version ?? null;
        state.commit = v.commit ?? null;
    });

    let manifest = null;
    if (!step("manifest", () => { manifest = readJson("addon.json"); }) || !manifest?.pluginName || !manifest.renderer) {
        if (manifest) fail("manifest", new Error("addon.json has no pluginName/renderer"));
        return;
    }

    let natives = {};
    step("natives", () => {
        if (manifest.helperDirEnv) {
            // Where the plugin's native code looks for its helper executables (telinha-audio.exe): this folder.
            process.env[manifest.helperDirEnv] = __dirname;
            state.helperDir = __dirname;
        }
        if (manifest.main) natives = require(path.join(__dirname, manifest.main));
        state.nativesLoaded = true;
    });
    const methodMap = Object.fromEntries(
        Object.keys(natives).filter(k => typeof natives[k] === "function").map(k => [k, channelFor(manifest.pluginName, k)])
    );
    const ownNatives = addonNatives();
    const addonMap = Object.fromEntries(Object.keys(ownNatives).map(k => [k, channelFor(ADDON_HELPERS, k)]));

    step("ipc hooks", () => installIpcHooks(manifest, methodMap, addonMap));
    step("natives ipc", () => registerNatives(natives, methodMap));
    step("addon ipc", () => registerNatives(ownNatives, addonMap, state.addonChannels));
    step("csp", () => installCspChain(manifest));
    registerImagesPreload();
    if (manifest.preloadFallback !== false) step("preload fallback", installPreloadFallback);
}

// ------------------------------------------------------------------------------------------- updates (PAYLOAD.md 8)

/** Electron's net.fetch (Chromium's network stack: system proxy, redirects to GitHub's asset CDN), else Node's fetch. */
function mainFetch(url, init) {
    let fetchImpl = null;
    try {
        const { net } = require("electron");
        if (typeof net?.fetch === "function") fetchImpl = net.fetch.bind(net);
    } catch { }
    fetchImpl ??= typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
    if (!fetchImpl) return Promise.reject(new Error("no fetch in this process"));
    return fetchImpl(url, init);
}

function initUpdater() {
    if (updaterLoadError) {
        fail("updater", updaterLoadError);
        return;
    }
    try {
        updater = updaterModule.createUpdater({
            addonDir: __dirname,
            log: (msg, data) => (data === undefined ? log(msg) : log(msg, data)),
            logFile: LOG_FILE,
            fetch: mainFetch,
            // offline tests only: updater.js ignores anything but a loopback http:// base
            apiBase: process.env.TELINHA_UPDATE_API || undefined
        });
    } catch (err) {
        updater = null;
        fail("updater", err);
    }
}

/** Forgets every module loaded from this folder, so the next require reads the version now on disk. */
function clearAddonModules() {
    const dir = (__dirname + path.sep).toLowerCase();
    for (const key of Object.keys(require.cache)) if (key.toLowerCase().startsWith(dir)) delete require.cache[key];
}

/** The loader now in this folder (another version than the code running here). Throws if it is not usable. */
function requireFreshLoader() {
    clearAddonModules();
    const next = require(path.join(__dirname, "main.js"));
    if (typeof next?.boot !== "function") throw new Error("main.js has no boot()");
    if (next.updaterLoadError) throw new Error(`its updater.js does not load: ${next.updaterLoadError?.message ?? next.updaterLoadError}`);
    return next;
}

const firstLine = err => String(err?.message ?? err).split("\n")[0].slice(0, 200);

/** Plain Vencord (no add-on this session), or vanilla Discord if Vencord fails too. */
function startPlain({ vencordPatcher, vanilla }) {
    const stubFilename = require.main.filename;
    try {
        require(vencordPatcher);
        state.vencordLoaded = true;
    } catch (err) {
        if (require.main.filename !== stubFilename) throw err; // Discord itself threw: not ours to hide
        fail("vencord", err);
        state.vanillaFallback = true;
        log("Vencord failed to load, starting Discord without mods");
        vanilla();
    }
}

/**
 * startup() changed addon\: run the loader that is there now, in this same start. If it cannot run, a swapped-in
 * version is rolled back on the spot (and marked bad) and this loader, whose files are back, boots instead.
 */
function handOff(opts, action) {
    const stubFilename = require.main.filename;
    let next = null;
    try {
        next = requireFreshLoader();
    } catch (err) {
        fail(`${action.kind} loader`, err);
    }
    if (next) {
        log(`update: handing the boot to Telinha ${action.to}`);
        try {
            return next.boot(opts);
        } catch (err) {
            if (require.main.filename !== stubFilename) throw err; // Discord itself threw: not ours to hide
            globalThis.__TelinhaAddon = state;
            fail(`${action.kind} loader boot`, err);
            if (action.kind === "swapped") updater?.rollbackNow(`Telinha ${action.to}: its loader threw during boot (${firstLine(err)})`);
            log("update: starting Vencord without the add-on this time");
            return startPlain(opts); // its hooks may be half installed
        }
    }
    globalThis.__TelinhaAddon = state;
    if (action.kind === "swapped") {
        const back = updater?.rollbackNow(`Telinha ${action.to}: its loader failed to load (${firstLine(state.errors.at(-1))})`);
        clearAddonModules();
        if (back) {
            state.update = { ...back, immediate: true };
            log(`update: rolled back to ${back.to} right away; starting it`);
            return run(opts); // this code is that version, and its files are back in this folder
        }
    }
    log("update: starting Vencord without the add-on this time");
    return startPlain(opts);
}

/** Activates a staged update or rolls back a failed one (before any hook), then hands the boot over if addon\ changed. */
function updateStartup(opts) {
    initUpdater();
    if (!updater) return null;
    const depth = Number(opts?.telinhaHandoff) || 0;
    let action = null;
    try {
        action = updater.startup({ actions: depth < 2 });
    } catch (err) {
        fail("update startup", err);
        return null;
    }
    if (!action) return null;
    state.update = action;
    return () => handOff({ ...opts, telinhaHandoff: depth + 1, telinhaUpdate: action }, action);
}

// ------------------------------------------------------------------------------------------- boot

function boot(opts) {
    const vanillaFlag = process.argv.includes("--vanilla"); // with --vanilla Vencord itself stays out of the way
    try {
        globalThis.__TelinhaAddon = state;
        state.bootedAt = Date.now();
        if (opts?.telinhaUpdate) state.update = opts.telinhaUpdate;
        log("boot", { vencordPatcher: opts?.vencordPatcher, execPath: process.execPath, argv: process.argv.slice(1), handoff: opts?.telinhaHandoff ?? 0 });
    } catch (err) {
        fail("boot", err);
    }
    if (!vanillaFlag) {
        const handoff = updateStartup(opts);
        if (handoff) return handoff();
    }
    return run(opts, vanillaFlag);
}

function run({ vencordPatcher, vanilla }, vanillaFlag = false) {
    try {
        globalThis.__TelinhaAddon = state;
        if (!vanillaFlag) prepare();
    } catch (err) {
        fail("boot", err);
    }

    const stubFilename = require.main.filename;
    try {
        require(vencordPatcher);
        state.vencordLoaded = true;
    } catch (err) {
        restoreIpcOn();
        // Vencord's patcher re-points require.main.filename right before requiring Discord (src/main/patcher.ts:36).
        if (require.main.filename !== stubFilename) throw err; // Discord itself threw: not ours to hide
        fail("vencord", err);
        state.vanillaFallback = true;
        log("Vencord failed to load, starting Discord without mods");
        vanilla();
        return;
    }

    if (state.rendererHooked && state.ipcMapHooked) restoreIpcOn();
    else log("Vencord IPC hooks not seen", { rendererHooked: state.rendererHooked, ipcMapHooked: state.ipcMapHooked });

    log("loaded", {
        version: state.version,
        commit: state.commit,
        rendererHooked: state.rendererHooked,
        ipcMapHooked: state.ipcMapHooked,
        natives: state.nativeChannels.length,
        helperDir: state.helperDir,
        update: state.update,
        errors: state.errors.length
    });
}

// updaterLoadError: an older loader handing the boot to this one refuses it (and rolls back) when it is set.
module.exports = { boot, state, updaterLoadError, CH_RENDERER_JS, CH_PLUGIN_IPC_MAP, CH_PRELOAD_INFO };
