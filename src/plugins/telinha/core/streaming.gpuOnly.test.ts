/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O que vem junto com a lista curta (core/sdp.ts → GPU_ONLY_LIST) no envio (core/streaming.ts): o plano de cada envio, o
// codec que o outro lado nao oferece, o envio que fica mudo no meio (checkMuted), a placa cheia (o 13o envio) e a troca de
// codec por uma renegociacao (switchByOffer). Este PC codifica 42001f, 640032 e H.265 na placa, com o H.265 fixado.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.gpuOnly.test.ts

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { getState } from "@plugins/telinha/store";
import { pluginSettings } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, EncoderSim, type FakeMediaStreamTrack, type FakeRTCPeerConnection, negotiatedCodecs, rtpCapabilities } from "@test/fakes/webrtc";
import { AUDIO, sdpOf, videoCodecsOf, videoSection, without } from "@test/helpers/chromiumSdp";
import {
    connectViewer, createRig, destroyRig, elapse, enterCall, logMark, removalsFrom, repliesTo, screenOptions, seconds, type StreamingRig, turns, videoSenderOf
} from "@test/helpers/wpb-streaming";

import { getLocalCaps, setH264HighProbeOk, setH264HwStuck, setH265ProbeOk } from "./codec";
import { rt } from "./context";
import { isContained } from "./peerConnection";
import { scaledSize } from "./quality/levels";
import { setGpuOnlyListForTests } from "./sdp";
import { H264_STALL_MS, MUTED_MS, onCodecRequest, RENEGOTIATE_MS, sendPlanFor, startStreaming, stopStreaming } from "./streaming";
import { h265ProbeRecord, highProbeRecord, resetHwOnlySendFailuresForTests, stuckInThisSession, stuckRecord } from "./stuckEncoder";

const NVENC_HEVC = "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)";
const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";
const fmtp = (profile: string) => `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`;
const H265_CODEC: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" };
const H264_HIGH: RTCRtpCodec = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: fmtp("640032") };
const H264_BASELINE: RTCRtpCodec = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: fmtp("42001f") };
const VIDEO = [...DEFAULT_VIDEO_CODECS, H264_HIGH, H265_CODEC];
const BOTH = { v: 1, h264High: true, h265: true };
const AT = new Date(2026, 10, 2, 9, 0).getTime();
const OK = "30 pacotes de 30 quadros";
const H265_OK = { at: AT, env: {}, verdict: "ok", detail: OK, codec: "hvc1.1.6.L123.B0" };
const MUTED_S = MUTED_MS / 1000;

let rig: StreamingRig;
let seq = 0;

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtpCapabilities.sender = { ...rtpCapabilities.sender, video: VIDEO };
            rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: VIDEO };
            rtc.mediaCapabilities.hwEncode = ["42001f", "640032", "h265"];
            rtc.mediaCapabilities.hwDecode = ["42001f", "640032", "h265"];
            pluginSettings.load({
                hwH264Probe: { at: AT, env: {}, verdict: "ok", detail: OK }, hwH264HighProbe: { at: AT, env: {}, verdict: "ok", detail: OK, profile: "640032" }, hwH265Probe: H265_OK
            });
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h265ProbeOk; i++) await turns(1);
    assert.equal(getLocalCaps().h265ProbeOk, true);
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
});

after(async () => {
    await destroyRig(rig);
});

beforeEach(async () => {
    setH264HwStuck(false);
    setH264HighProbeOk(true);
    setH265ProbeOk(true);
    resetHwOnlySendFailuresForTests();
    pluginSettings.set("hwH265Probe", H265_OK);
    pluginSettings.set("codec", "h265");
    await startStreaming(screenOptions());
});

afterEach(async () => {
    setGpuOnlyListForTests(null);
    stopStreaming();
    await turns();
});

/** Um espectador recebendo, com o video saindo pela placa (`sim`) e so o codec dele na lista negociada. */
async function watcher(name: string, hwDecode: unknown = BOTH, rates: Partial<EncoderSim["rates"]> = {}) {
    seq++;
    const peerId = `g${name}`;
    const pc = await connectViewer(rig, peerId, String(840_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: true, hwDecode });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    const h265 = sendPlanFor(peerId)?.codec === "h265";
    sender.params.codecs = negotiatedCodecs(h265 ? [H265_CODEC] : [H264_HIGH, H264_BASELINE]);
    const sim = new EncoderSim({ mimeType: h265 ? "video/H265" : "video/H264", implementation: h265 ? NVENC_HEVC : NVENC, powerEfficient: true, ...rates });
    // a rede responde as checagens do ICE a cada 2,5 s, como no Chromium
    sender.stats = () => sim.stats().map(s => (s.type === "candidate-pair" ? { ...s, responsesReceived: Math.floor(performance.now() / 2500) } : s));
    return { name, peerId, pc, sender, sim, label: `${name} (${peerId.slice(0, 6)})`, contained: () => isContained(pc as unknown as RTCPeerConnection) };
}
type Viewer = Awaited<ReturnType<typeof watcher>>;

