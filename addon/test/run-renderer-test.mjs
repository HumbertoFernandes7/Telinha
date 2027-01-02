/*
 * Offline test of the renderer side: the REAL Telinha payload on a REAL (official) Vencord renderer.js, in a node:vm
 * "Discord main world".
 *
 *   node addon/test/run-renderer-test.mjs [--vencord-dist <dir>] [--payload <dir>] [--rebuild]
 *
 * Uses the exact script the real Vencord preload executed in run-main-test.mjs (%TEMP%\tl-addon-<hash>\served-renderer-s1.js)
 * when present (and newer than the payload), otherwise builds it with the loader's own buildRendererPayload(). Then
 * loads a fake Discord webpack runtime (as https://discord.com/assets/...) whose modules are shaped like the Discord
 * code each Telinha patch targets, to show Vencord's patcher applies all of them to our `$self`.
 */
import { existsSync, readFileSync, statSync } from "fs";
import { createRequire } from "module";
import { join } from "path";
import vm from "vm";

import { makeChecker, pickPayload, pickVencordDist, SCRATCH } from "./common.mjs";
import { makePage, runScript } from "./vm-page.mjs";

const require = createRequire(import.meta.url);
const { buildRendererPayload, wrapAddonRenderer } = require("../loader/payload.js");
const { check, finish } = makeChecker();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const asyncErrors = [];
process.on("unhandledRejection", e => asyncErrors.push(e));

const payload = pickPayload();
const { manifest } = payload;
// same concatenation as loader/main.js readAddonRenderer()
const addonJs = readFileSync(join(payload.dir, "register.js"), "utf8") + "\n;\n" + readFileSync(join(payload.dir, manifest.renderer), "utf8");
const vencordDist = pickVencordDist();
const vencordJs = readFileSync(join(vencordDist, "renderer.js"), "utf8");
const served = join(SCRATCH, "served-renderer-s1.js");
const useServed = !process.argv.includes("--rebuild") && existsSync(served) && statSync(served).mtimeMs >= statSync(join(payload.dir, "version.json")).mtimeMs;
const page0 = useServed
    ? { code: readFileSync(served, "utf8"), from: served + " (what the real Vencord preload executed in run-main-test)" }
    : { code: buildRendererPayload(vencordJs, addonJs, manifest).code, from: "buildRendererPayload()" };
console.log(`Vencord renderer: ${vencordDist}  [${vencordJs.split("\n")[0]}]\nPayload: ${payload.dir} (${payload.version.commit})\nServed script: ${page0.from}\n`);

const P = 'Vencord.Plugins.plugins["Telinha"]';
const commentSafe = s => (String(s).includes("*/") ? null : `/* ${s} */`);

/**
 * A Discord webpack runtime with one module per Telinha patch, shaped like the real call sites (see the comments in
 * src/plugins/telinha/index.tsx and ui/callView/patches.ts), plus an unrelated module and Discord's jsx runtime.
 *   5001 account panel  `(0,r.jsx)(Panel,{...,userTag:u,occluded:!1})` and its settings cog `(0,r.jsx)(k.A,{...,onClick:h,...,"aria-label":...})`
 *   5002 voice user row `(0,r.jsx)(VoiceUserIcons,{...,isHovered:h})`
 *   5003 CallTile       `u.type===ek.lp.USER?(0,r.jsx)("div",{...containerDimensions:{...}}):null,e2,R?null:...`
 *   5005 call-bar volume `{currentVolume:p,...}` + `(0,r.jsx)(c.A,{currentWindow:w,...,onToggleMute:()=>{...toggleLocalMute(g,x)}})`
 */
