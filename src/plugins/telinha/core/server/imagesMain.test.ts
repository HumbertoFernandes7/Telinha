/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes das imagens do telinha-live.exe no processo principal (core/server/imagesMain.ts): programa de mentira (mockSpawn),
// sharedTexture e pagina de mentira (@test/fakes/electron) e relogio falso. O estrago que cada regra evita (o codificador da
// pagina morto, o canal da placa derrubado) so aparece no Electron de verdade; aqui se confere a ordem das chamadas que o
// causava. O outro lado (o preload) esta em addon/test/preload-images.test.mjs.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/imagesMain.test.ts

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";

import type { FakeChildProcess } from "@test/fakes/childProcess";
import { eventually, flushPromises, useFakeClock } from "@test/fakes/clock";
import { app, type FakeSend, sharedTexture } from "@test/fakes/electron";
import { liveHost, readyLine } from "@test/helpers/live-program";
import { feed } from "@test/helpers/wpd-audio";

import { imageGotMain, imagesReportMain, startImagesMain, stopImagesMain } from "./imagesMain";
import { readLiveMain, sendLiveMain, startLiveMain, stopLiveMain } from "./liveMain";
import type { ImagesStart } from "./types";

const ON = '{"cmd":"images","on":1}';
const OFF = '{"cmd":"images","on":0}';
const free = (set: number, i: number) => `{"cmd":"free","set":${set},"i":${i}}`;

const RTX = { vendorId: 0x10DE, deviceId: 0x2484, active: true };
const INTEL = { vendorId: 0x8086, deviceId: 0x3E92, active: false };
const SOFTWARE = { vendorId: 0x1414, deviceId: 0x8C, active: false };
const drawnBy = (device: string, name = "NVIDIA, NVIDIA GeForce RTX 3070") => ({ glRenderer: `ANGLE (${name} (${device}) Direct3D11 vs_5_0 ps_5_0, D3D11)` });
const GPU = { auxAttributes: drawnBy("0x00002484"), gpuDevice: [RTX, INTEL, SOFTWARE] };

class FakePage extends EventEmitter {
    readonly mainFrame = { url: "https://discord.com/channels/@me" };
}
const asPage = (p: FakePage) => p as unknown as Electron.WebContents;

const basicInfo = app.gpuInfo;
beforeEach(() => {
    app.gpuInfo = GPU;
});
afterEach(() => {
    stopLiveMain();
    sharedTexture.reset();
    app.gpuInfo = basicInfo;
    app.getGPUInfoImpl = null;
    delete (globalThis as { __TelinhaAddon?: unknown; }).__TelinhaAddon;
});

const line = (event: object) => JSON.stringify(event) + "\n";
const textures = (set: number, extra = {}) => line({ ev: "textures", set, handles: "1001,1002,1003,1004,1005,1006", w: 1920, h: 1080, vendor: 0x10DE, device: 0x2484, twins: 0, ...extra });
const image = (set: number, i: number, n = i) => line({ ev: "image", set, i, n, at: 5_000_000 + n });
const commands = (p: FakeChildProcess) => Buffer.concat(p.stdinData).toString().trimEnd().split("\n").filter(Boolean);
const reasonOf = (r: ImagesStart) => (r.ok ? "ligou" : r.reason);

/** Um programa aberto com as imagens, e a pagina do Discord. */
async function openProgram(t: TestContext, { spawned } = liveHost(t), opts: object = { images: true }) {
    const before = [...spawned];
    const starting = startLiveMain("window:1234", { maxHeight: 1080, fps: 60, kbps: 12_000, ...opts });
    await flushPromises();
    for (const old of before) old.exit(0); // o novo so abre depois que o anterior saiu
    await eventually(() => spawned.length > before.length);
    const proc = spawned.at(-1)!;
    await feed(proc, readyLine());
    const r = await starting;
    assert.ok(r.ok);
    return { proc, id: r.id, page: new FakePage(), spawned };
}

/** As imagens ligadas, no conjunto 1. */
async function openImages(t: TestContext, host?: ReturnType<typeof liveHost>) {
    const live = await openProgram(t, host);
    const starting = startImagesMain(asPage(live.page), live.id, null);
    await flushPromises();
    await feed(live.proc, textures(1));
    assert.deepEqual(await starting, { ok: true, w: 1920, h: 1080 });
    return live;
}

