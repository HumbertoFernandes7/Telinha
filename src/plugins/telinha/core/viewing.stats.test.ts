/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do log de estatisticas de quem assiste (core/viewing.ts → sampleStats + core/statsLog.ts): com a leitura de 2 s
// que ja alimenta a tela, uma linha a cada 10 s por transmissao assistida e o resumo quando ela acaba. A conta e o texto
// das linhas ficam em core/statsLog.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/viewing.stats.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { PROTOCOL_VERSION, STREAM_KIND_SCREEN } from "@plugins/telinha/protocol";
import { type FakeClock, flushPromises, useFakeClock } from "@test/fakes/clock";
import type { FakeRoom } from "@test/fakes/trystero";
import { FRIEND_ID } from "@test/fakes/vencord";
import { audioReceiverStats, type FakeMediaStreamTrack, type FakeRTCPeerConnection, videoReceiverStats } from "@test/fakes/webrtc";
import { addStreamer, closeRoom, incomingStream, logMark, openRoom, receiveOn, viewerOf } from "@test/helpers/wpc-viewing";

import { TRACE_LINE_RE } from "./sendTrace";
import { ReceiverLog, STATS_LINE_RE } from "./statsLog";
import { onPeerStream, onPresence, sampleStats, unwatch, watch } from "./viewing";

let room: FakeRoom;

beforeEach(() => {
    room = openRoom();
});

afterEach(() => {
    closeRoom();
});

/**
 * Um stream de "peerA" com video e audio cujos contadores seguem o relogio: 30 fps, 1000 kbps, 1% de perda, 50 ms no
 * jitter buffer, 0,1% do audio ocultado.
 */
function playing(clock: FakeClock, pc: FakeRTCPeerConnection) {
    const { stream, fake, audio } = incomingStream({ audio: true });
    const video = receiveOn(pc, fake);
    const sound = pc.getReceivers().find(r => r.track === (audio as FakeMediaStreamTrack))!;
    const start = clock.now();
    const s = () => (clock.now() - start) / 1000;
    video.stats = () => videoReceiverStats({
        framesDecoded: 30 * s(), framesReceived: 30 * s(), bytesReceived: 125_000 * s(), frameWidth: 1280, frameHeight: 720,
        extra: {
            framesDropped: 0, freezeCount: 0, totalFreezesDuration: 0, jitterBufferDelay: 30 * s() * 0.05, jitterBufferEmittedCount: 30 * s(), jitterBufferTargetDelay: 30 * s() * 0.21,
            totalInterFrameDelay: s(), totalSquaredInterFrameDelay: s() / 30, packetsLost: s(), packetsReceived: 99 * s(), nackCount: s(), pliCount: 0
        }
    });
    sound.stats = () => audioReceiverStats({ totalSamplesReceived: 48_000 * s(), concealedSamples: 48 * s() });
    onPeerStream("peerA", stream, { kind: STREAM_KIND_SCREEN });
}

/** Uma leitura agora (sampleStats, o que o tick da sessao chama a cada 2 s). */
async function read() {
    sampleStats();
    await flushPromises();
}

/** `n` leituras, a cada 2 s. */
async function every2s(clock: FakeClock, n: number) {
    for (let i = 0; i < n; i++) {
        clock.tick(2000);
        await read();
    }
}

test("assistindo: uma linha a cada 10 s com a leitura de 2 s e o resumo ao parar de assistir", async t => {
    const clock = useFakeClock(t);
    const pc = addStreamer(room, "peerA");
    watch("peerA");
    const lines = logMark();
    playing(clock, pc);

    await read();
    await every2s(clock, 4);
    assert.deepEqual(lines().filter(l => STATS_LINE_RE.test(l)), [], "8 s: a janela ainda nao fechou");
    await every2s(clock, 1);
    const line = "Recepção de amigo (peerA): VP9 libvpx 1280x720 · 30,0 fps decodificados de 30,0 recebidos, 0 descartados · congelou 0x · buffer 50 ms alvo 210 ms "
        + "colchão 200 ms · σ entre quadros 0 ms · perda 1,0% · nack 10 pli 0 · 1000 kbps · áudio ocultado 0,1%";
    assert.deepEqual(lines().filter(l => STATS_LINE_RE.test(l)), [line]);

    unwatch("peerA");
    const all = lines();
    const summary = "Resumo da recepção de amigo (peerA): 10 s · VP9 libvpx 1280x720 · 30,0 fps em média · congelou 0x · 0 descartados · perda média 1,0% · "
        + "mediana 1000 kbps · buffer médio 50 ms alvo médio 210 ms colchão 200 ms · áudio ocultado 0,1%";
    assert.deepEqual(all.slice(-2), [summary, "Parou de assistir amigo (peerA)"], "o resumo antes do fim");
});

