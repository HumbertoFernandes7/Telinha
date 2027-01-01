/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// H.265 de ponta a ponta no envio (core/streaming.ts → sendTo → chooseCodec → sendPlanFor → tick), com este PC
// codificando 42001f, 640032 e H.265 Main na placa, o H.265 fixado (ele e so manual) e as tres sondas ja "ok". Cada espectador
// recebe o que a presenca dele permite (H.265 so com caps.hwDecode.h265; a v0.3.3 recebe o High). Quando algo falha no
// ar, a culpa e do codec DE FATO no ar (o das estatisticas), nao do que a decisao pediu: um H.265 que trava ou sai da
// placa marca o H.265 (nunca o registro do H.264); uma decisao H.265 negociada em H.264 que trava culpa o H.264. Uma falha
// sem travar (o WebRTC trocou sozinho, ou fora da placa) so tira aquele espectador; so a 2a da sessao desliga o H.265 de
// vez (noteHwOnlySendFailure). Um envio que trava desliga na hora.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.h265.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import { pluginSettings } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, type FakeMediaStreamTrack, negotiatedCodecs, rtpCapabilities, videoSenderStats } from "@test/fakes/webrtc";
import { connectViewer, createRig, destroyRig, enterCall, logMark, repliesTo, screenOptions, seconds, type StreamingRig, turns, videoSenderOf } from "@test/helpers/wpb-streaming";

import { getLocalCaps, setH264HighProbeOk, setH264HwStuck, setH265ProbeOk } from "./codec";
import { rt } from "./context";
import { H264_STALL_MS, onCodecRequest, sendPlanFor, startStreaming, stopStreaming } from "./streaming";
import { h265ProbeRecord, highProbeRecord, resetHwOnlySendFailuresForTests, STUCK_NOTICE_H265, stuckEncoderDiagnostics, stuckRecord } from "./stuckEncoder";

const NVENC_HEVC = "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)";
const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";
const H265_SEND = "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST";
const fmtp = (profile: string) => `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`;
const VIDEO: RTCRtpCodec[] = [...DEFAULT_VIDEO_CODECS, { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: fmtp("640032") }, { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: H265_SEND }];
const BOTH = { v: 1, h264High: true, h265: true };
const OK = "30 pacotes de 30 quadros";

let rig: StreamingRig;
let seq = 0;

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtpCapabilities.sender = { ...rtpCapabilities.sender, video: VIDEO };
            rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: VIDEO };
            rtc.mediaCapabilities.hwEncode = ["42001f", "640032", "h265"];
            rtc.mediaCapabilities.hwDecode = ["42001f", "640032", "h265"];
            const at = new Date(2026, 10, 2, 9, 0).getTime();
            pluginSettings.load({
                hwH264Probe: { at, env: {}, verdict: "ok", detail: OK },
                hwH264HighProbe: { at, env: {}, verdict: "ok", detail: OK, profile: "640032" },
                hwH265Probe: { at, env: {}, verdict: "ok", detail: OK, codec: "hvc1.1.6.L123.B0" }
            });
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h265ProbeOk; i++) await turns(1);
    assert.equal(getLocalCaps().h265ProbeOk, true, "o H.265 salvo deste ambiente vale");
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
    // o H.265 e so manual
    pluginSettings.set("codec", "h265");
    await startStreaming(screenOptions());
});

after(async () => {
    stopStreaming();
    await destroyRig(rig);
});

// cada teste comeca com a placa e as sondas ok e nenhuma falha do H.265 nesta sessao (os de falha marcam o H.265 ou travam a placa)
beforeEach(() => {
    setH264HwStuck(false);
    setH264HighProbeOk(true);
    setH265ProbeOk(true);
    resetHwOnlySendFailuresForTests();
    pluginSettings.set("hwH265Probe", { at: new Date(2026, 10, 2, 9, 0).getTime(), env: {}, verdict: "ok", detail: OK, codec: "hvc1.1.6.L123.B0" });
});

/** O log da 1a falha do H.265 na sessao (sem troca de tamanho logo antes): so aquele espectador sai. */
const STALLED = "o envio parou (sem vídeo para o espectador): o H.265 fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa)";
const FIRST = "só este espectador sai do H.265 (1ª falha nesta sessão: os próximos continuam recebendo H.265); desliga de vez só se falhar de novo";
/** O log da 2a: desligado de vez neste PC. */
const CONFIRMED = "é a 2ª falha do H.265 nesta sessão: o H.265 fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa)";
const switchedAlone = (label: string) => `O H.265 para ${label} saiu do ar: o WebRTC trocou sozinho para H264 (o encoder H.265 da placa de vídeo falhou). `;
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A linha da queda (sem contexto) seguida do contexto do momento (" No momento: ...."). */
const fell = (lines: string[], text: string) => lines.some(l => l.startsWith(`${text} No momento: `));
const h264Stats = (frames = 900) => videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: frames, bytesSent: 1_500_000 });

