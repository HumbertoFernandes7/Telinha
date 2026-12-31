/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do acerto do tamanho dos quadros dentro da transmissao (core/streaming.ts + core/evenTrack.ts), com o navegador
// falso (test/fakes/captureCopy.ts): quando liga (textura + janela, ou tela impar), quem usa a faixa corrigida (envios e
// previa) e quem continua na original, a falha (a transmissao para; a original nunca vai para um envio), entrar, sair e
// trocar de fonte, a escala reaplicada na hora em que o tamanho muda, a culpa do H.265 e a peca parada no checkStall.
// Este PC codifica H.264 e H.265 na placa (sondas salvas).
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.even.test.ts

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { getLocalPreviewStream } from "@plugins/telinha/actions";
import { getState } from "@plugins/telinha/store";
import { type FakeCopyEnv, fakeCopyEnv, type FakeCopyWorker } from "@test/fakes/captureCopy";
import { installNative } from "@test/fakes/native";
import { pluginSettings } from "@test/fakes/vencord";
import {
    captureStream, DEFAULT_VIDEO_CODECS, type FakeMediaStream, type FakeMediaStreamTrack, FakeRTCRtpSender, negotiatedCodecs, rtpCapabilities, videoSenderStats
} from "@test/fakes/webrtc";
import {
    connectViewer, createRig, destroyRig, enterCall, leaveCall, logMark, removalsFrom, screenOptions, seconds, type StreamingRig, streamsTo, turns, videoSenderOf, windowOptions
} from "@test/helpers/wpb-streaming";

import { refreshGpuCapture, resetCaptureBoostForTests } from "./captureBoost";
import { resetCaptureCopyForTests, setCaptureCopyEnvForTests, setCopyOnArrivalForTests } from "./captureCopy";
import { getLocalCaps, setH264HwStuck, setH265ProbeOk } from "./codec";
import { captureTrackOf, rt } from "./context";
import { type EvenTrackStats, resetEvenTrackForTests } from "./evenTrack";
import { isContained } from "./peerConnection";
import { scaledSize } from "./quality/levels";
import { H264_STALL_MS, startStreaming, stopStreaming } from "./streaming";
import { resetHwOnlySendFailuresForTests } from "./stuckEncoder";