test("o amigo para de transmitir: o resumo sai uma vez, e nada mais depois", async t => {
    const clock = useFakeClock(t);
    const pc = addStreamer(room, "peerA");
    watch("peerA");
    playing(clock, pc);
    await read();
    await every2s(clock, 1);
    const lines = logMark();
    onPresence("peerA", { v: PROTOCOL_VERSION, discordUserId: FRIEND_ID, username: "amigo", streaming: false, caps: { h264HwDecode: false } });
    assert.equal(lines().filter(l => l.startsWith("Resumo da recepção de amigo (peerA): 2 s · ")).length, 1);
    unwatch("peerA");
    await every2s(clock, 6);
    assert.deepEqual(lines().filter(l => STATS_LINE_RE.test(l)).length, 1);
});

test("a imagem para de chegar e volta (core/sendTrace.ts): uma linha cada, com o tamanho antes e depois", async t => {
    const clock = useFakeClock(t);
    const pc = addStreamer(room, "peerA");
    watch("peerA");
    playing(clock, pc);
    await every2s(clock, 3);
    const lines = logMark();
    const video = pc.getReceivers().find(r => r.track.kind === "video")!;
    const live = video.stats as () => ReturnType<typeof videoReceiverStats>;
    const last = live();
    video.stats = () => last;
    await every2s(clock, 3);
    video.stats = () => live().map(s => (s.type === "inbound-rtp" ? { ...s, frameWidth: 1920, frameHeight: 1080 } : s));
    await every2s(clock, 2);
    assert.deepEqual(lines().filter(l => TRACE_LINE_RE.test(l)), [
        "Imagem de amigo (peerA): parou de chegar há pelo menos 2 s (estava em 1280x720): nenhum quadro chegou, 0 pacotes de vídeo",
        "Imagem de amigo (peerA): voltou depois de 6 a 8 s (antes 1280x720, agora 1920x1080)"
    ]);
});

test("sem transmissao assistida: nenhuma linha", async t => {
    const clock = useFakeClock(t);
    addStreamer(room, "peerA");
    const lines = logMark();
    await every2s(clock, 10);
    watch("peerA");
    await every2s(clock, 9);
    assert.deepEqual(lines().filter(l => STATS_LINE_RE.test(l)), [], "pedido sem stream: nada a medir");
});

test("o log de estatisticas quebrado (o ReceiverLog lanca): o 1o quadro, os numeros da tela e o parar seguem; um aviso so", async t => {
    const boom = () => {
        throw new Error("falha de teste no log");
    };
    t.mock.method(ReceiverLog.prototype, "add", boom);
    t.mock.method(ReceiverLog.prototype, "summary", boom);
    const clock = useFakeClock(t);
    const pc = addStreamer(room, "peerA");
    watch("peerA");
    const lines = logMark();
    playing(clock, pc);

    await read();
    await every2s(clock, 6);
    const v = await viewerOf("peerA");
    assert.equal(v?.status, "playing");
    assert.deepEqual({ ...v?.stats, fps: 0 }, { width: 1280, height: 720, fps: 0, kbps: 1000 }, "a tela continua recebendo os numeros");

    unwatch("peerA");
    assert.equal((await viewerOf("peerA")), undefined, "parou de assistir");
    assert.equal(lines().at(-1), "Parou de assistir amigo (peerA)");
    assert.deepEqual(lines().filter(l => STATS_LINE_RE.test(l)), []);
    assert.deepEqual(lines().filter(l => l.startsWith("O log de estatísticas falhou")), [
        "O log de estatísticas falhou (só diagnóstico: a transmissão e a recepção continuam): Error: falha de teste no log"
    ]);
});
