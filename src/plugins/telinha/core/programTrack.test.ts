/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes da faixa com as imagens do telinha-live.exe (core/programTrack.ts), com o preload (window.TelinhaImages), as funcoes do
// processo principal e o gerador de mentira: liga (ou null, com o motivo e nada aberto), um quadro escrevendo e um esperando, todo
// quadro fechado, o tamanho e o multiplo, cada motivo do onFail, a saida parada e o diagnostico. Que o VideoFrame da textura serve
// no gerador so se ve no Electron de verdade (a prova de 02/01/2027).
// Rodar:  pnpm test:file src/plugins/telinha/core/programTrack.test.ts

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { getEventLog } from "@plugins/telinha/store";
import type { QualityLevel } from "@plugins/telinha/types";
import { flushPromises, useFakeClock } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { FakeMediaStreamTrack } from "@test/fakes/webrtc";

import { captureBoostDiagnostics } from "./captureBoost";
import { type CaptureCopyEnv, COPY_LOG_MS, resetCaptureCopyForTests, setCaptureCopyEnvForTests } from "./captureCopy";
import type { EvenTrack } from "./evenTrack";
import { programTrackDiagnostics, resetProgramTrackForTests, startProgramTrack } from "./programTrack";
import { encodingFor, frameMultiple, LEVELS, scaleFamily } from "./quality/levels";
import type { ImagesReport, ImagesStart, PageImages } from "./server/types";

class Frame {
    closed = false;
    constructor(readonly codedWidth = 1920, readonly codedHeight = 1080) { }
    close() {
        this.closed = true;
    }
}

/** O gerador: `writes` na ordem; com `auto`, aceita na hora. */
class Generator extends FakeMediaStreamTrack {
    readonly writes: { frame: Frame; open: boolean; accept(): void; refuse(): void; }[] = [];
    auto = true;
    writerClosed = false;
    readonly writable = {
        getWriter: () => ({
            write: (frame: Frame) => new Promise<void>((accept, reject) => {
                this.writes.push({ frame, open: !frame.closed, accept, refuse: () => reject(new Error("recusado")) });
                if (this.auto) accept();
            }),
            close: async () => {
                this.writerClosed = true;
                throw new Error("já fechado");
            }
        })
    };
    constructor() {
        super("video");
    }
}

const REPORT: ImagesReport = { on: true, reason: null, received: 10, delivered: 9, late: 1, discarded: 0, worstMs: 12, stalls: 0 };
const page = globalThis as { TelinhaImages?: PageImages; };
let native: NativeEnv | null = null;

/** O preload, o processo principal e o navegador de mentira. */
function setup({ w = 1920, h = 1080, problem = null as string | null } = {}) {
    const generators: Generator[] = [];
    const env = {
        MediaStreamTrackGenerator: class extends Generator {
            constructor() {
                super();
                generators.push(this);
            }
        }
    } as unknown as CaptureCopyEnv;
    const s = {
        env, generators,
        /** quem recebe na pagina agora; null = ninguem */
        take: null as ((frame: Frame) => void) | null,
        report: { ...REPORT } as ImagesReport,
        answer: async (): Promise<ImagesStart> => ({ ok: true, w, h }),
        calls: () => native!.calls.filter(c => c.name !== "imagesReport").map(c => [c.name, ...c.args]),
        /** um quadro do programa chega a pagina */
        push(frame = new Frame(w, h)) {
            s.take!(frame);
            return frame;
        }
    };
    page.TelinhaImages = { problem, receive: take => void (s.take = take as typeof s.take) };
    native = installNative({ startImages: () => s.answer(), stopImages: async () => undefined, imagesReport: async () => s.report });
    return s;
}

/** Ligada, com os motivos do onFail em `reasons`. */
async function live(opts?: Parameters<typeof setup>[0]) {
    const s = setup(opts);
    const even = await startProgramTrack(7, s.env) as EvenTrack;
    const reasons: string[] = [];
    even.onFail(r => reasons.push(r));
    return { ...s, s, even, reasons, generator: s.generators[0] };
}

function logMark() {
    const seen = new Set(getEventLog());
    return () => getEventLog().filter(e => !seen.has(e)).map(e => `${e.level}: ${e.msg}`);
}

