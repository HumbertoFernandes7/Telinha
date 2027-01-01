/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do lado do main do acerto do tamanho dos quadros (core/evenTrack.ts), com o Worker, o processador e o gerador
// falsos (test/fakes/captureCopy.ts): liga (hello → run com os streams transferidos), cada caminho do null (nada fica
// aberto), o tamanho de saida, contadores (log e diagnostico), cada motivo do onFail (uma vez), a saida parada
// (outputFlat) e o stop.
// Rodar:  pnpm test:file src/plugins/telinha/core/evenTrack.test.ts

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { getEventLog } from "@plugins/telinha/store";
import { fakeCopyEnv } from "@test/fakes/captureCopy";
import { useFakeClock } from "@test/fakes/clock";
import { videoTrack } from "@test/fakes/webrtc";

import { type CaptureCopyEnv, COPY_FLOW_MIN_FRAMES, COPY_LOG_MS, COPY_START_TIMEOUT_MS, COPY_UNANSWERED_POLLS, POLL_MS, resetCaptureCopyForTests, setCaptureCopyEnvForTests } from "./captureCopy";
import { evenStatsText, type EvenTrack, evenTrackDiagnostics, type EvenTrackStats, resetEvenTrackForTests, startEvenTrack } from "./evenTrack";

function logMark() {
    const seen = new Set(getEventLog());
    return () => getEventLog().filter(e => !seen.has(e)).map(e => `${e.level}: ${e.msg}`);
}

const start = (env: CaptureCopyEnv, source = videoTrack()) => startEvenTrack(source as unknown as MediaStreamTrack, env);

// faixas, Workers e a peca inteira sao objetos grandes: sempre por identidade (assert.ok(a === b)), nunca assert.equal/deepEqual,
// que na falha escreve os dois por extenso e compara linha a linha
const OFF = "warn: Captura pela placa: não deu para ligar o acerto do tamanho dos quadros";

afterEach(() => {
    resetCaptureCopyForTests();
    resetEvenTrackForTests();
});