const fakeWebpack = finds => `(() => {
    var __webpack_modules__ = {
        // minified like Discord's bundles: the patches' regexes match minified code (no spaces)
        5001: function(e,t,n){${finds.account}var r=n(5099),P=function Panel(){},k={A:function Cog(){}},s={intl:{string:function(e){return e}},t:{cduTBL:"User Settings"}};e.exports={render:function(u){return(0,r.jsx)(P,{className:"panel",userTag:u,occluded:!1})},cog:function(h,l){return(0,r.jsx)(k.A,{tooltipText:"t",onClick:h,onContextMenu:l,"aria-label":s.intl.string(s.t.cduTBL),icon:(0,r.jsx)("svg",{size:"refresh_sm"})})}}},
        5002: function(e,t,n){${finds.voiceUser}var r=n(5099),I=function VoiceUserIcons(){};e.exports={row:function(u,h){return(0,r.jsx)(I,{disabled:!1,user:u,collapsed:!1,isHovered:h})}}},
        5003: function(e,t,n){var r=n(5099),W={A:function(){}},ek={lp:{USER:"USER"}};function O(){}O.displayName="CallTileOverlay";e.exports={tile:function(u,e2,R){return[u.type===ek.lp.USER?(0,r.jsx)("div",{className:"fx",children:(0,r.jsx)(W.A,{userId:u.user.id,containerDimensions:{width:1,height:2}})}):null,e2,R?null:"overlay"]}}},
        5004: function(e,t,n){e.exports={other:function(){return"untouched"}}},
        5005: function(e,t,n){var r=n(5099),c={A:function Slider(){}},d={getLocalVolume:function(){return 100},isLocalMute:function(){return!1}},a={default:{setLocalVolume:function(){},toggleLocalMute:function(){}}};e.exports={bar:function(g,x,w){var{currentVolume:p,muted:E}={currentVolume:d.getLocalVolume(g,x),muted:d.isLocalMute(g,x)};return(0,r.jsx)(c.A,{currentWindow:w,value:p,muted:E,maxValue:200,onValueChange:e=>{a.default.setLocalVolume(g,e,x)},onToggleMute:()=>{a.default.toggleLocalMute(g,x)}})}}},
        5099: function (e, t, n) { e.exports = { jsx: function (type, props) { return { from: "discord-jsx", type: type, props: props }; }, jsxs: function (type, props) { return { from: "discord-jsxs", type: type, props: props }; } }; }
    };
    var __webpack_module_cache__ = {};
    function r(e){var t=__webpack_module_cache__[e];if(void 0!==t)return t.exports;var o=__webpack_module_cache__[e]={id:e,loaded:!1,exports:{}};return __webpack_modules__[e].call(o.exports,o,o.exports,r),o.loaded=!0,o.exports}
    r.m = __webpack_modules__;
    r.c = __webpack_module_cache__;
    r.u = function (e) { return e + ".js"; };
    r.p = "/assets/";
    globalThis.__fakeWreq = r;
})();`;

// The plugin's real jsx shims need Discord's React (not in this fake page): record the calls instead.
const SPIES = `(() => {
    const p = ${P}; const calls = globalThis.__spyCalls = [];
    const spy = name => ({ jsx: (t, props) => (calls.push([name, "jsx", t?.name]), "SPY:" + name), jsxs: (t, props) => (calls.push([name, "jsxs", t?.name]), "SPY:" + name) });
    p.panelJsx = spy("panelJsx"); p.voiceUserIconsJsx = spy("voiceUserIconsJsx"); p.settingsCogJsx = spy("settingsCogJsx");
    const real = p.renderCallTileStream;
    p.renderCallTileStream = (participant, isUser) => (calls.push(["renderCallTileStream", isUser]), isUser ? "SPY:tile" : real(participant, isUser));
})();`;

async function boot(code, storedSettings, pluginHelpers = { Telinha: { listSources: async () => ({ sources: [] }) } }, setup = null) {
    const page = makePage({ storedSettings, pluginHelpers });
    setup?.(page);
    let thrown = null;
    try {
        runScript(page.context, code, "file:///VencordRenderer");
    } catch (e) {
        thrown = e;
    }
    await sleep(50);
    const $ = expr => vm.runInContext(expr, page.context);
    return { ...page, thrown, $ };
}