/** O preload recebeu, e avisa como o de verdade. */
const got = (page: FakePage, { args: [key] }: FakeSend, fate = "used") => imageGotMain(asPage(page), key, fate);

describe("ligar", () => {
    test("confere a placa, pede, e responde quando o conjunto chega; cada imagem sai para o frame principal de quem pediu", async t => {
        const clock = useFakeClock(t);
        const { proc, id, page } = await openProgram(t);
        await readLiveMain(id, 0);
        const asked: string[] = [];
        app.getGPUInfoImpl = async kind => (asked.push(`${kind} ${commands(proc).length}`), GPU);
        const starting = startImagesMain(asPage(page), id, null);
        await flushPromises();
        assert.deepEqual(asked, ["complete 0"], "a placa antes do pedido; o \"basic\" nao diz qual esta em uso");
        assert.deepEqual(commands(proc), [ON]);

        await feed(proc, textures(1) + image(1, 2, 7));
        assert.deepEqual(await starting, { ok: true, w: 1920, h: 1080 });
        const [tex] = sharedTexture.imported;
        const ntHandle = Buffer.alloc(8);
        ntHandle.writeUInt32LE(1003);
        assert.deepEqual(tex.options.textureInfo, {
            pixelFormat: "bgra", colorSpace: { primaries: "bt709", transfer: "srgb", matrix: "rgb", range: "full" },
            codedSize: { width: 1920, height: 1080 }, visibleRect: { x: 0, y: 0, width: 1920, height: 1080 }, timestamp: 5_000_007, handle: { ntHandle }
        });
        const [send] = sharedTexture.sends;
        assert.equal(send.frame, page.mainFrame);
        assert.equal(send.tex, tex);
        assert.equal(send.args[1], Date.now(), "a hora do envio, para o preload saber se chegou tarde");
        assert.deepEqual(send.args[2], { n: 7, at: 5_000_007 });

        got(page, send);
        send.answer();
        await flushPromises();
        assert.equal(tex.main, false, "a referencia daqui saiu");
        assert.deepEqual(commands(proc), [ON], "a pagina ainda usa a textura");
        tex.pageRelease();
        await flushPromises();
        assert.deepEqual(commands(proc), [ON, free(1, 2)]);
        assert.deepEqual(imagesReportMain(), { on: true, reason: null, received: 1, delivered: 1, late: 0, discarded: 0, worstMs: 0, stalls: 0 });
        const queue = readLiveMain(id, 0);
        clock.tick(0);
        assert.deepEqual(await queue, { events: [], ended: false }, "nada disso passa pela fila do plugin");
    });

    test("falta um dos lados: nao serve, com o motivo, e o programa nem fica sabendo", async t => {
        const { proc, id, page } = await openProgram(t);
        const start = async (problem: unknown, on = id) => reasonOf(await startImagesMain(asPage(page), on, problem));
        assert.match(await start(undefined), /na página não carregou$/, "sem o preload");
        (globalThis as { __TelinhaAddon?: unknown; }).__TelinhaAddon = { images: { registered: false, reason: "preload-images.js is missing" } };
        assert.match(await start(undefined), /não carregou \(preload-images\.js is missing\)/);
        assert.match(await start("no sharedTexture"), /não recebe imagens \(no sharedTexture\)/);
        for (const name of ["importSharedTexture", "sendSharedTexture"] as const) {
            const original = sharedTexture[name];
            (sharedTexture as any)[name] = undefined;
            assert.match(await start(null), /o Electron deste Discord não abre/, name);
            (sharedTexture as any)[name] = original;
        }
        assert.match(await start(null, id + 1), /não está aberto com as imagens/);
        assert.deepEqual(commands(proc), []);
        assert.equal(imagesReportMain().on, false);
        assert.match(imagesReportMain().reason!, /não está aberto/);
    });

    test("o programa aberto sem as imagens, ou que ja acabou: nao serve", async t => {
        const host = liveHost(t);
        const plain = await openProgram(t, host, {});
        assert.match(reasonOf(await startImagesMain(asPage(plain.page), plain.id, null)), /não está aberto com as imagens/);
        const { id, page } = await openProgram(t, host);
        stopLiveMain(id);
        assert.match(reasonOf(await startImagesMain(asPage(page), id, null)), /não está aberto com as imagens/);
    });

    test("o id nao e o do programa aberto: nao serve, e o aberto, que ainda tem imagem na fila, segue servindo", async t => {
        const { proc, id, page } = await openImages(t);
        assert.match(reasonOf(await startImagesMain(asPage(page), id + 7, null)), /não está aberto com as imagens/);
        await feed(proc, image(1, 0));
        assert.equal(sharedTexture.imported.length, 0);
        const again = startImagesMain(asPage(page), id, null);
        await flushPromises();
        await feed(proc, textures(2) + image(2, 0));
        assert.equal(reasonOf(await again), "ligou");
        assert.equal(sharedTexture.imported.length, 1);
        assert.deepEqual(commands(proc), [ON, OFF, ON]);
    });

    test("o programa recusa, ou manda texturas que nao se leem: o motivo, e o pedido seguinte comeca limpo", async t => {
        const { proc, id, page } = await openProgram(t);
        const start = async (answer: string) => {
            const starting = startImagesMain(asPage(page), id, null);
            await flushPromises();
            await feed(proc, answer);
            return reasonOf(await starting);
        };
        assert.match(await start(line({ ev: "error", stage: "command", hr: "0x8007000E", text: "images: sem memória" })), /não ligou as imagens \(0x8007000E images: sem memória\)/);
        for (const handles of ["", "0", "1,,2", "1,-2", "x", "99999999999999999999"]) {
            const before = commands(proc).length;
            assert.match(await start(textures(1, { handles })), /não dá para abrir/, handles);
            assert.deepEqual(commands(proc).slice(before), [ON, OFF]);
        }
        // um comando qualquer recusado nao e das imagens
        const starting = startImagesMain(asPage(page), id, null);
        await flushPromises();
        await feed(proc, line({ ev: "error", stage: "command", hr: "0x80070057", text: "comando desconhecido" }) + textures(8) + image(8, 0));
        assert.equal(reasonOf(await starting), "ligou");
        assert.equal(sharedTexture.imported.length, 1);
    });

    test("nao responde em 5 s: nao serve; a resposta atrasada so o faz desligar", async t => {
        const clock = useFakeClock(t);
        const { proc, id, page } = await openProgram(t);
        const starting = startImagesMain(asPage(page), id, null);
        await flushPromises();
        clock.tick(4999);
        await flushPromises();
        assert.equal(imagesReportMain().reason, null);
        clock.tick(1);
        assert.deepEqual(await starting, { ok: false, reason: "o programa não respondeu ao pedido das imagens", closed: false });
        assert.deepEqual(commands(proc), [ON], "desligar antes da resposta confundiria a dele com a do proximo pedido");
        await feed(proc, textures(1) + image(1, 0));
        assert.deepEqual(commands(proc), [ON, OFF]);
        assert.equal(sharedTexture.imported.length, 0);
    });

    test("o programa fecha antes de responder: a resposta diz que foi isso", async t => {
        const ways: [string, (p: FakeChildProcess, id: number) => unknown][] = [
            ["a janela fechou", p => feed(p, line({ ev: "end", reason: "source-closed" }))],
            ["a placa reiniciou", p => feed(p, line({ ev: "error", stage: "gpu-lost", hr: "0x887A0005", text: "a placa sumiu" }))],
            ["morreu", p => p.exit(1)],
            ["parado", (_, id) => stopLiveMain(id)]
        ];
        for (const [name, close] of ways) await t.test(name, async t => {
            const { proc, id, page } = await openProgram(t);
            const starting = startImagesMain(asPage(page), id, null);
            await flushPromises();
            await close(proc, id);
            assert.deepEqual(await starting, { ok: false, reason: "o programa da live fechou", closed: true });
            assert.deepEqual(await startImagesMain(asPage(page), id, null), { ok: false, reason: "o programa da live não está aberto com as imagens", closed: true });
        });
    });

    test("parar e pedir de novo antes da resposta: um pedido so ao programa, e a resposta serve ao novo", async t => {
        const { proc, id, page } = await openProgram(t);
        const first = startImagesMain(asPage(page), id, null);
        await flushPromises();
        stopImagesMain();
        assert.match(reasonOf(await first), /desligadas/);
        const second = startImagesMain(asPage(page), id, null);
        await flushPromises();
        await feed(proc, textures(1));
        assert.equal(reasonOf(await second), "ligou");
        assert.deepEqual(commands(proc), [ON]);
    });

    test("parado enquanto confere a placa: nem chega a pedir", async t => {
        const { proc, id, page } = await openProgram(t);
        const starting = startImagesMain(asPage(page), id, null);
        stopImagesMain();
        assert.match(reasonOf(await starting), /paradas antes de ligar/);
        assert.deepEqual(commands(proc), []);
    });

    test("ja ligado: desliga, comeca de novo e zera as contas; as imagens do conjunto velho nao valem", async t => {
        const { proc, id, page } = await openImages(t);
        await feed(proc, image(1, 0));
        const again = startImagesMain(asPage(page), id, null);
        await flushPromises();
        await feed(proc, image(1, 1) + textures(2) + image(1, 2) + image(2, 3) + image(2, 6));
        assert.equal(reasonOf(await again), "ligou");
        assert.deepEqual(commands(proc), [ON, OFF, ON]);
        assert.equal(sharedTexture.imported.length, 2, "a primeira e a do conjunto 2; a textura 6 nao existe");
        const { received, discarded } = imagesReportMain();
        assert.deepEqual([received, discarded], [4, 3]);
    });
});

