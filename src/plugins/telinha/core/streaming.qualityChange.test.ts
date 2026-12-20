/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes de trocar a Resolucao/FPS com a transmissao no ar (actions.ts → changeStreamQuality → startStreaming com a mesma
// fonte), do lado do que cada espectador recebe: quem ja tinha saido do H.264 (pediu VP9 ou o encoder caiu) continua no
// VP9 na captura nova (carryCodecs), e a troca fica bloqueada enquanto um envio H.264 da placa de video ainda nao mandou
// video (o mesmo sinal do checkStall) ou com um envio travado (qualityLockOf): a troca desmonta o envio de cada um
// (removeStream), e desmontar um encoder travado trava o Discord. Rodar:
//   pnpm test:file src/plugins/telinha/core/streaming.qualityChange.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { changeStreamQuality } from "@plugins/telinha/actions";
import { rt } from "@plugins/telinha/core/context";
import { getState } from "@plugins/telinha/store";
import { installWebAudio } from "@test/fakes/audio";
import { pluginSettings } from "@test/fakes/vencord";
import { captureStream, type FakeMediaStream, type FakeRTCPeerConnection, videoSenderStats } from "@test/fakes/webrtc";
import { connectViewer, createRig, destroyRig, enterCall, logMark, removalsFrom, repliesTo, screenOptions, seconds, type StreamingRig, turns, videoSenderOf, windowOptions } from "@test/helpers/wpb-streaming";

import { getLocalCaps, setH264HwStuck } from "./codec";
import {
    H264_STALL_MS, noGpuSendText, QUALITY_LOCK_STARTING, QUALITY_LOCK_STUCK, qualityChangeBlocked, RECAPTURE_STUCK_TEXT, sendPlanFor, SENT_MIN_BYTES, startStreaming, stopStreaming
} from "./streaming";

const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";

let rig: StreamingRig;
let seq = 0;
/** o espectador do envio travado (o teste do travado → o do codec fixado) */
let stuck: TestViewer | null = null;

/** O que o envio H.264 da placa ja mandou (bytesSent); 0 = nada saiu ainda. Mudavel no meio. */
interface Out {
    bytes: number;
}

interface TestViewer {
    peerId: string;
    label: string;
    pc: FakeRTCPeerConnection;
    out: Out;
}

/**
 * Estatisticas do envio H.264 da placa (NVENC) com a captura entregando 60 fps e `out.bytes` enviados. `named` false: sem
 * encoderImplementation nem powerEfficientEncoder (o Chromium nao diz o encoder, como no log da AMD de 31/10).
 */
function h264Stats(out: Out, named = true) {
    let frames = 0;
    let at = rig.clock.now();
    return () => {
        const now = rig.clock.now();
        frames += (now - at) / 1000 * 60;
        at = now;
        return videoSenderStats({
            mimeType: "video/H264", encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: out.bytes ? 600 : 0,
            bytesSent: out.bytes, sourceFrames: Math.floor(frames + 1e-9), sourceFps: 60,
            omit: named ? [] : ["encoderImplementation", "powerEfficientEncoder"]
        });
    };
}

/** O envio de video atual para `v` (o da captura de agora) reporta `v.out`. */
function report(v: TestViewer, named = true) {
    videoSenderOf(v.pc)!.stats = h264Stats(v.out, named);
}

/** Um espectador novo (decodifica H.264 por hardware) que pede para assistir; `bytes`: o que o envio dele ja mandou. */
async function watcher(name: string, bytes: number, named = true): Promise<TestViewer> {
    seq++;
    const peerId = `q${name}`;
    const pc = await connectViewer(rig, peerId, String(830_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: true });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const v = { peerId, label: `${name} (${peerId.slice(0, 6)})`, pc, out: { bytes } };
    report(v, named);
    return v;
}

const SENDING = 5_000_000;

/** O espectador pede VP9 (viewing.ts → askForVp9). */
async function askVp9(v: TestViewer) {
    rig.room.receive("codec", { codec: "vp9" }, v.peerId);
    await turns();
}

/** O VP9 escolhido na mao so durante `fn` (o pedido de VP9 so e atendido com ele; no automatico, quem pede sai da live). */
async function vp9ByHandFor(fn: () => Promise<void>) {
    pluginSettings.set("codec", "vp9");
    try {
        await fn();
    } finally {
        pluginSettings.set("codec", "auto");
    }
}

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtc.mediaCapabilities.hwEncode = ["42001f"];
            rtc.mediaCapabilities.hwDecode = ["42001f"];
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h264HwEncode; i++) await turns(1);
    assert.equal(getLocalCaps().h264HwProfile, "42001f", "a sonda achou o H.264 na placa");
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
    await startStreaming(screenOptions());
});