const queuedPatches = $ => JSON.parse($(`JSON.stringify(Vencord.WebpackPatcher.patches.filter(p => p.plugin === "Telinha").map(p => ({ find: String(p.find), match: [].concat(p.replacement).map(r => String(r.match)) })))`));

// ------------------------------------------------------------------------------------------- A: fresh install
console.log("A first boot (no saved settings)");
let saved;
let finds;
{
    const p = await boot(page0.code, {});
    const { $ } = p;
    check("Vencord renderer evaluated, Vencord global defined", !p.thrown && $("typeof Vencord") === "object", String(p.thrown));
    // the safety property of the old fork-era smoke:renderer: top-level JSX / Vencord.* / webpack access must not throw at load
    check("add-on top level evaluated without throwing (no JSX, Vencord.* or webpack use at module load)", !p.consoleLines.some(l => /addon: renderer failed/.test(l)), p.consoleLines.filter(l => /renderer failed/.test(l)).map(l => l.slice(0, 300)));
    check("add-on ran via ipc-hook with PluginMeta patched", $("JSON.stringify(__TelinhaAddonBoot)") === JSON.stringify({ via: "ipc-hook", metaPatched: true, metaReason: null }));
    check("registered into Vencord.Plugins.plugins, enabled by default, before webpack", $("JSON.stringify(TelinhaAddon.registrations.Telinha)") === '{"enabled":true,"webpackAlreadyRunning":false}' && $("Vencord.Webpack.wreq === undefined"));
    const queued = queuedPatches($);
    check("5 patches queued in Vencord's patch list (account panel, voice user row, call tile, call-bar volume, settings cog)", queued.length === 5, queued);
    finds = {
        account: commentSafe(queued.find(q => q.match[0].includes("userTag"))?.find),
        voiceUser: commentSafe(queued.find(q => q.match[0].includes("isHovered"))?.find)
    };
    check("intl finds canonicalised by Vencord (no #{intl::} left)", queued.every(q => !q.find.includes("#{intl::")) && finds.account && finds.voiceUser, queued.map(q => q.find));
    check("settings UI source (Object.values(plugins)) lists it, with a settings cog", $(`Object.values(Vencord.Plugins.plugins).some(p => p.name === "Telinha") && Vencord.Plugins.hasAnyVisibleSettings(${P})`));
    check("settings defaults", $(`JSON.stringify([Vencord.Settings.plugins.Telinha.enabled, Vencord.Settings.plugins.Telinha.codec, Vencord.Settings.plugins.Telinha.rejectOutsiders, Vencord.Settings.plugins.Telinha.groupPassword])`) === '[true,"auto",true,""]');
    check("identity setting 'Exigir identidade verificada' defaults to on", $(`${P}.settings.store.requireVerifiedIdentity`) === true);
    check("'Quem pode assistir (padrão)' defaults to 'Todos da call'; the old 'approveViewers' switch is gone",
        $(`${P}.settings.store.defaultAccess`) === "all" && $(`!("approveViewers" in ${P}.settings.def) && ${P}.settings.def.defaultAccess.displayName`) === "Quem pode assistir (padrão)");

    $(SPIES);
    runScript(p.context, fakeWebpack(finds), "https://discord.com/assets/web.fake0001.js");
    check("Vencord adopted the fake Discord webpack instance", $("Vencord.Webpack.wreq === __fakeWreq"));
    check("PATCH APPLIED account panel: jsx routed through $self.panelJsx", $(`__fakeWreq(5001).render("TAG")`) === "SPY:panelJsx");
    check("PATCH APPLIED settings cog: jsx routed through $self.settingsCogJsx", $(`__fakeWreq(5001).cog(() => { }, () => { })`) === "SPY:settingsCogJsx");
    check("PATCH APPLIED voice user row: jsx routed through $self.voiceUserIconsJsx", $(`__fakeWreq(5002).row({ id: "1" }, true)`) === "SPY:voiceUserIconsJsx");
    const tile = JSON.parse($(`JSON.stringify(__fakeWreq(5003).tile({ type: "USER", user: { id: "42" } }, "E2", false))`));
    check("PATCH APPLIED call tile: $self.renderCallTileStream inserted right after the tile content", tile[1] === "E2" && tile[2] === "SPY:tile" && tile[3] === "overlay", tile);
    const tile2 = JSON.parse($(`JSON.stringify(__fakeWreq(5003).tile({ type: "STREAM", user: { id: "42" } }, "E2", false))`));
    check("call tile, non-user participant: the plugin's real renderCallTileStream returns null", tile2[2] === null && tile2.length === 4, tile2);
    const bar = $(`(() => { const o = __fakeWreq(5005).bar("42", "default", null); return JSON.stringify({ ours: o.type === ${P}.TrayVolume, slider: o.props.Slider?.name, userId: o.props.userId, context: o.props.context, max: o.props.discordProps?.maxValue, mute: typeof o.props.discordProps?.onToggleMute }); })()`);
    check("PATCH APPLIED call-bar volume: Discord's slider goes through $self.TrayVolume with its own props", bar === JSON.stringify({ ours: true, slider: "Slider", userId: "42", context: "default", max: 200, mute: "function" }), bar);
    check("other modules untouched", $("__fakeWreq(5004).other()") === "untouched");
    // o patch da barra de volume e `all: true` (o modulo pode estar em dois chunks): o Vencord o mantem na lista
    check("all applied patches left Vencord's pending list (except the call-bar volume one, which is `all`)",
        JSON.stringify($(`JSON.stringify(Vencord.WebpackPatcher.patches.filter(p => p.plugin === "Telinha").map(p => [String(p.find), !!p.all]))`)) === JSON.stringify(JSON.stringify([["currentVolume:", true]])));
    check("no 'Patch by Telinha errored/had no effect' on the console", !p.consoleLines.some(l => /Patch by Telinha/.test(l)), p.consoleLines.filter(l => /Patch by/.test(l)));

    $(`Vencord.Settings.plugins.Telinha.codec = "vp9"; Vencord.Settings.plugins.Telinha.rejectOutsiders = false; Vencord.Settings.plugins.Telinha.groupPassword = "senha-teste";`);
    await sleep(10);
    const last = p.savedSettings.at(-1);
    check("setting changes persisted through VencordNative.settings.set", last?.plain?.plugins?.Telinha?.codec === "vp9" && last.plain.plugins.Telinha.rejectOutsiders === false && last.plain.plugins.Telinha.groupPassword === "senha-teste", last?.plain?.plugins?.Telinha);
    check("the plugin reads the live values", $(`JSON.stringify([${P}.settings.store.codec, ${P}.settings.store.rejectOutsiders])`) === '["vp9",false]');

    let pluginList = null;
    try {
        pluginList = $(`Vencord.Plugins.plugins.SupportHelper.commands.find(c => c.name === "vencord-plugins").execute().content`);
    } catch (e) {
        pluginList = "THREW " + e;
    }
    check("SupportHelper /vencord-plugins works and lists Telinha as a UserPlugin", /Enabled UserPlugins \(1\)[\s\S]*Telinha/.test(pluginList), pluginList?.slice?.(0, 200));
    check("toolbox actions + settings about component exposed", $(`typeof ${P}.toolboxActions === "function" && typeof ${P}.settingsAboutComponent === "function"`));
    check("context menu patch exposed for Vencord's startPlugin", $(`typeof ${P}.contextMenus?.["user-context"] === "function"`));
    check("toggle needs restart (has patches), like any patching plugin", $(`Vencord.Plugins.pluginRequiresRestart(${P})`) === true);
    check("styles.css injected as a <style> once the document has a head", $(`document.head.children.some(c => c.id === "telinha-addon-styles.css" && c.textContent.length > 1000)`));

    $(`Vencord.Settings.plugins.Telinha.enabled = false`);
    await sleep(10);
    saved = p.savedSettings.at(-1).plain;
    check("disabled state persisted, other settings kept", saved.plugins.Telinha.enabled === false && saved.plugins.Telinha.codec === "vp9");
    const errors = p.consoleLines.filter(l => /^\[error\]/.test(l));
    check("no console errors", errors.length === 0, errors.slice(0, 3));
}