/** O encoder para de soltar quadros, com a captura andando. */
const mute = (v: Viewer) => v.sim.set({ fps: 0, kbps: 0 });
const suspect = () => (pluginSettings.get("hwH265Probe") as { suspect?: unknown; }).suspect;
const RESTART = "volta depois que você reiniciar o Discord (feche por completo e abra de novo).";

describe("o plano de cada envio", () => {
    test("segue a decisão do envio, não a configuração de agora; o VP9 na mão nunca; a chave desliga tudo", async () => {
        const a = await watcher("placa");
        const old = await watcher("antiga", null);
        assert.deepEqual([a, old].map(v => [sendPlanFor(v.peerId)?.codec, sendPlanFor(v.peerId)?.gpuOnly]), [["h265", true], ["h264", true]]);
        pluginSettings.set("codec", "vp9");
        const hand = await watcher("mao");
        assert.deepEqual([sendPlanFor(hand.peerId)?.codec, sendPlanFor(hand.peerId)?.gpuOnly], ["vp9", undefined]);
        assert.equal(sendPlanFor(a.peerId)?.gpuOnly, true, "o que já estava pela placa continua");
        setGpuOnlyListForTests(false);
        assert.equal(sendPlanFor(a.peerId)?.gpuOnly, undefined);
        assert.equal(sendPlanFor("ninguem")?.gpuOnly, undefined);
    });
});

describe("o outro lado não oferece o codec decidido", () => {
    /** A resposta dele com estes codecs, na conexao de verdade (peerConnection.ts). */
    const answer = (pc: FakeRTCPeerConnection, lines: Parameters<typeof videoSection>[0]) => {
        pc.transceivers.forEach(t => { if (t.sender.track?.kind === "video") t.mid = "1"; });
        return pc.setRemoteDescription({ type: "answer", sdp: sdpOf(AUDIO, videoSection(lines)) });
    };

    test("nada da placa em comum: o envio sai antes de a resposta valer, com o motivo dos dois lados; nada marcado", async () => {
        const v = await watcher("semnada");
        const other = await watcher("vizinho");
        let removedBefore = -1;
        v.pc.setRemoteDescriptionImpl = () => void (removedBefore = removalsFrom(rig.room, v.peerId).length);
        const since = logMark();
        await answer(v.pc, { lines: without("H265", "H264", "AV1") });
        assert.equal(removedBefore, 1, "antes de o Chromium aplicar");
        assert.ok(!rt.local!.viewers.has(v.peerId) && rt.local!.viewers.has(other.peerId));
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
        assert.equal(getState().lastError, "semnada saiu da live: ele não negociou H.265. Para ele assistir pelo processador, escolha VP9 em \"Formato de vídeo\".");
        assert.ok(since().some(l => l.startsWith(`${v.label} saiu da live: ele não negociou H.265. `)));
        assert.ok(!suspect());
        // ja saiu: uma outra descricao nao repete nada
        await answer(v.pc, { lines: without("H265", "H264", "AV1") });
        assert.equal(removalsFrom(rig.room, v.peerId).length, 1);
    });

    test("sem o H.265 mas com o H.264 da placa (a reserva): fica, e o Chromium só recebe o H.264", async () => {
        const v = await watcher("reserva");
        await answer(v.pc, { lines: without("H265") });
        assert.ok(rt.local!.viewers.has(v.peerId));
        assert.deepEqual(videoCodecsOf(v.pc.remoteDescription!.sdp!), ["H264 1 640032", "H264 1 42001f"]);
    });
});

