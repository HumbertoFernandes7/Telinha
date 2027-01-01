/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// AV1 de ponta a ponta no envio (core/streaming.ts → sendTo → chooseCodec → sendPlanFor → tick), com este PC (uma RTX 40)
// codificando 42001f, 640032 e AV1 Main na placa, o WebRtcAV1HWEncode ligado nesta partida, o AV1 fixado (ele e so manual)
// e as sondas ja "ok". Cada espectador recebe o que a presenca dele permite (AV1 so com caps.hwDecode.av1). No ar, o AV1
// nunca fica por software: o libaom no lugar da placa (o VideoEncoderSoftwareFallbackWrapper do WebRTC) tira o espectador
// do AV1 na hora. A culpa e do codec DE FATO no ar: um AV1 que trava ou sai da placa marca o AV1, nunca o H.264. Uma falha
// sem travar (o libaom, ou o WebRTC trocou sozinho) so tira aquele espectador; so a 2a da sessao desliga o AV1 de vez
// (noteHwOnlySendFailure). Um envio que trava desliga na hora.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.av1.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import { changeStreamQuality } from "@plugins/telinha/actions";
import { pluginSettings } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, type FakeMediaStreamTrack, negotiatedCodecs, rtpCapabilities, videoSenderStats } from "@test/fakes/webrtc";
import { connectViewer, createRig, destroyRig, enterCall, logMark, repliesTo, screenOptions, seconds, type StreamingRig, turns, videoSenderOf } from "@test/helpers/wpb-streaming";

import { getLocalCaps, setAv1HwFeature, setAv1ProbeOk, setH264HighProbeOk, setH264HwStuck } from "./codec";
import { rt, setLastError } from "./context";
import { formatOffHardwareContext, H264_STALL_MS, onCodecRequest, sendPlanFor, startStreaming, stopStreaming } from "./streaming";
import { av1ProbeRecord, highProbeRecord, noteHwOnlySendFailure, resetHwOnlySendFailuresForTests, STUCK_NOTICE_AV1, stuckEncoderDiagnostics, stuckRecord } from "./stuckEncoder";

const NVENC_AV1 = "MediaFoundationVideoEncodeAccelerator (NVIDIA AV1 Encoder MFT)";
const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";
const AV1_SEND = "level-idx=5;profile=0;tier=0";
const fmtp = (profile: string) => `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`;
const VIDEO: RTCRtpCodec[] = [...DEFAULT_VIDEO_CODECS, { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: fmtp("640032") }];
const BOTH = { v: 1, h264High: true, av1: true };
const OK = "30 pacotes de 30 quadros";
const AT = new Date(2026, 10, 2, 9, 0).getTime();

let rig: StreamingRig;
let seq = 0;

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtpCapabilities.sender = { ...rtpCapabilities.sender, video: VIDEO };
            rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: VIDEO };
            rtc.mediaCapabilities.hwEncode = ["42001f", "640032", "av1"];
            rtc.mediaCapabilities.hwDecode = ["42001f", "640032", "av1"];
            setAv1HwFeature(true);
            pluginSettings.load({
                codec: "av1",
                hwH264Probe: { at: AT, env: {}, verdict: "ok", detail: OK },
                hwH264HighProbe: { at: AT, env: {}, verdict: "ok", detail: OK, profile: "640032" },
                hwAv1Probe: { at: AT, env: {}, verdict: "ok", detail: OK, codec: "av01.0.05M.08" }
            });
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().av1ProbeOk; i++) await turns(1);
    assert.equal(getLocalCaps().av1ProbeOk, true, "o AV1 salvo deste ambiente vale");
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
    await startStreaming(screenOptions());
    assert.equal(rt.lastError, null, "este PC pronto para o AV1: nenhum aviso");
});

after(async () => {
    stopStreaming();
    await destroyRig(rig);
});

// cada teste comeca com a placa, as sondas e o recurso ok (os de falha marcam o AV1 ou travam a placa nesta sessao)
beforeEach(() => {
    setH264HwStuck(false);
    setH264HighProbeOk(true);
    setAv1ProbeOk(true);
    setAv1HwFeature(true);
    pluginSettings.set("codec", "av1");
    resetHwOnlySendFailuresForTests();
    pluginSettings.set("hwAv1Probe", { at: AT, env: {}, verdict: "ok", detail: OK, codec: "av01.0.05M.08" });
});