// regra b: uma textura de outra placa mata o envio e a reserva, sem erro nenhum
describe("a placa: so com certeza", () => {
    const AMD = { vendorId: 0x1002, deviceId: 0x73BF, active: false };
    const cases: [string, unknown, RegExp | null][] = [
        ["notebook: a NVIDIA em uso e a Intel parada", GPU, null],
        ["uma placa so", { auxAttributes: GPU.auxAttributes, gpuDevice: [RTX] }, null],
        ["duas NVIDIA diferentes, e o desenhista confirma a marcada", { auxAttributes: GPU.auxAttributes, gpuDevice: [{ ...RTX, active: false, deviceId: 0x1B80 }, RTX] }, null],
        ["duas NVIDIA diferentes, e o desenhista e a outra", { auxAttributes: drawnBy("0x00001B80"), gpuDevice: [{ ...RTX, active: false, deviceId: 0x1B80 }, RTX] }, /não confirmou/],
        // medido no PC do dono: a lista repete a placa de verdade, uma vez para cada monitor virtual
        ["a mesma placa tres vezes, e so uma em uso", { auxAttributes: GPU.auxAttributes, gpuDevice: [RTX, { ...RTX, active: false }, { ...RTX, active: false }, SOFTWARE] }, null],
        ["ninguem em uso", { auxAttributes: GPU.auxAttributes, gpuDevice: [{ ...RTX, active: false }, INTEL] }, /não há certeza/],
        ["duas em uso", { auxAttributes: GPU.auxAttributes, gpuDevice: [RTX, { ...AMD, active: true }] }, /não há certeza/],
        ["o Chromium desenha pelo processador", { auxAttributes: { glRenderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)" }, gpuDevice: [RTX] }, /não confirmou/],
        ["sem o nome do desenhista", { gpuDevice: [RTX] }, /não confirmou/],
        ["sem lista", {}, /não há certeza/],
        ["nada", null, /não há certeza/]
    ];
    for (const [name, info, refused] of cases) test(name, async t => {
        app.gpuInfo = info;
        const { proc, id, page } = await openProgram(t);
        const starting = startImagesMain(asPage(page), id, null);
        await flushPromises();
        assert.deepEqual(commands(proc), refused ? [] : [ON]);
        await feed(proc, textures(1) + image(1, 0));
        const reason = reasonOf(await starting);
        if (refused) assert.match(reason, refused);
        else assert.equal(reason, "ligou");
        assert.equal(sharedTexture.imported.length, refused ? 0 : 1);
    });

    test("o programa captura em outra placa: nenhuma textura e aberta, e ele desliga", async t => {
        for (const other of [{ vendor: 0x8086 }, { device: 0x3E92 }, { vendor: undefined }]) await t.test(JSON.stringify(other), async t => {
            const { proc, id, page } = await openProgram(t);
            const starting = startImagesMain(asPage(page), id, null);
            await flushPromises();
            await feed(proc, textures(1, other) + image(1, 0));
            assert.match(reasonOf(await starting), /outra placa de vídeo/);
            assert.equal(sharedTexture.imported.length, 0);
            assert.deepEqual(commands(proc), [ON, OFF]);
        });
    });

    test("ha outra placa igual, ou o programa nao diz: nenhuma textura e aberta, e ele desliga", async t => {
        for (const twins of [1, undefined, null, "0"]) await t.test(String(JSON.stringify(twins)), async t => {
            const { proc, id, page } = await openProgram(t);
            const starting = startImagesMain(asPage(page), id, null);
            await flushPromises();
            await feed(proc, textures(1, { twins }) + image(1, 0));
            assert.match(reasonOf(await starting), /não há certeza de que o programa e o Discord usam a mesma placa/);
            assert.equal(sharedTexture.imported.length, 0);
            assert.deepEqual(commands(proc), [ON, OFF]);
        });
    });

    test("o Discord nao responde em 3 s, ou recusa: nao serve", async t => {
        const clock = useFakeClock(t);
        const { proc, id, page } = await openProgram(t);
        app.getGPUInfoImpl = () => new Promise(() => { });
        const starting = startImagesMain(asPage(page), id, null);
        clock.tick(3000);
        assert.match(reasonOf(await starting), /não informou a placa de vídeo \(demorou demais\)/);
        app.getGPUInfoImpl = async () => {
            throw "GPU access not allowed";
        };
        assert.match(reasonOf(await startImagesMain(asPage(page), id, null)), /\(GPU access not allowed\)/);
        assert.deepEqual(commands(proc), []);
    });

    test("o processo da placa cai: a conferencia nao vale mais, nem a que esta no meio", async t => {
        const { proc, id, page } = await openImages(t);
        app.emit("child-process-gone", {}, { type: "Utility" });
        app.emit("child-process-gone", {}, undefined);
        assert.equal(imagesReportMain().on, true);
        app.emit("child-process-gone", {}, { type: "GPU" });
        await feed(proc, image(1, 0));
        assert.deepEqual(commands(proc), [ON, OFF]);
        assert.equal(sharedTexture.imported.length, 0);
        assert.deepEqual([imagesReportMain().on, imagesReportMain().reason], [false, "o processo da placa de vídeo do Discord caiu"]);

        const starting = startImagesMain(asPage(page), id, null);
        app.emit("child-process-gone", {}, { type: "GPU" });
        assert.match(reasonOf(await starting), /paradas antes de ligar/);
        assert.equal(app.listeners["child-process-gone"].length, 1, "um ouvinte so, por mais vezes que ligue");
    });
});

// regra a: o Electron desiste em 1 s, mas o aviso continua na fila da pagina
describe("a textura espera a pagina", () => {
    test("o Electron desistiu: fica guardada ate a pagina dizer que recebeu, e so entao volta ao programa", async t => {
        const { proc, page } = await openImages(t);
        await feed(proc, image(1, 0));
        const [send] = sharedTexture.sends;
        send.expire();
        await flushPromises();
        assert.equal(send.tex.main, true, "soltar agora mataria o codificador da pagina");
        assert.deepEqual(commands(proc), [ON]);

        got(new FakePage(), send, "late");
        imageGotMain(asPage(page), 999, "late");
        assert.equal(send.tex.main, true, "de outra pagina, ou de outra textura");
        got(page, send, "late");
        await flushPromises();
        assert.deepEqual(commands(proc), [ON, free(1, 0)]);
        const { delivered, late, discarded } = imagesReportMain();
        assert.deepEqual([delivered, late, discarded], [0, 1, 0]);
    });

    test("a pagina avisa antes de o Electron terminar: espera ele", async t => {
        const { proc, page } = await openImages(t);
        await feed(proc, image(1, 0) + image(1, 1));
        const [late, unused] = sharedTexture.sends;
        got(page, late, "late");
        got(page, unused, "unused");
        assert.equal(late.tex.main, true);
        late.expire();
        unused.answer();
        await flushPromises();
        assert.deepEqual([late.tex.main, unused.tex.main], [false, false]);
        assert.equal(imagesReportMain().discarded, 1, "nao havia quem usasse");
    });
});

// regra c: com o handle fechado (ou ja de outra coisa), a importacao derruba o canal da placa
describe("nada e aberto depois de desligar", () => {
    test("mandou desligar: o que ainda vem na fila nao vale", async t => {
        const { proc } = await openImages(t);
        stopImagesMain();
        await feed(proc, image(1, 0) + image(1, 1));
        assert.equal(sharedTexture.imported.length, 0);
        assert.deepEqual(commands(proc), [ON, OFF]);
        stopImagesMain();
        await flushPromises();
        assert.deepEqual(commands(proc), [ON, OFF], "desligar de novo nao faz nada");
    });

    test("parou o programa, pela parada ou pelo comando: idem, e as contas dizem por que", async t => {
        for (const [name, stop] of [["stopLive", stopLiveMain], ["sendLive", (id: number) => sendLiveMain(id, { cmd: "stop" })]] as const) await t.test(name, async t => {
            const { proc, id } = await openImages(t);
            stop(id);
            await feed(proc, image(1, 0));
            assert.equal(sharedTexture.imported.length, 0);
            assert.deepEqual(commands(proc), [ON, '{"cmd":"stop"}']);
            assert.deepEqual([imagesReportMain().on, imagesReportMain().reason], [false, "o programa da live fechou"]);
        });
    });

    test("ele acabou sozinho: as imagens que estao na frente do aviso, na mesma leitura, ja nao valem", async t => {
        for (const [name, last] of [
            ["a janela fechou", { ev: "end", reason: "source-closed" }],
            ["erro", { ev: "error", stage: "encoder", hr: "0x887A0005", text: "a placa sumiu" }]
        ] as const) await t.test(name, async t => {
            const { proc } = await openImages(t);
            await feed(proc, image(1, 0) + image(1, 1) + line(last));
            assert.equal(sharedTexture.imported.length, 0);
            assert.equal(imagesReportMain().on, false);
        });
    });

    test("ele saiu, e o resto do stdout so chega depois", async t => {
        const { proc, id, page } = await openImages(t);
        proc.once("exit", () => proc.writeStdout(image(1, 0)));
        proc.exit(1);
        assert.match(reasonOf(await startImagesMain(asPage(page), id, null)), /não está aberto/, "nem se liga de novo a ele");
        await flushPromises();
        assert.equal(sharedTexture.imported.length, 0);
    });

    test("uma que o Electron nao abre: para tudo, com o motivo", async t => {
        const { proc } = await openImages(t);
        sharedTexture.importImpl = () => {
            throw new TypeError("invalid handle");
        };
        await feed(proc, image(1, 0) + image(1, 1));
        assert.deepEqual(commands(proc), [ON, OFF]);
        assert.deepEqual(imagesReportMain(), {
            on: false, reason: "o Electron não abriu uma imagem do programa (invalid handle)", received: 2, delivered: 0, late: 0, discarded: 2, worstMs: 0, stalls: 0
        });
    });

    test("uma textura do programa anterior que volta tarde nao solta a de mesmo numero do novo", async t => {
        const host = liveHost(t);
        const old = await openImages(t, host);
        await feed(old.proc, image(1, 0));
        const [send] = sharedTexture.sends;
        const next = await openImages(t, host);
        got(old.page, send);
        send.answer();
        await flushPromises();
        send.tex.pageRelease();
        await flushPromises();
        assert.equal(send.tex.freed, true);
        assert.deepEqual(commands(next.proc), [ON]);
    });
});

// regra d: sem isto elas ficam presas ate o Discord fechar
describe("a pagina se foi", () => {
    /** 0: em uso pela pagina; 1: recebida, ainda com o Electron; 2: viajando; 3: viajando, e o Electron ja desistiu. */
    async function fourImages(t: TestContext) {
        const live = await openImages(t);
        await feed(live.proc, [0, 1, 2, 3].map(i => image(1, i)).join(""));
        const { sends } = sharedTexture;
        got(live.page, sends[0]);
        sends[0].answer();
        got(live.page, sends[1]);
        sends[3].expire();
        await flushPromises();
        return { ...live, sends: [...sends] };
    }
    const freed = (sends: FakeSend[]) => sends.map(s => s.tex.freed);

    test("recarregou: desliga, solta o que ela tinha recebido, e o que viajava espera a pagina nova devolver, no maximo 10 s", async t => {
        const clock = useFakeClock(t);
        const { proc, page, sends } = await fourImages(t);
        page.emit("did-navigate");
        await flushPromises();
        assert.deepEqual(commands(proc), [ON, OFF]);
        assert.deepEqual([imagesReportMain().on, imagesReportMain().reason], [false, "a página do Discord recarregou ou fechou"]);
        assert.deepEqual(freed(sends), [true, true, false, false]);
        assert.deepEqual([sends[0].tex.forced, sends[1].tex.forced], [1, 0], "a que foi com a pagina so sai pelo subtle");

        got(page, sends[3], "late"); // caiu na fila da pagina nova
        assert.deepEqual(freed(sends), [true, true, false, true]);
        clock.tick(9999);
        assert.equal(sends[2].tex.freed, false);
        clock.tick(1);
        assert.deepEqual(freed(sends), [true, true, true, true]);

        // o que o Electron diz depois nao solta de novo
        sends[1].answer();
        sends[2].expire();
        await flushPromises();
        assert.deepEqual(sends.map(s => s.tex.main), [false, false, false, false]);
    });

    test("caiu ou fechou: solta tudo na hora", async t => {
        for (const event of ["render-process-gone", "destroyed"]) await t.test(event, async t => {
            const { proc, page, sends } = await fourImages(t);
            page.emit(event);
            page.emit(event);
            await flushPromises();
            assert.deepEqual(freed(sends), [true, true, true, true]);
            assert.deepEqual(commands(proc), [ON, OFF]);
            sharedTexture.reset();
        });
    });

    test("uma textura que o Electron ja esqueceu nao impede as outras de sair", async t => {
        const { page, sends } = await fourImages(t);
        sends[2].tex.release = () => {
            throw new Error("not found");
        };
        page.emit("render-process-gone");
        assert.deepEqual(freed(sends), [true, true, false, true]);
    });

    test("quem recarregou foi outra janela: as imagens desta seguem; as de uma live nova na mesma pagina tambem", async t => {
        const clock = useFakeClock(t);
        const { proc, id, page } = await openImages(t);
        const other = new FakePage();
        assert.equal((await startImagesMain(asPage(other), id + 1, null)).ok, false); // so para ela ser vigiada
        const again = startImagesMain(asPage(page), id, null);
        await flushPromises();
        await feed(proc, textures(2) + image(2, 0));
        assert.equal(reasonOf(await again), "ligou");
        other.emit("did-navigate");
        assert.equal(imagesReportMain().on, true);

        page.emit("did-navigate");
        const reloaded = startImagesMain(asPage(page), id, null);
        await flushPromises();
        await feed(proc, textures(3) + image(3, 0));
        assert.equal(reasonOf(await reloaded), "ligou");
        clock.tick(10_000);
        assert.deepEqual(freed(sharedTexture.sends), [true, false]);
    });

    test("recarregou enquanto a placa era conferida: o pedido dela desiste, e o de outra janela segue", async t => {
        const { proc, id, page } = await openProgram(t);
        const other = new FakePage();
        assert.equal((await startImagesMain(asPage(other), id + 1, null)).ok, false); // so para ela ser vigiada
        const starting = startImagesMain(asPage(page), id, null);
        other.emit("did-navigate");
        await flushPromises();
        await feed(proc, textures(1));
        assert.equal(reasonOf(await starting), "ligou");

        const again = startImagesMain(asPage(page), id, null);
        page.emit("did-navigate");
        assert.match(reasonOf(await again), /paradas antes de ligar/);
        assert.deepEqual(commands(proc), [ON, OFF]);
    });

    test("sem o frame principal: a imagem nem e aberta, e a textura volta na hora ao programa", async t => {
        const { proc, page } = await openImages(t);
        Object.defineProperty(page, "mainFrame", { get() {
            throw new Error("Object has been destroyed");
        } });
        await feed(proc, image(1, 0));
        assert.equal(sharedTexture.imported.length, 0);
        assert.deepEqual(commands(proc), [ON, free(1, 0)]);
        assert.equal(imagesReportMain().discarded, 1);
    });

    test("a pagina some no meio do envio: a falha na hora nao escapa", async t => {
        const { proc, page } = await openImages(t);
        t.mock.method(sharedTexture, "sendSharedTexture", () => {
            throw new Error("Render frame was disposed");
        });
        await feed(proc, image(1, 0));
        page.emit("destroyed");
        assert.deepEqual(sharedTexture.imported.map(x => x.freed), [true]);
        assert.equal(imagesReportMain().discarded, 1);
    });
});

// regra e: a pagina travada para a imagem, e nao ha conserto; as contas decidem se este caminho serve
describe("o atraso", () => {
    // medido no Electron de verdade em 02/01/2027: a 1a chega em 1 ms, e as 5 seguintes esperam ate 445 ms
    test("a pagina para ao desenhar a 1a imagem, e as do primeiro segundo esperam: nada disso e atraso, e ligar de novo recomeca", async t => {
        const clock = useFakeClock(t);
        const host = liveHost(t);
        for (const round of [0, 1]) {
            sharedTexture.sends.length = 0;
            const { proc, page } = await openImages(t, host);
            await feed(proc, image(1, 0));
            clock.tick(1);
            got(page, sharedTexture.sends[0]);
            await feed(proc, image(1, 1));
            clock.tick(445);
            got(page, sharedTexture.sends[1]);
            clock.tick(554);
            await feed(proc, image(1, 2));
            clock.tick(300);
            got(page, sharedTexture.sends[2]);
            assert.deepEqual([imagesReportMain().delivered, imagesReportMain().worstMs, imagesReportMain().stalls], [3, 0, 0], `${round}`);
            await feed(proc, image(1, 3));
            clock.tick(101);
            got(page, sharedTexture.sends[3]);
            assert.deepEqual([imagesReportMain().worstMs, imagesReportMain().stalls], [101, 1]);
        }
    });

    test("o pior caso, e quantas vezes passou de 100 ms: as que esperavam a mesma travada contam uma vez", async t => {
        const clock = useFakeClock(t);
        const { proc, page } = await openImages(t);
        const { sends } = sharedTexture;
        /** manda a imagem `i` e a entrega `ms` depois */
        const receive = (n: number, fate?: string) => {
            got(page, sends[n], fate);
            sends[n].answer();
        };
        await feed(proc, image(1, 5));
        got(page, sends.shift()!);
        clock.tick(1000);
        await feed(proc, image(1, 0));
        clock.tick(100);
        receive(0);
        assert.deepEqual([imagesReportMain().worstMs, imagesReportMain().stalls], [100, 0]);

        // travada de 300 ms, com tres imagens esperando
        await feed(proc, image(1, 1));
        clock.tick(50);
        await feed(proc, image(1, 2));
        clock.tick(50);
        await feed(proc, image(1, 3));
        clock.tick(200);
        for (const n of [1, 2, 3]) receive(n);
        assert.deepEqual([imagesReportMain().worstMs, imagesReportMain().stalls], [300, 1]);

        // outra, maior que o prazo do Electron
        await feed(proc, image(1, 4));
        clock.tick(2500);
        sends[4].expire();
        await flushPromises();
        receive(4, "late");
        assert.deepEqual(imagesReportMain(), { on: true, reason: null, received: 6, delivered: 5, late: 1, discarded: 0, worstMs: 2500, stalls: 2 });
    });

    test("sem o aviso do preload, a resposta do Electron tambem conta a chegada", async t => {
        const clock = useFakeClock(t);
        const { proc, page } = await openImages(t);
        await feed(proc, image(1, 1));
        got(page, sharedTexture.sends[0]);
        clock.tick(1000);
        await feed(proc, image(1, 0));
        clock.tick(150);
        sharedTexture.sends[1].answer();
        await flushPromises();
        assert.deepEqual([imagesReportMain().worstMs, imagesReportMain().stalls], [150, 1]);
        assert.equal(sharedTexture.sends[1].tex.main, false);
    });
});