describe("envio mudo no meio (checkMuted)", () => {
    test(`H.265 que para por ${MUTED_S} s com a captura andando: só ele é contido, 1 falha contada, nada marcado, os outros e os próximos seguem`, async () => {
        const v = await watcher("parou");
        const other = await watcher("segue");
        await seconds(rig, 3);
        const since = logMark();
        mute(v);
        await seconds(rig, MUTED_S - 1);
        assert.equal(v.contained(), false, "ainda não");
        await seconds(rig, 1);
        assert.equal(v.contained(), true);
        assert.equal(other.contained(), false);
        assert.equal(removalsFrom(rig.room, v.peerId).length, 0, "não desmonta");
        assert.equal(v.sender.encoding.codec, undefined, "não troca o codec");
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "stuck" });
        assert.equal(getState().lastError, `O vídeo para parou parou e só ${RESTART}`);
        assert.ok(suspect(), "a 1ª falha fica como suspeita");
        assert.deepEqual([getLocalCaps().h265ProbeOk, h265ProbeRecord()?.verdict, getLocalCaps().h264HwStuck ?? false, stuckRecord()], [true, "ok", false, null]);
        const lines = since().filter(l => l.startsWith(`O H.265 para ${v.label} parou no meio: nada novo saiu em 6 s, com a conexão no ar e a captura entregando quadros (`));
        assert.equal(lines.length, 1, since().join("\n"));
        assert.match(lines[0], /; só este espectador sai do H\.265 \(1ª falha nesta sessão.* falhar de novo\): só este envio fica parado\. .* A placa não fica marcada como travada\.$/);
        // depois de contido, mais nada
        await seconds(rig, 20);
        assert.equal(since().filter(l => l.includes("parou no meio")).length, 1);
        const next = await watcher("proximo");
        assert.equal(sendPlanFor(next.peerId)?.codec, "h265");
    });

    test("vários que param juntos (a placa reiniciou): uma falha só, e o aviso cita todos", async () => {
        const vs = [await watcher("Ana"), await watcher("Beto"), await watcher("Caio")];
        await seconds(rig, 3);
        vs.forEach(mute);
        await seconds(rig, MUTED_S + 2);
        assert.ok(vs.every(v => v.contained()));
        assert.equal(getState().lastError, `O vídeo para Ana, Beto e Caio parou e só ${RESTART}`);
        assert.equal(getLocalCaps().h265ProbeOk, true, "não conta como a 2ª falha");
        assert.equal(h265ProbeRecord()?.verdict, "ok");
    });

    test("H.264 (também depois de sair do H.265) que para: contido, sem marcar o H.264", async () => {
        const v = await watcher("h264", null);
        const moved = await watcher("veiodo265");
        await seconds(rig, 3);
        // ele nao abriu o H.265 e foi para a reserva
        moved.sender.params.codecs = negotiatedCodecs([H264_HIGH, H264_BASELINE]);
        onCodecRequest(moved.peerId, { codec: "vp9" });
        await turns();
        moved.sim.set({ mimeType: "video/H264", implementation: NVENC });
        await seconds(rig, 4);
        assert.equal(sendPlanFor(moved.peerId)?.codec, "h264");
        mute(v);
        mute(moved);
        await seconds(rig, MUTED_S + 2);
        assert.ok(v.contained() && moved.contained());
        assert.deepEqual([getLocalCaps().h264HwEncode, stuckRecord()], [true, null]);
        assert.ok(!suspect());
    });

    for (const [what, hold] of [
        ["a tela parada (a captura sem quadro novo)", v => v.sim.set({ sourceFps: 0 })],
        ["um pouco de vídeo ainda saindo", v => v.sim.set({ kbps: 5 })],
        ["quadros saindo do encoder", v => v.sim.set({ fps: 1 })],
        ["o WebRTC sem banda (targetBitrate 0)", v => extra(v, "outbound-rtp", { targetBitrate: 0 })],
        ["o envio desativado", v => extra(v, "outbound-rtp", { active: false })],
        ["a internet caída (o ICE sem resposta), com a conexão ainda em \"connected\"", v => extra(v, "candidate-pair", { responsesReceived: 1 })],
        ["um Chromium sem o contador do ICE", v => extra(v, "candidate-pair", { responsesReceived: undefined })],
        ["sem o par em uso nas estatísticas", v => extra(v, "transport", { selectedCandidatePairId: undefined })],
        ["a conexão fora do ar", v => void (v.pc.connectionState = "disconnected")],
        ["uma negociação no meio", v => void (v.pc.signalingState = "have-local-offer")],
        ["a cópia na hora parada", () => void (rt.local!.copy = { outputFlat: () => true, refresh() { }, stop() { } } as never)],
        ["o acerto do tamanho parado", () => void (rt.local!.even = { outputFlat: () => true, stop() { }, outputSize: () => null, multiple: 12 } as never)],
        ["a lista curta desligada", () => setGpuOnlyListForTests(false)]
    ] as [string, (v: Viewer) => void][]) {
        test(`não conta: ${what}`, async () => {
            const v = await watcher("naoconta");
            await seconds(rig, 3);
            mute(v);
            hold(v);
            await seconds(rig, MUTED_S * 3);
            assert.equal(v.contained(), false);
            assert.ok(!suspect());
            rt.local!.copy = rt.local!.even = null;
        });
    }

    /** Outros valores numa entrada das estatisticas. */
    function extra(v: Viewer, type: string, fields: object) {
        const before = v.sender.stats as () => ReturnType<EncoderSim["stats"]>;
        v.sender.stats = () => before().map(s => (s.type === type ? { ...s, ...fields } : s));
    }

    test("a internet volta e o encoder continua mudo: conta 6 s a partir da primeira resposta", async () => {
        const v = await watcher("voltou");
        await seconds(rig, 3);
        const online = v.sender.stats;
        mute(v);
        extra(v, "candidate-pair", { responsesReceived: 1 });
        await seconds(rig, 15);
        v.sender.stats = online;
        await seconds(rig, MUTED_S - 1);
        assert.equal(v.contained(), false);
        await seconds(rig, 5);
        assert.equal(v.contained(), true);
    });

    test("a janela recomeça: um quadro no meio, a captura que volta de parada; só depois de outros 6 s inteiros", async () => {
        const v = await watcher("recomeca");
        await seconds(rig, 3);
        mute(v);
        await seconds(rig, MUTED_S - 1);
        v.sim.set({ fps: 60, kbps: 4000 });
        await seconds(rig, 1);
        mute(v);
        await seconds(rig, 3);
        // janela minimizada por 10 s: quando ela volta, o encoder ainda nao teve tempo
        v.sim.set({ sourceFps: 0 });
        await seconds(rig, 10);
        v.sim.set({ sourceFps: 60 });
        await seconds(rig, MUTED_S - 1);
        assert.equal(v.contained(), false);
        await seconds(rig, 3);
        assert.equal(v.contained(), true);
    });
});