/** O log da 1a falha do AV1 na sessao: so aquele espectador sai. */
const STALLED = "o envio parou (sem vídeo para o espectador): o AV1 fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa)";
const FIRST = "só este espectador sai do AV1 (1ª falha nesta sessão: os próximos continuam recebendo AV1); desliga de vez só se falhar de novo";
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

async function watcher(name: string, hwDecode?: unknown, h264HwDecode = true) {
    seq++;
    const peerId = `p${name}`;
    const pc = await connectViewer(rig, peerId, String(850_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode, hwDecode });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    sender.params.codecs = negotiatedCodecs(VIDEO);
    return { peerId, label: `${name} (${peerId.slice(0, 6)})`, sender };
}

const plan = (peerId: string) => ({ ...sendPlanFor(peerId), bitrate: undefined, label: undefined });
const av1Stats = (over: Parameters<typeof videoSenderStats>[0] = {}) => videoSenderStats({
    mimeType: "video/AV1", codecFmtp: `${AV1_SEND};x-google-max-bitrate=8000`, encoderImplementation: NVENC_AV1, powerEfficientEncoder: true, framesEncoded: 600,
    bytesSent: 900_000, frameWidth: 1920, frameHeight: 1080, ...over
});
const h264Stats = (frames = 900) => videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: frames, bytesSent: 1_500_000 });