// ------------------------------------------------------------------------------------------- B: restart, disabled
console.log("\nB restart with the plugin disabled");
{
    const p = await boot(page0.code, saved);
    const { $ } = p;
    check("still listed (toggleable) but not enabled", $(`"Telinha" in Vencord.Plugins.plugins`) && $("TelinhaAddon.registrations.Telinha.enabled") === false);
    check("no patches queued while disabled", $(`Vencord.WebpackPatcher.patches.filter(p => p.plugin === "Telinha").length`) === 0);
    $(`Vencord.Settings.plugins.Telinha.enabled = true`);
    await sleep(10);
    saved = p.savedSettings.at(-1).plain;
}

// ------------------------------------------------------------------------------------------- C: restart, re-enabled
console.log("\nC restart after re-enabling");
{
    const p = await boot(page0.code, saved);
    const { $ } = p;
    $(SPIES);
    runScript(p.context, fakeWebpack(finds), "https://discord.com/assets/web.fake0002.js");
    check("enabled again, saved settings survived restarts, patches applied", $("TelinhaAddon.registrations.Telinha.enabled") === true && $(`${P}.settings.store.codec`) === "vp9" && $(`__fakeWreq(5001).render("T")`) === "SPY:panelJsx");
}

// ------------------------------------------------------------------------------------------- D: control
console.log("\nD control: same add-on WITHOUT the PluginMeta entry");
{
    const p = await boot(vencordJs + wrapAddonRenderer(addonJs, { via: "control", metaPatched: false }), {});
    let threw = false;
    try {
        p.$(`Vencord.Plugins.plugins.SupportHelper.commands.find(c => c.name === "vencord-plugins").execute()`);
    } catch (e) {
        threw = /userPlugin/.test(String(e));
    }
    check("/vencord-plugins crashes on PluginMeta[name].userPlugin (so the entry is required)", threw);
}

