/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/*
 * Unit tests of addon/loader/preload-images.js (the pictures telinha-live.exe captures, in Discord's page), of its
 * registration in main.js and of its way onto the PCs that already have the add-on.
 *
 *   node --test addon/test/preload-images.test.mjs        (also run by `pnpm test:addon`)
 *
 * The preload runs in a node:vm context with fakes for Electron, compiled under the file's own URL (so coverage maps onto
 * addon/loader/). The context has no `process` and no timers on purpose: a sandboxed preload has no process.hrtime, and a
 * timer per picture is 60 a second. What needs a real Electron: that the VideoFrame crosses contextBridge (measured in the
 * prototype) and that Discord's window runs this script.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

import { FAKE_NATIVES, loaderPayload, loaderScratch, makeElectron, makeLoaderTree, STUB_UPDATER, useWorld, vencordLike } from "./fake/loader-kit.mjs";
import { fakeGitHub, payloadZip } from "./fake/update-kit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NAME = "preload-images.js";
const FILE = join(HERE, "..", "loader", NAME);
const SOURCE = readFileSync(FILE, "utf8");
const DISCORD = "https://discord.com/channels/@me";
const BASE = loaderScratch("preload-images");
const tick = () => new Promise(r => setImmediate(r));

/** Runs the preload once in a page at `href`. `invoke`: where its messages to the main process go. */
function runPreload({ href = DISCORD, iframe = false, sharedTexture = true, invoke } = {}) {
    const page = { exposed: {}, sent: [], receiver: null, now: 1_000_000 };
    const electron = {
        contextBridge: { exposeInMainWorld: (key, value) => { page.exposed[key] = value; } },
        ipcRenderer: { invoke: async (channel, ...args) => { page.sent.push([channel, ...args]); return invoke?.(channel, ...args); } },
        sharedTexture: sharedTexture ? { setSharedTextureReceiver: fn => { page.receiver = fn; } } : undefined
    };
    const window = {};
    window.top = iframe ? {} : window;
    const context = vm.createContext({ require: id => (assert.equal(id, "electron"), electron), window, location: { href }, Date: { now: () => page.now } });
    new vm.Script(SOURCE, { filename: pathToFileURL(FILE).href }).runInContext(context);
    page.images = page.exposed.TelinhaImages;
    return page;
}

/** A picture arriving `late` ms after the main process sent it. */
async function deliver(page, { key = 7, late = 0, getVideoFrame } = {}) {
    const log = [];
    const frame = { close: () => log.push("close") };
    const texture = { getVideoFrame: getVideoFrame ?? (() => (log.push("frame"), frame)), release: () => log.push("release") };
    await page.receiver({ importedSharedTexture: texture }, key, page.now - late, { n: 3, at: 99 });
    return { log, frame };
}
const GOT = "TelinhaAddon_Telinha_imageGot";

describe("preload-images.js: where it acts", () => {
    test("only on the main frame of discord.com (and its subdomains): elsewhere it touches nothing", () => {
        for (const href of [DISCORD, "https://canary.discord.com/app", "https://discord.com/"]) assert.equal(runPreload({ href }).images.problem, null, href);
        const others = [
            { href: "https://discord.com.evil.example/" }, { href: "https://notdiscord.com/" }, { href: "http://discord.com/" }, { href: "https://evil.example/?https://discord.com/" },
            { href: "about:blank" }, { href: "file:///C:/Discord/splash/index.html" }, { href: DISCORD, iframe: true }
        ];
        for (const other of others) {
            const page = runPreload(other);
            assert.deepEqual(page.exposed, {}, JSON.stringify(other));
            assert.equal(page.receiver, null);
        }
    });

    test("an Electron without sharedTexture: the page gets the reason, and nothing throws", () => {
        const { images, receiver } = runPreload({ sharedTexture: false });
        assert.match(images.problem, /setSharedTextureReceiver/);
        assert.equal(receiver, null);
        images.receive(() => { });
    });
});

