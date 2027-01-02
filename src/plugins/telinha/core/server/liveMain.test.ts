/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do programa da live no processo principal (core/server/liveMain.ts) com um telinha-live.exe de mentira (mockSpawn,
// um arquivo vazio numa pasta temporaria) e relogio falso. O liveServerCall fala com um servidor http de verdade em
// 127.0.0.1. O programa de verdade nunca roda aqui.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/liveMain.test.ts

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, mock, test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { ICE_SERVERS } from "@plugins/telinha/protocol";
import type { FakeChildProcess } from "@test/fakes/childProcess";
import { eventually, flushPromises, useFakeClock } from "@test/fakes/clock";
import { liveHost, READY, readyLine } from "@test/helpers/live-program";
import { feed, feedErr } from "@test/helpers/wpd-audio";

import { liveServerCallMain, readLiveMain, sendLiveMain, startLiveMain, stopLiveMain, tapImagesMain, waitLiveMain } from "./liveMain";
import { LIVE_HELPER, type LiveCommand, type LiveEvent, type LiveStart } from "./types";

const OPTS = { maxHeight: 1080, fps: 60, kbps: 12_000 } as const;
const WINDOW = "window:1234";
const KEY = "0123456789abcdef".repeat(2);
const CONNECT: LiveCommand = { cmd: "connect", sid: 1234567, up: KEY, down: "f".repeat(32), upsalt: "00ff00ff", downsalt: "a1b2c3d4", routes: "192.168.0.50:8788,200.1.2.3:41234" };

// o modulo instala UM gancho em process.once("exit"): guardo-o para chamar a mao
const exitHooks: (() => void)[] = [];
let restoreOnce: () => void;
before(() => {
    const original = process.once.bind(process);
    const m = mock.method(process, "once", ((event: string, fn: () => void) => {
        if (event === "exit") {
            exitHooks.push(fn);
            return process;
        }
        return original(event as "exit", fn);
    }) as never);
    restoreOnce = () => m.mock.restore();
});
after(() => restoreOnce());
beforeEach(() => stopLiveMain());

const line = (event: object) => JSON.stringify(event) + "\n";
const stdinOf = (p: FakeChildProcess) => Buffer.concat(p.stdinData).toString();
const problemOf = (r: LiveStart) => (r.ok ? "ok" : r.problem);
const reasonOf = (r: LiveStart) => (r.ok ? "" : r.reason);

/** Abre e deixa o programa dizer "ready". */
async function startReady(spawned: FakeChildProcess[], opts: Parameters<typeof startLiveMain>[1] = OPTS) {
    const promise = startLiveMain(WINDOW, opts);
    await flushPromises();
    const proc = spawned.at(-1)!;
    await feed(proc, readyLine());
    const r = await promise;
    assert.ok(r.ok, "ficou pronto");
    return { proc, id: r.id, result: r };
}

describe("abrir", () => {
    test("argumentos exatos, escondido e sem shell; responde no ready, que tambem sai na primeira leitura", async t => {
        const { spawned, exe } = liveHost(t);
        const { proc, id, result } = await startReady(spawned);
        assert.equal(proc.command, exe);
        assert.deepEqual(proc.args, [
            "--source", WINDOW, "--max-height", "1080", "--fps", "60", "--kbps", "12000", "--stats", "--parent", String(process.pid), "--server",
            "--stun", "stun.l.google.com:19302"
        ]);
        assert.ok(ICE_SERVERS.some(s => s.urls === `stun:${proc.args.at(-1)}`), "o STUN e um dos que o Telinha ja usa");
        assert.deepEqual(proc.options, { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
        assert.deepEqual(result, { ok: true, id, pid: proc.pid });
        assert.deepEqual(await readLiveMain(id, 1000), { events: [READY], ended: false });
        assert.equal(proc.stdinEnded, false, "stdin aberto: se fecha, a live acaba");
    });

    test("com as imagens: o processo que as recebe; sem o servidor, nem ele, nem o STUN, nem a taxa", async t => {
        const base = ["--source", WINDOW, "--max-height", "1080", "--fps", "60"];
        const pid = String(process.pid);
        const cases: [object, string[]][] = [
            [{ ...OPTS, images: true }, [...base, "--kbps", "12000", "--stats", "--parent", pid, "--server", "--stun", "stun.l.google.com:19302", "--images", pid]],
            [{ maxHeight: 1080, fps: 60, server: false }, [...base, "--stats", "--parent", pid, "--images", pid]],
            [{ ...OPTS, server: true, images: false }, [...base, "--kbps", "12000", "--stats", "--parent", pid, "--server", "--stun", "stun.l.google.com:19302"]]
        ];
        for (const [opts, args] of cases) await t.test(JSON.stringify(opts), async t => {
            const { spawned } = liveHost(t);
            assert.deepEqual((await startReady(spawned, opts as never)).proc.args, args);
            stopLiveMain();
        });
        liveHost(t);
        assert.equal(problemOf(await startLiveMain(WINDOW, { maxHeight: 1080, fps: 60, images: true })), "failed", "com o servidor, a taxa e obrigatoria");
    });

    test("Windows 10, que desenha uma borda amarela na tela capturada: a live direta nem abre o programa, e a pelo servidor abre", async t => {
        const { spawned } = liveHost(t, undefined, 19045);
        const direct = { maxHeight: 1080, fps: 60, server: false } as const;
        assert.deepEqual(await startLiveMain(WINDOW, direct), { ok: false, problem: "failed", reason: "neste Windows a tela capturada ficaria com uma borda amarela" });
        assert.equal(spawned.length, 0);
        await startReady(spawned);
        assert.equal(spawned.length, 1);
    });

    test("fora do Windows, sem a fonte, qualidade torta ou sem o exe: recusa sem abrir nada e sem derrubar a live no ar", async t => {
        const host = liveHost(t);
        const { proc } = await startReady(host.spawned);

        assert.equal(problemOf(await startLiveMain(null, OPTS)), "source");
        for (const bad of [{ maxHeight: 900 }, { fps: 59 }, { kbps: 199 }, { kbps: 100_001 }, { kbps: 1.5 }, { kbps: "12000" }])
            assert.equal(problemOf(await startLiveMain(WINDOW, { ...OPTS, ...bad } as never)), "failed", JSON.stringify(bad));
        host.setExe(false);
        const missing = await startLiveMain(WINDOW, OPTS);
        assert.equal(problemOf(missing), "missing");
        assert.match(reasonOf(missing), /telinha-live\.exe\) não foi instalado/);
        host.setPlatform("linux");
        assert.match(reasonOf(await startLiveMain(WINDOW, OPTS)), /só funciona no Windows/);

        assert.equal(host.spawned.length, 1);
        assert.equal(proc.stdinEnded, false);
    });

    test("o Windows barra ou o arquivo some na hora de abrir: bloqueado ou ausente, na hora", async t => {
        // EACCES e ENOENT vem pelo evento "error"; EPERM e UNKNOWN o spawn lanca
        const cases: [string, boolean, string][] = [
            ["EACCES", false, "blocked"], ["ENOENT", false, "missing"], ["EPERM", true, "blocked"], ["UNKNOWN", true, "blocked"], ["E2BIG", true, "failed"]
        ];
        for (const [code, throws, problem] of cases) await t.test(code, async t => {
            const error = Object.assign(new Error("spawn"), { code });
            liveHost(t, p => {
                if (throws) throw error;
                setImmediate(() => p.fail(error));
            });
            const r = await startLiveMain(WINDOW, OPTS);
            assert.equal(problemOf(r), problem);
            if (problem !== "failed") assert.match(reasonOf(r), /o programa da live \(telinha-live\.exe\)/i);
        });
    });

    test("nao fica pronto em 5 s: falha, recebe stop com o stdin fechado, e morre em mais 800 ms", async t => {
        const clock = useFakeClock(t);
        const { spawned } = liveHost(t, p => {
            p.exitOnKill = false;
        });
        const promise = startLiveMain(WINDOW, OPTS);
        await flushPromises();
        const [proc] = spawned;
        clock.tick(4999);
        await flushPromises();
        assert.equal(proc.stdinEnded, false);
        clock.tick(1);
        assert.match(reasonOf(await promise), /não ficou pronto a tempo/);
        await flushPromises();
        assert.equal(stdinOf(proc), '{"cmd":"stop"}\n');
        assert.equal(proc.stdinEnded, true);
        clock.tick(799);
        assert.equal(proc.killed, false);
        clock.tick(1);
        assert.equal(proc.killed, true);
        proc.exit(0);
    });

    test("morre antes do ready: a etapa que ele disse; a fonte que sumiu tem problema proprio", async t => {
        const cases: [string, number | null, string, RegExp][] = [
            [line({ ev: "error", stage: "usage", hr: "0x80070057", text: "argumento invalido: --source" }), 2, "source", /usage 0x80070057/],
            [line({ ev: "error", stage: "capture-item", hr: "0x80070057", text: "Parâmetro incorreto." }), 1, "source", /capture-item/],
            [line({ ev: "error", stage: "usage", hr: "0x80070057", text: "argumento invalido: --fps" }), 2, "failed", /--fps/],
            [line({ ev: "error", stage: "no-hevc", hr: "0xC00D5212", text: "x".repeat(500) }), 1, "failed", /^o programa da live falhou ao abrir \(no-hevc 0xC00D5212: x+$/],
            // so uma linha do stdin recusada: nao e o motivo da morte
            [line({ ev: "error", stage: "command", hr: "0x80070057", text: "comando desconhecido" }), 7, "failed", /\(código 7\)/],
            ["", null, "failed", /fechou antes de ficar pronto \(código \?\)/]
        ];
        for (const [out, code, problem, reason] of cases) await t.test(reason.source, async t => {
            const { spawned } = liveHost(t);
            const promise = startLiveMain(WINDOW, OPTS);
            await flushPromises();
            // o aviso da saida chega antes do resto do stdout
            spawned[0].once("exit", () => spawned[0].writeStdout(out));
            spawned[0].exit(code);
            const r = await promise;
            assert.equal(problemOf(r), problem);
            assert.match(reasonOf(r), reason);
            assert.ok(reasonOf(r).length <= 300);
        });
    });
});

describe("um por vez", () => {
    test("parar no meio da abertura: responde na hora e o programa recebe stop", async t => {
        const { spawned } = liveHost(t);
        const promise = startLiveMain(WINDOW, OPTS);
        await flushPromises();
        stopLiveMain();
        assert.match(reasonOf(await promise), /parada/);
        await flushPromises();
        assert.equal(stdinOf(spawned[0]), '{"cmd":"stop"}\n');
        assert.equal(spawned[0].stdinEnded, true);
        spawned[0].exit(0);
    });

    test("duas aberturas juntas: a primeira desiste e so um processo abre", async t => {
        const { spawned } = liveHost(t);
        const first = startLiveMain(WINDOW, OPTS);
        const second = startLiveMain("window:77", OPTS);
        assert.match(reasonOf(await first), /parada antes de abrir/);
        await flushPromises();
        assert.equal(spawned.length, 1);
        assert.equal(spawned[0].args[1], "window:77");
        await feed(spawned[0], readyLine());
        assert.equal((await second).ok, true);
    });

    test("com um no ar, o novo so abre depois que o antigo saiu; parar nesse meio tempo cancela, mas parar o antigo pelo id nao", async t => {
        const { spawned } = liveHost(t);
        const old = await startReady(spawned);
        const cancelled = startLiveMain(WINDOW, OPTS);
        await flushPromises();
        assert.equal(old.proc.stdinEnded, true);
        assert.equal(spawned.length, 1, "o antigo ainda esta saindo");
        stopLiveMain();
        const next = startLiveMain(WINDOW, OPTS);
        await flushPromises();
        stopLiveMain(old.id);
        assert.equal(spawned.length, 1);
        old.proc.exit(0);
        assert.match(reasonOf(await cancelled), /parada antes de abrir/);
        await flushPromises();
        assert.equal(spawned.length, 2);
        await feed(spawned[1], readyLine());
        const r = await next;
        assert.ok(r.ok);
        assert.notEqual(r.id, old.id);
        assert.deepEqual(await readLiveMain(old.id, 0), { events: [], ended: true });
    });

    test("o antigo nao sai nem com kill: o novo abre em 2 s", async t => {
        const clock = useFakeClock(t);
        const { spawned } = liveHost(t, p => {
            p.exitOnKill = false;
        });
        const old = await startReady(spawned);
        void startLiveMain(WINDOW, OPTS);
        clock.tick(1999);
        await flushPromises();
        assert.equal(old.proc.killed, true);
        assert.equal(spawned.length, 1);
        clock.tick(1);
        await flushPromises();
        assert.equal(spawned.length, 2);
        old.proc.exit(0);
    });

    test("parar cumpre quando o programa saiu: a captura do Chromium so entra com ele fechado", async t => {
        const { spawned } = liveHost(t);
        for (const byId of [true, false]) {
            const { proc, id } = await startReady(spawned);
            let left = false;
            const stopping = stopLiveMain(byId ? id : undefined).then(() => void (left = true));
            await flushPromises();
            assert.equal(left, false, "ele ainda esta saindo");
            proc.exit(0);
            await stopping;
        }
        await stopLiveMain();
    });

    test("parar pelo id so para aquele; parar de novo nao faz nada", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        stopLiveMain(id + 1);
        assert.equal(proc.stdinEnded, false);
        stopLiveMain(id);
        stopLiveMain(id);
        stopLiveMain();
        await flushPromises();
        assert.equal(stdinOf(proc), '{"cmd":"stop"}\n');
        proc.exit(0);
    });

    test("depois de parado, o que ele ainda escreve nao vale: nem um ready atrasado o traz de volta", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        await readLiveMain(id, 0);
        stopLiveMain(id);
        await feed(proc, readyLine() + line({ ev: "bitrate", kbps: 8000 }));
        assert.deepEqual(await readLiveMain(id, 0), { events: [], ended: true });
    });

    test("o Discord fecha: o programa vai junto, e um kill que lanca nao atrapalha", async t => {
        const { spawned } = liveHost(t);
        const { proc } = await startReady(spawned);
        assert.equal(exitHooks.length, 1, "um gancho so, por mais lives que abram");
        exitHooks[0]();
        assert.equal(proc.killed, true);
        proc.kill = () => {
            throw new Error("EPERM");
        };
        exitHooks[0]();
    });
});

describe("ler", () => {
    test("JSON cortado ao meio (ate dentro de uma letra com acento), CRLF, lixo e evento desconhecido", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        await readLiveMain(id, 0);
        const error = { ev: "error", stage: "command", hr: "0x80070057", text: "descrição" };
        const bytes = Buffer.from(line(error).replace("\n", "\r\n") + 'lixo\n\nnull\n[1]\n{"ev":"novo"}\n{"x":1}\n' + line({ ev: "bitrate", kbps: 8000 }));
        const cut = bytes.indexOf("ç") + 1;
        await feed(proc, bytes.subarray(0, cut));
        const waiting = readLiveMain(id, 1000);
        await feed(proc, bytes.subarray(cut));
        assert.deepEqual(await waiting, { events: [error, { ev: "bitrate", kbps: 8000 }], ended: false });
    });

    test("linha gigante: jogada fora inteira, em um pedaco ou em varios; a seguinte vale", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        await readLiveMain(id, 0);
        const giant = line({ ev: "routes", list: "x".repeat(70_000) });
        await feed(proc, giant + line({ ev: "net", state: "connected" }));
        await feed(proc, giant.slice(0, 66_000));
        await feed(proc, "y".repeat(66_000));
        // o resto dela, sozinho, seria um evento valido
        await feed(proc, line({ ev: "net", state: "lost" }) + line({ ev: "net", state: "silent" }));
        assert.deepEqual((await readLiveMain(id, 0)).events, [{ ev: "net", state: "connected" }, { ev: "net", state: "silent" }]);
    });

    test("escreve sem parar e sem quebra de linha: nada se acumula na memoria do Discord", async t => {
        const { spawned } = liveHost(t);
        const { proc } = await startReady(spawned);
        setFlagsFromString("--expose-gc");
        const gc: () => void = runInNewContext("gc");
        const usedMB = () => {
            gc();
            const { heapUsed, external } = process.memoryUsage();
            return (heapUsed + external) / 2 ** 20;
        };
        const chunk = Buffer.alloc(2 ** 20, "x");
        const before = usedMB();
        for (let i = 0; i < 32; i++) await feed(proc, chunk);
        const grown = usedMB() - before;
        assert.ok(grown < 8, `32 MB escritos, ${grown.toFixed(1)} MB guardados`);
    });

    test("espera ate chegar algo, no maximo 5 s; uma leitura nova encerra a anterior, vazia", async t => {
        const clock = useFakeClock(t);
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        await readLiveMain(id, 0);

        const first = readLiveMain(id, 1000);
        const second = readLiveMain(id, 1000);
        assert.deepEqual(await first, { events: [], ended: false });
        await feed(proc, line({ ev: "routes", list: "192.168.0.10:52288" }));
        assert.deepEqual(await second, { events: [{ ev: "routes", list: "192.168.0.10:52288" }], ended: false });

        for (const [wait, real] of [[300, 300], [60_000, 5000], [Number.NaN, 0], [-5, 0]]) {
            let answered = false;
            const read = readLiveMain(id, wait).then(r => (answered = true, r));
            if (real) {
                clock.tick(real - 1);
                await flushPromises();
                assert.equal(answered, false, String(wait));
            }
            clock.tick(1);
            assert.deepEqual(await read, { events: [], ended: false });
        }
        assert.deepEqual(await readLiveMain(id + 1, 1000), { events: [], ended: true }, "id desconhecido");
    });

    test("a espera sem programa aberto tem o prazo pedido, no maximo 5 s", async t => {
        const clock = useFakeClock(t);
        for (const [asked, ms] of [[1000, 1000], [60_000, 5000]]) {
            let done = false;
            void waitLiveMain(asked).then(() => void (done = true));
            clock.tick(ms - 1);
            await flushPromises();
            assert.equal(done, false, `${asked}`);
            clock.tick(1);
            await flushPromises();
            assert.equal(done, true, `${asked}`);
        }
        // o prazo que ja passou, ou torto: volta logo
        for (const bad of [0, -3000, NaN, undefined as never]) {
            const wait = waitLiveMain(bad);
            clock.tick(1);
            await wait;
        }
    });

    test("o programa morre com uma leitura esperando: o ultimo evento chega, e o fim logo depois, sem esperar o prazo", async t => {
        useFakeClock(t); // parado: o prazo da leitura nunca vence
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        await readLiveMain(id, 0);
        const events: LiveEvent[] = [];
        let over = false;
        void (async () => {
            while (!over) {
                const r = await readLiveMain(id, 5000);
                events.push(...r.events);
                over = r.ended;
            }
        })();
        const end = { ev: "end", reason: "source-closed" };
        proc.once("exit", () => proc.writeStdout(line(end)));
        proc.exit(0);
        for (let i = 0; i < 5; i++) await flushPromises();
        assert.equal(over, true);
        assert.deepEqual(events, [end]);
        assert.deepEqual(await readLiveMain(id, 1000), { events: [], ended: true });
        assert.equal(sendLiveMain(id, { cmd: "keyframe" }), false);
    });

    test("ninguem le: guarda os 100 mais novos", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        await feed(proc, Array.from({ length: 150 }, (_, i) => line({ ev: "bitrate", kbps: i })).join(""));
        const { events } = await readLiveMain(id, 0);
        assert.equal(events.length, 100);
        assert.deepEqual(events.at(-1), { ev: "bitrate", kbps: 149 });
    });

    test("Discord recarregado (ninguem le por 15 s): o programa e encerrado; quem le de 10 em 10 s segue", async t => {
        const clock = useFakeClock(t);
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        for (let i = 0; i < 4; i++) {
            clock.tick(10_000);
            void readLiveMain(id, 1000);
        }
        // a janela recarregou com uma leitura aberta
        const orphan = readLiveMain(id, 5000);
        clock.tick(15_000);
        await flushPromises();
        assert.equal(proc.stdinEnded, false);
        clock.tick(1000);
        await flushPromises();
        assert.equal(stdinOf(proc), '{"cmd":"stop"}\n');
        assert.equal(proc.stdinEnded, true);
        assert.equal((await orphan).ended, false);
        assert.deepEqual(await readLiveMain(id, 1000), { events: [], ended: true });
        proc.exit(0);
    });
});