// ------------------------------------------------------------------------------------------- E: no Vencord
console.log("\nE Telinha renderer without Vencord (e.g. served alone): refuses quietly");
{
    const p = await boot(wrapAddonRenderer(addonJs, { via: "control" }), {});
    check("no throw out of the wrapper, error logged once", !p.thrown && p.consoleLines.some(l => /Vencord renderer not found/.test(l)), p.consoleLines.slice(0, 3));
}

// ------------------------------------------------------------------------------------------- F: updates
console.log("\nF updates, renderer side: boot report, automatic check, notice only when 'Atualizar automaticamente' is off");
{
    const status = (phase, extra = {}) => ({ supported: true, installed: { version: "0.1.0", commit: "abc" }, phase, latest: { version: "0.1.1", tag: "v0.1.1" }, ready: null, error: null, checkedAt: 1, skipped: null, lastRollback: null, ...extra });
    for (const autoUpdate of [true, false]) {
        const calls = [];
        const helpers = {
            Telinha: { listSources: async () => ({ sources: [] }) },
            TelinhaAddon: {
                bootOk: async info => (calls.push(["bootOk", info]), { confirmed: true }),
                updateStatus: async () => (calls.push(["updateStatus"]), status("idle", { latest: null })),
                updateCheck: async o => (calls.push(["updateCheck", o]), o.autoDownload ? status("ready", { ready: "0.1.1" }) : status("available")),
                updateDownload: async () => (calls.push(["updateDownload"]), status("ready", { ready: "0.1.1" }))
            }
        };
        const stored = autoUpdate ? {} : { plugins: { Telinha: { enabled: true, autoUpdate: false } } };
        // the first automatic check waits 15 s after the plugin starts: run it right away here
        const p = await boot(page0.code, stored, helpers, pg => {
            pg.context.setTimeout = (fn, ms, ...a) => setTimeout(fn, ms === 15_000 ? 1 : ms, ...a).unref();
        });
        const label = autoUpdate ? "on (default)" : "off";
        check(`[${label}] the plugin reads autoUpdate = ${autoUpdate}${autoUpdate ? " (default)" : " (saved)"}`, p.$(`${P}.settings.store.autoUpdate`) === autoUpdate);
        p.$(`Vencord.Plugins.startPlugin(${P})`);
        await sleep(1300);
        const checkCall = calls.find(c => c[0] === "updateCheck");
        check(`[${label}] plugin started -> one quiet automatic check (autoDownload: ${autoUpdate})`, checkCall?.[1]?.autoDownload === autoUpdate && checkCall[1].manual === false && calls.filter(c => c[0] === "updateCheck").length === 1, calls);
        check(`[${label}] nothing downloaded by the renderer on its own`, !calls.some(c => c[0] === "updateDownload"), calls);
        check(`[${label}] boot report sent once the plugin started (boot marker)`, calls.some(c => c[0] === "bootOk" && c[1]?.enabled === true && c[1].started === true), calls);
        // (this fake page has no React, so the notification itself can't render here: the notice is logged first)
        const notice = p.consoleLines.filter(l => /Aviso de atualização: /.test(l));
        check(`[${label}] one notice: "Telinha 0.1.1 ${autoUpdate ? "pronto" : "disponível"}"`, notice.length === 1 && notice[0].includes(`Telinha 0.1.1 ${autoUpdate ? "pronto" : "disponível"}`), notice);
        check(`[${label}] a notice failing to render does not break the plugin`, !p.consoleLines.some(l => /update listener failed/.test(l)) && p.$(`${P}.started`) === true);
        p.$(`Vencord.Plugins.stopPlugin(${P})`);
    }
    const calls = [];
    const p = await boot(page0.code, { plugins: { Telinha: { enabled: false } } }, { TelinhaAddon: { bootOk: async info => (calls.push(info), { confirmed: true }) } });
    await sleep(20);
    check("plugin disabled: the boot report still goes out (registered, not started)", calls.length === 1 && calls[0].enabled === false, calls);
    check("plugin disabled: no update check", p.$(`${P}.started`) !== true);
}

