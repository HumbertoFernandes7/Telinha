/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes dos natives da live pelo servidor (native.ts): qual monitor ou janela o telinha-live.exe recebe, a partir da lista
// do desktopCapturer e do screen do Electron, e a limpeza ao parar o plugin. Programa e Electron falsos; a conversa com o
// programa esta em core/server/liveMain.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/native.live.test.ts

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, test } from "node:test";

import { eventually, flushPromises } from "@test/fakes/clock";
import { app, desktopCapturer, fakeSource, ipcEvent, screen, sharedTexture } from "@test/fakes/electron";
import { liveHost, READY, readyLine } from "@test/helpers/live-program";
import { feed } from "@test/helpers/wpd-audio";

import type { LiveStart } from "./core/server/types";
import {
    imageGot, imagesReport, listSources, liveServerCall, readLive, resetDisplayMedia, sendLive, startImages, startLive, stopImages, stopLive, waitLive
} from "./native";

const defaults = screen.displays;
const ev = ipcEvent();

afterEach(() => {
    resetDisplayMedia(ev);
    desktopCapturer.reset();
    screen.displays = defaults;
    screen.getAllDisplaysImpl = null;
});

const start = (source: string) => startLive(ev, { source, maxHeight: 1080, fps: 60, kbps: 12_000 });

/** O principal em 100%, um em pe a esquerda e mais alto (coordenadas negativas) e um 2560x1440 em 150% a direita. */
async function threeMonitors() {
    screen.displays = [
        { id: 2_528_732_444, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, nativeOrigin: { x: 0, y: 0 } },
        { id: 11, bounds: { x: -1080, y: -420, width: 1080, height: 1920 }, scaleFactor: 1, nativeOrigin: { x: -1080, y: -420 } },
        { id: 12, bounds: { x: 1920, y: 0, width: 1707, height: 960 }, scaleFactor: 1.5, nativeOrigin: { x: 1920, y: 0 } }
    ];
    // a ordem do Chromium nao e a do Windows
    desktopCapturer.sources = [
        { ...fakeSource("screen:0:0", "Tela 1"), display_id: "12" },
        { ...fakeSource("screen:1:0", "Tela 2"), display_id: "2528732444" },
        { ...fakeSource("screen:2:0", "Tela 3"), display_id: "11" },
        { ...fakeSource("screen:3:0", "Tela 4"), display_id: "" },
        { ...fakeSource("screen:4:0", "Tela 5"), display_id: "99" },
        { ...fakeSource("window:1234:0", "Jogo"), display_id: "" }
    ];
    await listSources(ev, 320, 180);
}

/** O --source do processo aberto para esta fonte; null = recusou sem abrir. */
async function sourceArg({ spawned }: ReturnType<typeof liveHost>, id: string) {
    const before = spawned.length;
    let refused: LiveStart | undefined;
    void start(id).then(r => (refused = r));
    await eventually(() => refused ?? spawned.length > before);
    if (refused) {
        assert.equal(refused.ok ? "ok" : refused.problem, "source");
        assert.equal(spawned.length, before);
        return null;
    }
    const { args } = spawned[before];
    spawned[before].exit(0);
    return args[args.indexOf("--source") + 1];
}

describe("qual fonte o programa recebe", () => {
    const cases: [string, string | null][] = [
        ["screen:0:0", "screen@3201,720"], // 150%: o meio em pixels reais, nao em 2774,480
        ["screen:1:0", "screen@960,540"],
        ["screen:2:0", "screen@-540,540"],
        ["window:1234:0", "window:1234"],
        ["window:1234:1", "window:1234"],
        // na duvida, nunca transmite
        ["screen:3:0", null],
        ["screen:4:0", null],
        ["screen:9:0", null],
        ["window:0:0", null],
        ["window:-5:0", null],
        ["window:12 --out x:0", null],
        ["", null]
    ];
    for (const [id, expected] of cases) test(`${id || "(vazio)"} -> ${expected ?? "recusa"}`, async t => {
        await threeMonitors();
        assert.equal(await sourceArg(liveHost(t), id), expected);
    });

    test("a lista nova vale sobre a antiga; uma que falhou nao apaga a que estava na tela", async t => {
        const host = liveHost(t);
        await threeMonitors();
        desktopCapturer.getSourcesImpl = async () => {
            throw new Error("falhou");
        };
        await listSources(ev, 320, 180);
        assert.equal(await sourceArg(host, "screen:1:0"), "screen@960,540");
        desktopCapturer.getSourcesImpl = null;
        desktopCapturer.sources = [{ ...fakeSource("screen:1:0", "Tela 2"), display_id: "11" }];
        await listSources(ev, 320, 180);
        assert.equal(await sourceArg(host, "screen:1:0"), "screen@-540,540");
        assert.equal(await sourceArg(host, "screen:0:0"), null, "saiu da lista");
    });

    test("o Electron nao sabe dos monitores: recusa", async t => {
        await threeMonitors();
        screen.getAllDisplaysImpl = () => {
            throw new Error("sem tela");
        };
        assert.equal(await sourceArg(liveHost(t), "screen:1:0"), null);
    });
});