const TEXTURE_ON = { loader: true, build: 26300, supported: true, saved: true, requested: true, applied: true, loaderNote: null, enableFeatures: null, saveError: null };
const FAILED_TEXT = "A transmissão parou por um problema na captura. É só transmitir de novo.";
const NVENC_HEVC = "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)";
const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";
const fmtp = (profile: string) => `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`;
const VIDEO: RTCRtpCodec[] = [
    ...DEFAULT_VIDEO_CODECS, { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: fmtp("640032") },
    { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" }
];
const OK = "30 pacotes de 30 quadros";
const PROBED_AT = new Date(2026, 10, 2, 9, 0).getTime();
const H265_PROBE = { at: PROBED_AT, env: {}, verdict: "ok", detail: OK, codec: "hvc1.1.6.L123.B0" };

let rig: StreamingRig;
let fake: FakeCopyEnv;
/** o tamanho do proximo getDisplayMedia */
let size = { width: 1920, height: 1080 };
/** o que o getDisplayMedia entregou, o mais novo por ultimo */
let captures: { stream: FakeMediaStream; track: FakeMediaStreamTrack; }[] = [];
const latest = () => captures[captures.length - 1];
/** todo replaceTrack de todo envio */
const replaced: (FakeMediaStreamTrack | null)[] = [];
const { replaceTrack } = FakeRTCRtpSender.prototype;
/** contadores que o Worker responde; `mute` = nao responde */
let stats: Partial<EvenTrackStats> & { mute?: boolean; } = {};
let seq = 0;

// faixas, streams e Workers sao objetos grandes: sempre por identidade (assert.ok(a === b)), nunca assert.equal/deepEqual
const same = (a: unknown, b: unknown, what: string) => assert.ok(a === b, what);
const videoOf = (s: unknown) => (s as FakeMediaStream).getVideoTracks();

/** A captura muda de tamanho e o primeiro quadro no tamanho novo sai do Worker (sem esperar o tick). */
function resize(width: number, height: number, worker: FakeCopyWorker = fake.worker) {
    latest().track.setSettings({ width, height });
    worker.emit({ type: "size", source: { width, height }, out: { width: Math.ceil(width / 4) * 4, height: Math.ceil(height / 4) * 4 } });
}

/** Comeca com uma captura `width`x`height` (sem nenhum quadro ainda). */
async function start(width: number, height: number, opts = windowOptions()) {
    size = { width, height };
    await startStreaming(opts);
}

async function watcher(name: string, hwDecode?: unknown) {
    seq++;
    const peerId = `ev${name}`;
    const pc = await connectViewer(rig, peerId, String(830_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: true, hwDecode });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    if (sender) sender.params.codecs = negotiatedCodecs(VIDEO);
    return { peerId, pc, sender, label: `${name} (${peerId.slice(0, 6)})`, contained: () => isContained(pc as unknown as RTCPeerConnection) };
}

/** O encoder da placa sem soltar nada (nem o nome), com a captura andando. */
function frozen(mimeType = "video/H265") {
    return () => videoSenderStats({
        mimeType, framesEncoded: 0, bytesSent: 0, sourceFrames: 0, omit: ["encoderImplementation", "powerEfficientEncoder", "frameWidth", "frameHeight"]
    });
}

/** Nenhum envio recebeu a faixa original de uma captura com a peca ligada (addStream e replaceTrack). */
function assertNeverOriginal(from = 0) {
    const originals = new Set(captures.map(c => c.track));
    assert.ok(!rig.room.streamsAdded.slice(from).some(c => videoOf(c.stream).some(t => originals.has(t))), "addStream com a faixa original");
    assert.ok(!replaced.some(t => t && originals.has(t)), "replaceTrack com a faixa original");
}

async function textureCapture(on: boolean) {
    rig.native.restore();
    rig.native = installNative(on ? { gpuCaptureStatus: async () => TEXTURE_ON } : {});
    resetCaptureBoostForTests();
    if (on) await refreshGpuCapture();
}

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtpCapabilities.sender = { ...rtpCapabilities.sender, video: VIDEO };
            rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: VIDEO };
            rtc.mediaCapabilities.hwEncode = ["42001f", "640032", "h265"];
            rtc.mediaCapabilities.hwDecode = ["42001f", "640032", "h265"];
            pluginSettings.load({
                hwH264Probe: { at: PROBED_AT, env: {}, verdict: "ok", detail: OK },
                hwH264HighProbe: { at: PROBED_AT, env: {}, verdict: "ok", detail: OK, profile: "640032" },
                hwH265Probe: H265_PROBE
            });
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h265ProbeOk; i++) await turns(1);
    assert.equal(getLocalCaps().h265ProbeOk, true);
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
    pluginSettings.set("codec", "h265");
    FakeRTCRtpSender.prototype.replaceTrack = function (track) {
        replaced.push(track);
        return replaceTrack.call(this, track);
    };
    rig.rtc.mediaDevices.getDisplayMediaImpl = constraints => {
        const stream = captureStream({ audio: !!constraints.audio, video: { ...size, frameRate: 60 } });
        const track = stream.getVideoTracks()[0];
        // a captura entrega 60 quadros por segundo
        const t0 = rig.clock.now();
        Object.defineProperty(track, "stats", { configurable: true, get: () => ({ totalFrames: Math.round((rig.clock.now() - t0) * 60 / 1000) }) });
        captures.push({ stream, track });
        return Promise.resolve(stream);
    };
    await textureCapture(true);
});

after(async () => {
    FakeRTCRtpSender.prototype.replaceTrack = replaceTrack;
    pluginSettings.set("autoQuality", true);
    pluginSettings.set("requireVerifiedIdentity", true);
    pluginSettings.set("codec", "auto");
    resetCaptureCopyForTests();
    resetEvenTrackForTests();
    resetCaptureBoostForTests();
    await destroyRig(rig);
});