describe("tamanho dos quadros: ligar", () => {
    test("hello → run: a faixa do gerador, os streams transferidos, maxBufferSize 1, a faixa original no refreshHolder e uma linha", async () => {
        const fake = fakeCopyEnv();
        const source = videoTrack();
        const since = logMark();
        const even = (await start(fake.env, source))!;
        assert.ok(even.track === fake.generators[0] as unknown as MediaStreamTrack);
        assert.ok(fake.processors[0].track === source as unknown as MediaStreamTrack);
        assert.equal(fake.processors[0].maxBufferSize, 1);
        assert.deepEqual(fake.worker.ops(), ["run"]);
        const [transfer] = fake.worker.transfers;
        assert.equal(transfer.length, 2);
        assert.ok(transfer[0] === fake.processors[0].readable && transfer[1] === fake.generators[0].writable);
        const [holder] = fake.holders;
        assert.ok(holder.tracks.length === 1 && holder.tracks[0] === source && !holder.closed);
        assert.deepEqual(since(), ["info: Captura pela placa: acerto do tamanho dos quadros ligado (completa com preto até múltiplo de 12)"]);
        even.stop();
    });

    // o que cada multiplo garante: quality/quality.test.ts → familia de escalas
    for (const [height, multiple] of [[800, 12], [1080, 12], [1200, 12], [1201, 8], [1440, 8], [2160, 12], [undefined, 12]]) {
        test(`captura com ${height ?? "altura desconhecida"} ao ligar: múltiplo de ${multiple}, no Worker, no log e para quem usa; não muda com a janela`, async () => {
            const fake = fakeCopyEnv();
            const source = videoTrack({ width: 1920, height });
            const since = logMark();
            const even = (await start(fake.env, source))!;
            assert.equal(even.multiple, multiple);
            assert.equal(fake.worker.posted[0].multiple, multiple);
            assert.equal(fake.worker.posted[0].min, multiple === 12 ? 432 : 288);
            assert.match(since()[0], new RegExp(`até múltiplo de ${multiple}\\)$`));
            source.setSettings({ width: 2560, height: height === 1440 ? 700 : 1440 });
            fake.worker.emit({ type: "size", source: { width: 2560, height: 1440 }, out: { width: 2568, height: 1440 } });
            assert.equal(even.multiple, multiple);
            assert.deepEqual(fake.worker.ops(), ["run"]);
            even.stop();
        });
    }

    test("blob: recusado: tenta data:, com o código deste Worker", async () => {
        const fake = fakeCopyEnv();
        fake.refuse = url => url.startsWith("blob:");
        const even = (await start(fake.env))!;
        const code = new TextDecoder().decode(Uint8Array.from(atob(fake.worker.url.split(",")[1]), c => c.charCodeAt(0)));
        assert.match(code, /function fits\(f\)[^]*perdeu a placa de vídeo/);
        even.stop();
    });

    for (const [name, over, why] of [
        ["sem Worker", { Worker: undefined }, "sem Worker"],
        ["sem MediaStreamTrackProcessor", { MediaStreamTrackProcessor: undefined }, "sem MediaStreamTrackProcessor/Generator"],
        ["sem MediaStreamTrackGenerator", { MediaStreamTrackGenerator: undefined }, "sem MediaStreamTrackProcessor/Generator"]
    ] as const) {
        test(`null: ${name}`, async () => {
            const since = logMark();
            assert.ok(await start({ ...fakeCopyEnv().env, ...over }) === null);
            assert.deepEqual(since(), [`${OFF} (${why})`]);
        });
    }

    test("null: o navegador sem nada (sem env, usa o de verdade)", async () => {
        assert.ok(await startEvenTrack(videoTrack() as unknown as MediaStreamTrack) === null);
        const fake = fakeCopyEnv();
        setCaptureCopyEnvForTests(fake.env);
        const even = await startEvenTrack(videoTrack() as unknown as MediaStreamTrack);
        assert.ok(even);
        even.stop();
    });

    test("null: blob: e data: recusados", async () => {
        const fake = fakeCopyEnv();
        fake.refuse = () => true;
        const since = logMark();
        assert.ok(await start(fake.env) === null);
        assert.match(since()[0], /^warn: .*\(o Discord recusou o Worker: Error: fake Worker: refused data:\)$/);
    });

    test("null: o Worker mudo até o prazo, com erro ao carregar ou sem canvas 2D; ele é terminado e nada mais é criado", async t => {
        const clock = useFakeClock(t);
        const cases: [string, (fake: ReturnType<typeof fakeCopyEnv>) => unknown][] = [
            [`o Worker não respondeu em ${COPY_START_TIMEOUT_MS / 1000} s`, () => clock.tickAsync(COPY_START_TIMEOUT_MS)],
            ["Refused to create a worker", fake => fake.worker.fail("Refused to create a worker")],
            ["canvas 2D: Error: sem contexto 2d", fake => fake.worker.emit({ type: "failed", error: "canvas 2D: Error: sem contexto 2d" })]
        ];
        for (const [why, act] of cases) {
            const fake = fakeCopyEnv({ hello: false });
            const since = logMark();
            const pending = start(fake.env);
            await act(fake);
            assert.ok(await pending === null);
            assert.deepEqual(since(), [`${OFF} (${why})`]);
            assert.equal(fake.worker.terminated, true);
            assert.deepEqual([fake.processors.length, fake.generators.length, fake.holders.length], [0, 0, 0]);
        }
    });

    test("só segue depois de o Worker assumir a leitura: nada ocupa a janela antes, e o que ele manda em seguida não se perde", async () => {
        const fake = fakeCopyEnv({ running: false });
        const since = logMark();
        let even: EvenTrack | null | undefined;
        const pending = start(fake.env).then(e => even = e);
        await new Promise(setImmediate);
        assert.deepEqual(fake.worker.ops(), ["run"]);
        assert.ok(even === undefined, "ainda esperando");
        assert.deepEqual([fake.holders.length, since().length], [0, 0]);
        fake.worker.emit({ type: "running" });
        // o navegador so garante as microtarefas entre uma mensagem e outra: um await a mais antes do listener perderia esta
        await Promise.resolve();
        fake.worker.emit({ type: "size", source: { width: 1219, height: 800 }, out: { width: 1224, height: 804 } });
        await pending;
        assert.deepEqual(even!.outputSize(), { width: 1224, height: 804 });
        assert.equal(fake.holders.length, 1);
        even!.stop();
    });

    test("null: o Worker não assume a leitura até o prazo; o gerador para e ele é terminado", async t => {
        const clock = useFakeClock(t);
        const fake = fakeCopyEnv({ running: false });
        const since = logMark();
        const pending = start(fake.env);
        await clock.tickAsync(COPY_START_TIMEOUT_MS);
        assert.ok(await pending === null);
        assert.deepEqual(since(), [`${OFF} (o Worker não respondeu em ${COPY_START_TIMEOUT_MS / 1000} s)`]);
        assert.equal(fake.generators[0].readyState, "ended");
        assert.equal(fake.worker.terminated, true);
        assert.equal(fake.holders.length, 0);
    });

    test("null: o Worker cai antes de assumir a leitura; o gerador para e ele é terminado", async () => {
        const fake = fakeCopyEnv({ running: false });
        const since = logMark();
        const pending = start(fake.env);
        await new Promise(setImmediate);
        fake.worker.fail("sem memória");
        assert.ok(await pending === null);
        assert.deepEqual(since(), [`${OFF} (sem memória)`]);
        assert.equal(fake.generators[0].readyState, "ended");
        assert.equal(fake.worker.terminated, true);
        assert.equal(fake.holders.length, 0);
    });

    test("null: a transferência dos streams falha; o gerador para e o Worker é terminado", async () => {
        const fake = fakeCopyEnv({ transferThrows: true });
        const since = logMark();
        assert.ok(await start(fake.env) === null);
        assert.deepEqual(since(), [`${OFF} (DataCloneError: fake)`]);
        assert.equal(fake.generators[0].readyState, "ended");
        assert.equal(fake.worker.terminated, true);
        assert.equal(fake.holders.length, 0);
    });
});