test("AV1 fixado: so para quem anuncia AV1 na placa (com o High de reserva); a versao de antes recebe o High; o log diz o codec e o porque", async () => {
    const since = logMark();
    const both = await watcher("ambos", BOTH);
    const old = await watcher("antes", { v: 1, h264High: true, h265: true });
    const lines = since();
    assert.deepEqual(plan(both.peerId), { codec: "av1", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
    assert.deepEqual(plan(old.peerId), { codec: "h264", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
    assert.ok(lines.includes(`Enviando para ${both.label}: codec AV1 (fixado nas configurações (AV1 por hardware nos dois lados: este PC codifica AV1 na placa, `
        + "com a sonda do AV1 ok, e o espectador decodifica AV1 na placa; reserva H.264 perfil 640032/42001f))"), lines.join("\n"));
    assert.ok(lines.some(l => l.startsWith(`Enviando para ${old.label}: codec H264 (AV1 fixado nas configurações, mas o espectador não anuncia AV1 por hardware `)), lines.join("\n"));
    assert.ok(stuckEncoderDiagnostics().includes("AV1 fixado ligado (só com quem anuncia AV1 por hardware)"));
});

test("no automatico, nunca AV1 (nem com tudo ok): o High de antes", async () => {
    pluginSettings.set("codec", "auto");
    const v = await watcher("auto", BOTH);
    assert.deepEqual(plan(v.peerId), { codec: "h264", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
});

test("Codificando para: o AV1 negociado, com o nivel e o perfil (sem os x-google-*), na placa", async () => {
    const v = await watcher("codifica", BOTH);
    v.sender.stats = av1Stats();
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.includes(`Codificando para ${v.label}: video/AV1 (${AV1_SEND}) (${NVENC_AV1}, hardware)`), lines.join("\n"));
    assert.equal(plan(v.peerId).codec, "av1");
    assert.equal(av1ProbeRecord()?.verdict, "ok", "nada marcado");
});

test("o libaom no lugar da placa (powerEfficientEncoder false), 1a falha da sessao: sai do AV1 na hora para a reserva H.264, sem reconectar; nada salvo, o proximo ainda recebe AV1", async () => {
    const v = await watcher("libaom", BOTH);
    v.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom" });
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.some(l => l.startsWith(`O AV1 para ${v.label} não está sendo codificado pela placa de vídeo (libaom) — no momento: 1920x1080, `)
        && l.includes(`: ${FIRST}; `) && l.endsWith(`trocando para H264 só para ${v.label}.`)), lines.join("\n"));
    const warn = lines.find(l => l.includes("— no momento:")) ?? "";
    assert.ok(!warn.includes("(ímpar)") && !warn.includes("trocou há"), warn);
    assert.match(warn, /nível 1080p60, \d+ s no ar, 600 quadros/);
    await turns();
    assert.equal(plan(v.peerId).codec, "h264");
    assert.equal(v.sender.encoding.codec?.mimeType, "video/H264", "trocado com setParameters");
    assert.equal(av1ProbeRecord()?.verdict, "ok", "uma falha so: nada salvo");
    assert.equal(getLocalCaps().av1ProbeOk, true);
    assert.equal(stuckRecord(), null, "o H.264 nao fica marcado");
    assert.equal(highProbeRecord()?.verdict, "ok");
    const next = await watcher("depoislibaom", BOTH);
    assert.equal(plan(next.peerId).codec, "av1", "o proximo espectador ainda recebe AV1");
});

test("o libaom de novo na mesma sessao (2a falha): offHw salvo com o contexto da 2a (ate 300 caracteres, com a marca da confirmacao); os proximos vao no High", async () => {
    const a = await watcher("libaom1", BOTH);
    a.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom" });
    await seconds(rig, 2);
    assert.equal(av1ProbeRecord()?.verdict, "ok");
    // mais de 15 s depois: outra falha, nao a mesma
    await seconds(rig, 16);
    const b = await watcher("libaom2", BOTH);
    assert.equal(plan(b.peerId).codec, "av1");
    b.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom" });
    const since = logMark();
    await seconds(rig, 2);
    assert.ok(since().some(l => l.startsWith(`O AV1 para ${b.label} não está sendo codificado pela placa de vídeo (libaom)`)
        && l.includes(": é a 2ª falha do AV1 nesta sessão: o AV1 fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa); ")));
    await turns();
    const saved = av1ProbeRecord()?.detail ?? "";
    assert.ok(saved.startsWith(`AV1 saiu da placa (libaom) p/ ${b.label}: 1920x1080, `) && saved.endsWith(" [2ª falha nesta sessão]") && saved.length <= 300
        && !saved.includes("(ímpar)"), saved);
    assert.equal(av1ProbeRecord()?.verdict, "offHw", "software e nao travou: o botao da placa limpa");
    assert.equal(av1ProbeRecord()?.source, "stream");
    assert.equal(getLocalCaps().av1ProbeOk, false);
    assert.equal(stuckRecord(), null, "o H.264 nao fica marcado");
    const next = await watcher("depoislibaom2", BOTH);
    assert.equal(plan(next.peerId).codec, "h264", "o AV1 desligado: os proximos vao no High");
});

test("o libaom (2a falha da sessao): o aviso e o detalhe salvo trazem o tamanho, o nivel e o tempo no ar, e o detalhe sobrevive a releitura", async () => {
    // a 1a falha do AV1 nesta sessao ja aconteceu: esta confirma e salva
    assert.equal(noteHwOnlySendFailure("av1", "o AV1 para outro saiu da placa (libaom)", "offHw"), "first");
    await seconds(rig, 16);
    const v = await watcher("par", BOTH);
    v.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom", framesEncoded: 7800 });
    const since = logMark();
    await seconds(rig, 2);
    const warn = since().find(l => l.includes("— no momento:")) ?? "";
    assert.match(warn, /— no momento: 1920x1080, .*nível 1080p60, \d+ s no ar, 7800 quadros: é a 2ª falha do AV1 nesta sessão: o AV1 fica desligado/, warn);
    const saved = av1ProbeRecord()?.detail ?? "";
    assert.ok(saved.includes("1920x1080") && !saved.includes("(ímpar)") && saved.includes("7800 quadros") && saved.length <= 300, saved);
    assert.equal(av1ProbeRecord()?.verdict, "offHw");
});

test("o libaom com a captura impar: vai para a reserva sem culpa do AV1 (nem contado: a falha seguinte no par ainda e a 1a)", async () => {
    const v = await watcher("impar", BOTH);
    const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
    try {
        track.setSettings({ width: 1917, height: 1079 });
        await seconds(rig, 7);
        v.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom", frameWidth: 1917, frameHeight: 1079, framesEncoded: 7800 });
        const since = logMark();
        await seconds(rig, 2);
        const warn = since().find(l => l.includes("— no momento:")) ?? "";
        assert.match(warn, /— no momento: 1917x1079 \(ímpar\), captura tela 1917x1079, .*7800 quadros: a tela está em 1917x1079, e a placa de vídeo só aceita tamanho par; não é defeito/, warn);
        assert.equal(plan(v.peerId).codec, "h264");
        assert.equal(av1ProbeRecord()?.verdict, "ok");
        assert.ok(!(pluginSettings.get("hwAv1Probe") as { suspect?: unknown; }).suspect, "nada salvo");
        assert.equal(getLocalCaps().av1ProbeOk, true);
    } finally {
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 6);
    }
    assert.equal(noteHwOnlySendFailure("av1", "o AV1 para outro saiu da placa (libaom)", "offHw"), "first");
});

test("formatOffHardwareContext: impar + troca de nivel recente; par sem troca nao diz ímpar nem trocou há; pecas ausentes somem", () => {
    assert.equal(formatOffHardwareContext({
        width: 1917, height: 1079, sourceWidth: 1917, sourceHeight: 1079, sourceKind: "window", level: "1080p60", levelChangedAgoMs: 3000, upMs: 130_000, framesEncoded: 7800
    }), "1917x1079 (ímpar), captura janela 1917x1079, nível 1080p60 (trocou há 3 s), 2 min 10 s no ar, 7800 quadros");
    const even = formatOffHardwareContext({ width: 1920, height: 1080, level: "1080p60", levelChangedAgoMs: null, limitation: "cpu" });
    assert.equal(even, "1920x1080, nível 1080p60, limitação cpu");
    assert.equal(formatOffHardwareContext({ sourceWidth: 1219, sourceHeight: 800, sourceKind: "window", sentWidth: 1220, sentHeight: 800 }), "captura janela 1219x800 (sai 1220x800)");
    assert.equal(formatOffHardwareContext({ width: 1920, height: 1080, limitation: "none" }), "1920x1080");
    assert.equal(formatOffHardwareContext({}), "");
});

test("o libaom sem o powerEfficientEncoder (so o nome): tambem sai do AV1 (1a falha: nada salvo)", async () => {
    const v = await watcher("libaomnome", BOTH);
    v.sender.stats = av1Stats({ omit: ["powerEfficientEncoder"], encoderImplementation: "libaom" });
    await seconds(rig, 2);
    await turns();
    assert.equal(plan(v.peerId).codec, "h264");
    assert.equal(av1ProbeRecord()?.verdict, "ok");
});

test("o libaom no ar e a troca para a reserva H.264 recusada nas 2 tentativas: sem o VP9 na mao, ele sai da live (o libaom e o processador)", async () => {
    const v = await watcher("libaomfalha", BOTH);
    let attempts = 0;
    v.sender.setParametersImpl = params => {
        if (!(params.encodings[0] as { codec?: unknown; }).codec) return;
        attempts++;
        throw new DOMException("recusado", "InvalidModificationError");
    };
    v.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom" });
    const since = logMark();
    await seconds(rig, 2);
    rig.clock.tick(500);
    await turns();
    assert.equal(attempts, 2, "as 2 tentativas, 500 ms entre elas");
    assert.ok(!rt.local?.viewers.has(v.peerId), "saiu da live");
    assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
    const lines = since().filter(l => l.includes(v.label));
    assert.ok(lines.includes(`Não deu para trocar ${v.label} para H264 (InvalidModificationError: recusado), e o encoder no ar é o do processador.`), lines.join("\n"));
    assert.ok(!lines.some(l => l.includes("Peça para ele parar de assistir")), "nao fica no libaom esperando ele assistir de novo");
    assert.ok(lines.some(l => l.startsWith(`${v.label} saiu da live: o AV1 para ele saiu da placa de vídeo, e a troca para H.264 não deu certo.`)), lines.join("\n"));
    assert.ok(rt.lastError?.startsWith("libaomfalha saiu da live: o AV1 para ele saiu da placa de vídeo, e a troca para H.264 não deu certo."), rt.lastError ?? "sem aviso");
    setLastError(null);
});

/**
 * Uma live so com este espectador (os dos testes de antes nao seguram a troca de qualidade), o libaom no ar e a troca para a
 * reserva H.264: a 1a tentativa recusada e a 2a esperando o setParameters (`fail` o recusa depois).
 */
async function pendingSwitch(name: string) {
    stopStreaming();
    await startStreaming(screenOptions());
    const v = await watcher(name, BOTH);
    let attempts = 0;
    let reject!: (e: Error) => void;
    v.sender.setParametersImpl = params => {
        if (!(params.encodings[0] as { codec?: unknown; }).codec) return;
        if (++attempts === 1) throw new DOMException("recusado", "InvalidModificationError");
        return new Promise<void>((_, no) => { reject = no; });
    };
    v.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom" });
    await seconds(rig, 2);
    rig.clock.tick(500);
    await turns();
    assert.equal(attempts, 2, "a 2a tentativa esperando o setParameters");
    return { v, fail: () => reject(new DOMException("recusado", "InvalidModificationError")) };
}

test("a qualidade muda enquanto a 2a tentativa da troca do libaom espera: a falha dela depois nao tira o espectador do envio novo", async () => {
    const { v, fail } = await pendingSwitch("libaomqual");
    const before = rt.local;
    await changeStreamQuality("720p30");
    assert.notEqual(rt.local, before, "capturou de novo");
    assert.ok(rt.local?.viewers.has(v.peerId), "um envio novo e saudavel para ele");
    const since = logMark();
    fail();
    await turns();
    assert.ok(rt.local?.viewers.has(v.peerId), "continua no envio novo");
    assert.equal(plan(v.peerId).codec, "av1", "o envio novo, decidido de novo");
    assert.ok(!repliesTo(rig.room, v.peerId).some(r => r.op === "denied"), "nao saiu da live");
    assert.ok(!since().some(l => l.includes(`${v.label} saiu da live`) || l.includes(`Não deu para trocar ${v.label}`)), since().join("\n"));
    assert.equal(rt.lastError, null);
});

test("\"Parar transmissão\" enquanto a 2a tentativa da troca do libaom espera: a falha dela depois nao recusa ninguem nem avisa na barra", async () => {
    const { v, fail } = await pendingSwitch("libaomparou");
    stopStreaming();
    const since = logMark();
    fail();
    await turns();
    assert.ok(!repliesTo(rig.room, v.peerId).some(r => r.op === "denied"), "nenhum \"nogpu\" depois de parar");
    assert.ok(!since().some(l => l.includes(`${v.label} saiu da live`)), since().join("\n"));
    assert.equal(rt.lastError, null);
    // a transmissao dos proximos testes
    await startStreaming(screenOptions());
});

test("com o VP9 escolhido na mao, a troca do libaom recusada so avisa (o processador vale): ele continua", async () => {
    const v = await watcher("libaommao", BOTH);
    v.sender.setParametersImpl = params => {
        if ((params.encodings[0] as { codec?: unknown; }).codec) throw new DOMException("recusado", "InvalidModificationError");
    };
    v.sender.stats = av1Stats({ powerEfficientEncoder: false, encoderImplementation: "libaom" });
    const since = logMark();
    await seconds(rig, 1);
    pluginSettings.set("codec", "vp9");
    try {
        rig.clock.tick(500);
        await turns();
        assert.ok(rt.local?.viewers.has(v.peerId), "continua assistindo");
        assert.ok(!repliesTo(rig.room, v.peerId).some(r => r.op === "denied"));
        assert.ok(since().includes(`Não deu para trocar ${v.label} para H264 (InvalidModificationError: recusado). Peça para ele parar de assistir e assistir de novo: vai receber H264.`));
    } finally {
        pluginSettings.set("codec", "av1");
    }
});

test("decisao AV1 com o VP9 no ar: sem quadros ou pela placa (powerEfficientEncoder true), espera; o libvpx soltando quadros, sem o VP9 na mao, sai da live", async () => {
    const v = await watcher("vp9noar", BOTH);
    v.sender.stats = videoSenderStats({ mimeType: "video/VP9", framesEncoded: 0 });
    await seconds(rig, 2);
    assert.ok(rt.local?.viewers.has(v.peerId), "sem quadros: continua");
    v.sender.stats = videoSenderStats({ mimeType: "video/VP9", encoderImplementation: "MediaFoundationVideoEncodeAccelerator (Intel VP9)", powerEfficientEncoder: true, framesEncoded: 600 });
    await seconds(rig, 3);
    assert.ok(rt.local?.viewers.has(v.peerId), "o VP9 pela placa: continua");
    assert.equal(plan(v.peerId).codec, "av1", "nada mudou no envio");
    assert.ok(!repliesTo(rig.room, v.peerId).some(r => r.op === "denied"));
    v.sender.stats = videoSenderStats({ mimeType: "video/VP9", framesEncoded: 60 });
    await seconds(rig, 2);
    assert.ok(!rt.local?.viewers.has(v.peerId), "o libvpx: saiu da live");
    assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
    setLastError(null);
});

test("o outro lado nao negociou AV1 (H.264 no ar, o AV1 nem na lista negociada): o envio vira a reserva; nada fica marcado", async () => {
    pluginSettings.set("hwAv1Probe", { at: AT, env: {}, verdict: "ok", detail: OK, codec: "av01.0.05M.08" });
    const v = await watcher("semav1", BOTH);
    v.sender.params.codecs = negotiatedCodecs(VIDEO.filter(c => c.mimeType !== "video/AV1"));
    v.sender.stats = h264Stats(600);
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.includes(`${v.label} não negociou AV1: o vídeo para ele vai em H264 (a reserva); nada fica marcado neste PC`), lines.join("\n"));
    assert.deepEqual(plan(v.peerId), { codec: "h264", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
    assert.equal(av1ProbeRecord()?.verdict, "ok");
    assert.equal(getLocalCaps().av1ProbeOk, true);
});

test("o WebRTC trocou do AV1 para o H.264 (ou o AV1 so presente na lista negociada): culpa do AV1, sem o registro do H.264; a 1a so tira o espectador, a 2a salva travou", async () => {
    const v = await watcher("trocou", BOTH);
    let n = 0;
    v.sender.stats = () => (n++ < 2 ? av1Stats() : h264Stats());
    const since = logMark();
    await seconds(rig, 4);
    const lines = since();
    assert.ok(lines.some(l => l.startsWith(`O AV1 para ${v.label} saiu do ar: o WebRTC trocou sozinho para H264 (o encoder AV1 da placa de vídeo falhou). ${capitalize(FIRST)}. No momento: `)), lines.join("\n"));
    await turns();
    assert.equal(av1ProbeRecord()?.verdict, "ok", "uma falha so: nada salvo");
    assert.equal(stuckRecord(), null);
    assert.equal(plan(v.peerId).codec, "h264");

    await seconds(rig, 16);
    const w = await watcher("presente", BOTH);
    assert.equal(plan(w.peerId).codec, "av1", "o proximo ainda recebe AV1");
    const h264First = VIDEO.filter(c => c.mimeType === "video/H264").concat(VIDEO.filter(c => c.mimeType !== "video/H264"));
    w.sender.params.codecs = negotiatedCodecs(h264First);
    w.sender.stats = h264Stats(300);
    const since2 = logMark();
    await seconds(rig, 2);
    assert.ok(since2().some(l => l.startsWith(`O AV1 para ${w.label} saiu do ar: o WebRTC trocou sozinho para H264`) && l.includes("É a 2ª falha do AV1 nesta sessão")),
        "a presenca na lista, nunca a posicao");
    await turns();
    assert.equal(av1ProbeRecord()?.verdict, "broken", "a 2a falha confirma");
    assert.equal(av1ProbeRecord()?.source, "stream");
    assert.equal(stuckRecord(), null);
});

test("quem assiste nao decodificou o AV1 e pediu VP9: vai a reserva H.264 so para ele; nada fica marcado neste PC", async () => {
    pluginSettings.set("hwAv1Probe", { at: AT, env: {}, verdict: "ok", detail: OK, codec: "av01.0.05M.08" });
    const v = await watcher("naodecod", BOTH);
    let frames = 0;
    v.sender.stats = () => av1Stats({ sourceFrames: (frames += 60), sourceFps: 60 });
    await seconds(rig, 2);
    const since = logMark();
    onCodecRequest(v.peerId, { codec: "vp9" });
    await turns();
    const lines = since();
    assert.ok(lines.includes(`${v.label} não decodificou nenhum quadro do vídeo em AV1 e pediu VP9: trocando para H264 só para ${v.label}. `
        + "Não conta como queda do AV1 deste PC (pode ser o decodificador dele)."), lines.join("\n"));
    assert.equal(plan(v.peerId).codec, "h264");
    assert.equal(getLocalCaps().av1ProbeOk, true);
});

test("AV1 com o Baseline da placa de reserva (o espectador decodifica H.264 por software) fora da placa antes de soltar algo (checkStall): envio parado grava na hora (sem a contagem leve), vai o H.264 Baseline da placa", async () => {
    const v = await watcher("semres", { v: 1, av1: true }, false);
    assert.deepEqual(plan(v.peerId), { codec: "av1", h264Profile: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
    let source = 0;
    v.sender.stats = () => videoSenderStats({ mimeType: "video/AV1", powerEfficientEncoder: false, encoderImplementation: "libaom", framesEncoded: 0, bytesSent: 0, sourceFrames: (source += 60), sourceFps: 60 });
    const since = logMark();
    await seconds(rig, H264_STALL_MS / 1000 + 2);
    const lines = since();
    assert.ok(lines.some(l => l.includes(`, fora da placa de vídeo: ${STALLED}`) && l.endsWith(`trocando para H264 só para ${v.label}.`)), lines.join("\n"));
    assert.equal(plan(v.peerId).codec, "h264", "o automatico sem o AV1: H.264 Baseline da placa");
    assert.equal(stuckRecord(), null);
    await turns();
    assert.equal(av1ProbeRecord()?.verdict, "offHw", "envio parado: grava na hora, na 1a vez");
    assert.equal(av1ProbeRecord()?.source, "stream");
    assert.equal(getLocalCaps().av1ProbeOk, false);
});

test("AV1 por software abaixo de 270p parado (checkStall): o libaom e de proposito, nao e a placa; nada marcado, mas so este espectador vai para o H.264", async () => {
    pluginSettings.set("hwAv1Probe", { at: AT, env: {}, verdict: "ok", detail: OK, codec: "av01.0.05M.08" });
    const v = await watcher("pequeno", BOTH);
    assert.equal(plan(v.peerId).codec, "av1");
    let source = 0;
    v.sender.stats = () => videoSenderStats({
        mimeType: "video/AV1", powerEfficientEncoder: false, encoderImplementation: "libaom", framesEncoded: 0, bytesSent: 0, frameWidth: 426, frameHeight: 240,
        sourceFrames: (source += 60), sourceFps: 60
    });
    const since = logMark();
    await seconds(rig, H264_STALL_MS / 1000 + 2);
    const lines = since();
    assert.ok(lines.some(l => l.includes("240p, abaixo de 270p o AV1 por software é de propósito") && l.includes("nada fica marcado")), lines.join("\n"));
    assert.ok(!lines.some(l => l.includes("a placa de vídeo travou") || l.includes("fora da placa de vídeo")), lines.join("\n"));
    assert.ok(lines.some(l => l.endsWith(`trocando para H264 só para ${v.label}.`)), lines.join("\n"));
    await turns();
    assert.equal(plan(v.peerId).codec, "h264", "o libaom parado deixaria o espectador no preto: vai a reserva H.264");
    assert.equal(av1ProbeRecord()?.verdict, "ok", "o AV1 nao leva a culpa");
    assert.equal(stuckRecord(), null);
    assert.equal(getLocalCaps().av1ProbeOk, true);
    assert.equal(rt.lastError, null);
});

test("o AV1 decidido: o libaom abaixo de 270p, soltando quadros, continua no ar, sem culpa; acima disso vai para a reserva e fica na live enquanto o libaom ainda aparece", async () => {
    const small = await watcher("miudo", BOTH);
    const full = await watcher("inteiro", BOTH);
    const libaom = { powerEfficientEncoder: false, encoderImplementation: "libaom" };
    let frames = 600;
    small.sender.stats = () => av1Stats({ ...libaom, frameWidth: 426, frameHeight: 240, framesEncoded: (frames += 60) });
    full.sender.stats = () => av1Stats({ ...libaom, framesEncoded: (frames += 60) });
    await seconds(rig, 6);
    await turns();
    assert.deepEqual([small, full].map(v => [rt.local!.viewers.has(v.peerId), plan(v.peerId).codec]), [[true, "av1"], [true, "h264"]]);
    assert.equal(small.sender.encoding.codec, undefined, "nenhuma troca de codec");
    assert.equal(getLocalCaps().av1ProbeOk, true, "1 falha so, a do inteiro");
    assert.equal(rt.lastError, null);
    // os testes seguintes sao de um envio sem outro saudavel ao lado (otherSendHealthy)
    for (const v of [small, full]) rig.room.receive("watch", { op: "stop" }, v.peerId);
    await turns();
});

test("um envio em AV1 que trava (nada sai, o encoder da placa): contido; marca o AV1, nunca o H.264; o aviso diz que da proxima vez vai sem o AV1", async () => {
    pluginSettings.set("hwAv1Probe", { at: AT, env: {}, verdict: "ok", detail: OK, codec: "av01.0.05M.08" });
    const v = await watcher("travaav1", BOTH);
    assert.equal(plan(v.peerId).codec, "av1");
    let source = 0;
    v.sender.stats = () => videoSenderStats({
        mimeType: "video/AV1", framesEncoded: 0, bytesSent: 0, sourceFrames: (source += 60), sourceFps: 60,
        // com o nome: a placa abriu o encoder e ele parou (sem nome ele nem abriu: streaming.gpuOnly.test.ts)
        encoderImplementation: NVENC_AV1, powerEfficientEncoder: true, omit: ["frameWidth", "frameHeight"]
    });
    const since = logMark();
    await seconds(rig, H264_STALL_MS / 1000 + 2);
    const lines = since();
    assert.ok(lines.some(l => l.includes(`O encoder AV1 para ${v.label} não codificou nenhum quadro`)
        && l.includes(`: a placa de vídeo travou com AV1. O envio para ${v.label} fica como está até o Discord reiniciar `)
        && l.endsWith("O AV1 fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa); nesta sessão, os próximos espectadores ficam de fora (a não ser com VP9 escolhido na mão em \"Formato de vídeo\").")), lines.join("\n"));
    assert.equal(rt.lastError, STUCK_NOTICE_AV1);
    assert.equal(plan(v.peerId).codec, "av1", "contido: nada troca o codec");
    await turns();
    assert.equal(stuckRecord(), null);
    assert.equal(av1ProbeRecord()?.verdict, "broken");
    assert.equal(av1ProbeRecord()?.detail, "o encoder da placa de vídeo travou numa transmissão em AV1");
});

test("AV1 fixado sem o WebRtcAV1HWEncode nesta partida: a transmissao avisa na barra por que vai no Automatico; ninguem recebe AV1", async () => {
    stopStreaming();
    setAv1HwFeature(false);
    const since = logMark();
    await startStreaming(screenOptions());
    const why = "o AV1 da placa de vídeo ainda não está ligado nesta partida do Discord (reinicie o Discord)";
    assert.equal(rt.lastError, `O formato de vídeo está fixado em AV1, mas ${why}. A transmissão vai no Automático.`);
    assert.ok(since().includes(`warn: O formato de vídeo está fixado em AV1, mas ${why}: esta transmissão vai no automático (o AV1 nunca vai por software)`.slice(6)));
    const v = await watcher("semrecurso", BOTH);
    assert.deepEqual([plan(v.peerId).codec, plan(v.peerId).h264Profile], ["h264", "640032"], "o High do automatico, nunca AV1");
    pluginSettings.set("codec", "auto");
    stopStreaming();
    await startStreaming(screenOptions());
    assert.equal(rt.lastError, null, "sem o AV1 fixado: nada a dizer");
});
