/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do envio no ar (core/streaming.ts): a checagem do encoder H.264 a cada tick (checkEncoder, com as estatisticas
// de envio que o Chromium mostra: placa de video, OpenH264 de passagem, OpenH264 de verdade), a troca de codec sem
// reconectar (switchSendCodec, por sender.params.codecs + setParameters), os parametros de envio (applySenderParams),
// a captura que muda de tamanho (checkCaptureSize) e o tipo de conexao (connectionInfo). Este PC "codifica H.264 na
// placa" pela sonda falsa (mediaCapabilities.hwEncode, antes de startSession) e o espectador anuncia h264HwDecode na
// presenca. O comportamento real do encoder do Chromium nao da para medir aqui: os casos reproduzem o que foi medido e
// esta descrito no comentario de checkEncoder.
// A queda do H.264 conta por sessao do Discord (codec.ts → noteH264Fallback, estado do processo, so para o log): a ordem
// dos testes de queda importa (o numero da queda no log). Nenhuma queda desliga o H.264 da placa. Sem o VP9 escolhido na
// mao, quem cai sai da live (regra do dono, 19/12: nada vai pelo processador sozinho), tambem com o H.264 fixado; com ele,
// quem cai passa para o VP9.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.encoder.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";

import { getState } from "@plugins/telinha/store";
import { pluginSettings } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, EncoderSim, type FakeMediaStreamTrack, type FakeRTCPeerConnection, type FakeRTCRtpSender, negotiatedCodecs, type StatsEntry, videoSenderStats } from "@test/fakes/webrtc";
import {
    connectViewer, createRig, destroyRig, elapse, enterCall, logMark, removalsFrom, repliesTo, screenOptions, seconds, type StreamingRig, streamsTo, turns, videoSenderOf
} from "@test/helpers/wpb-streaming";

import { getLocalCaps } from "./codec";
import { rt, setLastError } from "./context";
import { scaledSize } from "./quality/levels";
import { TRACE_LINE_RE } from "./sendTrace";
import { STATS_LINE_RE } from "./statsLog";
import { connectionInfo, RENEGOTIATE_MS, sendPlanFor, startStreaming, stopStreaming } from "./streaming";

const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";

/** H.264 na placa de video (o que o Chromium mostra com o encoder da NVIDIA). */
const gpuStats = (over: Parameters<typeof videoSenderStats>[0] = {}) =>
    videoSenderStats({ mimeType: "video/H264", encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 600, ...over });

/** H.264 no OpenH264 (software). */
const softStats = (over: Parameters<typeof videoSenderStats>[0] = {}) =>
    videoSenderStats({ mimeType: "video/H264", encoderImplementation: "OpenH264", powerEfficientEncoder: false, framesEncoded: 600, ...over });

let rig: StreamingRig;
let seq = 0;
/**
 * Depois da 2a queda da sessao os testes seguintes testam a troca para o VP9 (so com ele escolhido na mao, a unica forma de
 * ir pelo processador) e so precisam de um envio qualquer para mexer nos parametros dele: la o VP9 e escolhido na mao.
 */
let softwareByHand = false;

interface TestViewer {
    peerId: string;
    label: string;
    sender: FakeRTCRtpSender;
}

/** Um espectador novo que pede para assistir; `hw`: decodifica H.264 por hardware (presenca). */
async function watcher(name: string, opts: { hw?: boolean; stats?: StatsEntry[]; } = {}): Promise<TestViewer> {
    seq++;
    if (softwareByHand) pluginSettings.set("codec", "vp9");
    const peerId = `e${name}`;
    const pc = await connectViewer(rig, peerId, String(800_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: opts.hw ?? true });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    if (opts.stats) sender.stats = opts.stats;
    return { peerId, label: `${name} (${peerId.slice(0, 6)})`, sender };
}

/** O codec fixado no encodings[0] do envio (undefined = o negociado). */
const codecOf = (v: TestViewer) => v.sender.encoding.codec;

/** Linhas do log sobre este espectador, sem as de estatisticas a cada 10 s (statsLog.ts, testadas a parte). */
const about = (lines: string[], v: TestViewer) => lines.filter(l => l.includes(v.label) && !STATS_LINE_RE.test(l) && !TRACE_LINE_RE.test(l));

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            // este PC codifica e decodifica H.264 (perfil 42001f) na placa de video
            rtc.mediaCapabilities.hwEncode = ["42001f"];
            rtc.mediaCapabilities.hwDecode = ["42001f"];
        }
    });
    await waitForProbe();
    await enterCall(rig, []);
    // sem a qualidade automatica mexendo nos degraus (ela tem os proprios testes): so o que streaming.ts faz
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
});

async function waitForProbe() {
    for (let i = 0; i < 200 && !getLocalCaps().h264HwEncode; i++) await turns(1);
    assert.equal(getLocalCaps().h264HwProfile, "42001f", "a sonda achou o H.264 na placa");
}

after(() => destroyRig(rig));