describe("troca de codec no meio: renegociando", () => {
    /** O outro lado responde a oferta nova depois de `ms`, com estes codecs. */
    function responds(v: Viewer, codecs: RTCRtpCodec[] | null, ms = 200) {
        const offers: (string | undefined)[] = [];
        (v.pc as unknown as RTCPeerConnection).onnegotiationneeded = () => {
            offers.push(sendPlanFor(v.peerId)?.codec ?? undefined);
            if (codecs) setTimeout(() => void (v.sender.params.codecs = negotiatedCodecs(codecs)), ms);
        };
        return offers;
    }

    test("do H.265 para a reserva H.264 (fora da lista): uma oferta com o plano novo, e ele segue sem reconectar nem fixar o codec", async () => {
        const v = await watcher("reneg");
        await seconds(rig, 3);
        const offers = responds(v, [H264_HIGH, H264_BASELINE]);
        const since = logMark();
        onCodecRequest(v.peerId, { codec: "vp9" });
        await elapse(rig, 1000);
        assert.deepEqual(offers, ["h264"]);
        assert.ok(since().includes(`${v.label} agora recebe H264 (renegociado sem reconectar)`), since().join("\n"));
        assert.equal(v.sender.encoding.codec, undefined);
        assert.equal(removalsFrom(rig.room, v.peerId).length, 0);
        assert.equal(sendPlanFor(v.peerId)?.gpuOnly, true, "a lista curta do codec novo");
    });

    test("com o codec já fixado por uma troca de antes: fixa o novo", async () => {
        const v = await watcher("fixado");
        await seconds(rig, 3);
        (v.sender.encoding as { codec?: RTCRtpCodec; }).codec = H265_CODEC;
        responds(v, [H264_HIGH, H264_BASELINE]);
        onCodecRequest(v.peerId, { codec: "vp9" });
        await elapse(rig, 1000);
        assert.deepEqual(v.sender.encoding.codec, H264_HIGH);
    });

    test("o codec novo nunca entra na lista: ele sai da live com o motivo; enquanto espera, o envio parado não é o encoder mudo", async () => {
        const v = await watcher("naoresponde");
        await seconds(rig, 3);
        responds(v, null);
        onCodecRequest(v.peerId, { codec: "vp9" });
        mute(v);
        await elapse(rig, RENEGOTIATE_MS - 500);
        assert.ok(rt.local!.viewers.has(v.peerId) && !v.contained());
        await elapse(rig, 1000);
        assert.ok(!rt.local!.viewers.has(v.peerId));
        assert.equal(v.contained(), false);
        assert.equal(removalsFrom(rig.room, v.peerId).length, 1);
        assert.equal(getState().lastError, "naoresponde saiu da live: não deu para trocar o vídeo dele para H.264. Para ele assistir pelo processador, escolha VP9 em \"Formato de vídeo\".");
    });

    test("com o VP9 escolhido na mão no meio: renegocia para o VP9 com a lista inteira", async () => {
        const v = await watcher("praovp9", null);
        await seconds(rig, 3);
        pluginSettings.set("codec", "vp9");
        const offers = responds(v, VIDEO);
        const since = logMark();
        onCodecRequest(v.peerId, { codec: "vp9" });
        await elapse(rig, 1000);
        assert.deepEqual(offers, ["vp9"]);
        assert.equal(sendPlanFor(v.peerId)?.gpuOnly, undefined);
        assert.ok(since().includes(`${v.label} agora recebe VP9 (renegociado sem reconectar)`), since().join("\n"));
    });

    test("ele para de assistir, ou a transmissão para, enquanto espera: nada mais acontece", async () => {
        for (const leave of [(v: Viewer) => rig.room.receive("watch", { op: "stop" }, v.peerId), () => stopStreaming()]) {
            const v = await watcher(`desiste${seq}`);
            await seconds(rig, 3);
            responds(v, null);
            onCodecRequest(v.peerId, { codec: "vp9" });
            await elapse(rig, 500);
            leave(v);
            rt.lastError = null;
            const since = logMark();
            await elapse(rig, RENEGOTIATE_MS + 1000);
            assert.ok(!since().some(l => l.includes(v.label)), since().join("\n"));
            assert.equal(removalsFrom(rig.room, v.peerId).length, 1);
            rig.room.disconnectPeer(v.peerId);
        }
    });

    test("envio já contido: nenhuma oferta", async () => {
        const v = await watcher("contido");
        await seconds(rig, 3);
        const offers = responds(v, [H264_HIGH]);
        mute(v);
        await seconds(rig, MUTED_S + 2);
        assert.equal(v.contained(), true);
        onCodecRequest(v.peerId, { codec: "vp9" });
        await elapse(rig, 1000);
        assert.deepEqual(offers, []);
    });
});