async function watcher(name: string, hwDecode?: unknown) {
    seq++;
    const peerId = `p${name}`;
    const pc = await connectViewer(rig, peerId, String(820_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: true, hwDecode });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    sender.params.codecs = negotiatedCodecs(VIDEO);
    return { peerId, label: `${name} (${peerId.slice(0, 6)})`, sender };
}

const plan = (peerId: string) => ({ ...sendPlanFor(peerId), bitrate: undefined, label: undefined });
const h265Stats = (over: Parameters<typeof videoSenderStats>[0] = {}) => videoSenderStats({
    mimeType: "video/H265", codecFmtp: `${H265_SEND};x-google-max-bitrate=8000`, encoderImplementation: NVENC_HEVC, powerEfficientEncoder: true, framesEncoded: 600,
    bytesSent: 900_000, frameWidth: 1920, frameHeight: 1080, ...over
});

test("H.265 fixado: so para quem anuncia H.265 na placa (com o High de reserva); a v0.3.3 recebe o High; o log diz o codec, a reserva e o porque", async () => {
    const since = logMark();
    const both = await watcher("ambos", BOTH);
    const v033 = await watcher("v033", { v: 1, h264High: true });
    const lines = since();
    assert.deepEqual(plan(both.peerId), { codec: "h265", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
    assert.deepEqual(plan(v033.peerId), { codec: "h264", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
    assert.ok(lines.includes(`Enviando para ${both.label}: codec H265 (fixado nas configurações (H.265 por hardware nos dois lados: este PC codifica H.265 na placa, `
        + "com a sonda do H.265 ok, e o espectador decodifica H.265 na placa; reserva H.264 perfil 640032/42001f))"), lines.join("\n"));
    assert.ok(lines.some(l => l.startsWith(`Enviando para ${v033.label}: codec H264 (H.265 fixado nas configurações, mas o espectador não anuncia H.265 por hardware `
        + "(não tem, ou é uma versão antiga do Telinha) → automático: H.264 High por hardware")), lines.join("\n"));
    assert.ok(stuckEncoderDiagnostics().includes("H.265 fixado ligado (só com quem anuncia H.265 por hardware)"));
});

test("no automatico, nunca H.265 (nem com tudo ok): o High de antes", async () => {
    pluginSettings.set("codec", "auto");
    try {
        const v = await watcher("auto", BOTH);
        assert.deepEqual(plan(v.peerId), { codec: "h264", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
        assert.ok(stuckEncoderDiagnostics().includes("H.265 fixado desligado (o formato de vídeo não está em H.265)"));
    } finally {
        pluginSettings.set("codec", "h265");
    }
});

test("Codificando para: o codec negociado de fato, com o nivel do H.265 (sem os x-google-*)", async () => {
    const v = await watcher("codifica", BOTH);
    v.sender.stats = h265Stats();
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.includes(`Codificando para ${v.label}: video/H265 (${H265_SEND}) (${NVENC_HEVC}, hardware)`), lines.join("\n"));
    assert.equal(h265ProbeRecord()?.verdict, "ok", "nada marcado");
});

test("o outro lado nao negociou H.265 (H.264 no ar, o H.265 nem na lista negociada): o envio vira a reserva; nada fica marcado", async () => {
    const v = await watcher("semh265", BOTH);
    v.sender.params.codecs = negotiatedCodecs(VIDEO.filter(c => c.mimeType !== "video/H265"));
    v.sender.stats = videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 600, bytesSent: 900_000 });
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.includes(`${v.label} não negociou H.265: o vídeo para ele vai em H264 (a reserva); nada fica marcado neste PC`), lines.join("\n"));
    assert.ok(lines.includes(`Codificando para ${v.label}: video/H264 perfil 640032 (${NVENC}, hardware)`), "sem aviso de codec inesperado");
    assert.deepEqual(plan(v.peerId), { codec: "h264", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
    assert.equal(h265ProbeRecord()?.verdict, "ok");
    assert.equal(getLocalCaps().h265ProbeOk, true);
});

test("o WebRTC trocou sozinho do H.265 para o H.264 (1a falha da sessao): so este espectador vai para a reserva; nada salvo, o proximo ainda recebe H.265", async () => {
    const v = await watcher("trocou", BOTH);
    let n = 0;
    v.sender.stats = () => (n++ < 2 ? h265Stats() : h264Stats());
    const since = logMark();
    await seconds(rig, 4);
    const lines = since();
    assert.ok(fell(lines, `${switchedAlone(v.label)}${capitalize(FIRST)}.`), lines.join("\n"));
    assert.equal(plan(v.peerId).codec, "h264");
    await turns();
    assert.equal(h265ProbeRecord()?.verdict, "ok", "uma falha so: o ok fica");
    assert.equal((pluginSettings.get("hwH265Probe") as { suspect?: { detail: string; }; }).suspect?.detail, `o WebRTC trocou o H.265 por H264 numa transmissão (${v.label})`, "e a suspeita fica salva");
    assert.equal(getLocalCaps().h265ProbeOk, true, "o H.265 continua nesta sessao");
    assert.equal(stuckRecord(), null, "o H.264 nao fica marcado");
    assert.equal(highProbeRecord()?.verdict, "ok", "nem o High");
    assert.ok(stuckEncoderDiagnostics().includes(`sonda WebCodecs H.265: falhou uma vez num envio nesta sessão (o WebRTC trocou o H.265 por H264 numa transmissão (${v.label})); `
        + "só aquele espectador saiu, desliga de vez se falhar de novo"), stuckEncoderDiagnostics());
    const next = await watcher("depois", BOTH);
    assert.equal(plan(next.peerId).codec, "h265", "o proximo espectador ainda recebe H.265");
});

test("2a falha do H.265 na mesma sessao (o WebRTC trocou sozinho de novo): desligado de vez (salvo, source stream); os proximos vao no High; nada do H.264", async () => {
    const swap = () => {
        let n = 0;
        return () => (n++ < 2 ? h265Stats() : h264Stats());
    };
    const a = await watcher("falha1", BOTH);
    a.sender.stats = swap();
    await seconds(rig, 4);
    assert.equal(h265ProbeRecord()?.verdict, "ok");
    // mais de 15 s depois: outra falha, nao a mesma
    await seconds(rig, 16);
    const b = await watcher("falha2", BOTH);
    assert.equal(plan(b.peerId).codec, "h265");
    b.sender.stats = swap();
    const since = logMark();
    await seconds(rig, 4);
    const lines = since();
    assert.ok(fell(lines, `${switchedAlone(b.label)}${capitalize(CONFIRMED)}.`), lines.join("\n"));
    await turns();
    assert.equal(h265ProbeRecord()?.verdict, "broken");
    assert.equal(h265ProbeRecord()?.source, "stream");
    assert.equal(h265ProbeRecord()?.detail, `o WebRTC trocou o H.265 por H264 numa transmissão (${b.label}) [2ª falha nesta sessão]`);
    assert.equal((pluginSettings.get("hwH265Probe") as { v?: number; }).v, 3, "gravado com a versao do registro");
    assert.equal(getLocalCaps().h265ProbeOk, false);
    assert.equal(stuckRecord(), null, "o H.264 nao fica marcado");
    assert.equal(highProbeRecord()?.verdict, "ok", "nem o High");
    assert.equal(getLocalCaps().h264HwEncode, true);
    const next = await watcher("depois2", BOTH);
    assert.equal(plan(next.peerId).codec, "h264", "o H.265 desligado; os proximos vao no High");
    assert.equal(plan(next.peerId).h264Profile, "640032");
});

test("o H.265 cai ate 5 s depois de um setParameters nosso que mudou o tamanho: o log diz que falhou ao trocar de resolucao; o WebRTC foi para o VP9 (processador) e ele sai da live", async () => {
    const v = await watcher("resol", BOTH);
    let swapped = false;
    v.sender.stats = () => (!swapped ? h265Stats() : videoSenderStats({ mimeType: "video/VP9", encoderImplementation: "libvpx", powerEfficientEncoder: false, framesEncoded: 900, bytesSent: 1_500_000 }));
    await seconds(rig, 2);
    const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
    let release = () => { };
    const gate = new Promise<void>(resolve => release = resolve);
    try {
        // 1920x1200 no degrau 1080p60: a reducao muda e o tamanho codificado vai de 1920x1080 para 1728x1080. O
        // setParameters demora mais que RESIZE_GRACE_MS: a janela ja parou, mas a nossa troca acabou de ser aplicada
        v.sender.setParametersImpl = () => gate;
        track.setSettings({ width: 1920, height: 1200 });
        await seconds(rig, 7);
        v.sender.setParametersImpl = null;
        release();
        await turns();
        const since = logMark();
        swapped = true;
        await seconds(rig, 2);
        const lines = since();
        assert.ok(lines.some(l => l.startsWith(`O H.265 para ${v.label} saiu do ar: o WebRTC trocou sozinho para VP9 (o encoder H.265 da placa de vídeo falhou). `
            + "O encoder H.265 falhou ao trocar de resolução (1920x1080 → 1728x1080 há ")
            && l.includes("); só este espectador sai do H.265; desliga de vez só se falhar de novo. No momento: ")), lines.join("\n"));
        assert.equal(h265ProbeRecord()?.verdict, "ok");
        assert.equal(getLocalCaps().h265ProbeOk, true);
        // o VP9 no ar e o processador, que so vale com o VP9 escolhido na mao: ele sai da live (o libvpx no ar e seguro de tirar)
        assert.equal(plan(v.peerId).codec, null, "nenhum envio para ele");
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
        assert.ok(lines.includes(`${v.label} saiu da live: o H.265 para ele saiu da placa de vídeo e o WebRTC passou o envio para VP9, pelo processador. `
            + "Não há outro formato pela placa de vídeo para ele, e o Telinha só codifica pelo processador com o VP9 escolhido na mão em \"Formato de vídeo\""), lines.join("\n"));
        assert.equal(rt.lastError, "resol saiu da live: o H.265 para ele saiu da placa de vídeo e o WebRTC passou o envio para VP9, pelo processador. "
            + "Para ele assistir pelo processador, escolha VP9 em \"Formato de vídeo\".");
    } finally {
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 6);
    }
});

test("a troca do tamanho codificado vira uma linha de log na hora; a 1a aplicacao e reaplicar o mesmo tamanho nao", async () => {
    const since0 = logMark();
    const v = await watcher("tamlog", BOTH);
    v.sender.stats = () => h265Stats();
    await seconds(rig, 2);
    const sizeLines = (lines: string[]) => lines.filter(l => l.startsWith(`Envio para ${v.label}: tamanho codificado `));
    assert.deepEqual(sizeLines(since0()), [], "a 1a aplicacao nao e uma troca");
    const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
    try {
        const since = logMark();
        track.setSettings({ width: 1920, height: 1200 });
        await seconds(rig, 2);
        const all = since();
        const lines = sizeLines(all);
        assert.equal(lines.length, 1, all.join(" | "));
        assert.ok(lines[0].startsWith(`Envio para ${v.label}: tamanho codificado 1920x1080 → 1728x1080 aplicado (`), lines[0]);
        const again = logMark();
        track.setSettings({ width: 1920, height: 1200 });
        await seconds(rig, 2);
        assert.deepEqual(sizeLines(again()), [], "o mesmo tamanho nao gera a linha");
    } finally {
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 6);
    }
});

test("o H.265 cai mais de 5 s depois da troca de tamanho: a 1a falha comum, sem a suspeita de reconfiguracao", async () => {
    const v = await watcher("resoltarde", BOTH);
    let swapped = false;
    v.sender.stats = () => (!swapped ? h265Stats() : h264Stats());
    await seconds(rig, 2);
    const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
    try {
        track.setSettings({ width: 1920, height: 1200 });
        await seconds(rig, 7);
        const since = logMark();
        swapped = true;
        await seconds(rig, 2);
        const lines = since();
        assert.ok(fell(lines, `${switchedAlone(v.label)}${capitalize(FIRST)}.`), lines.join("\n"));
    } finally {
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 6);
    }
});

/** A captura em `width`x`height` ha `secs` segundos; devolve quem a volta para 1920x1080 (e espera a mudanca passar). */
async function capture(width: number, height: number, secs = 7) {
    const track = rt.local!.stream.getVideoTracks()[0] as FakeMediaStreamTrack;
    track.setSettings({ width, height });
    await seconds(rig, secs);
    return async () => {
        track.setSettings({ width: 1920, height: 1080 });
        await seconds(rig, 6);
    };
}

/** Um espectador em H.265 que, ao chamar fail(), passa a receber `after`. */
async function failing(name: string, after = h264Stats()) {
    const v = await watcher(name, BOTH);
    let failed = false;
    v.sender.stats = () => (failed ? after : h265Stats());
    return { ...v, fail: () => { failed = true; } };
}

const suspect = () => (pluginSettings.get("hwH265Probe") as { suspect?: unknown; }).suspect;
const bySize = (label: string, cause: string) => `O H.265 para ${label} saiu do ar: o WebRTC trocou sozinho para H264 porque ${cause}; não é defeito da placa de vídeo, o H.265 continua ligado.`;
const ONLY_EVEN = "e a placa de vídeo só aceita tamanho par";

/** `lines` de uma queda de `label` sem culpa: a causa, o contexto, e nada contado nem salvo. */
function assertNotBlamed(lines: string[], label: string, cause: string) {
    assert.ok(fell(lines, bySize(label, cause)), lines.join("\n"));
    assert.ok(!suspect(), "nada salvo");
    assert.equal(h265ProbeRecord()?.verdict, "ok");
    assert.equal(getLocalCaps().h265ProbeOk, true);
}

for (const [side, width, height, evenWidth, evenHeight] of [["largura", 1219, 800, 1218, 800], ["altura", 1274, 819, 1274, 818]] as const) {
    test(`queda com a captura impar na ${side} (${width}x${height}): nao e culpa do H.265; no par (${evenWidth}x${evenHeight}) e, como antes`, async () => {
        for (const [w, h, isOdd] of [[width, height, true], [evenWidth, evenHeight, false]] as const) {
            const v = await failing(`${side}${w}x${h}`);
            const restore = await capture(w, h);
            try {
                const since = logMark();
                v.fail();
                await seconds(rig, 2);
                const lines = since();
                assert.equal(plan(v.peerId).codec, "h264");
                if (isOdd) {
                    assertNotBlamed(lines, v.label, `a tela está em ${w}x${h}, ${ONLY_EVEN}`);
                    assert.ok(lines.some(l => l.includes(` No momento: 1920x1080, captura tela ${w}x${h}, nível 1080p60`)), lines.join("\n"));
                } else {
                    assert.ok(fell(lines, `${switchedAlone(v.label)}${capitalize(FIRST)}.`), lines.join("\n"));
                    await turns();
                    assert.ok(suspect(), "a 1a falha fica salva como suspeita");
                }
            } finally {
                await restore();
            }
        }
    });
}

test("2 espectadores caem juntos com a captura impar, e outro 16 s depois: H.265 ligado, nada salvo; a falha seguinte no tamanho par ainda e a 1a", async () => {
    const a = await failing("juntos1");
    const b = await failing("juntos2");
    const c = await failing("juntos3");
    const d = await failing("juntos4");
    const restore = await capture(1219, 800);
    try {
        const since = logMark();
        a.fail();
        b.fail();
        await seconds(rig, 2);
        for (const x of [a, b]) assertNotBlamed(since(), x.label, `a tela está em 1219x800, ${ONLY_EVEN}`);
        await seconds(rig, 16);
        c.fail();
        await seconds(rig, 2);
        assertNotBlamed(since(), c.label, `a tela está em 1219x800, ${ONLY_EVEN}`);
    } finally {
        await restore();
    }
    const since = logMark();
    d.fail();
    await seconds(rig, 2);
    assert.ok(fell(since(), `${switchedAlone(d.label)}${capitalize(FIRST)}.`), since().join("\n"));
});

test("a janela mudou de tamanho ha 2 s e esta par: nao e culpa do H.265 (o caso de mais de 5 s e o teste acima)", async () => {
    const v = await failing("mudou");
    rt.local!.source = { ...rt.local!.source, kind: "window" };
    const restore = await capture(1218, 800, 2);
    try {
        const since = logMark();
        v.fail();
        await seconds(rig, 1);
        assertNotBlamed(since(), v.label, "a janela acabou de mudar de tamanho (agora 1218x800)");
    } finally {
        rt.local!.source = { ...rt.local!.source, kind: "screen" };
        await restore();
    }
});

test("captura par, mas o tamanho codificado impar: nao e culpa do H.265", async () => {
    const v = await failing("codimpar", videoSenderStats({
        mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 900, bytesSent: 1_500_000,
        frameWidth: 1199, frameHeight: 720
    }));
    const since = logMark();
    v.fail();
    await seconds(rig, 2);
    assertNotBlamed(since(), v.label, `o vídeo está sendo codificado em 1199x720, ${ONLY_EVEN}`);
});

test("queda para o VP9 (processador) com a janela impar: ele sai da live como antes, e a barra fala do tamanho da janela", async () => {
    const v = await failing("barra", videoSenderStats({ mimeType: "video/VP9", encoderImplementation: "libvpx", powerEfficientEncoder: false, framesEncoded: 900, bytesSent: 1_500_000 }));
    rt.local!.source = { ...rt.local!.source, kind: "window" };
    const restore = await capture(1219, 800);
    try {
        v.fail();
        await seconds(rig, 2);
        assert.deepEqual(repliesTo(rig.room, v.peerId).at(-1), { op: "denied", reason: "nogpu" });
        assert.equal(rt.lastError, `barra saiu da live: a janela está em 1219x800, ${ONLY_EVEN}, e o WebRTC passou o envio para VP9, pelo processador. `
            + "Para ele assistir pelo processador, escolha VP9 em \"Formato de vídeo\".");
        assert.ok(!suspect());
    } finally {
        rt.local!.source = { ...rt.local!.source, kind: "screen" };
        await restore();
    }
});

test("H.265 fora da placa (powerEfficientEncoder false) com a captura impar: vai para a reserva sem culpa (o par e o teste acima)", async () => {
    const v = await watcher("foraimpar", BOTH);
    const restore = await capture(1219, 800);
    try {
        v.sender.stats = h265Stats({ powerEfficientEncoder: false, encoderImplementation: "?" });
        const since = logMark();
        await seconds(rig, 2);
        const lines = since();
        assert.ok(lines.some(l => l.startsWith(`O H.265 para ${v.label} não está sendo codificado pela placa de vídeo (?) — no momento: `)
            && l.endsWith(`: a tela está em 1219x800, ${ONLY_EVEN}; não é defeito da placa de vídeo, o H.265 continua ligado; trocando para H264 só para ${v.label}.`)), lines.join("\n"));
        assert.equal(plan(v.peerId).codec, "h264");
        assert.ok(!suspect());
        assert.equal(getLocalCaps().h265ProbeOk, true);
    } finally {
        await restore();
    }
});

test("o encoder H.265 morreu antes do 1o quadro: o WebRTC ja estava no H.264 (o libwebrtc poe o codec atual na frente da lista), o H.265 so presente nela: culpa do H.265 (1a falha: so ele)", async () => {
    const v = await watcher("morreu", BOTH);
    // nenhuma leitura em H.265 antes; a lista negociada com o H.264 (o codec de envio atual) em 1o e o H.265 depois
    const h264First = VIDEO.filter(c => c.mimeType === "video/H264").concat(VIDEO.filter(c => c.mimeType !== "video/H264"));
    v.sender.params.codecs = negotiatedCodecs(h264First);
    assert.equal(v.sender.params.codecs[0].mimeType, "video/H264");
    v.sender.stats = h264Stats(300);
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(fell(lines, `${switchedAlone(v.label)}${capitalize(FIRST)}.`), lines.join("\n"));
    await turns();
    assert.equal(h265ProbeRecord()?.verdict, "ok", "uma falha so: nada salvo");
    assert.equal(stuckRecord(), null);
    assert.equal(plan(v.peerId).codec, "h264");
    const next = await watcher("depoismorreu", BOTH);
    assert.equal(plan(next.peerId).codec, "h265");
});

test("H.265 fora da placa (powerEfficientEncoder false): so ele vai para a reserva H.264, sem reconectar; a 1a falha nao marca o H.265", async () => {
    const v = await watcher("fora", BOTH);
    v.sender.stats = h265Stats({ powerEfficientEncoder: false, encoderImplementation: "?" });
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.some(l => l.startsWith(`O H.265 para ${v.label} não está sendo codificado pela placa de vídeo (?) — no momento: 1920x1080, `)
        && l.endsWith(`: ${FIRST}; trocando para H264 só para ${v.label}.`)), lines.join("\n"));
    await turns();
    assert.equal(plan(v.peerId).codec, "h264");
    assert.equal(v.sender.encoding.codec?.mimeType, "video/H264", "trocado com setParameters");
    assert.equal(h265ProbeRecord()?.verdict, "ok");
    assert.equal(stuckRecord(), null);
});

