/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Os registros de um envio (core/sendTrace.ts) ligados no envio de verdade (core/streaming.ts): a parada da live de 01/01/2027
// repetida (H.265 pela placa, 720p → 1080p, e dali em diante nenhum quadro), a troca que da certo, a troca de codec, a queda da
// placa e o getStats que para de responder. As contas e o texto de cada linha ficam em core/sendTrace.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.trace.test.ts

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";

import { pluginSettings } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, EncoderSim, type FakeMediaStreamTrack, negotiatedCodecs, rtpCapabilities } from "@test/fakes/webrtc";
import { connectViewer, createRig, destroyRig, enterCall, logMark, screenOptions, seconds, type StreamingRig, turns, videoSenderOf } from "@test/helpers/wpb-streaming";

import { getLocalCaps, setH264HighProbeOk, setH264HwStuck, setH265ProbeOk } from "./codec";
import { rt } from "./context";
import { isContained } from "./peerConnection";
import { TRACE_LINE_RE } from "./sendTrace";
import { MUTED_MS, onCodecRequest, startStreaming, stopStreaming } from "./streaming";
import { resetHwOnlySendFailuresForTests } from "./stuckEncoder";

const HEVC = "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)";
const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";
const H265: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" };
const H264: RTCRtpCodec = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f" };
const AT = new Date(2026, 10, 2, 9, 0).getTime();
const PROBE_OK = { at: AT, env: {}, verdict: "ok", detail: "30 pacotes de 30 quadros" };
const H265_PROBE_OK = { ...PROBE_OK, codec: "hvc1.1.6.L123.B0" };

let rig: StreamingRig;
let seq = 0;

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            const video = [...DEFAULT_VIDEO_CODECS, H265];
            rtpCapabilities.sender = { ...rtpCapabilities.sender, video };
            rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video };
            rtc.mediaCapabilities.hwEncode = ["42001f", "h265"];
            rtc.mediaCapabilities.hwDecode = ["42001f", "h265"];
            pluginSettings.load({ hwH264Probe: PROBE_OK, hwH265Probe: H265_PROBE_OK });
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h265ProbeOk; i++) await turns(1);
    await enterCall(rig, []);
    pluginSettings.set("requireVerifiedIdentity", false);
});

after(async () => {
    await destroyRig(rig);
});

beforeEach(async () => {
    setH264HwStuck(false);
    setH264HighProbeOk(false);
    setH265ProbeOk(true);
    resetHwOnlySendFailuresForTests();
    // a 2a falha de um teste fica salva e desligaria o H.265 dos seguintes
    pluginSettings.set("hwH265Probe", H265_PROBE_OK);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("codec", "h265");
    await startStreaming(screenOptions());
});

afterEach(async () => {
    stopStreaming();
    await turns();
});

/** Um espectador recebendo em H.265 pela placa, com a rede viva (as checagens do ICE respondidas). */
async function watcher(name: string, rates: Partial<EncoderSim["rates"]> = {}) {
    seq++;
    const peerId = `t${name}`;
    const pc = await connectViewer(rig, peerId, String(850_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: true, hwDecode: { v: 1, h264High: false, h265: true } });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    sender.params.codecs = negotiatedCodecs([H265, H264]);
    const sim = new EncoderSim({ mimeType: "video/H265", implementation: HEVC, powerEfficient: true, fps: 57, sourceFps: 57, availableKbps: 18_360, ...rates });
    sender.stats = () => sim.stats().map(s => (s.type === "candidate-pair" ? { ...s, responsesReceived: Math.floor(performance.now() / 2500) } : s));
    return { name, peerId, pc, sender, sim, label: `${name} (${peerId.slice(0, 6)})`, contained: () => isContained(pc as unknown as RTCPeerConnection) };
}

/** As linhas dos registros sobre este espectador desde `since`. */
const traces = (since: () => string[], v: { label: string; }) => since().filter(l => TRACE_LINE_RE.test(l) && l.includes(`/ ${v.label}`));