beforeEach(() => {
    captures = [];
    replaced.length = 0;
    fake = fakeCopyEnv();
    let written = 0;
    stats = {};
    // o Worker de verdade so responde aos contadores; por padrao os quadros andam (o vigia nao desiste)
    fake.script = (w, d) => {
        if (d?.op !== "stats" || stats.mute) return;
        w.emit({ type: "stats", frames: 0, intact: 0, painted: 0, written: (written += 120), dropped: 0, failed: 0, rejected: 0, paintMs: 0, paintMax: 0, source: null, out: null, ...stats });
    };
    setCaptureCopyEnvForTests(fake.env);
    setH264HwStuck(false);
    setH265ProbeOk(true);
    resetHwOnlySendFailuresForTests();
    pluginSettings.set("hwH265Probe", H265_PROBE);
});

afterEach(async () => {
    stopStreaming();
    setCopyOnArrivalForTests(null);
    await turns();
});

describe("acerto do tamanho: quando liga", () => {
    for (const [what, width, height] of [["ímpar", 1219, 800], ["par que não é múltiplo de 4", 1218, 802], ["múltiplo de 4", 1280, 720]] as const) {
        test(`janela em tamanho ${what} (${width}x${height}): os envios e a prévia usam a faixa corrigida; o resto fica na original`, async () => {
            const since = logMark();
            await start(width, height, windowOptions({ withAudio: true }));
            const local = rt.local!;
            const [generator] = fake.generators;
            const { stream, track } = latest();
            same(fake.processors[0].track, track, "a peça lê a faixa do getDisplayMedia");
            assert.ok(videoOf(local.stream).length === 1 && videoOf(local.stream)[0] === generator, "o que vai para os envios é a faixa corrigida");
            same(local.stream.getAudioTracks()[0], stream.getAudioTracks()[0], "o áudio é o da captura");
            same(captureTrackOf(local), track, "a original fica para o resto");
            same(getLocalPreviewStream(), local.stream, "a prévia mostra o que os outros veem");
            assert.equal(generator.contentHint, "motion");
            assert.equal(track.contentHint, "motion");
            assert.ok(!local.copy);
            // o tamanho mostrado e o da captura, tambem depois de a peca completar os quadros
            resize(width, height);
            await seconds(rig, 1);
            assert.deepEqual([local.info.width, local.info.height], [width, height]);
            assert.ok(since().some(l => l.startsWith(`Transmitindo ${width}x${height} @ 60 fps com áudio`)));

            const v = await watcher(`liga${width}`);
            same(streamsTo(rig.room, v.peerId).at(-1)?.stream, local.stream, "o addStream leva o stream corrigido");
            same(v.sender.track, generator, "o envio usa a faixa corrigida");
            assertNeverOriginal();
        });
    }

    for (const [width, height] of [[2560, 1440], [1366, 768]]) {
        test(`tela em tamanho par (${width}x${height}): nada muda, a captura vai direto`, async () => {
            await start(width, height, screenOptions());
            assert.equal(fake.workers.length, 0);
            assert.ok(!rt.local!.even);
            same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
        });
    }

    for (const [width, height] of [[1219, 800], [1274, 819]]) {
        test(`tela em tamanho ímpar (${width}x${height}): liga`, async () => {
            await start(width, height, screenOptions());
            same(videoOf(rt.local!.stream)[0], fake.generators[0], "a faixa corrigida");
        });
    }

    test("sem a captura por textura: a janela ímpar vai direto (o Chromium já entrega tamanho par)", async () => {
        await textureCapture(false);
        try {
            await start(1219, 800);
            assert.equal(fake.workers.length, 0);
            same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
        } finally {
            stopStreaming();
            await textureCapture(true);
        }
    });

    test("com a cópia na hora ligada (teste), as duas nunca empilham: a janela usa só o acerto", async () => {
        setCopyOnArrivalForTests(true);
        await start(1219, 800);
        assert.equal(fake.workers.length, 1);
        assert.deepEqual(fake.worker.ops(), ["run"], "o Worker do acerto, não o da cópia (init)");
        assert.ok(!rt.local!.copy);
        same(videoOf(rt.local!.stream)[0], fake.generators[0], "a faixa corrigida");
    });

    test("não ligou (null): a captura vai direto, como antes, com uma linha no log", async () => {
        setCaptureCopyEnvForTests({ ...fake.env, MediaStreamTrackGenerator: undefined });
        const since = logMark();
        await start(1219, 800);
        assert.ok(!rt.local!.even);
        same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
        const v = await watcher("semgerador");
        same(v.sender.track, latest().track, "o envio usa a captura");
        assert.deepEqual(since().filter(l => l.includes("tamanho dos quadros")), ["Captura pela placa: não deu para ligar o acerto do tamanho dos quadros (sem MediaStreamTrackProcessor/Generator)"]);
    });
});