test("H.265 fora da placa com o H.264 da placa travado nesta sessao: a reserva H.264 nao vale (nenhum encoder H.264 da placa e criado), ele sai da live", async () => {
    const v = await watcher("foratravado", BOTH);
    setH264HwStuck(true, true);
    v.sender.stats = h265Stats({ powerEfficientEncoder: false, encoderImplementation: "?" });
    const since = logMark();
    await seconds(rig, 2);
    const lines = since();
    assert.ok(lines.some(l => l.startsWith(`O H.265 para ${v.label} não está sendo codificado pela placa de vídeo (?) — no momento: `) && l.endsWith(`: ${FIRST}.`)), lines.join("\n"));
    assert.ok(lines.some(l => l.startsWith(`${v.label} saiu da live: o H.265 para ele saiu da placa de vídeo. `)), lines.join("\n"));
    assert.ok(!lines.some(l => l.includes("trocando para H264")), lines.join("\n"));
    await turns();
    assert.equal(sendPlanFor(v.peerId)?.codec, null, "nenhum envio para ele");
    assert.notEqual(v.sender.encoding.codec?.mimeType, "video/H264", "nada trocado para o H.264 da placa travada");
});

test("quem assiste nao decodificou o H.265 e pediu VP9: vai a reserva H.264 so para ele; nada fica marcado neste PC", async () => {
    const v = await watcher("naodecod", BOTH);
    let frames = 0;
    v.sender.stats = () => h265Stats({ sourceFrames: (frames += 60), sourceFps: 60 });
    await seconds(rig, 2);
    const since = logMark();
    onCodecRequest(v.peerId, { codec: "vp9" });
    await turns();
    const lines = since();
    assert.ok(lines.includes(`${v.label} não decodificou nenhum quadro do vídeo em H.265 e pediu VP9: trocando para H264 só para ${v.label}. `
        + "Não conta como queda do H.265 deste PC (pode ser o decodificador dele)."), lines.join("\n"));
    assert.equal(plan(v.peerId).codec, "h264");
    assert.equal(getLocalCaps().h265ProbeOk, true, "o H.265 deste PC continua");
});

