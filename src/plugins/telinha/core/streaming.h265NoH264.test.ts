/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// H.265 no envio num Discord sem H.264 no sender (1.0.9269 no Windows, sem o OpenH264), no AUTOMATICO: o H.265 da placa vai
// sem reserva H.264 (so o VP9 logo depois na negociacao). Regra do dono (19/12): no meio da live, sem outro formato pela
// placa, quem assiste SAI da live (aviso dos dois lados) em vez de ir sozinho para o VP9 por software; com o VP9 escolhido
// na mao em "Formato de vídeo", ele vai para o VP9. A culpa do H.265 (noteHwOnlySendFailure) segue como sempre.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.h265NoH264.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import { pluginSettings } from "@test/fakes/vencord";
import { type FakeMediaStreamTrack, negotiatedCodecs, rtpCapabilities, videoSenderStats } from "@test/fakes/webrtc";
import { connectViewer, createRig, destroyRig, enterCall, logMark, removalsFrom, repliesTo, screenOptions, seconds, type StreamingRig, turns, videoSenderOf } from "@test/helpers/wpb-streaming";

import { getLocalCaps, NO_GPU_SEND_TEXT, setH264HwProbing, setH265ProbeOk } from "./codec";
import { rt } from "./context";
import { noGpuSendText, onCodecRequest, sendPlanFor, startStreaming, stopStreaming } from "./streaming";
import { h265ProbeRecord, resetHwOnlySendFailuresForTests } from "./stuckEncoder";

const NVENC_HEVC = "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)";
const H265_SEND = "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST";
const OK = "30 pacotes de 30 quadros";
const AT = new Date(2026, 10, 2, 9, 0).getTime();
const vcodec = (mimeType: string, sdpFmtpLine?: string): RTCRtpCodec => ({ mimeType, clockRate: 90000, ...(sdpFmtpLine ? { sdpFmtpLine } : {}) });
/** O sender desse Discord: sem nenhum H.264. */
const SENDER = [vcodec("video/VP8"), vcodec("video/AV1", "level-idx=5;profile=0;tier=0"), vcodec("video/VP9", "profile-id=0"), vcodec("video/H265", H265_SEND)];
const RECEIVER = [vcodec("video/VP8"), vcodec("video/H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"), vcodec("video/VP9", "profile-id=0"), vcodec("video/H265", H265_SEND)];
/** O fim da linha do log da 1a falha do H.265 na sessao. */
const FIRST = "só este espectador sai do H.265 (1ª falha nesta sessão: os próximos continuam recebendo H.265); desliga de vez só se falhar de novo";
const NO_GPU_TAIL = ". Não há outro formato pela placa de vídeo para ele, e o Telinha só codifica pelo processador com o VP9 escolhido na mão em \"Formato de vídeo\"";

let rig: StreamingRig;
let seq = 0;

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtpCapabilities.sender = { ...rtpCapabilities.sender, video: SENDER };
            rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: RECEIVER };
            rtc.mediaCapabilities.hwEncode = ["h265"];
            rtc.mediaCapabilities.hwDecode = ["42001f", "h265"];
            pluginSettings.load({ codec: "auto", hwH265Probe: { at: AT, env: {}, verdict: "ok", detail: OK, codec: "hvc1.1.6.L123.B0" } });
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h265ProbeOk; i++) await turns(1);
    assert.equal(getLocalCaps().h265ProbeOk, true, "o H.265 salvo deste ambiente vale");
    assert.equal(getLocalCaps().h264HwEncode, false, "este Discord nao oferece H.264");
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
    await startStreaming(screenOptions());
});

after(async () => {
    stopStreaming();
    await destroyRig(rig);
});

// cada teste comeca no automatico, com o H.265 ok e nenhuma falha dele nesta sessao (a 2a o desligaria de vez)
beforeEach(() => {
    pluginSettings.set("codec", "auto");
    setH265ProbeOk(true);
    resetHwOnlySendFailuresForTests();
    pluginSettings.set("hwH265Probe", { at: AT, env: {}, verdict: "ok", detail: OK, codec: "hvc1.1.6.L123.B0" });
    rt.lastError = null;
});