describe("preload-images.js: each picture", () => {
    test("becomes a VideoFrame for whoever asked; the texture is released here at once, and only the page closes the frame", async () => {
        const page = runPreload();
        const taken = [];
        page.images.receive((...args) => taken.push(args));
        const { log, frame } = await deliver(page, { late: 500 });
        assert.equal(taken.length, 1);
        assert.equal(taken[0][0], frame);
        assert.deepEqual(taken[0][1], { n: 3, at: 99 });
        assert.deepEqual(log, ["frame", "release"]);
        assert.deepEqual(page.sent, [[GOT, 7, "used"]]);
    });

    test("too late (the page was stuck): given back without being used, and the main process still hears about it", async () => {
        const page = runPreload();
        page.images.receive(() => assert.fail("must not be shown"));
        const { log } = await deliver(page, { late: 501 });
        assert.deepEqual(log, ["release"]);
        assert.deepEqual(page.sent, [[GOT, 7, "late"]]);
    });

    test("nobody takes it, or whoever does throws, or there is no frame: nothing stays behind", async () => {
        const page = runPreload();
        assert.deepEqual((await deliver(page)).log, ["release"]);
        page.images.receive(() => {
            throw new Error("page");
        });
        assert.deepEqual((await deliver(page)).log, ["frame", "release", "close"]);
        assert.deepEqual((await deliver(page, { getVideoFrame: () => { throw new Error("gone"); } })).log, ["release"]);
        page.images.receive(null);
        assert.deepEqual((await deliver(page)).log, ["release"]);
        assert.deepEqual(page.sent.map(s => s[2]), ["unused", "unused", "unused", "unused"]);
    });

    test("the main process refuses the message: no unhandled rejection in Discord's page", async () => {
        const page = runPreload({ invoke: () => Promise.reject(new Error("refused IPC")) });
        await deliver(page);
        await tick(); // node:test fails on an unhandled rejection
    });
});

// ------------------------------------------------------------------------------------------- main.js

function useWindows(t, platform = "win32") {
    const before = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...before, value: platform });
    t.after(() => Object.defineProperty(process, "platform", before));
}

/** Boots the loader once. `register`: the session's registerPreloadScript (null = an Electron without it). */
async function boot(t, { platform, payload = {}, register = () => "id", electron = makeElectron(), installCsp = true, before } = {}) {
    useWindows(t, platform);
    const scripts = [];
    if (register) electron.session.defaultSession.registerPreloadScript = script => (scripts.push(script), register(script));
    const tree = makeLoaderTree({ installed: loaderPayload({ ...payload, replace: { "updater.js": STUB_UPDATER, ...payload.replace } }), base: BASE });
    useWorld(t, { electron, patcher: vencordLike({ installCsp }) });
    before?.(tree);
    const { boot: start, state } = tree.load();
    start({ vencordPatcher: tree.patcher, vanilla: () => assert.fail("vanilla") });
    const early = scripts.length;
    electron.app.becomeReady();
    await tick();
    return { tree, state, electron, scripts, early };
}
/** No image problem may ever count against a version: state.errors makes the updater roll it back. */
function assertHealthy(state) {
    assert.deepEqual(state.errors, []);
    assert.equal(state.vencordLoaded, true);
    assert.equal(state.rendererHooked, true);
}