describe("checagem do encoder H.264 no ar (tick)", () => {
    // espectadores H.264 que ja estao no ar antes de o H.264 automatico desligar (2a queda da sessao)
    const early: Record<string, TestViewer> = {};

    // o log de quando o espectador do H.264 fixado entrou (criado antes das quedas: depois delas o H.264 da placa esta desligado)
    let fixedJoinLog: string[] = [];

    before(async () => {
        await startStreaming(screenOptions());
        pluginSettings.set("codec", "h264");
        try {
            const joined = logMark();
            early.fixed = await watcher("fixed", { hw: false, stats: [] });
            fixedJoinLog = joined();
        } finally {
            pluginSettings.set("codec", "auto");
        }
        for (const name of ["gpu", "band", "cpu", "other", "leozzyy", "gupi", "odd", "resize", "vp8air", "vp8hand", "vp9gpu", "retry", "hand", "handvp9", "twice", "nocodec", "gone"])
            early[name] = await watcher(name, { stats: gpuStats() });
    });

    after(() => stopStreaming());

    test("H.264 na placa de video: decidido pelos dois lados, o codec real e logado uma vez e nada muda", async () => {
        const v = early.gpu;
        assert.deepEqual({ ...sendPlanFor(v.peerId), bitrate: undefined, label: undefined }, { codec: "h264", h264Profile: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
        const since = logMark();
        await seconds(rig, 3);
        assert.deepEqual(about(since(), v), [`Codificando para ${v.label}: video/H264 (${NVENC}, hardware)`]);
        assert.equal(v.sender.encoding.codec, undefined, "sem troca de codec");
    });

    test("OpenH264 de passagem (o WebRTC reduziu para um tamanho que a placa nao aceita): so loga, com o motivo", async () => {
        const { band, cpu, other } = early;
        band.sender.stats = softStats({ frameWidth: 480, frameHeight: 270, qualityLimitationReason: "bandwidth" });
        cpu.sender.stats = softStats({ frameWidth: 427, frameHeight: 240, qualityLimitationReason: "cpu" });
        other.sender.stats = softStats({ frameWidth: 853, frameHeight: 480, qualityLimitationReason: "other" });
        const since = logMark();
        await seconds(rig, 2);
        const lines = since();
        const transient = (v: TestViewer, size: string, why: string) => `O H.264 para ${v.label} passou para o OpenH264 (software) em ${size}: o WebRTC reduziu a resolução `
            + `por conta própria (${why}) e a placa de vídeo só codifica H.264 em tamanho par a partir de 360p. Volta para a placa sozinho quando a resolução subir; não é queda.`;
        assert.deepEqual(about(lines, band), [transient(band, "480x270", "banda")], "uma vez (repeticoes no mesmo minuto sao omitidas)");
        assert.deepEqual(about(lines, cpu), [transient(cpu, "427x240", "CPU")]);
        assert.deepEqual(about(lines, other), [transient(other, "853x480", "other")]);
        for (const v of [band, cpu, other]) {
            assert.equal(v.sender.encoding.codec, undefined, "continua em H.264");
            assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
        }

        // a resolucao subiu de novo: voltou para a placa (loga uma vez)
        band.sender.stats = gpuStats({ frameWidth: 1280, frameHeight: 720 });
        await seconds(rig, 2);
        assert.deepEqual(about(since(), band).slice(1), [`O H.264 para ${band.label} voltou para a placa de vídeo (1280x720)`]);
    });

    test("log de 31/10: o motivo volta para \"none\" com o tamanho do WebRTC ainda no ar; nao e queda e o H.264 continua para todos", async () => {
        const { leozzyy, gupi, odd } = early;
        const transient = (v: TestViewer, size: string) => `O H.264 para ${v.label} passou para o OpenH264 (software) em ${size}: o WebRTC reduziu a resolução `
            + "por conta própria (banda) e a placa de vídeo só codifica H.264 em tamanho par a partir de 360p. Volta para a placa sozinho quando a resolução subir; não é queda.";
        const since = logMark();
        // 00:13:00: banda curta, o WebRTC reduz o degrau 720p para 853x480 (largura impar): OpenH264
        leozzyy.sender.stats = softStats({ frameWidth: 853, frameHeight: 480, qualityLimitationReason: "bandwidth" });
        await seconds(rig, 2);
        // 00:13:20: o motivo volta para "none", mas o WebRTC ainda nao subiu a resolucao (antes: queda, VP9 so para ele)
        leozzyy.sender.stats = softStats({ frameWidth: 853, frameHeight: 480, qualityLimitationReason: "none" });
        await seconds(rig, 20);
        // 00:18:24 e 00:18:56: outro espectador, 427x240 por banda e depois 853x480 com "none" (antes: a 2a queda, H.264 desligado)
        gupi.sender.stats = softStats({ frameWidth: 427, frameHeight: 240, qualityLimitationReason: "bandwidth" });
        await seconds(rig, 2);
        gupi.sender.stats = softStats({ frameWidth: 853, frameHeight: 480, qualityLimitationReason: "none" });
        await seconds(rig, 30);
        // visto direto em 853x480 com "none": a mesma linha de passagem, sem um motivo que nao existe
        odd.sender.stats = softStats({ frameWidth: 853, frameHeight: 480, qualityLimitationReason: "none" });
        await seconds(rig, 2);

        const lines = since();
        assert.deepEqual(about(lines, leozzyy), [transient(leozzyy, "853x480")], "so a linha de passagem (repeticoes no mesmo minuto omitidas)");
        assert.deepEqual(about(lines, gupi), [transient(gupi, "427x240")]);
        assert.deepEqual(about(lines, odd), [
            `O H.264 para ${odd.label} passou para o OpenH264 (software) em 853x480: um tamanho que a placa de vídeo não codifica (só H.264 em tamanho par `
            + "a partir de 360p), em geral uma redução do WebRTC que ainda não voltou a subir. Volta para a placa sozinho quando a resolução subir; não é queda."
        ]);
        assert.ok(!lines.some(l => l.includes("está sendo codificado por software")), "nenhuma queda");
        for (const v of [leozzyy, gupi, odd]) {
            assert.equal(v.sender.encoding.codec, undefined, "continua em H.264, sem troca para VP9");
            assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
        }
        assert.equal(getLocalCaps().h264HwEncode, true, "nenhuma queda contada: o H.264 automatico continua ligado");
        // os proximos espectadores ainda recebem H.264 (e a queda de verdade do teste seguinte e a 1a da sessao)
        const next = await watcher("depois");
        assert.equal(sendPlanFor(next.peerId)?.codec, "h264");
    });

    test("log de 02/11: o 1o relatorio do H.264 traz o libaom (AV1 de antes da troca) sem tamanho: nao e queda, nao marca o High e o H.264 da placa segue", async () => {
        const HIGH_FMTP = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f";
        const stale = (encoderImplementation: string, over: Parameters<typeof videoSenderStats>[0] = {}) => videoSenderStats({
            mimeType: "video/H264", codecFmtp: HIGH_FMTP, encoderImplementation, powerEfficientEncoder: false, framesEncoded: 30,
            omit: ["frameWidth", "frameHeight"], ...over
        });
        const counted = getLocalCaps().h264HwEncode;
        for (const [name, implementation] of [["libaom", "libaom"], ["svt", "SVT-AV1"], ["libvpx", "libvpx"], ["nvav1", "MediaFoundationVideoEncodeAccelerator (NVIDIA AV1 Encoder MFT)"]] as const) {
            const v = await watcher(name, { stats: stale(implementation) });
            const since = logMark();
            await seconds(rig, 3);
            assert.deepEqual(about(since(), v), [], `${implementation}: sem veredito, sem log`);
            assert.equal(v.sender.encoding.codec, undefined, `${implementation}: continua em H.264`);
            assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
            // o libaom com tamanho (o AV1 ja codificando quadros de verdade) tambem nao e o H.264
            v.sender.stats = stale(implementation, { omit: [], frameWidth: 1920, frameHeight: 1080 });
            await seconds(rig, 3);
            assert.deepEqual(about(since(), v), [], `${implementation}: com tamanho, o mesmo`);
            // as proximas estatisticas trazem o H.264 da NVIDIA (o Baseline da decisao): segue como sempre
            v.sender.stats = gpuStats({ codecFmtp: "packetization-mode=1;profile-level-id=42001f" });
            await seconds(rig, 2);
            assert.deepEqual(about(since(), v), [`Codificando para ${v.label}: video/H264 perfil 42001f (${NVENC}, hardware)`]);
            assert.equal(v.sender.encoding.codec, undefined);
        }
        assert.equal(getLocalCaps().h264HwEncode, counted, "nenhuma queda contada");
        assert.equal(getLocalCaps().h264HwEncode, true);
    });

    test("OpenH264 logo depois de a janela mudar de tamanho: so loga; passado o tempo de reaplicar, e queda: sem outro formato pela placa, ele sai da live", async () => {
        const v = early.resize;
        const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
        track.setSettings({ width: 1904, height: 1040 });
        v.sender.stats = softStats({ frameWidth: 1904, frameHeight: 1040 });
        const since = logMark();
        await seconds(rig, 4);
        assert.deepEqual(about(since(), v), [
            `O H.264 para ${v.label} passou para o OpenH264 (software) em 1904x1040 logo depois de a janela capturada `
            + "mudar de tamanho: a redução de resolução está sendo recalculada em tamanho par e ele volta para a placa de vídeo. Não é queda."
        ]);
        assert.equal(v.sender.encoding.codec, undefined);
        const removed = removalsFrom(rig.room, v.peerId).length;

        // 5 s depois da mudanca, ainda no OpenH264 num tamanho que a placa aceita: queda de verdade (a 1a da sessao). Sem o VP9
        // escolhido na mao, nada vai pelo processador sozinho: ele sai da live (sem troca de codec), com o aviso dos dois lados
        await seconds(rig, 2);
        assert.equal(v.sender.encoding.codec, undefined, "sem troca para VP9");
        assert.ok(!rt.local?.viewers.has(v.peerId), "saiu da live");
        assert.equal(sendPlanFor(v.peerId)?.codec, null, "nenhum envio para ele");
        assert.equal(removalsFrom(rig.room, v.peerId).length, removed + 1, "o stream foi tirado dele");
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
        assert.equal(getLocalCaps().h264HwEncode, true, "uma queda so nao desliga o H.264 automatico");
        assert.deepEqual(about(since(), v).slice(1), [
            `O H.264 para ${v.label} está sendo codificado por software (OpenH264, 1904x1040), não pela placa de vídeo, e a imagem pode travar. `
            + "Os próximos espectadores ainda tentam a placa de vídeo.",
            `${v.label} saiu da live: o H.264 para ele saiu da placa de vídeo e foi para o processador. Não há outro formato pela placa de vídeo para ele, `
            + "e o Telinha só codifica pelo processador com o VP9 escolhido na mão em \"Formato de vídeo\"",
            `${v.label} deixou de receber a transmissão (sem formato pela placa de vídeo)`
        ]);
        assert.equal(rt.lastError, "resize saiu da live: o H.264 para ele saiu da placa de vídeo e foi para o processador. "
            + "Para ele assistir pelo processador, escolha VP9 em \"Formato de vídeo\".");
        // nada mais e conferido para ele
        await seconds(rig, 3);
        assert.deepEqual(about(since(), v).slice(4), []);
        // a captura volta ao tamanho de antes (e o tempo de reaplicar passa) para os proximos testes
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 6);
    });

    test("VP8 no ar sem ninguem pedir (a negociacao caiu nele) numa decisao H.264: sai da live sem culpar a placa; com o VP9 na mao, fica", async () => {
        const { vp8air, vp8hand } = early;
        setLastError(null);
        // sem quadros ainda: nao da para dizer que e o libvpx soltando video; espera a proxima rodada
        vp8air.sender.stats = videoSenderStats({ mimeType: "video/VP8", framesEncoded: 0 });
        const since = logMark();
        await seconds(rig, 2);
        assert.ok(rt.local?.viewers.has(vp8air.peerId), "sem quadros: continua");
        // sem o framesEncoded no relatorio: tambem nao da para julgar
        vp8air.sender.stats = videoSenderStats({ mimeType: "video/VP8", omit: ["framesEncoded"] });
        await seconds(rig, 2);
        assert.ok(rt.local?.viewers.has(vp8air.peerId), "sem framesEncoded: continua");
        assert.deepEqual(about(since(), vp8air), []);
        // o libvpx soltando quadros: o processador
        vp8air.sender.stats = videoSenderStats({ mimeType: "video/VP8", framesEncoded: 60 });
        await seconds(rig, 2);
        assert.ok(!rt.local?.viewers.has(vp8air.peerId), "saiu da live");
        assert.deepEqual(repliesTo(rig.room, vp8air.peerId).at(-1), { op: "denied", reason: "nogpu" });
        // (o codec real ja foi logado quando era o H.264 da placa: so a saida)
        assert.deepEqual(about(since(), vp8air), [
            `${vp8air.label} saiu da live: o vídeo para ele ficou em VP8, pelo processador, em vez do H.264 da placa de vídeo. Não há outro formato pela placa `
            + "de vídeo para ele, e o Telinha só codifica pelo processador com o VP9 escolhido na mão em \"Formato de vídeo\"",
            `${vp8air.label} deixou de receber a transmissão (sem formato pela placa de vídeo)`
        ]);
        assert.ok(rt.lastError?.startsWith("vp8air saiu da live: o vídeo para ele ficou em VP8"), rt.lastError ?? "sem aviso");
        assert.equal(getLocalCaps().h264HwEncode, true, "nao conta como queda (a 2a desligaria o H.264 automatico)");
        assert.ok(!since().some(l => l.includes("está sendo codificado por software")), "a placa nao leva a culpa");

        // com o VP9 escolhido na mao, o processador vale: com o mesmo VP8 no ar, ele continua assistindo
        pluginSettings.set("codec", "vp9");
        try {
            vp8hand.sender.stats = videoSenderStats({ mimeType: "video/VP8", framesEncoded: 60 });
            await seconds(rig, 2);
            assert.ok(rt.local?.viewers.has(vp8hand.peerId), "continua assistindo");
            assert.deepEqual(about(since(), vp8hand), []);
            assert.deepEqual(repliesTo(rig.room, vp8hand.peerId).filter(r => r.op === "denied"), []);
        } finally {
            pluginSettings.set("codec", "auto");
        }
    });

    test("VP9 no ar pela placa (powerEfficientEncoder true, ex.: Intel) numa decisao H.264: nao e o processador, ele fica", async () => {
        const v = early.vp9gpu;
        v.sender.stats = videoSenderStats({ mimeType: "video/VP9", encoderImplementation: "MediaFoundationVideoEncodeAccelerator (Intel VP9)", powerEfficientEncoder: true, framesEncoded: 600 });
        const since = logMark();
        await seconds(rig, 3);
        assert.ok(rt.local?.viewers.has(v.peerId), "continua assistindo");
        assert.deepEqual(repliesTo(rig.room, v.peerId).filter(r => r.op === "denied"), []);
        assert.deepEqual(about(since(), v), []);
        // continua sendo conferido: se virar o libvpx soltando quadros, ai sai
        v.sender.stats = videoSenderStats({ mimeType: "video/VP9", framesEncoded: 60 });
        await seconds(rig, 2);
        assert.ok(!rt.local?.viewers.has(v.peerId), "o libvpx: saiu da live");
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
    });

    test("VP9 ja no 1o relato, ainda sem quadros, numa decisao H.264: loga, espera e continua conferindo; com quadros do libvpx, sai", async () => {
        const v = await watcher("vp9late", { stats: videoSenderStats({ mimeType: "video/VP9", framesEncoded: 0 }) });
        const since = logMark();
        await seconds(rig, 3);
        assert.deepEqual(about(since(), v), [`Codificando para ${v.label}: video/VP9 (libvpx) — esperado H264`]);
        assert.ok(rt.local?.viewers.has(v.peerId), "sem quadros: continua");
        const calls = v.sender.getStatsCalls;
        v.sender.stats = videoSenderStats({ mimeType: "video/VP9", framesEncoded: 60 });
        await seconds(rig, 2);
        assert.ok(v.sender.getStatsCalls > calls, "o tick continua lendo (antes: parava no 1o relato do VP9)");
        assert.ok(!rt.local?.viewers.has(v.peerId), "saiu da live");
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
    });

    test("2a queda da sessao: so ele sai da live; o H.264 da placa continua e os proximos ainda tentam a placa", async () => {
        const v = early.retry;
        v.sender.stats = softStats();
        const since = logMark();
        await seconds(rig, 1);
        assert.equal(v.sender.encoding.codec, undefined, "sem troca para VP9");
        assert.ok(!rt.local?.viewers.has(v.peerId), "saiu da live");
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
        assert.deepEqual(about(since(), v), [
            `O H.264 para ${v.label} está sendo codificado por software (OpenH264, 1920x1080), não pela placa de vídeo, e a imagem pode travar. `
            + "Os próximos espectadores ainda tentam a placa de vídeo (foi a 2ª queda nesta sessão).",
            `${v.label} saiu da live: o H.264 para ele saiu da placa de vídeo e foi para o processador. Não há outro formato pela placa de vídeo para ele, `
            + "e o Telinha só codifica pelo processador com o VP9 escolhido na mão em \"Formato de vídeo\"",
            `${v.label} deixou de receber a transmissão (sem formato pela placa de vídeo)`
        ]);
        assert.equal(getLocalCaps().h264HwEncode, true, "a 2a queda nao desliga mais o H.264 da placa (regra do dono, 19/12)");
        assert.ok(!getLocalCaps().h264HwOff);

        // o proximo espectador ainda recebe o H.264 da placa (antes: recusado, "nogpu", ate reiniciar o Discord)
        seq++;
        const nextId = "enext";
        await connectViewer(rig, nextId, String(800_000_000_000_000_000n + BigInt(seq)), "next", { h264HwDecode: true });
        const streamsBefore = streamsTo(rig.room, nextId).length;
        rig.room.receive("watch", { op: "start" }, nextId);
        await turns();
        assert.equal(streamsTo(rig.room, nextId).length, streamsBefore + 1, "o stream foi para ele");
        assert.ok(rt.local?.viewers.has(nextId));
        assert.equal(sendPlanFor(nextId)?.codec, "h264");
        assert.deepEqual(repliesTo(rig.room, nextId).filter(r => r.op === "denied"), []);
        rig.room.receive("watch", { op: "stop" }, nextId);
        await turns();
        // daqui em diante o VP9 escolhido na mao: a unica forma de quem cai ir para o processador
        softwareByHand = true;
        pluginSettings.set("codec", "vp9");
    });

    test("com o VP9 escolhido na mao, a queda troca so ele para VP9 sem reconectar (setParameters recusado uma vez: troca na 2a tentativa)", async () => {
        const v = early.hand;
        let refusals = 0;
        v.sender.setParametersImpl = params => {
            if ((params.encodings[0] as { codec?: unknown; }).codec && refusals++ === 0) throw new DOMException("colidiu com outro setParameters", "InvalidStateError");
        };
        v.sender.stats = softStats();
        const since = logMark();
        await seconds(rig, 1);
        assert.equal(v.sender.encoding.codec, undefined, "a 1a tentativa foi recusada");
        rig.clock.tick(500);
        await turns();
        assert.deepEqual(v.sender.encoding.codec, { mimeType: "video/VP9", clockRate: 90000, sdpFmtpLine: "profile-id=0" }, "a 2a tentativa, 500 ms depois, passou");
        assert.equal(sendPlanFor(v.peerId)?.codec, "vp9", "renegociacoes futuras ja vao com VP9");
        assert.ok(rt.local?.viewers.has(v.peerId), "continua assistindo");
        assert.deepEqual(about(since(), v), [
            `O H.264 para ${v.label} está sendo codificado por software (OpenH264, 1920x1080), não pela placa de vídeo, e a imagem pode travar: `
            + `trocando para VP9 só para ${v.label} (VP9 escolhido na mão em "Formato de vídeo").`,
            `${v.label} agora recebe VP9 (trocado sem reconectar)`
        ]);

        // o Chromium ainda nao trocou (as estatisticas seguem em H.264): avisa a diferenca, sem cair de novo
        await seconds(rig, 3);
        // e nao reaplica os parametros: nada desse H.264 saiu do PC (pode ser o encoder travado, core/stuckEncoder.ts)
        assert.deepEqual(about(since(), v).slice(2), [`Codificando para ${v.label}: video/H264 (OpenH264) — esperado VP9`]);

        // outro espectador que cai: o Chromium troca logo, e 2 s depois o codec real e logado de novo; o VP9 nao e mais conferido
        const w = early.handvp9;
        w.sender.stats = softStats();
        await seconds(rig, 1);
        assert.equal(codecOf(w)?.mimeType, "video/VP9");
        w.sender.stats = videoSenderStats();
        await seconds(rig, 3);
        // o encoder agora e por software (libvpx): a degradationPreference troca para a dele (DEGRADATION_FOR)
        assert.deepEqual(about(since(), w).slice(2), [
            `Codificando para ${w.label}: video/VP9 (libvpx)`,
            `Envio para ${w.label}: 1080p 60 fps, até 20000 kbps, encoder por software: equilibra resolução e fps (num soluço os dois cedem um pouco)`
        ]);
        const calls = w.sender.getStatsCalls;
        await seconds(rig, 2);
        assert.ok(w.sender.getStatsCalls - calls <= 1, "so a leitura da qualidade automatica (1 a cada 2 s)");
        assert.equal(getLocalCaps().h264HwEncode, true, "as quedas nao desligam o H.264 da placa");
    });

    test("troca recusada duas vezes: avisa o que fazer (parar e assistir de novo) e nao tenta mais", async () => {
        const v = early.twice;
        v.sender.setParametersImpl = params => {
            if ((params.encodings[0] as { codec?: unknown; }).codec) throw new DOMException("recusado", "InvalidModificationError");
        };
        v.sender.stats = softStats({ omit: ["frameWidth", "frameHeight"] });
        const since = logMark();
        await seconds(rig, 1);
        rig.clock.tick(500);
        await turns();
        assert.equal(v.sender.encoding.codec, undefined);
        assert.deepEqual(about(since(), v), [
            `O H.264 para ${v.label} está sendo codificado por software (OpenH264, tamanho desconhecido), não pela placa de vídeo, e a imagem pode travar: `
            + `trocando para VP9 só para ${v.label} (VP9 escolhido na mão em "Formato de vídeo").`,
            `Não deu para trocar ${v.label} para VP9 (InvalidModificationError: recusado). Peça para ele parar de assistir e assistir de novo: vai receber VP9.`
        ]);
        await seconds(rig, 3);
        assert.equal(about(since(), v).filter(l => l.includes("trocando para")).length, 1, "uma vez por espectador");
    });

    test("VP9 nao negociado com o espectador: renegocia; sem resposta, o aviso diz isso (e com o VP9 na mao ele fica)", async () => {
        const v = early.nocodec;
        v.sender.params.codecs = negotiatedCodecs(DEFAULT_VIDEO_CODECS.filter(c => c.mimeType !== "video/VP9"));
        v.sender.stats = softStats({ omit: ["encoderImplementation"] });
        const since = logMark();
        await seconds(rig, 1);
        assert.equal(about(since(), v).length, 1, "esperando a resposta dele");
        await elapse(rig, RENEGOTIATE_MS);
        assert.equal(v.sender.encoding.codec, undefined);
        assert.deepEqual(about(since(), v).slice(-1), [
            `Não deu para trocar ${v.label} para VP9 (VP9 não foi negociado com ele). Peça para ele parar de assistir e assistir de novo: vai receber VP9.`
        ]);
        assert.ok(about(since(), v)[0].includes("(sem aceleração, 1920x1080)"), "sem nome do encoder");
    });

    test("espectador que para de assistir enquanto a troca espera a 2a tentativa: nada mais e tentado", async () => {
        const v = early.gone;
        let attempts = 0;
        v.sender.setParametersImpl = params => {
            if (!(params.encodings[0] as { codec?: unknown; }).codec) return;
            attempts++;
            throw new DOMException("recusado", "InvalidStateError");
        };
        v.sender.stats = softStats();
        const since = logMark();
        await seconds(rig, 1);
        assert.equal(attempts, 1);
        rig.room.receive("watch", { op: "stop" }, v.peerId);
        rig.clock.tick(500);
        await turns();
        assert.equal(attempts, 1, "sem 2a tentativa");
        assert.deepEqual(about(since(), v).filter(l => l.startsWith("Não deu")), []);
    });

    test("codec fixado em H.264: quem cai para software de verdade sai da live (o OpenH264 e o processador; e quem nao decodifica por hardware e avisado)", async () => {
        pluginSettings.set("codec", "h264");
        try {
            const v = early.fixed;
            v.sender.stats = softStats();
            const lines = fixedJoinLog;
            assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
            assert.ok(lines.includes(`Enviando para ${v.label}: codec H264 (fixado nas configurações)`));
            // fixado em H.264, este PC codifica na placa (sem placa o espectador seria recusado): o aviso e o do H.264 da placa
            assert.ok(lines.includes(`${v.label} decodifica H.264 por software: vai o H.264 da placa; se não abrir em 10 s, ele pede VP9; sem VP9 escolhido na mão em "Formato de vídeo", ele sai da live`));
            const since = logMark();
            await seconds(rig, 1);
            assert.equal(v.sender.encoding.codec, undefined, "sem troca");
            const out = about(since(), v);
            assert.equal(out.length, 4, out.join("\n"));
            assert.equal(out[0], `Codificando para ${v.label}: video/H264 (OpenH264)`);
            assert.match(out[1], /^O H\.264 para fixed \(efixed\) está sendo codificado por software \(OpenH264, 1920x1080\), não pela placa de vídeo, e a imagem pode travar\. Os próximos espectadores ainda tentam a placa de vídeo \(foi a \d+ª queda nesta sessão\)\.$/);
            assert.ok(!out.some(l => l.includes("Continua em H.264")), "o OpenH264 nao continua no ar");
            assert.ok(out[2].startsWith(`${v.label} saiu da live: o H.264 para ele saiu da placa de vídeo e foi para o processador.`), out[2]);
            assert.ok(!rt.local?.viewers.has(v.peerId), "saiu da live");
            assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
            // fora da live: nada mais e conferido para ele
            await seconds(rig, 2);
            assert.equal(about(since(), v).length, 4);
        } finally {
            pluginSettings.set("codec", "auto");
        }
    });

    test("estatisticas incompletas ou outro codec: o que da para logar, sem quebrar o tick", async () => {
        const vp8 = await watcher("vp8", { hw: false, stats: videoSenderStats({ mimeType: "video/VP8" }) });
        const bare = await watcher("bare", { hw: false, stats: videoSenderStats({ omit: ["encoderImplementation"] }) });
        const none = await watcher("none", { hw: false, stats: [] });
        const nocid = await watcher("nocid", { hw: false, stats: videoSenderStats({ omit: ["codecId"] }) });
        const broken = await watcher("broken", { hw: false });
        broken.sender.stats = () => Promise.reject(new Error("pc fechado"));
        const since = logMark();
        await seconds(rig, 2);
        const lines = since();
        assert.deepEqual(about(lines, vp8), [`Codificando para ${vp8.label}: video/VP8 (libvpx) — esperado VP9`]);
        assert.deepEqual(about(lines, bare), [`Codificando para ${bare.label}: video/VP9`]);
        for (const v of [none, nocid, broken]) assert.deepEqual(about(lines, v), [], "sem codec conhecido: nada a logar");
        // sem codec conhecido, continua conferindo a cada tick
        const calls = none.sender.getStatsCalls;
        await seconds(rig, 2);
        assert.ok(none.sender.getStatsCalls - calls >= 2);
    });

    test("espectador sem sender de video (a faixa saiu do transceiver): o tick pula ele", async () => {
        const v = await watcher("nosender", { hw: false, stats: videoSenderStats() });
        v.sender.track = null;
        const calls = v.sender.getStatsCalls;
        await seconds(rig, 2);
        assert.equal(v.sender.getStatsCalls, calls);
    });
});

describe("parametros de envio (applySenderParams)", () => {
    afterEach(() => {
        stopStreaming();
        rig.room.addStreamMode = "resolve";
    });

    /** Pede para assistir com o addStream segurado: o sender ja existe, os parametros so vao quando ele terminar. */
    async function held(name: string, hw = false) {
        rig.room.addStreamMode = "manual";
        const v = await watcher(name, { hw });
        return v;
    }

    /** A degradationPreference aplicada no envio. */
    const pref = (v: TestViewer) => (v.sender.params as { degradationPreference?: string; }).degradationPreference;

    test("degrau abaixo da captura: o log diz a reducao (em tamanho par)", async () => {
        await startStreaming(screenOptions({ quality: "720p60" }));
        const since = logMark();
        const v = await watcher("p720", { hw: false });
        assert.deepEqual(v.sender.encoding, { active: true, maxBitrate: 12_000_000, maxFramerate: 60, scaleResolutionDownBy: 1.5, priority: "high", networkPriority: "high" });
        assert.ok(about(since(), v).includes(`Envio para ${v.label}: 720p 60 fps, até 12000 kbps (captura 1920x1080 ÷1.5 = 1280x720), encoder por software: equilibra resolução e fps (num soluço os dois cedem um pouco)`));
        assert.equal(pref(v), "balanced", "VP9 e por software");
    });

    test("H.264 que o relato diz estar na placa de video: maintain-framerate-and-resolution, so depois de o video sair", async t => {
        // o H.264 automatico ja foi desligado pelas quedas acima (o esperado e software): fixado, e o relato decide
        pluginSettings.set("codec", "h264");
        t.after(() => pluginSettings.set("codec", "auto"));
        await startStreaming(screenOptions());
        const since = logMark();
        const v = await watcher("h264gpu", { hw: true });
        assert.equal(pref(v), "balanced");
        // a placa codifica, mas nada saiu ainda: nao mexe (pode ser o encoder travado, core/stuckEncoder.ts)
        v.sender.stats = gpuStats({ bytesSent: 0, framesEncoded: 0 });
        await seconds(rig, 2);
        assert.equal(pref(v), "balanced");
        v.sender.stats = gpuStats({ bytesSent: 50_000 });
        await seconds(rig, 2);
        assert.equal(pref(v), "maintain-framerate-and-resolution");
        assert.ok(about(since(), v).includes(`Envio para ${v.label}: 1080p 60 fps, até 20000 kbps, mantém resolução e fps (num soluço só a imagem perde nitidez)`));
    });

    test("Chromium sem \"maintain-framerate-and-resolution\": cai para \"maintain-framerate\" (a de antes) e nao tenta de novo", async t => {
        pluginSettings.set("codec", "h264");
        t.after(() => pluginSettings.set("codec", "auto"));
        await startStreaming(screenOptions({ quality: "720p60" }));
        const v = await held("oldchromium", true);
        const tried: (string | undefined)[] = [];
        v.sender.setParametersImpl = params => {
            const p = (params as { degradationPreference?: string; }).degradationPreference;
            tried.push(p);
            if (p === "maintain-framerate-and-resolution") throw new TypeError("The provided value 'maintain-framerate-and-resolution' is not a valid enum value of type RTCDegradationPreference.");
        };
        rig.room.settleStreams(true);
        await turns();
        assert.deepEqual(tried, ["balanced"], "o esperado e software (o H.264 automatico ja foi desligado)");
        const since = logMark();
        v.sender.stats = gpuStats({ bytesSent: 50_000 });
        await seconds(rig, 2);
        assert.deepEqual(tried, ["balanced", "maintain-framerate-and-resolution", "maintain-framerate"]);
        assert.deepEqual(about(since(), v).filter(l => l.startsWith("Envio para")), [
            `Envio para ${v.label}: degradationPreference recusado (TypeError: The provided value 'maintain-framerate-and-resolution' is not a valid enum value `
            + "of type RTCDegradationPreference.); 720p 60 fps, até 12000 kbps (captura 1920x1080 ÷1.5 = 1280x720) aplicado, com \"maintain-framerate\": "
            + "prioriza fps (o WebRTC pode reduzir a resolução sozinho)"
        ]);
        const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
        track.setSettings({ width: 1904, height: 1040 });
        await seconds(rig, 1);
        assert.deepEqual(tried, ["balanced", "maintain-framerate-and-resolution", "maintain-framerate", "maintain-framerate"], "direto na que ele aceitou");
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 1);
    });

    test("degradationPreference recusado (as duas): aplica sem nenhuma e nao tenta de novo nas proximas vezes", async () => {
        await startStreaming(screenOptions({ quality: "720p60" }));
        const v = await held("nodeg");
        const tried: boolean[] = [];
        v.sender.setParametersImpl = params => {
            tried.push("degradationPreference" in params);
            if ("degradationPreference" in params) throw new DOMException("degradationPreference not supported", "InvalidModificationError");
        };
        const since = logMark();
        rig.room.settleStreams(true);
        await turns();
        assert.deepEqual(tried, [true, true, false]);
        assert.equal(v.sender.encoding.maxBitrate, 12_000_000);
        assert.deepEqual(about(since(), v), [
            `Envio para ${v.label}: degradationPreference recusado (InvalidModificationError: degradationPreference not supported); `
            + "720p 60 fps, até 12000 kbps (captura 1920x1080 ÷1.5 = 1280x720) aplicado, sem preferência (o WebRTC escolhe)"
        ]);

        // a captura mudou de tamanho: reaplica direto sem degradationPreference
        const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
        track.setSettings({ width: 1904, height: 1040 });
        await seconds(rig, 1);
        assert.deepEqual(tried, [true, true, false, false]);

        // e se agora falhar, so avisa (sem tentar com/sem de novo)
        v.sender.setParametersImpl = () => {
            throw new DOMException("closed", "InvalidStateError");
        };
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 1);
        assert.ok(about(since(), v).includes(`setParameters falhou para ${v.label}: InvalidStateError: closed`));
    });

    test("setParameters recusado com e sem degradationPreference: avisa, e a proxima avaliacao tenta de novo", async () => {
        await startStreaming(screenOptions());
        const v = await held("noparams");
        let refuse = true;
        v.sender.setParametersImpl = () => {
            if (refuse) throw new DOMException("busy", "InvalidStateError");
        };
        const since = logMark();
        rig.room.settleStreams(true);
        await turns();
        assert.equal(v.sender.setCalls.length, 0);
        assert.deepEqual(about(since(), v), [`setParameters falhou para ${v.label}: InvalidStateError: busy`]);

        refuse = false;
        await seconds(rig, 2);
        assert.equal(v.sender.setCalls.length, 1);
        assert.ok(about(since(), v).includes(`Envio para ${v.label}: 1080p 60 fps, até 20000 kbps, encoder por software: equilibra resolução e fps (num soluço os dois cedem um pouco)`));
    });

    test("sender ainda sem encodings: o encodings[0] e criado com os parametros do degrau", async () => {
        await startStreaming(screenOptions());
        const v = await held("noenc");
        v.sender.params.encodings = [];
        rig.room.settleStreams(true);
        await turns();
        assert.deepEqual(v.sender.encoding, { maxBitrate: 20_000_000, maxFramerate: 60, scaleResolutionDownBy: 1, priority: "high", networkPriority: "high" });
    });

    test("sem sender de video quando a midia fica pronta: avisa que os parametros nao foram aplicados", async () => {
        await startStreaming(screenOptions());
        const v = await held("lost");
        v.sender.track = null;
        const since = logMark();
        rig.room.settleStreams(true);
        await turns();
        assert.deepEqual(about(since(), v), [`Sem RTCRtpSender de vídeo para ${v.label}; parâmetros de envio não aplicados`]);
    });
});