describe("as imagens (core/server/imagesMain.ts)", () => {
    const TEXTURES = { ev: "textures", set: 1, handles: "1", w: 1920, h: 1080, vendor: 1, device: 2, twins: 0 };
    const IMAGE = { ev: "image", set: 1, i: 0, n: 0, at: 5 };

    test("vao na hora para quem as recebe, e nunca para a fila do plugin, com ou sem quem receba", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned, { ...OPTS, images: true });
        await readLiveMain(id, 0);
        await feed(proc, line(TEXTURES) + line(IMAGE));
        const seen: object[] = [];
        const send = tapImagesMain(id, { onEvent: e => seen.push(e), onClosing: () => seen.push({ closing: true }) })!;
        const refused = { ev: "error", stage: "command", hr: "0x80070057", text: "images: sem memória" };
        await feed(proc, line(TEXTURES) + line(IMAGE) + line({ ev: "bitrate", kbps: 8000 }) + line(refused));
        assert.deepEqual(seen, [TEXTURES, IMAGE, refused]);
        assert.deepEqual(await readLiveMain(id, 0), { events: [{ ev: "bitrate", kbps: 8000 }, refused], ended: false });

        // o plugin nao manda por elas: so quem conta as texturas
        for (const cmd of [{ cmd: "images", on: 1 }, { cmd: "free", set: 1, i: 0 }]) assert.equal(sendLiveMain(id, cmd as never), false);
        send({ cmd: "free", set: 1, i: 0 });
        stopLiveMain(id);
        send({ cmd: "images", on: 1 });
        await flushPromises();
        assert.equal(stdinOf(proc), '{"cmd":"free","set":1,"i":0}\n{"cmd":"stop"}\n');
        proc.exit(0);
        await flushPromises();
        assert.deepEqual(seen.slice(3), [{ closing: true }], "uma vez so, antes do stop");
        assert.equal(tapImagesMain(id, {} as never), null);
    });

    test("sem o servidor, so o stop vale", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned, { maxHeight: 1080, fps: 60, server: false });
        for (const cmd of [CONNECT, { cmd: "bitrate", kbps: 8000 }, { cmd: "keyframe" }] as LiveCommand[]) assert.equal(sendLiveMain(id, cmd), false, cmd.cmd);
        assert.equal(sendLiveMain(id, { cmd: "stop" }), true);
        await flushPromises();
        assert.equal(stdinOf(proc), '{"cmd":"stop"}\n');
    });
});