test("a parada da live: 720p → 1080p e nenhum quadro; o aviso em ~2 s, e a caixa-preta quando o vigia contem", async () => {
    pluginSettings.set("autoQuality", true);
    const v = await watcher("leo");
    await seconds(rig, 30);
    // a banda cai: a qualidade automatica desce para 720p, e a troca da certo
    const since = logMark();
    v.sim.set({ availableKbps: 3000, limitation: "bandwidth", kbps: 2800, link: { targetKbps: 2800, rtxKbps: 0, lossPct: 8, rttMs: 300, jitterMs: 20, pacerMs: 60, naksPerSecond: 0, plisPerSecond: 0, keyframesPerSecond: 0, qp: 30 } as never });
    const height = () => 1080 / (v.sender.encoding.scaleResolutionDownBy ?? 1);
    for (let i = 0; i < 40 && height() !== 720; i++) await seconds(rig);
    assert.equal(height(), 720);
    v.sim.set({ width: 1280, height: 720 });
    await seconds(rig, 2);
    const [down] = traces(since, v);
    assert.match(down, /^Imagem p\/ leo \(tleo\): nova em até \d+ ms depois da troca \(tamanho 1920x1080 → 1280x720; nível 1080p 60 fps → 720p 60 fps, banda: [^)]+\): \d+ quadros da captura, \d+ codificados, /);

    // a banda volta: sobe para 1080p, e o encoder nao solta mais nada, com a captura andando
    v.sim.set({ availableKbps: 18_360, limitation: "none", kbps: 5000, link: { targetKbps: 12_000, rtxKbps: 0, lossPct: 0, rttMs: 30, jitterMs: 2, pacerMs: 0, naksPerSecond: 0, plisPerSecond: 0, keyframesPerSecond: 0, qp: 10 } as never });
    const other = await watcher("outro");
    for (let i = 0; i < 200 && height() !== 1080; i++) await seconds(rig);
    assert.equal(height(), 1080);
    v.sim.set({ fps: 0, kbps: 0 });
    const stopped = logMark();
    await seconds(rig, 3);
    const [warning, ...none] = traces(stopped, v);
    assert.match(warning, /: nada novo \d,\d s depois da troca \(tamanho 1280x720 → 1920x1080; nível 720p 60 fps → 1080p 60 fps, banda: estável\): \d+ quadros da captura, \d+ codificados, .*alvo 12000 est 18360 kbps · rtt 20 ms · H265 NVIDIA HEVC Encoder MFT · 1280x720 · ÷1 · lim none · connected$/);
    assert.deepEqual(none, []);

    await seconds(rig, MUTED_MS / 1000);
    assert.equal(v.contained(), true, "o vigia conteve, como antes");
    const [, stop, ...box] = traces(stopped, v);
    assert.match(stop, new RegExp("^Imagem p/ leo \\(tleo\\): contido · último setParameters há \\d+ s \\(1080p 60 fps, até 20000 kbps; levou \\d+ ms\\) · última troca há \\d+ s \\(tamanho 1280x720 → 1920x1080; .*; "
        + "a imagem nova não foi vista\\) · captura direta \\(tela 1920x1080\\) · envios no ar: 2 \\(2 pela placa\\), conexões contidas nesta sessão: 1 · outros envios: outro \\(toutro\\) saindo$"));
    assert.ok(box.length >= 1 && box.length <= 3);
    assert.match(box.at(-1)!, /57>57 .*÷1 .*57>0 0\/12000\/18360 r20.* 0s 57>0 0\/12000\/18360 r20$/);
    assert.equal(other.contained(), false);
    await seconds(rig, 20);
    assert.equal(traces(stopped, v).length, 2 + box.length, "depois de contido, mais nada");
});