describe("captura que muda de tamanho (checkCaptureSize)", () => {
    afterEach(() => stopStreaming());

    test("a escala de algum espectador muda: reaplica em tamanho par; o log sai no maximo 1x a cada 10 s", async () => {
        await seconds(rig, 10); // a linha "A captura mudou" de um teste anterior ja saiu do intervalo de 10 s
        await startStreaming(screenOptions({ quality: "720p60" }));
        const v = await watcher("rs", { hw: false });
        const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
        assert.equal(v.sender.encoding.scaleResolutionDownBy, 1.5);
        const since = logMark();

        track.setSettings({ width: 1904, height: 1040 });
        await seconds(rig, 1);
        const scale = v.sender.encoding.scaleResolutionDownBy!;
        const size = scaledSize(1904, 1040, scale);
        assert.notEqual(scale, 1.5);
        assert.deepEqual([size.height, size.width % 2, size.height % 2], [720, 0, 0], `1904x1040 ÷${scale} = ${size.width}x${size.height}`);
        const resized = "A captura mudou de 1920x1080 para 1904x1040: recalculando a redução de resolução dos espectadores "
            + "(em tamanho par, para a placa de vídeo continuar codificando H.264)";
        // (o teste anterior teve uma mudanca omitida pelo limite de 10 s: a linha diz quantas)
        const lines = since().filter(l => l.startsWith("A captura mudou"));
        assert.equal(lines.length, 1);
        assert.ok(lines[0].startsWith(resized), lines[0]);

        // de volta ao tamanho anterior em menos de 10 s: reaplica, sem outra linha no log
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 1);
        assert.equal(v.sender.encoding.scaleResolutionDownBy, 1.5);
        assert.equal(since().filter(l => l.startsWith("A captura mudou")).length, 1);

        // mesmo tamanho no tick seguinte: nada
        const calls = v.sender.setCalls.length;
        await seconds(rig, 1);
        assert.equal(v.sender.setCalls.length, calls);
    });

    test("o aviso de 2K numa captura menor, na barra, acompanha o tamanho da janela (sem esperar outra publicacao)", async () => {
        await startStreaming(screenOptions({ quality: "1440p60" }));
        const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
        await turns();
        assert.equal(getState().local?.sizeNote, "2K escolhido, a tela tem 1080p: enviando 1080p");

        // cresceu para 2560x1440: o 2K vale de novo, o aviso some no tick (sem ninguem assistindo, nada mais publica)
        track.setSettings({ width: 2560, height: 1440 });
        await seconds(rig, 1);
        assert.equal(getState().local?.sizeNote, undefined);

        // voltou a 1080p: o aviso volta
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 1);
        assert.equal(getState().local?.sizeNote, "2K escolhido, a tela tem 1080p: enviando 1080p");
    });

    test("a escala nao muda (degrau na resolucao da captura) ou ninguem assiste: nada a reaplicar", async () => {
        await startStreaming(screenOptions());
        const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
        const since = logMark();
        track.setSettings({ width: 1600, height: 900 });
        await seconds(rig, 1);

        const v = await watcher("rs2", { hw: false });
        const calls = v.sender.setCalls.length;
        track.setSettings({ width: 1904, height: 1040 });
        await seconds(rig, 1);
        assert.equal(v.sender.setCalls.length, calls, "1080p60 numa captura menor que 1080p: sempre escala 1");
        assert.deepEqual(since().filter(l => l.startsWith("A captura mudou")), []);
    });
});