after(async () => {
    stopStreaming();
    await destroyRig(rig);
});

describe("trocar a qualidade no ar", () => {
    test("com o VP9 escolhido na mao: quem ja foi para o VP9 continua no VP9 na captura nova (carryCodecs); quem esta no H.264 recomeca pela regra do VP9 na mao", async () => {
        const a = await watcher("pediuvp9", SENDING);
        await seconds(rig, 2);
        pluginSettings.set("codec", "vp9");
        try {
            // ele pede VP9 com o VP9 na mao: vai para o VP9 (no automatico, sairia da live)
            await askVp9(a);
            assert.equal(sendPlanFor(a.peerId)?.codec, "vp9");
            assert.equal(qualityChangeBlocked(), null, "o envio ja manda video");

            pluginSettings.set("codec", "vp8"); // o VP8 guardado de versoes antigas vale como o VP9 na mao
            const before = rt.local;
            const since = logMark();
            await changeStreamQuality("720p30");
            assert.notEqual(rt.local, before, "capturou de novo");
            assert.equal(sendPlanFor(a.peerId)?.codec, "vp9", "a captura nova comeca no VP9 para ele");
            assert.ok(since().some(l => l.startsWith(`Enviando para ${a.label}: codec VP9 (o mesmo da captura anterior: `)), "o log diz de onde veio o codec");

            // o pedido dele ja foi atendido: repetido, nada (nao volta a trocar)
            const again = logMark();
            await seconds(rig, 6);
            rig.room.receive("codec", { codec: "vp9" }, a.peerId);
            await turns();
            assert.deepEqual(again().filter(l => l.includes(`${a.label} não decodificou`) || l.includes(`Pedido de VP9 de ${a.label}`)), []);
        } finally {
            pluginSettings.set("codec", "auto");
        }
        rig.room.receive("watch", { op: "stop" }, a.peerId);
        await turns();
    });

    test("sem o VP9 na mao: o VP9 de quem pediu (ou caiu) nao vai para a captura nova; ele e decidido de novo pela placa e quem esta no H.264 recomeca nele", async () => {
        const a = await watcher("pediuvp9b", SENDING);
        const b = await watcher("h264", SENDING);
        await seconds(rig, 2);
        await vp9ByHandFor(() => askVp9(a));
        assert.equal(sendPlanFor(a.peerId)?.codec, "vp9");
        assert.equal(qualityChangeBlocked(), null, "os dois envios ja mandam video");

        const before = rt.local;
        const since = logMark();
        await changeStreamQuality("1080p30");
        assert.notEqual(rt.local, before, "capturou de novo");
        assert.equal(sendPlanFor(a.peerId)?.codec, "h264", "decidido de novo: ha H.264 na placa");
        assert.equal(sendPlanFor(b.peerId)?.codec, "h264");
        const lines = since();
        assert.ok(lines.some(l => l.startsWith(`Enviando para ${a.label}: codec H264 (`) && !l.includes("o mesmo da captura anterior")), "nao e o codec carregado");

        // o envio novo do H.264 da placa ainda nao mandou video: a qualidade fica bloqueada ate ele mandar
        a.out = { bytes: SENDING };
        report(a);
        b.out = { bytes: 0 };
        report(b);
        await seconds(rig, 1);
        assert.equal(getState().local?.qualityLock, QUALITY_LOCK_STARTING);
        b.out.bytes = SENDING;
        await seconds(rig, 1);
        assert.equal(getState().local?.qualityLock, undefined, "liberada");
        for (const v of [a, b]) rig.room.receive("watch", { op: "stop" }, v.peerId);
        await turns();
    });

    test("a placa travou nesta sessao com a live no ar (sem outro caminho pela placa na captura nova): a troca e recusada e quem assiste continua como esta", async () => {
        const a = await watcher("semplaca", SENDING);
        const b = await watcher("semplacah264", SENDING);
        await seconds(rig, 2);
        await vp9ByHandFor(() => askVp9(a));
        assert.equal(sendPlanFor(a.peerId)?.codec, "vp9");
        assert.equal(qualityChangeBlocked(), null);
        assert.equal(noGpuSendText(), null, "a placa boa: a troca nao e bloqueada");

        setH264HwStuck(true, true);
        try {
            // antes, a captura nova recusava cada espectador saudavel ("nogpu") e o aviso nem ia para a barra
            const before = rt.local;
            const removals = [a, b].map(v => removalsFrom(rig.room, v.peerId).length);
            assert.equal(noGpuSendText(), RECAPTURE_STUCK_TEXT, "o seletor de fonte mostra o mesmo no \"Trocar\"");
            await assert.rejects(changeStreamQuality("720p30"), { message: RECAPTURE_STUCK_TEXT });
            assert.equal(rt.local, before, "nao capturou de novo");
            assert.equal(rt.lastError, RECAPTURE_STUCK_TEXT);
            for (const v of [a, b]) {
                assert.ok(rt.local?.viewers.has(v.peerId), `${v.label} continua assistindo`);
                assert.ok(!repliesTo(rig.room, v.peerId).some(r => r.op === "denied"), v.label);
            }
            assert.deepEqual([a, b].map(v => removalsFrom(rig.room, v.peerId).length), removals, "nada desmontado");
            assert.equal(sendPlanFor(a.peerId)?.codec, "vp9");
            assert.equal(sendPlanFor(b.peerId)?.codec, "h264");
            // o VP9 escolhido na mao: o processador vale, a troca passa
            pluginSettings.set("codec", "vp9");
            assert.equal(noGpuSendText(), null);
        } finally {
            pluginSettings.set("codec", "auto");
            setH264HwStuck(false);
            rt.lastError = null;
        }
        assert.equal(noGpuSendText(), null, "a placa de volta: a troca nao e bloqueada");
        const before = rt.local;
        await changeStreamQuality("720p30");
        assert.notEqual(rt.local, before, "capturou de novo");
        for (const v of [a, b]) rig.room.receive("watch", { op: "stop" }, v.peerId);
        await turns();
    });

    test("a placa trava enquanto a captura nova e pedida (depois da 1a checagem): desiste antes de desmontar; a do ar e quem assiste continuam", async () => {
        const a = await watcher("travanomeio", SENDING);
        await seconds(rig, 2);
        const before = rt.local!;
        let release!: () => void;
        let fresh: FakeMediaStream | null = null;
        rig.rtc.mediaDevices.getDisplayMediaImpl = constraints => new Promise(resolve => {
            release = () => resolve(fresh = captureStream({ audio: !!constraints.audio }));
        });
        try {
            const change = changeStreamQuality("1080p60");
            await turns();
            setH264HwStuck(true, true);
            release();
            await assert.rejects(change, { message: RECAPTURE_STUCK_TEXT });
            assert.equal(rt.local, before, "a captura do ar continua");
            assert.ok(fresh!.getTracks().every(t => t.readyState === "ended"), "a captura nova parou");
            assert.ok(rt.local?.viewers.has(a.peerId), "quem assiste continua");
            assert.ok(!repliesTo(rig.room, a.peerId).some(r => r.op === "denied"));
            assert.equal(removalsFrom(rig.room, a.peerId).length, 0, "nada desmontado");
        } finally {
            setH264HwStuck(false);
            rt.lastError = null;
            rig.rtc.mediaDevices.getDisplayMediaImpl = constraints => Promise.resolve(captureStream({ audio: !!constraints.audio }));
        }
        rig.room.receive("watch", { op: "stop" }, a.peerId);
        await turns();
    });

    test("um envio H.264 da placa que ainda nao mandou video: os botoes desligam e a troca e recusada, sem desmontar nada", async () => {
        const v = await watcher("comecando", 0);
        await seconds(rig, 1);
        assert.equal(getState().local?.qualityLock, QUALITY_LOCK_STARTING);

        const before = rt.local;
        const removals = removalsFrom(rig.room, v.peerId).length;
        await assert.rejects(changeStreamQuality("1080p30"), { message: QUALITY_LOCK_STARTING });
        assert.equal(rt.local, before, "nao capturou de novo");
        assert.equal(removalsFrom(rig.room, v.peerId).length, removals, "nenhum removeStream no envio que pode estar travado");

        // um quadro-chave abaixo do SENT_MIN_BYTES ainda nao conta (o mesmo sinal do checkStall); acima, libera
        v.out.bytes = SENT_MIN_BYTES - 1;
        await seconds(rig, 1);
        assert.equal(qualityChangeBlocked(), QUALITY_LOCK_STARTING);
        v.out.bytes = SENT_MIN_BYTES;
        await seconds(rig, 1);
        assert.equal(qualityChangeBlocked(), null);
        assert.equal(getState().local?.qualityLock, undefined);
        await changeStreamQuality("1080p30");
        assert.notEqual(rt.local, before);
        rig.room.receive("watch", { op: "stop" }, v.peerId);
        await turns();
    });

    test("um espectador entra enquanto a captura nova e pedida: desiste antes de desmontar; a nova para e a do ar continua", async () => {
        const before = rt.local!;
        let release!: () => void;
        let fresh: FakeMediaStream | null = null;
        rig.rtc.mediaDevices.getDisplayMediaImpl = constraints => new Promise(resolve => {
            release = () => resolve(fresh = captureStream({ audio: !!constraints.audio }));
        });
        try {
            const change = changeStreamQuality("720p60");
            await turns();
            const v = await watcher("nomeio", 0);
            release();
            await assert.rejects(change, { message: QUALITY_LOCK_STARTING });
            assert.equal(rt.local, before, "a captura do ar continua");
            assert.ok(fresh!.getTracks().every(t => t.readyState === "ended"), "a captura nova parou");
            assert.ok(before.stream.getTracks().every(t => t.readyState === "live"));
            assert.equal(removalsFrom(rig.room, v.peerId).length, 0, "nenhum removeStream no envio que ainda nao mandou video");
            v.out.bytes = SENDING;
            await seconds(rig, 1);
            rig.room.receive("watch", { op: "stop" }, v.peerId);
            await turns();
        } finally {
            rig.rtc.mediaDevices.getDisplayMediaImpl = constraints => Promise.resolve(captureStream({ audio: !!constraints.audio }));
        }
    });

    test("Trocar para outra fonte com um envio H.264 da placa comecando: recusado do mesmo jeito", async () => {
        const v = await watcher("trocar", 0);
        const before = rt.local;
        await assert.rejects(startStreaming(windowOptions()), { message: QUALITY_LOCK_STARTING });
        assert.equal(rt.local, before);
        v.out.bytes = SENDING;
        await seconds(rig, 1);
        rig.room.receive("watch", { op: "stop" }, v.peerId);
        await turns();
    });

    test("tela inteira com som, cancelada no fim: o ajudante de audio da captura no ar continua (nada novo comecou)", async () => {
        const audio = installWebAudio();
        const reads: { id: number; resolve: (r: unknown) => void; }[] = [];
        let starts = 0;
        rig.native.telinha.startScreenAudio = async () => ({ ok: true, id: ++starts, sampleRate: 48000, channels: 2 });
        rig.native.telinha.readScreenAudio = (id: number) => new Promise(resolve => reads.push({ id, resolve }));
        let release!: () => void;
        try {
            await startStreaming(screenOptions({ withAudio: true }));
            await turns();
            const before = rt.local!;
            assert.equal(before.info.hasAudio, true);
            rig.rtc.mediaDevices.getDisplayMediaImpl = constraints => new Promise(resolve => {
                release = () => resolve(captureStream({ audio: !!constraints.audio }));
            });
            const change = changeStreamQuality("1440p30");
            await turns();
            const v = await watcher("comsom", 0);
            release();
            await assert.rejects(change, { message: QUALITY_LOCK_STARTING });
            assert.equal(rt.local, before);
            assert.equal(starts, 1, "o ajudante da captura nova nem comecou (tomaria o lugar do audio no ar)");

            // o audio no ar continua sendo lido do ajudante: a proxima leitura chega e outra e pedida
            const pending = reads.length;
            reads.at(-1)!.resolve({ pcm: null, ended: false });
            await turns();
            assert.equal(reads.length, pending + 1);
            assert.equal(reads.at(-1)!.id, 1);
            assert.ok(before.stream.getAudioTracks().every(t => t.readyState === "live"));
            v.out.bytes = SENDING;
            await seconds(rig, 1);
            rig.room.receive("watch", { op: "stop" }, v.peerId);
            await turns();
        } finally {
            rig.rtc.mediaDevices.getDisplayMediaImpl = constraints => Promise.resolve(captureStream({ audio: !!constraints.audio }));
            audio.restore();
        }
    });

    test("quem pede para assistir enquanto o audio da tela nova comeca espera e recebe a captura nova (nada desmontado)", async () => {
        const audio = installWebAudio();
        let audioStarted!: () => void;
        rig.native.telinha.startScreenAudio = () => new Promise(resolve => {
            audioStarted = () => resolve({ ok: true, id: 50, sampleRate: 48000, channels: 2 });
        });
        rig.native.telinha.readScreenAudio = () => new Promise(() => { });
        try {
            const before = rt.local!;
            const change = changeStreamQuality("720p30");
            await turns();
            seq++;
            const peerId = "qespera";
            const pc = await connectViewer(rig, peerId, String(830_000_000_000_000_000n + BigInt(seq)), "espera", { h264HwDecode: true });
            rig.room.receive("watch", { op: "start" }, peerId);
            await turns();
            assert.equal(before.viewers.has(peerId), false, "nao comecou na captura que vai ser desmontada");
            audioStarted();
            await change;
            await turns();
            assert.notEqual(rt.local, before);
            assert.ok(rt.local!.viewers.has(peerId), "recebe a captura nova");
            assert.equal(removalsFrom(rig.room, peerId).length, 0);
            const v = { peerId, label: "", pc, out: { bytes: SENDING } };
            report(v);
            await seconds(rig, 1);
            rig.room.receive("watch", { op: "stop" }, peerId);
            await turns();
        } finally {
            audio.restore();
        }
    });

    // por ultimo: o envio travado desliga o H.264 automatico nesta sessao
    test("com um envio travado (contido), a troca fica bloqueada", async () => {
        const v = await watcher("travado", 0);
        await seconds(rig, H264_STALL_MS / 1000 + 2);
        assert.equal(getState().local?.qualityLock, QUALITY_LOCK_STUCK);
        const before = rt.local;
        await assert.rejects(changeStreamQuality("720p60"), { message: QUALITY_LOCK_STUCK });
        assert.equal(rt.local, before);
        assert.equal(removalsFrom(rig.room, v.peerId).length, 0);
        stuck = v;
    });

    test("codec fixado em H.264 com o da placa desligado (marca de travado): o espectador novo e recusado (nogpu), sem envio software e sem trava de qualidade", async () => {
        assert.equal(getLocalCaps().h264HwEncode, false, "a marca do travado desligou o H.264 da placa");
        rig.room.receive("watch", { op: "stop" }, stuck!.peerId);
        await turns();
        assert.equal(qualityChangeBlocked(), null);
        pluginSettings.set("codec", "h264");
        try {
            const peerId = "qfixado";
            await connectViewer(rig, peerId, String(830_000_000_000_000_000n + BigInt(++seq)), "fixado", { h264HwDecode: true });
            const since = logMark();
            rig.room.receive("watch", { op: "start" }, peerId);
            await turns();
            assert.deepEqual(repliesTo(rig.room, peerId).at(-1), { op: "denied", reason: "nogpu" });
            assert.ok(!rt.local?.viewers.has(peerId), "nao vira espectador");
            assert.ok(since().some(l => l.includes("H.264 fixado nas configurações, mas este PC não codifica H.264 pela placa") && l.includes("recusado")));
            await seconds(rig, 2);
            assert.equal(qualityChangeBlocked(), null, "nenhum envio software que possa ser o da placa");
        } finally {
            pluginSettings.set("codec", "auto");
        }
    });
});