test("a janela muda de tamanho: a linha diz que foi a captura; a faixa corrigida e os envios contidos aparecem na parada", async () => {
    const v = await watcher("janela");
    await seconds(rig, 3);
    const since = logMark();
    const track = rt.local!.stream.getVideoTracks()[0] as unknown as FakeMediaStreamTrack;
    track.setSettings({ width: 1920, height: 1200 });
    await seconds(rig);
    v.sim.set({ width: 1728, height: 1080 });
    await seconds(rig, 2);
    assert.match(traces(since, v)[0], /nova em até \d+ ms depois da troca \(tamanho 1920x1080 → 1728x1080; a captura mudou de 1920x1080 para 1920x1200\)/);

    const others: Awaited<ReturnType<typeof watcher>>[] = [];
    for (let i = 0; i < 9; i++) others.push(await watcher(`n${i}`));
    await seconds(rig, 3);
    others[0].sim.set({ fps: 0, kbps: 0 });
    await seconds(rig, 3);
    v.sim.set({ fps: 0, kbps: 0 });
    await seconds(rig, MUTED_MS / 1000 - 1);
    rt.local!.even = { outputFlat: () => false, stop() { }, outputSize: () => ({ width: 1920, height: 1200 }), multiple: 12 } as never;
    rt.local!.source.kind = "window";
    await seconds(rig, 2);
    const stop = traces(since, v).find(l => l.includes(": contido"))!;
    assert.match(stop, / · faixa corrigida \(janela 1920x1200\) · envios no ar: 10 \(10 pela placa\), conexões contidas nesta sessão: \d+ · outros envios: n0 \(tn0\) contido, n1 \(tn1\) saindo, .* \(\+1\)$/);
    rt.local!.even = null;
});

test("troca de codec: quem nao abriu o H.265 passa para a reserva, e a linha diz quando a imagem nova saiu", async () => {
    const v = await watcher("codec");
    await seconds(rig, 3);
    const since = logMark();
    onCodecRequest(v.peerId, { codec: "vp9" });
    await turns();
    v.sim.set({ mimeType: "video/H264", implementation: NVENC });
    await seconds(rig, 2);
    assert.match(traces(since, v)[0], /nova em até \d+ ms depois da troca \(codec H\.265 → H\.264; /);
});

test("o H.264 cai para o processador: a caixa-preta uma vez so, com a saida da live", async () => {
    pluginSettings.set("codec", "h264");
    const v = await watcher("caiu", { mimeType: "video/H264", implementation: NVENC });
    await seconds(rig, 3);
    const since = logMark();
    v.sim.set({ implementation: "OpenH264", powerEfficient: false });
    await seconds(rig, 2);
    assert.equal(rt.local!.viewers.has(v.peerId), false);
    const lines = traces(since, v);
    assert.equal(lines.length, 2, lines.join("\n"));
    assert.match(lines[0], /: o H\.264 saiu da placa de vídeo · .* · outros envios: nenhum$/);
    assert.match(lines[1], /^Caixa-preta p\/ .* H264 NVIDIA H\.264 Encoder MFT .* H264 OpenH264$/);
});

test("o H.265 que o WebRTC troca sozinho, e o que sai da placa", async () => {
    const v = await watcher("trocou");
    const off = await watcher("fora");
    await seconds(rig, 3);
    const since = logMark();
    v.sim.set({ mimeType: "video/VP9", implementation: "libvpx", powerEfficient: false });
    off.sim.set({ powerEfficient: false });
    await seconds(rig, 2);
    assert.match(traces(since, v)[0], /: o WebRTC trocou o H\.265 por VP9 · /);
    assert.match(traces(since, off)[0], /: o H\.265 saiu da placa de vídeo · /);
});

test("o getStats para de responder: as checagens nao rodam, mas a parada fica registrada", async () => {
    const v = await watcher("presa");
    await seconds(rig, 3);
    const since = logMark();
    v.sender.getStats = () => new Promise(() => { });
    await seconds(rig, 10);
    assert.equal(v.contained(), false, "nada muda na live");
    const lines = traces(since, v);
    assert.match(lines[0], /: as estatísticas não respondem há uns 3 s · /);
    assert.equal(lines.length, 2);
});