describe("acerto do tamanho: entrar, sair, trocar e falhar", () => {
    test("parar: a captura, a faixa corrigida, o Worker e o que segura a captura param", async () => {
        await start(1219, 800);
        const v = await watcher("parar");
        stopStreaming();
        assert.equal(latest().track.readyState, "ended");
        assert.equal(fake.generators[0].readyState, "ended");
        assert.equal(fake.worker.ops().at(-1), "stop");
        assert.equal(fake.holders[0].closed, true);
        assert.equal(removalsFrom(rig.room, v.peerId).length, 1);
        rig.clock.tick(1500);
        assert.equal(fake.worker.terminated, true);
    });

    test("a janela fecha: a mensagem de sempre, não a do problema na captura", async () => {
        await start(1219, 800);
        latest().track.end();
        fake.worker.emit({ type: "ended" });
        await turns();
        assert.ok(!rt.local);
        assert.equal(getState().lastError, "A transmissão parou: a janela foi fechada ou a placa de vídeo reiniciou. É só transmitir de novo.");
        assert.equal(fake.generators[0].readyState, "ended");
    });

    test("falha no meio: a transmissão para e pede para transmitir de novo; ninguém recebe a faixa original", async () => {
        await start(1219, 800);
        const a = await watcher("falhaA", { v: 1, h264High: true, h265: true });
        const b = await watcher("falhaB");
        const since = logMark();
        fake.worker.fail("sem memória");
        await turns();
        assert.ok(!rt.local);
        assert.ok(!getState().local);
        assert.equal(getState().lastError, FAILED_TEXT);
        assert.equal(latest().track.readyState, "ended", "a captura também para");
        assert.equal(fake.generators[0].readyState, "ended");
        for (const v of [a, b]) assert.equal(removalsFrom(rig.room, v.peerId).length, 1);
        assert.deepEqual(since(), ["Captura pela placa: o acerto do tamanho dos quadros parou (o Worker caiu: sem memória)", "Transmissão encerrada (o acerto do tamanho dos quadros parou)"]);
        // quem pede depois nao recebe nada
        const added = rig.room.streamsAdded.length;
        rig.room.receive("watch", { op: "start" }, a.peerId);
        await turns();
        assert.equal(rig.room.streamsAdded.length, added);
        assertNeverOriginal();
        assert.equal(replaced.length, 0);

        // transmitir de novo funciona
        await start(1219, 800);
        same(videoOf(rt.local!.stream)[0], fake.generators[1], "uma peça nova");
    });

    test("falha antes de a transmissão começar de fato: ela também para, com a mesma mensagem", async () => {
        const { script } = fake;
        fake.script = (w, d) => (d?.op === "run" ? w.fail("caiu ao começar") : script(w, d));
        await start(1219, 800);
        await turns();
        assert.ok(!rt.local);
        assert.equal(getState().lastError, FAILED_TEXT);
        assert.equal(latest().track.readyState, "ended");
        assertNeverOriginal();
    });

    test("trocar de fonte e de qualidade: a peça nova liga antes, a antiga para, e quem assiste recebe a faixa nova", async () => {
        await start(1219, 800);
        const v = await watcher("troca");
        const [first] = fake.workers;
        // com um envio que ainda nao mandou video, a troca espera (recaptureLock)
        const sending = () => {
            videoSenderOf(v.pc)!.stats = videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 900, bytesSent: 1_500_000 });
            return seconds(rig, 1);
        };
        await sending();
        await start(1274, 819, windowOptions({ source: { id: "window:99:0", name: "Outro", kind: "window" } }));
        await turns();
        assert.equal(first.ops().at(-1), "stop");
        assert.equal(fake.generators[0].readyState, "ended");
        assert.equal(fake.workers.length, 2);
        same(videoSenderOf(v.pc)?.track, fake.generators[1], "a faixa nova");
        // a peca antiga morrendo depois nao derruba a transmissao nova
        first.fail("tarde");
        assert.ok(rt.local);
        await sending();

        await start(1274, 819, windowOptions({ source: { id: "window:99:0", name: "Outro", kind: "window" }, quality: "720p60" }));
        await turns();
        assert.equal(fake.workers[1].ops().at(-1), "stop");
        same(videoSenderOf(v.pc)?.track, fake.generators[2], "a faixa da qualidade nova");
        assertNeverOriginal();

        // para uma tela par: sem peca, a captura direto
        await sending();
        await start(1920, 1080, screenOptions());
        await turns();
        assert.equal(fake.workers[2].ops().at(-1), "stop");
        assert.equal(fake.workers.length, 3);
        same(videoSenderOf(v.pc)?.track, latest().track, "a captura da tela");
    });

    test("sair do canal enquanto ela liga: tudo para e nada vai ao ar", async () => {
        fake.hello = false;
        const pending = start(1219, 800);
        // (a falha so e lida no fim: sem isto o Node a trataria como nao tratada)
        pending.catch(() => { });
        for (let i = 0; i < 50 && !fake.workers.length; i++) await turns(1);
        await leaveCall(rig);
        fake.worker.emit({ type: "hello" });
        await assert.rejects(pending, /Você saiu do canal de voz enquanto a transmissão começava\./);
        assert.ok(!rt.local);
        assert.equal(latest().track.readyState, "ended");
        assert.equal(fake.generators[0].readyState, "ended");
        assert.equal(fake.worker.ops().at(-1), "stop");
        assert.equal(fake.holders[0].closed, true);
        await enterCall(rig);
    });

    test("um erro depois de ela ligar, numa troca de fonte: a nova para e a transmissão que estava no ar continua com a dela", async () => {
        await start(1219, 800);
        const { local } = rt;
        const getDisplayMedia = rig.rtc.mediaDevices.getDisplayMediaImpl;
        rig.rtc.mediaDevices.getDisplayMediaImpl = async constraints => {
            const stream = await getDisplayMedia(constraints);
            const [track] = stream.getVideoTracks();
            const { getSettings } = track;
            track.getSettings = () => {
                if (fake.generators.length > 1) throw new Error("a faixa sumiu");
                return getSettings.call(track);
            };
            return stream;
        };
        try {
            await assert.rejects(start(1274, 819, windowOptions({ source: { id: "window:99:0", name: "Outro", kind: "window" } })), /a faixa sumiu/);
        } finally {
            rig.rtc.mediaDevices.getDisplayMediaImpl = getDisplayMedia;
        }
        assert.equal(fake.generators[1].readyState, "ended");
        assert.equal(fake.workers[1].ops().at(-1), "stop");
        same(rt.local, local, "a de antes continua no ar");
        assert.equal(fake.generators[0].readyState, "live");
        assert.ok(!fake.workers[0].ops().includes("stop"));
    });

    test("o corte do som 3 s depois (som pelo Chromium, tela ímpar) também tira o áudio do stream corrigido", async () => {
        let n = 0;
        rig.native.telinha.screenAudioChromiumStatus = async () => (++n <= 2 ? { available: true, reason: "ok" } : { available: false, reason: "subiu separado" });
        rig.native.telinha.finishDisplayMedia = async () => ({ handlerCalled: true, audioRequested: true, audio: { device: "loopbackWithoutChrome", reason: "ok" }, error: null });
        try {
            await start(1219, 800, screenOptions({ withAudio: true }));
            const [audio] = latest().stream.getAudioTracks();
            same(rt.local!.stream.getAudioTracks()[0], audio, "o áudio da captura");
            rig.clock.tick(3000);
            await turns();
            assert.equal(audio.readyState, "ended");
            assert.equal(rt.local!.stream.getAudioTracks().length, 0);
            same(videoOf(rt.local!.stream)[0], fake.generators[0], "o vídeo segue");
        } finally {
            stopStreaming();
            await textureCapture(true);
        }
    });
});