test("H.265 fixado, espectador sem H.264 na placa (reserva Baseline da placa): o outro lado negociou H.264 (vira H.264) ou VP8 (o processador: ele sai da live); nada marcado", async () => {
    pluginSettings.set("codec", "h265");
    try {
        seq++;
        const make = async (name: string) => {
            const peerId = `p${name}`;
            const pc = await connectViewer(rig, peerId, String(830_000_000_000_000_000n + BigInt(seq++)), name, { h264HwDecode: false, hwDecode: { v: 1, h265: true } });
            rig.room.receive("watch", { op: "start" }, peerId);
            await turns();
            const sender = videoSenderOf(pc)!;
            sender.params.codecs = negotiatedCodecs(DEFAULT_VIDEO_CODECS);
            return { peerId, sender };
        };
        const a = await make("semres264");
        const b = await make("semresvp8");
        assert.deepEqual(plan(a.peerId), { codec: "h265", h264Profile: "42001f", gpuOnly: true, bitrate: undefined, label: undefined });
        a.sender.stats = videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("42001f"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 600, bytesSent: 900_000 });
        b.sender.stats = videoSenderStats({ mimeType: "video/VP8", encoderImplementation: "libvpx", powerEfficientEncoder: false, framesEncoded: 600, bytesSent: 900_000 });
        const since = logMark();
        await seconds(rig, 2);
        assert.deepEqual([plan(a.peerId).codec, plan(a.peerId).h264Profile], ["h264", "42001f"]);
        assert.equal(plan(b.peerId).codec, null, "o VP8 e o processador: ele saiu da live");
        assert.deepEqual(repliesTo(rig.room, b.peerId).at(-1), { op: "denied", reason: "nogpu" });
        const lines = since();
        assert.ok(lines.some(l => l.startsWith("semresvp8 (psemre) saiu da live: ele não negociou H.265 e o envio para ele ficou em VP8, pelo processador.")), lines.join("\n"));
        assert.ok(!lines.some(l => l.startsWith("semresvp8 (psemre) não negociou H.265")), "sem a linha de quem segue no codec do ar");
        assert.equal(getLocalCaps().h265ProbeOk, true);

        // com o VP9 escolhido na mao, o VP8 no ar vale (o processador escolhido): ele continua, tratado como o VP8
        const c = await make("vp8namao");
        pluginSettings.set("codec", "vp9");
        c.sender.stats = videoSenderStats({ mimeType: "video/VP8", encoderImplementation: "libvpx", powerEfficientEncoder: false, framesEncoded: 600, bytesSent: 900_000 });
        const sinceC = logMark();
        await seconds(rig, 2);
        assert.equal(plan(c.peerId).codec, "vp8");
        assert.ok(sinceC().includes("vp8namao (pvp8na) não negociou H.265: o vídeo para ele vai em VP8; nada fica marcado neste PC"), sinceC().join("\n"));
        assert.ok(!repliesTo(rig.room, c.peerId).some(r => r.op === "denied"));
    } finally {
        pluginSettings.set("codec", "h265");
    }
});