describe("tamanho ímpar só na redução (tela inteira que muda de resolução)", () => {
    test("1920x1080 ÷1,5 → 1366x768 (911x512 até o próximo tick): a escala volta a par, ele continua, nenhuma falha e nada contido", async () => {
        stopStreaming();
        await startStreaming(screenOptions({ quality: "720p60" }));
        const v = await watcher("tela");
        const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
        const encodedSize = () => {
            const { width = 0, height = 0 } = track.getSettings();
            return scaledSize(width, height, v.sender.encoding.scaleResolutionDownBy ?? 1);
        };
        const isOdd = () => encodedSize().width % 2 !== 0 || encodedSize().height % 2 !== 0;
        // como medido no Chromium 152: com o tamanho impar o encoder recusa (nada sai); no par, o H.265 volta sozinho
        const online = v.sender.stats as () => ReturnType<EncoderSim["stats"]>;
        v.sender.stats = () => {
            v.sim.set(isOdd() ? { fps: 0, kbps: 0 } : { fps: 60, kbps: 8000 });
            return online();
        };
        await seconds(rig, 3);
        assert.deepEqual(encodedSize(), { width: 1280, height: 720 });
        track.setSettings({ width: 1366, height: 768 });
        assert.deepEqual(encodedSize(), { width: 911, height: 512 }, "a escala de antes");
        await seconds(rig, 1);
        assert.ok(!isOdd(), `no tick seguinte: ${JSON.stringify(encodedSize())}`);
        await seconds(rig, MUTED_S * 3);
        assert.ok(rt.local!.viewers.has(v.peerId));
        assert.equal(sendPlanFor(v.peerId)?.gpuOnly, true);
        assert.equal(v.contained(), false);
        assert.ok(!suspect());
        assert.equal(getState().lastError, null);
    });
});