describe("acerto do tamanho: escala da qualidade", () => {
    const scaleOf = (v: { sender: FakeRTCRtpSender; }) => v.sender.encoding.scaleResolutionDownBy!;

    test("antes do 1º quadro a escala conta com o tamanho completado; quando o tamanho muda, ela é reaplicada na hora", async () => {
        await start(1797, 1079, windowOptions({ quality: "720p60" }));
        const v = await watcher("escala");
        // 1797x1079 → 1800x1080: a escala simples ja da par
        assert.equal(scaleOf(v), 1.5);
        resize(1797, 1079);
        await turns();
        assert.equal(v.sender.setCalls.length, 1, "o 1º quadro confirma o tamanho: nada a reaplicar");

        // sai 1904x1044: a escala de antes daria 1269x696
        resize(1901, 1041);
        await turns();
        assert.equal(v.sender.setCalls.length, 2, "sem esperar o tick de 1 s");
        const sent = scaledSize(1904, 1044, scaleOf(v));
        assert.deepEqual([sent.height, sent.width % 2], [720, 0], `1904x1044 ÷${scaleOf(v)} = ${sent.width}x${sent.height}`);
        await seconds(rig, 2);
        assert.equal(v.sender.setCalls.length, 2, "o tick não repete");

        // a borda anda 1 px e sai o mesmo tamanho: nada muda para o encoder
        resize(1903, 1043);
        await seconds(rig, 1);
        assert.equal(v.sender.setCalls.length, 2);
    });

    test("o aviso de tamanho na barra é o da captura, também quando o que sai não muda", async () => {
        await start(1281, 719, windowOptions({ quality: "1440p60" }));
        await turns();
        assert.equal(getState().local?.sizeNote, "2K escolhido, a janela tem 719p: enviando 719p");
        resize(1281, 719);
        resize(1281, 718);
        await seconds(rig, 1);
        assert.equal(getState().local?.sizeNote, "2K escolhido, a janela tem 718p: enviando 718p");
    });
});