describe("ligacao com o programa", () => {
    test("abrir a tela de transmitir nao abre processo; transmitir, ler, mandar e parar", async t => {
        const { spawned } = liveHost(t);
        await threeMonitors();
        assert.equal(spawned.length, 0);

        const starting = start("screen:1:0");
        await flushPromises();
        await feed(spawned[0], readyLine());
        const r = await starting;
        assert.ok(r.ok);
        assert.deepEqual(await readLive(ev, r.id, 1000), { events: [READY], ended: false });
        assert.equal(sendLive(ev, r.id, { cmd: "keyframe" }), true);
        stopLive(ev, r.id + 1);
        assert.equal(sendLive(ev, r.id, { cmd: "keyframe" }), true, "outro id nao para este");
        let left = false;
        const stopped = stopLive(ev, r.id).then(() => left = true);
        assert.deepEqual(await readLive(ev, r.id, 1000), { events: [], ended: true });
        await waitLive(ev, 1);
        assert.equal(left, false, "a captura do Chromium espera o programa sair");
        spawned[0].exit(0);
        await stopped;
    });

    test("parar o plugin fecha o programa; stopLive sem id tambem, mesmo abrindo", async t => {
        for (const stop of [resetDisplayMedia, stopLive]) await t.test(stop.name, async t => {
            const { spawned } = liveHost(t);
            const starting = start("window:1234:0");
            await flushPromises();
            stop(ev);
            assert.equal((await starting).ok, false);
            await flushPromises();
            assert.equal(spawned[0].stdinEnded, true);
        });
    });

    test("o build normal recusa falar com o servidor", async () => {
        await assert.rejects(liveServerCall(ev, 8787, "token", "{}"), /só existe no build de teste/);
    });
});

test("as imagens: para a pagina que pediu, e so ela diz o que recebeu", async t => {
    const { spawned } = liveHost(t);
    app.gpuInfo = { auxAttributes: { glRenderer: "ANGLE (NVIDIA, RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)" }, gpuDevice: [{ active: true, vendorId: 1, deviceId: 0x2484 }] };
    t.after(() => sharedTexture.reset());
    const starting = startLive(ev, { source: "window:1234:0", maxHeight: 1080, fps: 60, server: false });
    await flushPromises();
    await feed(spawned[0], readyLine());
    const live = await starting;
    assert.ok(live.ok);

    const page = { sender: Object.assign(new EventEmitter(), { mainFrame: {} }) } as any;
    const images = startImages(page, live.id, null);
    await flushPromises();
    await feed(spawned[0], '{"ev":"textures","set":1,"handles":"8","w":1280,"h":720,"vendor":1,"device":9348,"twins":0}\n{"ev":"image","set":1,"i":0,"n":0,"at":5}\n');
    assert.deepEqual(await images, { ok: true, w: 1280, h: 720 });
    const [{ frame, args }] = sharedTexture.sends;
    assert.equal(frame, page.sender.mainFrame);
    imageGot({ sender: {} } as any, args[0], "used");
    assert.equal(imagesReport(ev).delivered, 0);
    imageGot(page, args[0], "used");
    assert.equal(imagesReport(ev).delivered, 1);
    stopImages(ev);
    assert.equal(imagesReport(ev).on, false);
});