describe("outro codec no ar com a lista curta", () => {
    test("ele deixou de oferecer o H.265 numa negociação nova: é negociação, não defeito (nenhuma falha), e ele segue na reserva da placa", async () => {
        const v = await watcher("renegociou");
        await seconds(rig, 3);
        v.sender.params.codecs = negotiatedCodecs([H264_HIGH, H264_BASELINE]);
        v.sim.set({ mimeType: "video/H264", implementation: NVENC });
        const since = logMark();
        await seconds(rig, 2);
        assert.ok(since().includes(`${v.label} não negociou H.265: o vídeo para ele vai em H264 (a reserva); nada fica marcado neste PC`), since().join("\n"));
        assert.ok(!suspect());
        assert.ok(rt.local!.viewers.has(v.peerId));
        assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
    });

    // os dois transmitindo, com a ultima oferta dele: a lista fica com o nosso codec e o dele, e o WebRTC pode pular para o dele
    test("o encoder H.265 falha e o WebRTC pula para o codec dele: conta 1 falha do H.265; pela placa ele segue, no OpenH264 ele sai da live", async () => {
        const AV1_CODEC: RTCRtpCodec = { mimeType: "video/AV1", clockRate: 90000, sdpFmtpLine: "level-idx=5;profile=0;tier=0" };
        const NVENC_AV1 = "MediaFoundationVideoEncodeAccelerator (NVIDIA AV1 Encoder MFT)";
        for (const [name, his, rates, stays] of [
            ["av1placa", AV1_CODEC, { mimeType: "video/AV1", implementation: NVENC_AV1, powerEfficient: true }, true],
            ["h264placa", H264_HIGH, { mimeType: "video/H264", implementation: NVENC, powerEfficient: true }, true],
            ["openh264", H264_HIGH, { mimeType: "video/H264", implementation: "OpenH264", powerEfficient: false }, false]
        ] as [string, RTCRtpCodec, Partial<EncoderSim["rates"]>, boolean][]) {
            const v = await watcher(name);
            await seconds(rig, 3);
            assert.ok(!suspect());
            v.sender.params.codecs = negotiatedCodecs([H265_CODEC, his]);
            v.sim.set(rates);
            await seconds(rig, 6);
            await turns();
            assert.ok(suspect(), `${name}: a falha conta`);
            assert.equal(getLocalCaps().h265ProbeOk, true, `${name}: uma só não desliga`);
            assert.equal(rt.local!.viewers.has(v.peerId), stays, name);
            resetHwOnlySendFailuresForTests();
            pluginSettings.set("hwH265Probe", H265_OK);
            setH264HighProbeOk(true);
        }
    });

    // a regra do dono: o processador so com o VP9 escolhido na mao. O AV1 daqui nao foi decidido para este envio
    for (const [what, hwDecode, decided, why] of [
        ["H.265", BOTH, H265_CODEC, "o H.265 para ele saiu da placa de vídeo e o WebRTC passou o envio para AV1, pelo processador"],
        ["H.264", null, H264_HIGH, "o vídeo para ele ficou em AV1, pelo processador, em vez do H.264 da placa de vídeo"]
    ] as [string, unknown, RTCRtpCodec, string][]) {
        test(`o ${what} decidido e o AV1 por software no ar (o codec dele), em qualquer tamanho: ele sai da live no 1º tick, sem culpa do AV1; com o VP9 na mão, fica`, async () => {
            pluginSettings.set("hwH264HighProbe", { at: AT, env: {}, verdict: "ok", detail: OK, profile: "640032" });
            pluginSettings.set("hwAv1Probe", undefined);
            const jump = async (name: string, rates: Partial<EncoderSim["rates"]> = {}) => {
                const v = await watcher(name, hwDecode);
                await seconds(rig, 3);
                assert.equal(`video/${sendPlanFor(v.peerId)?.codec}`, decided.mimeType.toLowerCase());
                v.sender.params.codecs = negotiatedCodecs([decided, { mimeType: "video/AV1", clockRate: 90000, sdpFmtpLine: "level-idx=5;profile=0;tier=0" }]);
                v.sim.set({ mimeType: "video/AV1", implementation: "libaom", powerEfficient: false, ...rates });
                return v;
            };
            for (const [name, rates] of [["cheio", {}], ["pequeno", { width: 426, height: 240 }]] as [string, Partial<EncoderSim["rates"]>][]) {
                const v = await jump(name, rates);
                const since = logMark();
                await seconds(rig, 1);
                await turns();
                assert.ok(!rt.local!.viewers.has(v.peerId), `${name}: saiu no 1º tick`);
                assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
                assert.ok(getState().lastError?.startsWith(`${v.name} saiu da live: ${why}.`), getState().lastError ?? "sem aviso");
                assert.ok(!since().some(l => /AV1 para .*não está sendo codificado|falha do AV1/.test(l)), since().join("\n"));
                assert.equal(!!suspect(), what === "H.265", `${name}: 1 falha do H.265, nenhuma do H.264`);
                assert.deepEqual([getLocalCaps().h265ProbeOk, getLocalCaps().h264HwEncode, highProbeRecord()?.verdict, stuckRecord()], [true, true, "ok", null]);
                assert.equal(pluginSettings.get("hwAv1Probe"), undefined, "o AV1 nao leva a culpa");
                resetHwOnlySendFailuresForTests();
                pluginSettings.set("hwH265Probe", H265_OK);
            }
            const hand = await jump("mao");
            pluginSettings.set("codec", "vp9");
            await seconds(rig, 3);
            assert.ok(rt.local!.viewers.has(hand.peerId), "com o VP9 na mao o processador vale");
        });
    }

    test("o AV1 da placa que ficou no lugar do H.265 cai para o software e volta para o H.265: o libaom visto até a troca assentar não tira ele da live", async () => {
        const v = await watcher("volta");
        await seconds(rig, 3);
        v.sender.params.codecs = negotiatedCodecs([H265_CODEC, { mimeType: "video/AV1", clockRate: 90000, sdpFmtpLine: "level-idx=5;profile=0;tier=0" }]);
        v.sim.set({ mimeType: "video/AV1", implementation: "MediaFoundationVideoEncodeAccelerator (NVIDIA AV1 Encoder MFT)" });
        await seconds(rig, 3);
        v.sim.set({ implementation: "libaom", powerEfficient: false });
        const since = logMark();
        await seconds(rig, 2);
        assert.ok(since().some(l => l.endsWith(`trocando para H265 só para ${v.label}.`)), since().join("\n"));
        v.sim.set({ mimeType: "video/H265", implementation: NVENC_HEVC, powerEfficient: true });
        await seconds(rig, 3);
        assert.ok(rt.local!.viewers.has(v.peerId), since().join("\n"));
        assert.equal(getState().lastError, null);
    });

    test("com o H.265 ainda na lista de agora, ou com a lista curta desligada: conta 1 falha, como sempre", async () => {
        for (const off of [false, true]) {
            setGpuOnlyListForTests(off ? false : null);
            const v = await watcher(`trocou${off}`);
            await seconds(rig, 3);
            if (off) v.sender.params.codecs = negotiatedCodecs([H264_HIGH, H264_BASELINE]);
            else v.sender.params.codecs = negotiatedCodecs([H265_CODEC, H264_HIGH]);
            v.sim.set({ mimeType: "video/H264", implementation: NVENC });
            await seconds(rig, 2);
            assert.ok(suspect(), String(off));
            resetHwOnlySendFailuresForTests();
            pluginSettings.set("hwH265Probe", H265_OK);
        }
    });
});