describe("mandar", () => {
    test("so os comandos do contrato, montados aqui: campo a mais nao passa", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        for (const cmd of [{ ...CONNECT, extra: 1 }, { cmd: "keyframe", x: "\n" }, { cmd: "bitrate", kbps: 8000, y: 2 }, { cmd: "stop" }] as LiveCommand[])
            assert.equal(sendLiveMain(id, cmd), true);
        await flushPromises();
        assert.deepEqual(stdinOf(proc).trimEnd().split("\n").map(l => JSON.parse(l)), [CONNECT, { cmd: "keyframe" }, { cmd: "bitrate", kbps: 8000 }, { cmd: "stop" }]);
    });

    test("comando torto: false, e nada vai para o programa", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        const bad: unknown[] = [
            null, undefined, "stop", {}, { cmd: "exit" }, { cmd: "bitrate" }, { cmd: "bitrate", kbps: 100 },
            ...Object.entries({
                sid: [-1, 1.5, 0x1000000, "7"], up: ["", KEY + "0", KEY.replace("0", "g"), [KEY]], down: [undefined, [KEY]],
                upsalt: ["00ff00f", ["00ff00ff"]], downsalt: [KEY, ["a1b2c3d4"]],
                routes: ["", "a:1", "1.2.3.4", "1.2.3.4:5,", Array(7).fill("1.2.3.4:5").join(), '1.2.3.4:5","cmd":"stop', ["1.2.3.4:5"]]
            }).flatMap(([key, values]) => (values as unknown[]).map(v => ({ ...CONNECT, [key]: v })))
        ];
        for (const cmd of bad) assert.equal(sendLiveMain(id, cmd as LiveCommand), false, JSON.stringify(cmd));
        assert.equal(sendLiveMain(id + 1, { cmd: "stop" }), false, "outro id");
        await flushPromises();
        assert.equal(stdinOf(proc), "");
    });

    test("erro nos tres canos (EPIPE) nao derruba o Discord, e o comando seguinte diz que nao foi", async t => {
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        proc.stdout.emit("error", new Error("EIO"));
        proc.stderr.emit("error", new Error("EIO"));
        // o programa morreu e o main ainda nao sabe: a escrita falha
        proc.stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        await flushPromises();
        assert.equal(sendLiveMain(id, CONNECT), false);
        stopLiveMain(id);
        proc.exit(1);
        assert.equal((await readLiveMain(id, 1000)).ended, true);
    });

    test("as chaves nunca vao nos argumentos, no log nem no motivo de uma falha", async t => {
        const printed: unknown[][] = [];
        for (const level of ["log", "info", "warn", "error", "debug"] as const) t.mock.method(console, level, (...args: unknown[]) => void printed.push(args));
        const { spawned } = liveHost(t);
        const { proc, id } = await startReady(spawned);
        assert.equal(sendLiveMain(id, CONNECT), true);
        await feedErr(proc, "algo no stderr\n");
        await feed(proc, line({ ev: "error", stage: "command", hr: "0x80070057", text: "connect repetido" }));
        proc.exit(1);
        await flushPromises();
        assert.equal(JSON.stringify(proc.args).includes(KEY), false);
        assert.deepEqual(printed, []);
    });
});