afterEach(() => {
    resetProgramTrackForTests();
    resetCaptureCopyForTests();
    delete page.TelinhaImages;
    native?.restore();
    native = null;
});

describe("imagens do programa: ligar", () => {
    for (const [w, h, multiple] of [[1280, 720, 8], [1920, 1080, 12], [2560, 1440, 8]]) {
        test(`${w}x${h}: a regra das telas dá o múltiplo de ${multiple}, e toda escala da qualidade sai inteira e par`, async () => {
            const { even, generator, push, calls } = await live({ w, h });
            assert.deepEqual(calls(), [["startImages", 7, null]]);
            assert.ok(even.track === generator as unknown as MediaStreamTrack);
            assert.equal(even.multiple, multiple);
            const broken = (n: number) => {
                const scales = [...scaleFamily(n), ...(Object.keys(LEVELS) as QualityLevel[]).map(level => encodingFor(level, w, h, n).scaleResolutionDownBy)];
                // a divisao de ponto flutuante erra na ultima casa (1280 ÷ 4/3)
                return scales.filter(s => [w / s, h / s].some(side => Math.abs(side / 2 - Math.round(side / 2)) > 1e-9));
            };
            assert.deepEqual(broken(even.multiple), []);
            if (h === 720) assert.ok(broken(frameMultiple(h)).includes(1.5), "com a regra geral, 1280 ÷ 1,5 = 853,3");

            assert.equal(even.outputSize(), null, "nenhum saiu ainda");
            const sizes: unknown[] = [];
            even.onSize(s => sizes.push(s));
            push();
            await flushPromises();
            push();
            assert.deepEqual(even.outputSize(), { width: w, height: h });
            assert.deepEqual(sizes, [{ source: { width: w, height: h }, out: { width: w, height: h } }], "uma vez: o tamanho não muda");
        });
    }

    test("o que os envios leem da faixa: a dica de movimento, o tamanho e quantas imagens vieram", async () => {
        const { even: { track }, push } = await live({ w: 1280, h: 720 });
        assert.equal(track.contentHint, "motion");
        const { width, height } = track.getSettings();
        assert.deepEqual([width, height], [1280, 720]);
        const total = () => (track as unknown as { stats: { totalFrames: number; }; }).stats.totalFrames;
        assert.equal(total(), 0);
        push();
        push();
        assert.equal(total(), 2);
    });

    test("recebe antes de pedir: a imagem que chega antes da resposta espera, só a mais nova, e sai quando liga", async () => {
        const s = setup();
        let early: Frame[] = [];
        s.answer = async () => {
            early = [s.push(), s.push()];
            return { ok: true, w: 1920, h: 1080 };
        };
        const even = await startProgramTrack(7, s.env) as EvenTrack;
        assert.deepEqual(early.map(f => f.closed), [true, false]);
        assert.ok(s.generators[0].writes.length === 1 && s.generators[0].writes[0].frame === early[1]);
        await flushPromises();
        assert.equal(early[1].closed, true);
        assert.equal((await even.stats())!.dropped, 1);
    });

    for (const [name, arrange, why] of [
        ["sem o preload", () => void delete page.TelinhaImages, "não carregou"],
        ["o processo principal diz que não serve", s => void (s.answer = async () => ({ ok: false, reason: "outra placa" })), "outra placa"],
        ["sem o gerador", s => void delete s.env.MediaStreamTrackGenerator, "sem MediaStreamTrackGenerator"],
        ["o gerador falha", s => void (s.env.MediaStreamTrackGenerator = class { constructor() { throw new Error("sem memória"); } } as never), "sem memória"],
        ["um tamanho fora da regra", s => void (s.answer = async () => (s.push(), { ok: true, w: 1366, h: 768 })), "tamanho inesperado: 1366x768"],
        ["sem a parte nativa", () => native!.restore(), "A parte nativa do Telinha não está carregada. Use o Discord desktop e feche o Discord por completo (inclusive da bandeja) antes de abrir de novo."]
    ] as [string, (s: ReturnType<typeof setup>) => void, string][]) {
        test(`null, com o motivo e nada aberto: ${name}`, async () => {
            const s = setup();
            const frames: Frame[] = [];
            const { push } = s;
            s.push = frame => (frames.push(push(frame)), frames.at(-1)!);
            // o de verdade recusa quando a pagina nao diz como esta (core/server/imagesMain.ts)
            s.answer = async () => (native!.calls.at(-1)!.args[1] === null ? { ok: true, w: 1920, h: 1080 } : { ok: false, reason: "não carregou" });
            arrange(s);
            const since = logMark();
            assert.ok(await startProgramTrack(7, s.env) === null);
            assert.deepEqual(since(), [`warn: Imagens do programa da live: não deu para ligar (${why})`]);
            assert.equal(s.take, null);
            assert.ok(frames.every(f => f.closed));
            assert.equal(programTrackDiagnostics(), `imagens do programa da live: não ligaram (${why})`);
        });
    }

    test("o programa fechou antes de elas ligarem: diz que foi isso, e não que este PC não serve", async () => {
        const s = setup();
        s.answer = async () => ({ ok: false, reason: "o programa da live fechou", closed: true });
        assert.ok(await startProgramTrack(7, s.env) === "closed");
        assert.equal(s.take, null);
        assert.equal(programTrackDiagnostics(), "imagens do programa da live: não ligaram (o programa da live fechou)");
    });

    test("o problema do preload vai no pedido, e sem env vale o navegador de verdade", async () => {
        const s = setup({ problem: "sem sharedTexture" });
        setCaptureCopyEnvForTests(s.env);
        assert.ok(await startProgramTrack(7));
        assert.deepEqual(s.calls(), [["startImages", 7, "sem sharedTexture"]]);
    });
});