describe("main.js: registering preload-images.js", () => {
    test("on the default session, once, as soon as the app is ready; Vencord's and Discord's preloads stay as they are", async t => {
        const { state, scripts, early, tree } = await boot(t);
        assert.equal(early, 0, "there is no session before ready");
        assert.deepEqual(scripts, [{ type: "frame", id: "telinha-images", filePath: join(tree.addonDir, NAME) }]);
        assert.deepEqual(state.images, { registered: true, reason: null });
        const win = new (createRequire(tree.mainPath)("electron").BrowserWindow)({ title: "Discord", webPreferences: { preload: "C:/vencord/preload.js" } });
        assert.equal(win.options.webPreferences.preload, "C:/vencord/preload.js");
        assertHealthy(state);
    });

    test("whatever goes wrong only leaves a reason: never a boot problem", async t => {
        const failing = makeElectron();
        failing.app.whenReady = () => {
            throw new Error("no app");
        };
        const cases = [
            ["the file is missing", { before: tree => rmSync(join(tree.addonDir, NAME)) }, /preload-images\.js is missing/],
            ["an Electron without registerPreloadScript", { register: null }, /registerPreloadScript/],
            ["Electron refuses it", { register: () => { throw new Error("existing ID"); } }, /^existing ID$/],
            ["not Windows: there is no program to capture", { platform: "linux" }, /^Windows only$/],
            ["no app at all", { electron: failing, installCsp: false, payload: { manifest: { csp: undefined } } }, /^no app$/]
        ];
        for (const [name, opts, reason] of cases) await t.test(name, async t => {
            const { state, tree } = await boot(t, opts);
            assert.equal(state.images.registered, false);
            assert.match(state.images.reason, reason);
            assert.match(tree.mainLog(), /images: preload not registered: /);
            assertHealthy(state);
        });
    });

    test("the preload reaches the plugin's imageGot through the loader, and only from Discord's pages", async t => {
        const natives = FAKE_NATIVES.replace("module.exports = {", 'module.exports = {\n    imageGot: (_event, key, fate) => { calls.push(["imageGot", key, fate]); },');
        const { electron } = await boot(t, { payload: { replace: { "telinha.main.js": natives } } });
        const page = runPreload({ invoke: (channel, ...args) => electron.ipcMain.invoke(channel, DISCORD, ...args) });
        await deliver(page, { late: 900 });
        assert.deepEqual(globalThis.__telinhaNativeCalls, [["imageGot", 7, "late"]]);
        await assert.rejects(electron.ipcMain.invoke(GOT, "https://evil.example/", 7, "used"), /refused IPC/);
        assert.equal(globalThis.__telinhaNativeCalls.length, 1);
    });
});

describe("the updater people already have (0.4.19)", () => {
    test("brings the new file, and the next start registers it", async t => {
        const old = createRequire(import.meta.url)("./fake/updater-0.4.19.js");
        const electron = makeElectron();
        const scripts = [];
        electron.session.defaultSession.registerPreloadScript = script => scripts.push(script);
        useWindows(t);
        const oldFile = readFileSync(join(HERE, "fake", "updater-0.4.19.js"));
        const tree = makeLoaderTree({ installed: loaderPayload({ version: "0.4.19", commit: "76c123a0", drop: [NAME], replace: { "updater.js": oldFile } }), base: BASE });
        useWorld(t, { electron, patcher: vencordLike() });
        const gh = fakeGitHub();
        gh.publish("v0.5.0", payloadZip(loaderPayload({ version: "0.5.0", commit: "new00500" })));
        const s = await old.createUpdater({ addonDir: tree.addonDir, fetch: gh.fetch, log: () => { } }).check({ autoDownload: true });
        assert.deepEqual([s.phase, s.ready, s.error], ["ready", "0.5.0", null]);
        assert.equal(existsSync(join(tree.addonDir, NAME)), false);

        tree.load().boot({ vencordPatcher: tree.patcher, vanilla: () => assert.fail("vanilla") });
        electron.app.becomeReady();
        await tick();
        const { version, images, errors } = globalThis.__TelinhaAddon;
        assert.deepEqual([version, images, errors], ["0.5.0", { registered: true, reason: null }, []]);
        assert.equal(readFileSync(join(tree.addonDir, NAME), "utf8"), SOURCE);
        assert.deepEqual(scripts.map(x => x.filePath), [join(tree.addonDir, NAME)]);
    });
});