// ------------------------------------------------------------------------------------------- G: settings migration
console.log("\nG v0.1.0 -> v0.2.0: 'Aprovar quem vai assistir' becomes 'Quem pode assistir (padrão)'");
{
    const cases = [
        { name: "approveViewers: true", stored: { approveViewers: true }, expect: "approval" },
        { name: "approveViewers: false", stored: { approveViewers: false }, expect: "all" },
        { name: "approveViewers: true + a saved new choice", stored: { approveViewers: true, defaultAccess: "password" }, expect: "password" }
    ];
    for (const c of cases) {
        const p = await boot(page0.code, { plugins: { Telinha: { enabled: true, ...c.stored } } });
        check(`[${c.name}] before start the old key is still saved`, p.$(`JSON.stringify(Vencord.PlainSettings?.plugins?.Telinha?.approveViewers ?? ${P}.settings.plain.approveViewers)`) === JSON.stringify(c.stored.approveViewers));
        p.$(`Vencord.Plugins.startPlugin(${P})`);
        await sleep(30);
        check(`[${c.name}] after start: defaultAccess = "${c.expect}" and approveViewers removed`,
            p.$(`${P}.settings.store.defaultAccess`) === c.expect && p.$(`"approveViewers" in ${P}.settings.plain`) === false,
            p.$(`JSON.stringify(${P}.settings.plain)`));
        if (c.stored.approveViewers === true && !c.stored.defaultAccess) {
            const last = p.savedSettings.at(-1)?.plain?.plugins?.Telinha;
            check(`[${c.name}] migration persisted through VencordNative.settings.set`, last?.defaultAccess === "approval" && !("approveViewers" in last), last);
        }
        p.$(`Vencord.Plugins.stopPlugin(${P})`);
    }
}

if (asyncErrors.length) console.log(`\n(async errors in the fake page: ${asyncErrors.map(e => String(e).split("\n")[0].slice(0, 140)).join(" | ")})`);
finish();