describe("imagens do programa: no ar", () => {
    test("no máximo uma escrita em andamento e um quadro esperando, o mais novo; todos fecham, só depois de usados", async () => {
        const { even, generator, push } = await live();
        generator.auto = false;
        const [a, b, c] = [push(), push(), push()];
        assert.equal(generator.writes.length, 1);
        assert.deepEqual([a, b, c].map(f => f.closed), [false, true, false]);
        generator.writes[0].accept();
        await flushPromises();
        assert.deepEqual(generator.writes.map(w => w.open), [true, true]);
        assert.ok(generator.writes[1].frame === c);
        assert.equal(a.closed, true);
        generator.writes[1].refuse();
        await flushPromises();
        assert.equal(c.closed, true, "recusado pelo gerador também");
        generator.auto = true;
        push();
        await flushPromises();
        const size = { width: 1920, height: 1080 };
        assert.deepEqual(await even.stats(), { frames: 4, intact: 3, painted: 0, written: 2, dropped: 1, failed: 0, rejected: 1, paintMs: 0, paintMax: 0, source: size, out: size });
    });

    test("o quadro que esperou mais de 500 ms fecha sem ser usado", async t => {
        const clock = useFakeClock(t);
        const { even, generator, push } = await live();
        generator.auto = false;
        for (const [waited, used] of [[500, true], [501, false]] as const) {
            push();
            const late = push();
            const before = generator.writes.length;
            clock.tick(waited);
            generator.writes.at(-1)!.accept();
            await flushPromises();
            assert.equal(generator.writes.length - before, used ? 1 : 0, `${waited} ms`);
            assert.equal(late.closed, !used);
            if (used) generator.writes.at(-1)!.accept();
            await flushPromises();
        }
        assert.equal((await even.stats())!.dropped, 1);
    });

    test("um quadro de outro tamanho nunca vai para os envios (o de uma live de antes, ainda na fila da página)", async () => {
        const { even, generator, push } = await live();
        for (const frame of [new Frame(1280, 720), new Frame(1920, 720), new Frame(0, 0)]) assert.equal(push(frame).closed, true);
        assert.equal(generator.writes.length, 0);
        assert.equal(even.outputSize(), null);
        assert.equal((await even.stats())!.failed, 3);
    });

    test("parar fecha tudo, até o quadro preso no gerador, e desliga as imagens uma vez; não é falha", async () => {
        const { s, even, generator, reasons, push, calls } = await live();
        generator.auto = false;
        const { take } = s;
        const held = [push(), push()];
        even.stop();
        even.stop();
        assert.deepEqual(held.map(f => f.closed), [true, true]);
        assert.equal(s.take, null);
        assert.equal(generator.writerClosed, true);
        assert.equal(even.track.readyState, "ended");
        const late = new Frame();
        take!(late);
        assert.equal(late.closed, true);
        generator.writes[0].accept();
        await flushPromises();
        assert.equal(generator.writes.length, 1);
        assert.deepEqual(calls(), [["startImages", 7, null], ["stopImages"]]);
        assert.deepEqual(reasons, []);
        assert.equal((await even.stats())!.frames, 2);
    });

    test("3 s sem imagem: antes disso os vigias já não culpam o codificador, e o motivo também não; uma por segundo é tela parada", async t => {
        const clock = useFakeClock(t);
        const { s, even, reasons, push, calls } = await live();
        for (let i = 0; i < 10; i++) {
            push();
            await clock.tickAsync(1000);
            assert.equal(even.outputFlat(), false);
        }
        await clock.tickAsync(1000);
        assert.equal(even.outputFlat(), false, "pode ser só o intervalo da tela parada");
        await clock.tickAsync(1000);
        assert.equal(even.outputFlat(), true);
        assert.deepEqual(reasons, []);
        const since = logMark();
        await clock.tickAsync(1000);
        const why = "3 s sem imagem nova para os envios, e 0 chegaram à página nesse tempo; a culpa não é do codificador";
        assert.deepEqual(reasons, [why]);
        assert.equal(since()[0], `warn: Imagens do programa da live: pararam (${why})`);
        assert.equal(even.outputFlat(), false, "parada: quem decide agora é o onFail");
        assert.equal(s.take, null);
        assert.deepEqual(calls().at(-1), ["stopImages"]);
        const late: string[] = [];
        even.onFail(r => late.push(r));
        assert.deepEqual(late, [why], "quem se inscreve depois fica sabendo na hora");
        await clock.tickAsync(10_000);
        assert.equal(reasons.length, 1);
    });

    test("as imagens chegam e o gerador não aceita nenhuma: também é falha, e diz quantas chegaram", async t => {
        const clock = useFakeClock(t);
        const { generator, reasons, push } = await live();
        generator.auto = false;
        for (let i = 0; i < 3; i++) {
            push();
            push();
            await clock.tickAsync(1000);
        }
        assert.match(reasons[0], /^3 s sem imagem nova para os envios, e 6 chegaram à página/);
    });

    test("a página travada por 10 s: o relógio roda antes das imagens que ficaram na fila, e isso não é falha", async t => {
        const clock = useFakeClock(t);
        const { even, reasons, push } = await live();
        push();
        await clock.tickAsync(1000);
        const { now } = performance;
        performance.now = () => now() + 10_000;
        t.after(() => void (performance.now = now));
        await clock.tickAsync(1000); // o setInterval atrasado roda uma vez so
        assert.equal(even.outputFlat(), false);
        push();
        await clock.tickAsync(1000);
        assert.deepEqual(reasons, []);
    });

    for (const [reason, text] of [["o programa da live fechou", "o programa da live fechou"], [null, "as imagens foram desligadas"]]) {
        test(`o processo principal diz que acabou (${reason ?? "sem motivo"}): falha na hora, com as imagens ainda chegando`, async t => {
            const clock = useFakeClock(t);
            const { s, reasons, push } = await live();
            push();
            s.report = { ...REPORT, on: false, reason };
            await clock.tickAsync(1000);
            assert.deepEqual(reasons, [text]);
        });
    }

    test("a leitura da ponte que falha, ou que chega depois de parar, não é falha", async t => {
        const clock = useFakeClock(t);
        const { s, even, reasons, push } = await live();
        native!.telinha.imagesReport = async () => {
            throw new Error("IPC");
        };
        push();
        await clock.tickAsync(1000);
        let answer!: (r: ImagesReport) => void;
        native!.telinha.imagesReport = () => new Promise(resolve => answer = resolve);
        push();
        await clock.tickAsync(1000);
        even.stop();
        answer({ ...s.report, on: false, reason: "as imagens foram desligadas" });
        await flushPromises();
        assert.deepEqual(reasons, []);
    });
});