test("H.265 fixado com o Baseline da placa de reserva (espectador decodifica H.264 por software) que sai da placa antes de soltar algo (checkStall): envio parado grava na hora (sem a contagem leve), vai o que o automatico escolhe sem ele (H.264 Baseline da placa)", async () => {
    pluginSettings.set("codec", "h265");
    try {
        const peerId = "psemres";
        const pc = await connectViewer(rig, peerId, String(840_000_000_000_000_000n + BigInt(seq++)), "semres", { h264HwDecode: false, hwDecode: { v: 1, h265: true } });
        rig.room.receive("watch", { op: "start" }, peerId);
        await turns();
        const sender = videoSenderOf(pc)!;
        assert.equal(plan(peerId).codec, "h265");
        let source = 0;
        sender.stats = () => videoSenderStats({ mimeType: "video/H265", powerEfficientEncoder: false, encoderImplementation: "?", framesEncoded: 0, bytesSent: 0, sourceFrames: (source += 60), sourceFps: 60 });
        const since = logMark();
        await seconds(rig, H264_STALL_MS / 1000 + 2);
        const lines = since();
        assert.ok(lines.some(l => l.includes(`, fora da placa de vídeo: ${STALLED}`) && l.endsWith("trocando para H264 só para semres (psemre).")), lines.join("\n"));
        assert.equal(plan(peerId).codec, "h264");
        await turns();
        assert.equal(h265ProbeRecord()?.verdict, "broken", "envio parado: grava na hora, na 1a vez");
        assert.equal(h265ProbeRecord()?.source, "stream");
        assert.equal(getLocalCaps().h265ProbeOk, false);
        assert.equal(stuckRecord(), null);
    } finally {
        pluginSettings.set("codec", "h265");
    }
});