/** Um espectador novo (H.265 na placa) que pede para assistir, no automatico: recebe H.265 sem reserva H.264. */
async function watcher(name: string) {
    seq++;
    const peerId = `n${name}`;
    const pc = await connectViewer(rig, peerId, String(850_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: true, hwDecode: { v: 1, h265: true } });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    sender.params.codecs = negotiatedCodecs(SENDER);
    const v = { peerId, label: `${name} (${peerId.slice(0, 6)})`, sender };
    assert.deepEqual([sendPlanFor(peerId)?.codec, sendPlanFor(peerId)?.h264Profile], ["h265", null], "H.265 sem reserva H.264");
    return v;
}

/** O VP9 escolhido na mao em "Formato de vídeo" daqui em diante (os envios ja no ar continuam no H.265 decidido antes). */
const vp9ByHand = () => pluginSettings.set("codec", "vp9");

const h265Stats = (over: Parameters<typeof videoSenderStats>[0] = {}) => videoSenderStats({
    mimeType: "video/H265", codecFmtp: H265_SEND, encoderImplementation: NVENC_HEVC, powerEfficientEncoder: true, framesEncoded: 600,
    bytesSent: 900_000, frameWidth: 1920, frameHeight: 1080, ...over
});
const vp9Stats = () => videoSenderStats({ mimeType: "video/VP9", encoderImplementation: "libvpx", powerEfficientEncoder: false, framesEncoded: 900, bytesSent: 1_500_000 });

/** Ele saiu da live: sem envio, o stream tirado, o "denied" com o motivo e o aviso na barra. */
function assertLeft(v: { peerId: string; label: string; }, why: string) {
    assert.ok(!rt.local?.viewers.has(v.peerId), "saiu da live");
    assert.equal(sendPlanFor(v.peerId)?.codec, null, "nenhum envio para ele");
    assert.equal(removalsFrom(rig.room, v.peerId).length, 1, "o stream foi tirado dele");
    assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
    assert.equal(rt.lastError, `${v.label.split(" ")[0]} saiu da live: ${why}. Para ele assistir pelo processador, escolha VP9 em "Formato de vídeo".`);
}

test("H.265 fora da placa (powerEfficientEncoder false) sem reserva H.264: ele sai da live em vez de ir para o VP9; a 1a falha nao marca o H.265", async () => {
    const v = await watcher("fora");
    v.sender.stats = h265Stats({ powerEfficientEncoder: false, encoderImplementation: "?" });
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.some(l => l.startsWith(`O H.265 para ${v.label} não está sendo codificado pela placa de vídeo (?) — no momento: `) && l.endsWith(`: ${FIRST}.`)), lines.join("\n"));
    assert.ok(lines.includes(`${v.label} saiu da live: o H.265 para ele saiu da placa de vídeo${NO_GPU_TAIL}`), lines.join("\n"));
    assert.ok(!lines.some(l => l.includes("trocando para")), lines.join("\n"));
    assertLeft(v, "o H.265 para ele saiu da placa de vídeo");
    assert.equal(v.sender.encoding.codec, undefined, "nenhuma troca de codec");
    await turns();
    assert.equal(h265ProbeRecord()?.verdict, "ok", "uma falha so: nada salvo");
    const next = await watcher("depoisfora");
    assert.ok(rt.local?.viewers.has(next.peerId), "os proximos ainda recebem H.265");
});