describe("imagens do programa: a ponte é uma só", () => {
    test("outra faixa liga: a anterior para de receber, sem falha, e pará-la depois não desliga a nova", async t => {
        const clock = useFakeClock(t);
        const first = await live();
        const next = await startProgramTrack(8, first.env) as EvenTrack;
        assert.deepEqual(first.calls(), [["startImages", 7, null], ["stopImages"], ["startImages", 8, null]]);
        first.push();
        await clock.tickAsync(1000);
        assert.equal(first.generators[1].writes.length, 1);
        assert.equal(first.generator.writes.length, 0);
        first.even.stop();
        assert.ok(first.s.take, "a nova segue recebendo");
        assert.equal(first.calls().length, 3);
        first.push();
        await clock.tickAsync(3000);
        assert.deepEqual(first.reasons, []);
        next.stop();
    });

    test("outra liga enquanto a primeira ainda espera: a primeira dá null e a segunda fica", async t => {
        useFakeClock(t); // se a primeira ficasse ligada, o relogio dela seguraria o processo do teste
        const s = setup();
        const answers: ((r: ImagesStart) => void)[] = [];
        s.answer = () => new Promise(resolve => answers.push(resolve));
        const starts = [startProgramTrack(7, s.env), startProgramTrack(8, s.env)];
        assert.match(captureBoostDiagnostics(), /\nimagens do programa da live: ligando\n/);
        for (const answer of answers) answer({ ok: true, w: 1920, h: 1080 });
        const [first, second] = await Promise.all(starts) as [EvenTrack | null, EvenTrack | null];
        assert.ok(first === null && second);
        assert.ok(s.take);
        assert.match(programTrackDiagnostics()!, /^imagens do programa da live: ligaram/, "o diagnóstico é o da segunda");
    });
});