describe("qualidade automatica: o inicio da banda e o soluco da internet (0.2.10)", () => {
    before(() => {
        pluginSettings.set("autoQuality", true);
    });

    after(() => {
        stopStreaming();
        pluginSettings.set("autoQuality", false);
    });

    /** Uma renegociacao com o SDP do outro lado (video que enviamos no mid 1): o x-google-start-bitrate que foi aplicado. */
    async function renegotiate(v: TestViewer): Promise<string | undefined> {
        const pc = rig.room.peers.get(v.peerId) as unknown as FakeRTCPeerConnection;
        const t = pc.getTransceivers().find(x => x.sender === v.sender)!;
        t.mid = "1";
        const sdp = ["v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=mid:1", "a=rtpmap:96 VP9/90000", ""].join("\r\n");
        await pc.setRemoteDescription({ type: "offer", sdp });
        return /x-google-start-bitrate=(\d+)/.exec(pc.descriptionCalls.at(-1)!.description!.sdp!)?.[1];
    }

    test("o x-google-start-bitrate e o mesmo (4000) em toda renegociacao, antes e depois de o degrau mudar, assistindo ou nao", async () => {
        await startStreaming(screenOptions());
        const v = await watcher("bw", { hw: false });
        new EncoderSim({ availableKbps: 500 }).attach(v.sender);
        assert.deepEqual(sendPlanFor(v.peerId)?.bitrate, { startKbps: 4000, maxKbps: 20_000 });
        assert.equal(await renegotiate(v), "4000");
        // caminho estreito: depois da carencia de 20 s e mais 14 s de banda curta, desce
        await seconds(rig, 40);
        assert.equal(getState().local?.autoQuality?.viewers[v.peerId]?.level, "720p60");
        assert.equal(v.sender.encoding.scaleResolutionDownBy, 1.5);
        assert.deepEqual(sendPlanFor(v.peerId)?.bitrate, { startKbps: 4000, maxKbps: 20_000 }, "o inicio nao acompanha o degrau (mudar reinicia a estimativa)");
        assert.equal(await renegotiate(v), "4000");

        // quem nao assiste tambem leva a banda (sem codec): uma m-section sem ela no meio reiniciaria a estimativa depois
        const idle = await connectViewer(rig, "eidle", "820000000000000001", "idle");
        assert.deepEqual(sendPlanFor("eidle"), { codec: null, h264Profile: null, bitrate: { startKbps: 4000, maxKbps: 20_000 }, label: "idle (eidle)" });
        assert.ok(idle);
        stopStreaming();
        assert.deepEqual(sendPlanFor(v.peerId)?.bitrate, { startKbps: 4000, maxKbps: 20_000 }, "sem transmitir: o teto maior");
    });

    test("soluco de 10 s (perda, RTT e banda no chao) e o estimador voltando: o degrau nao muda e o envio fica em maintain-framerate-and-resolution", async () => {
        await startStreaming(screenOptions());
        // H.264 na placa de video (NVENC): a preferencia que nao encolhe nem derruba o fps (DEGRADATION_FOR); o H.264
        // automatico ja foi desligado pelas quedas dos testes acima: fixado
        pluginSettings.set("codec", "h264");
        const v = await watcher("hiccup", { hw: true });
        const link = { targetKbps: 16_000, rtxKbps: 0, lossPct: 0, rttMs: 30, jitterMs: 2, naksPerSecond: 0, plisPerSecond: 0, keyframesPerSecond: 0, qp: 28, pacerMs: 2 };
        const sim = new EncoderSim({ availableKbps: 20_000, kbps: 16_000, link, mimeType: "video/H264", implementation: NVENC, powerEfficient: true }).attach(v.sender);
        await seconds(rig, 40);
        const calls = v.sender.setCalls.length;
        const since = logMark();
        sim.set({ availableKbps: 1500, kbps: 1400, link: { ...link, lossPct: 5, rttMs: 150, pacerMs: 180 } });
        await seconds(rig, 10);
        for (const kbps of [2000, 2600, 3200, 3800, 6000, 12_000, 20_000]) {
            sim.set({ availableKbps: kbps, kbps: Math.min(kbps * 0.95, 16_000), link });
            await seconds(rig, 4);
        }
        await seconds(rig, 60);
        assert.equal(getState().local?.autoQuality?.viewers[v.peerId]?.level, "1080p60");
        assert.deepEqual(since().filter(l => l.startsWith("Qualidade automática:")), []);
        assert.equal(v.sender.setCalls.length, calls, "nenhum setParameters novo: nem resolucao nem fps mudaram");
        assert.equal((v.sender.params as { degradationPreference?: string; }).degradationPreference, "maintain-framerate-and-resolution");
        assert.equal(v.sender.encoding.scaleResolutionDownBy, 1);
        assert.equal(v.sender.encoding.maxFramerate, 60);
        pluginSettings.set("codec", "auto");
    });

    test("o encoder relatado e de outro tipo que o esperado: reaplica com a preferencia dele (uma linha no log)", async () => {
        await startStreaming(screenOptions());
        const v = await watcher("vp9gpu", { hw: false });
        assert.equal((v.sender.params as { degradationPreference?: string; }).degradationPreference, "balanced", "VP9: esperado por software");
        const since = logMark();
        // uma placa que codifica VP9 (powerEfficientEncoder): na placa
        v.sender.stats = videoSenderStats({ mimeType: "video/VP9", encoderImplementation: "MediaFoundationVideoEncodeAccelerator (NVIDIA VP9 Encoder MFT)", powerEfficientEncoder: true, framesEncoded: 60, bytesSent: 50_000 });
        await seconds(rig, 2);
        assert.equal((v.sender.params as { degradationPreference?: string; }).degradationPreference, "maintain-framerate-and-resolution");
        assert.ok(about(since(), v).includes(`Envio para ${v.label}: 1080p 60 fps, até 20000 kbps, mantém resolução e fps (num soluço só a imagem perde nitidez)`));
        const calls = v.sender.setCalls.length;
        await seconds(rig, 4);
        assert.equal(v.sender.setCalls.length, calls, "uma vez");
    });
});