describe("tamanho dos quadros: no ar", () => {
    const zero: EvenTrackStats = { frames: 0, intact: 0, painted: 0, written: 0, dropped: 0, failed: 0, rejected: 0, paintMs: 0, paintMax: 0, source: null, out: null };

    /** Ligada, com os contadores em `stats` (o Worker responde enquanto `stats` nao for null) e os motivos do onFail. */
    async function live(source: ReturnType<typeof videoTrack> = videoTrack()) {
        const fake = fakeCopyEnv();
        const l = { fake, source, stats: { ...zero } as EvenTrackStats | null, reasons: [] as string[], even: null! as NonNullable<Awaited<ReturnType<typeof start>>> };
        fake.script = (w, d) => {
            if (d?.op === "run") w.emit({ type: "running" });
            if (d?.op === "stats" && l.stats) w.emit({ type: "stats", ...l.stats });
        };
        l.even = (await start(fake.env, source))!;
        l.even.onFail(r => l.reasons.push(r));
        return l;
    }

    test("tamanho de saída: null até o primeiro quadro, depois o último aviso; onSize recebe os dois tamanhos", async () => {
        const { fake, even } = await live();
        assert.equal(even.outputSize(), null);
        const a = { source: { width: 1219, height: 800 }, out: { width: 1220, height: 800 } };
        fake.worker.emit({ type: "size", ...a });
        assert.deepEqual(even.outputSize(), a.out, "sem onSize ainda, o tamanho já vale");
        const seen: unknown[] = [];
        even.onSize(s => seen.push(s));
        const b = { source: { width: 1280, height: 720 }, out: { width: 1280, height: 720 } };
        fake.worker.emit({ type: "size", ...b });
        assert.deepEqual(seen, [b]);
        assert.deepEqual(even.outputSize(), b.out);
        even.stop();
        fake.worker.emit({ type: "size", ...a });
        assert.equal(seen.length, 1, "parada, não avisa mais");
    });

    test("stats pergunta ao Worker; parada, devolve a última resposta (também a quem esperava)", async t => {
        useFakeClock(t);
        const l = await live();
        l.stats = { ...zero, frames: 7, painted: 7 };
        assert.equal((await l.even.stats())?.painted, 7);
        l.stats = null;
        const waiting = l.even.stats();
        l.even.stop();
        assert.equal((await waiting)?.painted, 7);
        assert.equal((await l.even.stats())?.painted, 7);
    });

    test("stop fecha tudo, para a faixa e termina o Worker 1 s depois; depois dele, nada", async t => {
        const clock = useFakeClock(t);
        const { fake, even, reasons } = await live();
        even.stop();
        even.stop();
        assert.deepEqual(fake.worker.ops(), ["run", "stop"]);
        assert.equal(even.track.readyState, "ended");
        assert.equal(fake.holders[0].closed, true);
        assert.equal(fake.worker.terminated, false, "o Worker fecha os quadros antes");
        fake.worker.fail("tarde");
        await clock.tickAsync(1000);
        assert.equal(fake.worker.terminated, true);
        await clock.tickAsync(POLL_MS * 5);
        assert.deepEqual(fake.worker.ops(), ["run", "stop"]);
        assert.deepEqual(reasons, [], "parar não é falha");
    });

    for (const [name, act, why] of [
        ["o Worker caiu", w => w.fail("out of memory"), "o Worker caiu: out of memory"],
        ["o Worker caiu sem dizer por quê", w => w.fail(""), "o Worker caiu: erro"],
        ["o Worker não consegue mais completar o tamanho", w => w.emit({ type: "failed", error: "30 quadros seguidos" }), "30 quadros seguidos"],
        ["a leitura falhou com a captura no ar", w => w.emit({ type: "ended", error: "Error: sumiu" }), "a leitura da captura acabou: Error: sumiu"],
        ["a leitura acabou com a captura no ar", w => w.emit({ type: "ended" }), "a leitura da captura acabou"]
    ] as [string, (w: ReturnType<typeof fakeCopyEnv>["worker"]) => void, string][]) {
        test(`onFail uma vez: ${name}`, async t => {
            const clock = useFakeClock(t);
            const { fake, even, reasons } = await live();
            const since = logMark();
            fake.worker.emit(null);
            assert.deepEqual(reasons, []);
            act(fake.worker);
            act(fake.worker);
            assert.deepEqual(reasons, [why]);
            assert.deepEqual(since(), [`warn: Captura pela placa: o acerto do tamanho dos quadros parou (${why})`]);
            assert.equal(fake.worker.ops().at(-1), "stop");
            assert.equal(fake.holders[0].closed, true);
            await clock.tickAsync(1000);
            assert.equal(fake.worker.terminated, true);
            const late: string[] = [];
            even.onFail(r => late.push(r));
            assert.deepEqual(late, [why], "quem se inscreve depois da falha fica sabendo na hora");
            even.stop();
            assert.equal(even.track.readyState, "ended");
            assert.equal(reasons.length, 1);
        });
    }

    test("a captura encerrada (a janela fechou): o fim da leitura e o Worker mudo não são falha", async t => {
        const clock = useFakeClock(t);
        const l = await live();
        l.source.stop();
        l.stats = null;
        l.fake.worker.emit({ type: "ended" });
        await clock.tickAsync(POLL_MS * (COPY_UNANSWERED_POLLS + 3));
        assert.deepEqual(l.reasons, []);
        l.even.stop();
    });

    test(`onFail: o Worker mudo por ${COPY_UNANSWERED_POLLS} pedidos seguidos; uma resposta no meio recomeça`, async t => {
        const clock = useFakeClock(t);
        const l = await live();
        for (let i = 0; i < 2; i++) {
            l.stats = null;
            await clock.tickAsync(POLL_MS);
            assert.equal(l.even.outputFlat(), false, "uma resposta que ainda nem atrasou");
            await clock.tickAsync(POLL_MS);
            assert.equal(l.even.outputFlat(), true, "mudo: antes de o vigia desistir");
            await clock.tickAsync(POLL_MS * (COPY_UNANSWERED_POLLS - 2));
            assert.deepEqual(l.reasons, []);
            l.fake.worker.emit({ type: "stats", ...zero });
            assert.equal(l.even.outputFlat(), false);
        }
        await clock.tickAsync(POLL_MS * (COPY_UNANSWERED_POLLS + 1));
        assert.deepEqual(l.reasons, [`o Worker não respondeu a ${COPY_UNANSWERED_POLLS} pedidos seguidos`]);
    });

    test("onFail: a captura anda e nada chega ao gerador em 2 respostas do vigia; tela parada, ou o gerador andando, não", async t => {
        const clock = useFakeClock(t);
        let total = 100;
        const l = await live(Object.defineProperty(videoTrack(), "stats", { get: () => ({ totalFrames: total }) }));
        await clock.tickAsync(POLL_MS * 10);
        for (let i = 0; i < 5; i++) {
            total += 120;
            l.stats!.written++;
            await clock.tickAsync(POLL_MS);
        }
        total += COPY_FLOW_MIN_FRAMES - 1;
        await clock.tickAsync(POLL_MS * 5);
        assert.deepEqual(l.reasons, [], "poucos quadros ainda");
        assert.equal(l.even.outputFlat(), true, "mas a captura já andou sem ele: os vigias do envio não podem culpar o encoder");
        total++;
        // as respostas de stats() nao aceleram o vigia
        for (let i = 0; i < 5; i++) await l.even.stats();
        await clock.tickAsync(POLL_MS);
        for (let i = 0; i < 5; i++) await l.even.stats();
        assert.deepEqual(l.reasons, []);
        assert.equal(l.even.outputFlat(), true, "já na 1ª resposta sem quadro, antes de o vigia desistir");
        await clock.tickAsync(POLL_MS);
        assert.equal(l.even.outputFlat(), false, "parada: quem decide agora é o onFail");
        assert.deepEqual(l.reasons, [`${COPY_FLOW_MIN_FRAMES} quadros da captura sem nenhum chegar aos envios; o Worker leu 0`]);
    });

    test("captura a 1 quadro/s: parado é visto já na 1ª resposta, muito antes do vigia desistir; o gerador andando zera", async t => {
        const clock = useFakeClock(t);
        let total = 100;
        const l = await live(Object.defineProperty(videoTrack(), "stats", { get: () => ({ totalFrames: total }) }));
        const run = async (secs: number, written: number) => {
            for (let i = 0; i < secs; i++) {
                total++;
                l.stats!.written += written;
                await clock.tickAsync(1000);
            }
        };
        await run(10, 1);
        assert.equal(l.even.outputFlat(), false, "andando a 1 quadro/s");
        await run(POLL_MS / 1000, 0);
        assert.equal(l.even.outputFlat(), true);
        assert.deepEqual(l.reasons, []);
        await run(POLL_MS / 1000, 1);
        assert.equal(l.even.outputFlat(), false, "voltou a andar");
        // a janela para de desenhar: nada a dizer
        await clock.tickAsync(POLL_MS * 5);
        assert.equal(l.even.outputFlat(), false);
        await run(POLL_MS / 1000 * 6, 0);
        assert.equal(l.reasons.length, 1, "parado de verdade: o vigia desiste");
    });

    test("sem o contador da faixa (ausente ou com erro), o vigia usa os quadros que o Worker leu", async t => {
        const clock = useFakeClock(t);
        for (const source of [videoTrack(), Object.defineProperty(videoTrack(), "stats", { get: () => { throw new Error("NotSupportedError"); } })]) {
            const l = await live(source);
            await clock.tickAsync(POLL_MS);
            l.stats!.frames = COPY_FLOW_MIN_FRAMES;
            await clock.tickAsync(POLL_MS * 2);
            assert.equal(l.reasons.length, 1);
        }
    });

    test(`contadores: uma linha no log a cada ${COPY_LOG_MS / 1000} s (só o que andou desde a anterior) e o total no diagnóstico`, async t => {
        const clock = useFakeClock(t);
        assert.equal(evenTrackDiagnostics(), null, "não rodou nesta partida");
        const l = await live();
        assert.equal(evenTrackDiagnostics(), "acerto do tamanho dos quadros: ligou; desde o início: nenhum quadro");
        const since = logMark();
        l.stats = { ...zero, frames: 1800, intact: 1000, painted: 795, written: 1795, dropped: 2, failed: 2, rejected: 1, paintMs: 127.2, paintMax: 1.2, source: { width: 1219, height: 800 }, out: { width: 1220, height: 800 } };
        await clock.tickAsync(COPY_LOG_MS);
        l.stats = { ...l.stats, frames: 1830, intact: 1030, written: 1825, source: { width: 1280, height: 720 }, out: { width: 1280, height: 720 } };
        await clock.tickAsync(COPY_LOG_MS);
        await clock.tickAsync(COPY_LOG_MS);
        assert.deepEqual(since(), [
            "info: Tamanho dos quadros, últimos 30 s: 1800 quadros · 1000 intactos · 795 pintados · 5 descartados · 0,16 ms por pintura (máx. 1,20) · 1219x800 → 1220x800",
            "info: Tamanho dos quadros, últimos 30 s: 30 quadros · 30 intactos · 0 pintados · 0 descartados · 1280x720 → 1280x720"
        ], "sem quadro novo, sem linha");
        const total = "1830 quadros · 1030 intactos · 795 pintados · 5 descartados · 0,16 ms por pintura (máx. 1,20) · 1280x720 → 1280x720";
        assert.equal(evenTrackDiagnostics(), `acerto do tamanho dos quadros: ligou; desde o início: ${total}`);
        l.fake.worker.fail("sem memória");
        assert.equal(evenTrackDiagnostics(), `acerto do tamanho dos quadros: parou (o Worker caiu: sem memória); desde o início: ${total}`);

        await start({ ...l.fake.env, Worker: undefined });
        assert.equal(evenTrackDiagnostics(), "acerto do tamanho dos quadros: não ligou na última transmissão (sem Worker)");
    });

    test("contadores sem tamanho ainda: sem a parte do tamanho", () => {
        assert.equal(evenStatsText(null, { ...zero, frames: 3, failed: 3 }), "3 quadros · 0 intactos · 0 pintados · 3 descartados");
    });
});