describe("liveServerCall", () => {
    const TOKEN = "tok.EN-123_456";

    async function serve(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
        const server = createServer(handler);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => {
            server.closeAllConnections();
            server.close();
        });
        return { server, port: (server.address() as AddressInfo).port };
    }

    test("build normal: recusa sem abrir conexao", async t => {
        let hits = 0;
        const { port } = await serve(t, (_, res) => (hits++, res.end()));
        await assert.rejects(liveServerCallMain(port, TOKEN, "{}"), /só existe no build de teste/);
        assert.equal(hits, 0);
    });

    test("build de teste: POST /mensagem com o token; devolve status e corpo, ate de um 401 ou de um desvio (que nao segue)", async t => {
        const seen: unknown[] = [];
        let status = 200;
        const { port } = await serve(t, async (req, res) => {
            let body = "";
            for await (const chunk of req) body += chunk;
            seen.push([req.method, req.url, req.headers.authorization, req.headers["content-type"], body]);
            res.writeHead(status, { Location: "http://example.invalid/" });
            res.end('{"v":1,"op":"olá"}');
        });
        for (status of [200, 401, 302]) assert.deepEqual(await liveServerCallMain(port, TOKEN, '{"n":"ç"}', true), { status, body: '{"v":1,"op":"olá"}' });
        assert.deepEqual(seen, Array(3).fill(["POST", "/mensagem", `Bearer ${TOKEN}`, "application/json", '{"n":"ç"}']));
    });

    test("porta, token ou corpo torto: recusa sem conectar e sem repetir o token", async () => {
        for (const [port, token, body] of [[0, TOKEN, ""], [65_536, TOKEN, ""], [1.5, TOKEN, ""], ["80@example.com", TOKEN, ""], [8787, "", ""], [8787, `${TOKEN}\r\nX: 1`, ""], [8787, [TOKEN], ""], [8787, TOKEN, 5], [8787, TOKEN, "x".repeat(65_537)]])
            await assert.rejects(liveServerCallMain(port as number, token as string, body as string, true), { message: "pedido inválido ao servidor da live" });
    });

    /** O pedido falha com um texto curto, sem token nem endereco. */
    async function rejects(call: Promise<unknown>, reason: RegExp) {
        const error = await call.then(() => assert.fail("deveria falhar"), (e: Error) => e);
        assert.match(error.message, /^o servidor da live não respondeu \(/);
        assert.match(error.message, reason);
        assert.doesNotMatch(error.message, /127\.0\.0\.1|tok\.EN/);
    }

    test("servidor fechado", async t => {
        const { server, port } = await serve(t, () => { });
        server.close();
        await once(server, "close");
        await rejects(liveServerCallMain(port, TOKEN, "{}", true), /ECONNREFUSED/);
    });

    test("prazo de 8 s no total: sem resposta, ou com a resposta parada no meio", async t => {
        for (const partial of [false, true]) await t.test(partial ? "no meio" : "sem resposta", async t => {
            const clock = useFakeClock(t);
            let got = false;
            const { port } = await serve(t, (_, res) => {
                if (partial) res.write("{");
                got = true;
            });
            let settled = false;
            const call = liveServerCallMain(port, TOKEN, "{}", true);
            call.catch(() => { }).finally(() => (settled = true));
            await eventually(() => got);
            for (let i = 0; i < 20; i++) await flushPromises();
            clock.tick(7999);
            await flushPromises();
            assert.equal(settled, false);
            clock.tick(1);
            await rejects(call, partial ? /ECONNRESET/ : /prazo/);
        });
    });

    test("resposta grande demais, ou o servidor cai no meio dela: falha, nunca um pedaco", async t => {
        let mode = "";
        const { port } = await serve(t, (_, res) => {
            if (mode === "big") return void res.end("x".repeat(70_000));
            res.writeHead(200, { "Content-Length": "100" });
            res.write("{", () => res.destroy());
        });
        mode = "big";
        await rejects(liveServerCallMain(port, TOKEN, "{}", true), /grande demais/);
        mode = "cut";
        await rejects(liveServerCallMain(port, TOKEN, "{}", true), /ECONNRESET/);
    });
});

test("o nome do exe do contrato", () => assert.equal(LIVE_HELPER, "telinha-live.exe"));