describe("tipo de conexao com o espectador (connectionInfo)", () => {
    test("par de candidatos escolhido: mesma rede, internet direta ou servidor TURN, com o RTT", async () => {
        const pc = await connectViewer(rig, "cinfo", "810000000000000081", "cinfo");
        assert.equal(await connectionInfo("ninguem"), null, "sem conexao");

        pc.stats = videoSenderStats({ currentRoundTripTime: 0.0123 });
        assert.equal(await connectionInfo("cinfo"), "Conexão direta, na mesma rede · 12 ms");
        pc.stats = videoSenderStats({ localCandidateType: "srflx" });
        assert.equal(await connectionInfo("cinfo"), "Conexão direta pela internet (P2P) · 20 ms");
        pc.stats = videoSenderStats({ localCandidateType: "srflx", remoteCandidateType: "relay" });
        assert.equal(await connectionInfo("cinfo"), "Conexão por servidor intermediário (TURN) · 20 ms");
    });

    test("sem par escolhido no transporte: usa o par nomeado que deu certo; sem nenhum, 'Conectando…'", async () => {
        const stats = (patch: (s: StatsEntry[]) => void) => {
            const s = videoSenderStats();
            patch(s);
            return s;
        };
        const entry = (s: StatsEntry[], id: string) => s.find(e => e.id === id)!;
        const pc = rig.room.peers.get("cinfo") as unknown as { stats: StatsEntry[]; };

        pc.stats = stats(s => delete entry(s, "T01").selectedCandidatePairId);
        assert.equal(await connectionInfo("cinfo"), "Conexão direta, na mesma rede · 20 ms");
        pc.stats = stats(s => entry(s, "T01").selectedCandidatePairId = "CP99");
        assert.equal(await connectionInfo("cinfo"), "Conexão direta, na mesma rede · 20 ms", "id do par que nao esta no relatorio");
        pc.stats = stats(s => delete entry(s, "CP01").currentRoundTripTime);
        assert.equal(await connectionInfo("cinfo"), "Conexão direta, na mesma rede", "sem RTT");
        pc.stats = stats(s => {
            delete entry(s, "T01").selectedCandidatePairId;
            entry(s, "CP01").state = "in-progress";
        });
        assert.equal(await connectionInfo("cinfo"), "Conectando…");
        pc.stats = [];
        assert.equal(await connectionInfo("cinfo"), "Conectando…");
    });
});