test("sem reserva H.264 e com a captura impar (fora da placa, ou o WebRTC no VP9): ele sai da live pelo tamanho, sem culpa do H.265 (o par: os testes ao lado)", async () => {
    const off = await watcher("foraimpar");
    const swap = await watcher("trocouimpar");
    let swapped = false;
    swap.sender.stats = () => (swapped ? vp9Stats() : h265Stats());
    const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
    const cause = "a tela está em 1920x1079, e a placa de vídeo só aceita tamanho par";
    try {
        track.setSettings({ width: 1920, height: 1079 });
        await seconds(rig, 7);
        off.sender.stats = h265Stats({ powerEfficientEncoder: false, encoderImplementation: "?" });
        await seconds(rig, 2);
        assertLeft(off, cause);

        rt.lastError = null;
        const since = logMark();
        swapped = true;
        await seconds(rig, 2);
        assertLeft(swap, `${cause}, e o WebRTC passou o envio para VP9, pelo processador`);
        assert.ok(since().some(l => l.startsWith(`O H.265 para ${swap.label} saiu do ar: o WebRTC trocou sozinho para VP9 porque ${cause}; `
            + "não é defeito da placa de vídeo, o H.265 continua ligado. No momento: ")), since().join("\n"));
        await turns();
        assert.ok(!(pluginSettings.get("hwH265Probe") as { suspect?: unknown; }).suspect, "nada salvo");
        assert.equal(getLocalCaps().h265ProbeOk, true);
    } finally {
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 6);
    }
});

test("com o VP9 escolhido na mao: o H.265 fora da placa vai para o VP9 so para ele, sem reconectar", async () => {
    const v = await watcher("foramao");
    vp9ByHand();
    v.sender.stats = h265Stats({ powerEfficientEncoder: false, encoderImplementation: "?" });
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.some(l => l.startsWith(`O H.265 para ${v.label} não está sendo codificado pela placa de vídeo (?) — no momento: `)
        && l.endsWith(`: ${FIRST}; trocando para VP9 só para ${v.label}.`)), lines.join("\n"));
    assert.equal(v.sender.encoding.codec?.mimeType, "video/VP9", "trocado com setParameters");
    assert.equal(sendPlanFor(v.peerId)?.codec, "vp9");
    assert.ok(rt.local?.viewers.has(v.peerId), "continua assistindo");
    assert.equal(rt.lastError, null);
});

test("o WebRTC trocou sozinho do H.265 para o VP9 (o processador): culpa do H.265, e sem o VP9 na mao ele sai da live; com ele, fica no VP9", async () => {
    const v = await watcher("trocou");
    const w = await watcher("trocoumao");
    let swapped = false;
    v.sender.stats = () => (swapped ? vp9Stats() : h265Stats());
    await seconds(rig, 2);
    const since = logMark();
    swapped = true;
    await seconds(rig, 2);
    const lines = since();
    const blamed = `O H.265 para ${v.label} saiu do ar: o WebRTC trocou sozinho para VP9 (o encoder H.265 da placa de vídeo falhou). `
        + "Só este espectador sai do H.265 (1ª falha nesta sessão: os próximos continuam recebendo H.265); desliga de vez só se falhar de novo.";
    assert.ok(lines.some(l => l.startsWith(`${blamed} No momento: `)), lines.join("\n"));
    const why = "o H.265 para ele saiu da placa de vídeo e o WebRTC passou o envio para VP9, pelo processador";
    assert.ok(lines.includes(`${v.label} saiu da live: ${why}${NO_GPU_TAIL}`), lines.join("\n"));
    assertLeft(v, why);

    // com o VP9 escolhido na mao, o VP9 no ar vale: ele continua, tratado como o VP9 (culpa do H.265 do mesmo jeito)
    rt.lastError = null;
    vp9ByHand();
    let swappedW = false;
    w.sender.stats = () => (swappedW ? vp9Stats() : h265Stats());
    await seconds(rig, 2);
    const sinceW = logMark();
    swappedW = true;
    await seconds(rig, 2);
    const linesW = sinceW();
    assert.ok(linesW.some(l => l.startsWith(`O H.265 para ${w.label} saiu do ar: o WebRTC trocou sozinho para VP9`)), linesW.join("\n"));
    assert.ok(!linesW.some(l => l.includes("saiu da live")), linesW.join("\n"));
    assert.ok(rt.local?.viewers.has(w.peerId), "continua assistindo");
    assert.equal(sendPlanFor(w.peerId)?.codec, "vp9");
    assert.equal(rt.lastError, null);
});