describe("acerto do tamanho: culpa do H.265", () => {
    const BOTH = { v: 1, h264High: true, h265: true };
    const suspect = () => (pluginSettings.get("hwH265Probe") as { suspect?: unknown; }).suspect;
    const h265 = videoSenderStats({ mimeType: "video/H265", encoderImplementation: NVENC_HEVC, powerEfficientEncoder: true, framesEncoded: 600, bytesSent: 900_000, frameWidth: 1220, frameHeight: 800 });
    const h264 = videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 900, bytesSent: 1_500_000, frameWidth: 1220, frameHeight: 800 });

    /** Um espectador em H.265 numa janela 1219x800 que ha `secs` segundos mudou de tamanho e cai para o H.264 (o WebRTC trocou). */
    async function drop(name: string, secs: number) {
        await start(1200, 800);
        const v = await watcher(name, BOTH);
        let stats = h265;
        v.sender.stats = () => stats;
        resize(1200, 800);
        await seconds(rig, 1);
        resize(1219, 800);
        await seconds(rig, secs);
        const since = logMark();
        stats = h264;
        await seconds(rig, 1);
        await turns();
        return since().filter(l => l.startsWith(`O H.265 para ${v.label} saiu do ar`));
    }

    test("queda com a janela ímpar parada: agora conta como falha do H.265 (o encoder nunca viu ímpar); o log diz os dois tamanhos", async () => {
        const lines = await drop("culpa", 7);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /\(o encoder H\.265 da placa de vídeo falhou\)/);
        assert.match(lines[0], /, captura janela 1219x800 \(sai 1220x800\), /);
        assert.ok(suspect(), "a 1ª falha fica salva como suspeita");
    });

    test("queda logo depois de mudar de tamanho: não conta; o motivo diz o tamanho da janela", async () => {
        const lines = await drop("semculpa", 2);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /porque a janela acabou de mudar de tamanho \(agora 1219x800\); não é defeito da placa de vídeo/);
        assert.ok(!suspect());
    });

    test("com o tamanho já em múltiplo de 4, o log só diz o da captura", async () => {
        await start(1280, 720);
        const v = await watcher("iguais", BOTH);
        let stats = h265;
        v.sender.stats = () => stats;
        resize(1280, 720);
        await seconds(rig, 7);
        const since = logMark();
        stats = h264;
        await seconds(rig, 1);
        assert.ok(since().some(l => l.includes(", captura janela 1280x720, ")));
    });
});