// por ultimo: a placa travada fica marcada neste processo (stuckInThisSession)
/** O encoder que nao abriu nao diz o nome (medido em 31/12: 39 de 39 envios recusados). */
const nameless = (v: Viewer) => void (v.sender.stats = () => v.sim.stats().map(({ encoderImplementation: _, powerEfficientEncoder: __, ...s }) => s));

describe("o encoder nem abriu, sem outro envio saindo", () => {
    const unopened = async (name: string) => {
        const v = await watcher(name, BOTH, { fps: 0, kbps: 0 });
        nameless(v);
        return v;
    };
    const STALL_S = H264_STALL_MS / 1000 + 2;

    test("1ª vez: contido, 1 falha contada, nada desligado nem gravado como travado; o próximo ainda vai em H.265. Dois juntos contam como uma", async () => {
        const since = logMark();
        const [a, b] = [await unopened("sozinho"), await unopened("junto")];
        await seconds(rig, STALL_S);
        assert.ok(a.contained() && b.contained());
        assert.deepEqual([getLocalCaps().h265ProbeOk, h265ProbeRecord()?.verdict, getLocalCaps().h264HwEncode, stuckRecord()], [true, "ok", true, null]);
        assert.ok(suspect(), "a 1ª falha fica como suspeita");
        assert.deepEqual(repliesTo(rig.room, a.peerId).at(-1), { op: "stuck" });
        assert.match(getState().lastError!, /^A transmissão para junto \(\w+\) travou ao começar\. /);
        const line = since().find(l => l.startsWith(`O encoder H.265 para ${a.label} não codificou nenhum quadro em 8 s`))!;
        assert.match(line, /; só este espectador sai do H\.265 \(1ª falha.* falhar de novo: o encoder não abriu \(a placa de vídeo pode só estar ocupada\)\. .* A placa não fica marcada como travada\.$/);
        const next = await watcher("depois");
        await seconds(rig, 3);
        assert.equal(sendPlanFor(next.peerId)?.codec, "h265");
        assert.equal(next.contained(), false);
    });

    test("2ª vez (outra falha, não a mesma): o H.265 fica desligado e gravado, mas a placa não: o próximo vai em H.264", async () => {
        await unopened("primeira");
        await seconds(rig, STALL_S);
        assert.equal(getLocalCaps().h265ProbeOk, true);
        await seconds(rig, 16);
        const v = await unopened("segunda");
        assert.equal(sendPlanFor(v.peerId)?.codec, "h265");
        const since = logMark();
        await seconds(rig, STALL_S);
        await turns();
        assert.equal(v.contained(), true);
        assert.deepEqual([getLocalCaps().h265ProbeOk, h265ProbeRecord()?.verdict, h265ProbeRecord()?.source], [false, "broken", "stream"]);
        assert.deepEqual([getLocalCaps().h264HwEncode, stuckInThisSession(), stuckRecord()], [true, false, null], "a placa continua valendo");
        const line = since().find(l => l.startsWith(`O encoder H.265 para ${v.label} não codificou nenhum quadro em 8 s`))!;
        assert.match(line, /; é a 2ª falha do H\.265 nesta sessão: .*: o encoder não abriu \(a placa de vídeo pode só estar ocupada\)\. .* A placa não fica marcada como travada\.$/);
        const next = await watcher("terceira");
        await seconds(rig, 3);
        assert.equal(sendPlanFor(next.peerId)?.codec, "h264");
        assert.ok(rt.local!.viewers.has(next.peerId));
        assert.equal(next.contained(), false);
    });

    test("com a lista curta desligada: travou já na 1ª, como na 0.4.18", async () => {
        setGpuOnlyListForTests(false);
        const v = await unopened("desligada");
        await seconds(rig, STALL_S);
        assert.equal(v.contained(), true);
        assert.equal(getLocalCaps().h265ProbeOk, false);
    });
});

describe("a placa cheia", () => {
    test("o 13º envio não começa com os outros 12 saindo: contido sem culpa, o aviso diz que a placa não deu conta; quem assiste continua", async () => {
        const healthy: Viewer[] = [];
        for (let i = 1; i <= 12; i++) healthy.push(await watcher(`v${i}`));
        await seconds(rig, 3);
        const last = await watcher("treze", BOTH, { fps: 0, kbps: 0 });
        nameless(last);
        const since = logMark();
        await seconds(rig, H264_STALL_MS / 1000 + 2);
        assert.equal(last.contained(), true);
        assert.ok(healthy.every(v => !v.contained()));
        assert.equal(getState().lastError, "A placa de vídeo não deu conta de mais um vídeo, e treze ficou sem imagem. Quem já assistia continua. "
            + "Para ele poder assistir, reinicie o Discord (feche por completo e abra de novo).");
        assert.deepEqual([getLocalCaps().h265ProbeOk, h265ProbeRecord()?.verdict, suspect(), stuckRecord()], [true, "ok", undefined, null]);
        assert.ok(since().some(l => l.startsWith(`O encoder H.265 para ${last.label} não codificou nenhum quadro em 8 s`) && l.includes(": a placa de vídeo está cheia, não travou (outro vídeo por ela continua saindo). ")), since().join("\n"));
        // um lugar vago: o proximo entra em H.265
        rig.room.receive("watch", { op: "stop" }, healthy[0].peerId);
        const next = await watcher("quatorze");
        await seconds(rig, 2);
        assert.equal(sendPlanFor(next.peerId)?.codec, "h265");
    });

    for (const [what, other] of [
        ["sem outro envio", null], ["o outro também parado", { fps: 0, kbps: 0 }], ["o outro só em H.264", { hwDecode: null }], ["a lista curta desligada", "off"]
    ] as const) {
        test(`${what}, o encoder com nome e nenhum quadro: a placa travou, como sempre (o H.265 fica desligado neste PC)`, async () => {
            const v2 = other && other !== "off" && "hwDecode" in other ? await watcher("outro", null) : other ? await watcher("outro") : null;
            await seconds(rig, 3);
            if (other === "off") setGpuOnlyListForTests(false);
            const v = await watcher("travou", BOTH, { fps: 0, kbps: 0 });
            if (v2 && other !== "off" && other && "fps" in other) mute(v2);
            await seconds(rig, H264_STALL_MS / 1000 + 2);
            assert.equal(v.contained(), true);
            assert.equal(getLocalCaps().h265ProbeOk, false);
        });
    }
});