test("decisao H.265 negociada em H.264 High que trava: culpa do High (o negociado), nunca do H.265", async () => {
    const v = await watcher("travah264", BOTH);
    let source = 0;
    v.sender.stats = () => videoSenderStats({
        mimeType: "video/H264", codecFmtp: fmtp("640032"), framesEncoded: 0, bytesSent: 0, sourceFrames: (source += 60), sourceFps: 60,
        omit: ["encoderImplementation", "powerEfficientEncoder", "frameWidth", "frameHeight"]
    });
    const h265Before = h265ProbeRecord();
    const since = logMark();
    await seconds(rig, H264_STALL_MS / 1000 + 2);
    const lines = since();
    assert.ok(lines.some(l => l.includes(`: a placa de vídeo travou com H.264 High (perfil 640032). O envio para ${v.label} fica como está`)), lines.join("\n"));
    await turns();
    assert.equal(highProbeRecord()?.verdict, "broken", "o High leva a culpa");
    assert.deepEqual(h265ProbeRecord(), h265Before, "o H.265 nao");
    assert.equal(stuckRecord(), null);
});

test("um envio em H.265 que trava (nada sai): contido; marca o H.265, nunca o H.264; o aviso diz que da proxima vez vai sem o H.265", async () => {
    const v = await watcher("travah265", BOTH);
    assert.equal(plan(v.peerId).codec, "h265");
    let source = 0;
    v.sender.stats = () => videoSenderStats({
        mimeType: "video/H265", framesEncoded: 0, bytesSent: 0, sourceFrames: (source += 60), sourceFps: 60,
        // com o nome: a placa abriu o encoder e ele parou (sem nome ele nem abriu: streaming.gpuOnly.test.ts)
        encoderImplementation: NVENC_HEVC, powerEfficientEncoder: true, omit: ["frameWidth", "frameHeight"]
    });
    const since = logMark();
    await seconds(rig, H264_STALL_MS / 1000 + 2);
    const lines = since();
    assert.ok(lines.some(l => l.includes(`O encoder H.265 para ${v.label} não codificou nenhum quadro`)
        && l.includes(`: a placa de vídeo travou com H.265. O envio para ${v.label} fica como está até o Discord reiniciar `)
        && l.endsWith("O H.265 fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa); nesta sessão, os próximos espectadores ficam de fora (a não ser com VP9 escolhido na mão em \"Formato de vídeo\").")), lines.join("\n"));
    assert.equal(rt.lastError, STUCK_NOTICE_H265);
    assert.equal(plan(v.peerId).codec, "h265", "contido: nada troca o codec");
    assert.equal(getLocalCaps().h264HwEncode, false, "VP9 ate reiniciar");
    await turns();
    assert.equal(stuckRecord(), null, "o H.264 nao fica marcado: na proxima abertura, o H.264 da placa");
    assert.equal(h265ProbeRecord()?.verdict, "broken");
    assert.equal(h265ProbeRecord()?.detail, "o encoder da placa de vídeo travou numa transmissão em H.265");
});