// por ultimo: conter desliga o H.265 (e o H.264 automatico) neste processo
describe("acerto do tamanho parado não é a placa travada", () => {
    const BOTH = { v: 1, h264High: true, h265: true };

    test("o Worker mudo com um envio esperando o 1º quadro: a transmissão para pelo acerto, nada contido nem marcado", async () => {
        await start(1219, 800);
        const v = await watcher("mudo", BOTH);
        v.sender.stats = frozen();
        stats.mute = true;
        const since = logMark();
        await seconds(rig, H264_STALL_MS / 1000 + 4);
        assert.ok(!rt.local);
        assert.equal(v.contained(), false);
        assert.equal(getState().lastError, FAILED_TEXT);
        assert.ok(!since().some(l => l.includes("travou")), since().join("\n"));
        assert.equal(getLocalCaps().h265ProbeOk, true);
        assertNeverOriginal();
    });

    test("parado e o vigia ainda sem decidir: o checkStall (também com o encoder de outro codec no relatório) espera, e volta a valer quando os quadros voltam", async () => {
        await start(1219, 800);
        const { even } = rt.local!;
        let flat = true;
        even!.outputFlat = () => flat;
        const a = await watcher("parado", BOTH);
        a.sender.stats = frozen();
        const b = await watcher("outro", BOTH);
        b.sender.stats = () => videoSenderStats({ mimeType: "video/H265", encoderImplementation: "libaom", framesEncoded: 0, bytesSent: 0, omit: ["frameWidth", "frameHeight"] });
        await seconds(rig, H264_STALL_MS / 1000 * 2);
        assert.ok(rt.local);
        assert.deepEqual([a.contained(), b.contained()], [false, false]);

        flat = false;
        await seconds(rig, H264_STALL_MS / 1000 + 2);
        assert.deepEqual([a.contained(), b.contained()], [true, true], "com a peça andando, o encoder que não solta nada é a placa travada");

        // envio contido nao e tocado: nem na mudanca de tamanho, nem na falha da peca
        const calls = [a.sender.setCalls.length, b.sender.setCalls.length];
        const track = fake.generators[0];
        const since = logMark();
        resize(1901, 1041);
        await seconds(rig, 1);
        fake.worker.fail("sem memória");
        await turns();
        assert.ok(!rt.local);
        assert.equal(getState().lastError, FAILED_TEXT);
        assert.deepEqual([a.sender.setCalls.length, b.sender.setCalls.length], calls);
        for (const v of [a, b]) {
            assert.equal(removalsFrom(rig.room, v.peerId).length, 0);
            same(v.sender.track, track, "a faixa do envio contido fica");
        }
        assert.ok(since().some(l => l.startsWith("Envio travado pela placa de vídeo deixado como está para ")));
        assertNeverOriginal();
    });
});