describe("imagens do programa: diagnóstico", () => {
    /** a linha no "Copiar diagnóstico", ou nada */
    const line = () => captureBoostDiagnostics().split("\n").filter(l => l.startsWith("imagens do programa"));

    test(`uma linha com os contadores da ponte e as paradas acima de 100 ms; no log a cada ${COPY_LOG_MS / 1000} s e no fim`, async t => {
        const clock = useFakeClock(t);
        assert.deepEqual(line(), [], "não usou nesta partida: nada muda");
        const lines = captureBoostDiagnostics().split("\n").length;
        const { s, even, push } = await live();
        assert.deepEqual(line(), ["imagens do programa da live: ligaram, 1920x1080 · envios: 0 aceitas, 0 descartadas"], "a ponte ainda não foi lida");
        assert.equal(captureBoostDiagnostics().split("\n").length, lines + 1);

        const since = logMark();
        s.report = { ...REPORT, received: 1800, delivered: 1790, late: 6, discarded: 4, stalls: 2, worstMs: 640 };
        push(new Frame(1280, 720));
        for (let i = 0; i < COPY_LOG_MS / 1000; i++) {
            push();
            await clock.tickAsync(1000);
        }
        const text = (sent: number) => "1920x1080 · ponte: 1800 recebidas, 1790 entregues, 6 atrasadas, 4 descartadas · paradas acima de 100 ms: 2 (pior atraso: 640 ms)"
            + ` · envios: ${sent} aceitas, 1 descartadas`;
        assert.deepEqual(since(), [`info: Imagens do programa da live: ligaram, ${text(30)}`]);
        const hidden = " · nome do codificador escondido pelo Chromium (captura pelo programa)";
        assert.deepEqual(line(), [`imagens do programa da live: ligaram, ${text(30)}${hidden}`]);
        s.report = { ...s.report, on: false, reason: "a placa caiu" };
        push();
        await clock.tickAsync(1000);
        assert.deepEqual(line(), [`imagens do programa da live: pararam (a placa caiu), ${text(31)}${hidden}`]);
        assert.equal(since().at(-1), `info: Imagens do programa da live: pararam (a placa caiu), ${text(31)}`);
        even.stop();
    });
});