test("quem assiste nao decodificou o H.265 e pediu VP9: sem reserva H.264 pela placa, ele sai da live; com o VP9 na mao, vai para o VP9", async () => {
    const v = await watcher("naodecod");
    const w = await watcher("naodecodmao");
    for (const x of [v, w]) {
        let frames = 0;
        x.sender.stats = () => h265Stats({ sourceFrames: (frames += 60), sourceFps: 60 });
    }
    await seconds(rig, 2);
    const since = logMark();
    onCodecRequest(v.peerId, { codec: "vp9" });
    await turns();
    const lines = since();
    assert.ok(lines.includes(`${v.label} não decodificou nenhum quadro do vídeo em H.265 e pediu VP9. Não conta como queda do H.265 deste PC (pode ser o decodificador dele).`),
        lines.join("\n"));
    assert.ok(lines.includes(`${v.label} saiu da live: ele não conseguiu abrir o vídeo em H.265${NO_GPU_TAIL}`), lines.join("\n"));
    assertLeft(v, "ele não conseguiu abrir o vídeo em H.265");
    assert.equal(getLocalCaps().h265ProbeOk, true, "o H.265 deste PC continua");

    rt.lastError = null;
    vp9ByHand();
    const sinceW = logMark();
    onCodecRequest(w.peerId, { codec: "vp9" });
    await turns();
    assert.ok(sinceW().includes(`${w.label} não decodificou nenhum quadro do vídeo em H.265 e pediu VP9: trocando para VP9 só para ${w.label}. `
        + "Não conta como queda do H.265 deste PC (pode ser o decodificador dele)."));
    assert.equal(w.sender.encoding.codec?.mimeType, "video/VP9");
    assert.ok(rt.local?.viewers.has(w.peerId));
    assert.equal(rt.lastError, null);
});

// por ultimo: para a transmissao do arquivo
test("live nova com o \"travou\" do H.265 salvo (num Discord sem H.264, o unico formato pela placa): nem comeca, com o botao para testar de novo", async () => {
    stopStreaming();
    pluginSettings.set("hwH265Probe", { at: AT, env: {}, verdict: "broken", detail: "o encoder da placa de vídeo travou numa transmissão em H.265", codec: "hvc1.1.6.L123.B0", source: "stream", v: 2 });
    setH265ProbeOk(false);
    const text = NO_GPU_SEND_TEXT("o H.265 da placa travou neste PC em 02/11, e este Discord não oferece H.264. Dá para testar a placa de novo pelo botão "
        + "\"Tentar a placa de vídeo de novo\" nas configurações do Telinha");
    try {
        // antes, a live comecava (o H.265 travado nao conta como h264HwStuck) e cada espectador era recusado
        assert.equal(noGpuSendText(), text);
        await assert.rejects(startStreaming(screenOptions()), { message: text });
        assert.equal(rt.local, null, "nada no ar");
        assert.equal(rt.lastError, text);
        // uma sonda segurando a placa (ex.: o teste do botao rodando): so por enquanto, nao bloqueia
        setH264HwProbing(true);
        assert.equal(noGpuSendText(), null);
        setH264HwProbing(false);
        // com o VP9 escolhido na mao (o processador), comeca; com a live no ar, isto nao vale (so live nova)
        vp9ByHand();
        assert.equal(noGpuSendText(), null);
        await startStreaming(screenOptions());
        assert.ok(rt.local, "no ar com o VP9 na mao");
        pluginSettings.set("codec", "auto");
        assert.equal(noGpuSendText(), null, "so live nova");
    } finally {
        setH264HwProbing(false);
        pluginSettings.set("codec", "auto");
    }
});
