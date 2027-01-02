/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do acerto do tamanho dos quadros dentro da transmissao (core/streaming.ts + core/evenTrack.ts), com o navegador
// falso (test/fakes/captureCopy.ts): quando liga (janela; tela, screenGoesDirect), quem usa a faixa corrigida (envios e
// previa) e quem continua na original, a falha (a transmissao para; a original nunca vai para um envio), entrar, sair e
// trocar de fonte, o multiplo e a escala da familia dele (a antiga num tamanho novo nunca da impar), a preferencia que impede o
// WebRTC de reduzir sozinho no H.265/AV1, a culpa do H.265 e a peca parada no checkStall.
// Este PC codifica H.264 e H.265 na placa (sondas salvas).
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.even.test.ts

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { getLocalPreviewStream } from "@plugins/telinha/actions";
import { getState } from "@plugins/telinha/store";
import { installWebAudio } from "@test/fakes/audio";
import { type FakeCopyEnv, fakeCopyEnv, type FakeCopyWorker } from "@test/fakes/captureCopy";
import { installNative } from "@test/fakes/native";
import { pluginSettings } from "@test/fakes/vencord";
import {
    captureStream, DEFAULT_VIDEO_CODECS, EncoderSim, type FakeMediaStream, type FakeMediaStreamTrack, FakeRTCRtpSender, negotiatedCodecs, rtpCapabilities, videoSenderStats
} from "@test/fakes/webrtc";
import {
    connectViewer, createRig, destroyRig, enterCall, leaveCall, logMark, removalsFrom, screenOptions, seconds, type StreamingRig, streamsTo, turns, videoSenderOf, windowOptions
} from "@test/helpers/wpb-streaming";

import { refreshGpuCapture, resetCaptureBoostForTests } from "./captureBoost";
import { resetCaptureCopyForTests, setCaptureCopyEnvForTests, setCopyOnArrivalForTests } from "./captureCopy";
import { getLocalCaps, setH264HwStuck, setH265ProbeOk } from "./codec";
import { captureTrackOf, rt } from "./context";
import { type EvenTrackStats, FIRST_FRAME_MS, resetEvenTrackForTests } from "./evenTrack";
import { isContained } from "./peerConnection";
import { paddedSide, scaledSize, screenMultiple } from "./quality/levels";
import { setGpuOnlyListForTests } from "./sdp";
import { EVEN_MISSING_TEXT, H264_STALL_MS, QUALITY, screenGoesDirect, sendPlanFor, startStreaming, stopStreaming } from "./streaming";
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
    const { multiple } = worker.posted[0];
    worker.emit({ type: "size", source: { width, height }, out: { width: paddedSide(width, multiple), height: paddedSide(height, multiple) } });
}

/** So a captura muda de tamanho (sem o acerto ligado); o tick ve. */
const resizeCapture = (width: number, height: number) => latest().track.setSettings({ width, height });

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
    // o Worker de verdade avisa que assumiu a leitura e responde aos contadores; por padrao os quadros andam (o vigia nao desiste)
    fake.script = (w, d) => {
        if (d?.op === "run") w.emit({ type: "running" });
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

/** O acerto do tamanho nao liga (a leitura do 1o quadro da tela, sim). */
const noGenerator = () => setCaptureCopyEnvForTests({ ...fake.env, MediaStreamTrackGenerator: undefined });

describe("acerto do tamanho: quando liga", () => {
    for (const [what, width, height] of [["ímpar", 1219, 800], ["par que não é múltiplo de 12", 1280, 720], ["múltiplo de 12", 1920, 1080]] as const) {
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

    test("a regra da tela: a par vai direto a partir de 1080p (ultrawide e em pé também); em 720p, só a que cabe com folga", () => {
        for (const [width, height, quality, direct] of [
            [1920, 1080, "1080p60", true], [2560, 1440, "1440p60", true], [1366, 768, "1080p60", true], [1920, 1080, "1440p60", true],
            [1280, 720, "720p60", false], [405, 720, "720p60", false], [608, 1080, "1080p60", true], [608, 1080, "720p60", false],
            [1728, 1080, "1080p60", true], [1920, 804, "1080p60", true], [2560, 1080, "1440p60", true], [2560, 1072, "1440p60", true],
            [2560, 1067, "1440p60", false], [1365, 768, "1080p60", false], [1920, 1080, "720p60", false], [1024, 600, "720p60", true], [1280, 536, "720p60", false],
            [2560, 1440, "1080p60", false]
        ] as const) assert.equal(screenGoesDirect({ width, height }, QUALITY[quality]), direct, `${width}x${height} em ${quality}`);
    });

    test("o múltiplo da tela: 8 em 720p, para o 1280x720 comum seguir intacto; nas outras, pela altura real", () => {
        for (const [width, height, quality, multiple, out] of [
            [1280, 720, "720p60", 8, [1280, 720]], [405, 720, "720p60", 8, [408, 720]], [1275, 720, "720p60", 8, [1280, 720]],
            [608, 1080, "720p60", 12, [612, 1080]], [608, 1080, "1080p60", 12, [612, 1080]], [2229, 1440, "1440p60", 8, [2232, 1440]]
        ] as const) {
            const n = screenMultiple({ width, height }, QUALITY[quality]);
            assert.deepEqual([n, paddedSide(width, n), paddedSide(height, n)], [multiple, ...out], `${width}x${height} em ${quality}`);
        }
    });

    for (const [width, height, quality] of [[2560, 1440, "1440p60"], [1920, 1080, "1080p60"], [1366, 768, "1080p60"]] as const) {
        test(`tela em tamanho par (${width}x${height} em ${quality}): nada muda, a captura vai direto`, async () => {
            await start(width, height, screenOptions({ quality }));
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

    // logo depois do getDisplayMedia o getSettings() diz o tamanho PEDIDO pela qualidade; o real so aparece no 1o quadro (e no
    // getSettings() depois que alguem consome a faixa: aqui, o resizeCapture)
    const H265 = { v: 1, h264High: true, h265: true };
    /** Nada da leitura do 1o quadro ficou para tras: o leitor cancelado, os quadros fechados, o clone e a conexao dele parados. */
    function assertReadClosed(frames: number) {
        assert.equal(fake.readers.length, 1, "uma leitura por captura");
        const [r] = fake.readers;
        assert.ok(r.track !== latest().track, "le um clone, nunca a faixa original");
        assert.deepEqual([r.frames.length, r.frames.every(f => f.closed), r.cancelled, r.track.readyState], [frames, true, true, "ended"]);
        assert.ok(fake.holders[0].tracks[0] === r.track && fake.holders[0].closed, "a conexao que pede o quadro com a tela parada");
    }

    for (const [quality, asked, real, multiple] of [
        ["720p60", [1280, 720], [1275, 720], 8], ["720p60", [1280, 720], [405, 720], 8],
        ["1440p60", [2560, 1440], [2560, 1067], 12], ["1440p60", [2560, 1440], [2229, 1440], 8]
    ] as const) {
        test(`tela pedida em ${asked.join("x")} que chega em ${real.join("x")}: liga (múltiplo de ${multiple}, pela altura real) e a live não para`, async () => {
            fake.firstFrame = { width: real[0], height: real[1] };
            const since = logMark();
            await start(asked[0], asked[1], screenOptions({ quality }));
            assert.deepEqual([rt.local!.info.width, rt.local!.info.height], real, "o tamanho mostrado é o real, não o pedido");
            assert.ok(since().some(l => l.startsWith(`Transmitindo ${real.join("x")} @ 60 fps`)), since().join("\n"));
            const v = await watcher(`real${real[0]}`, H265);
            assert.deepEqual([sendPlanFor(v.peerId)?.codec, sendPlanFor(v.peerId)?.gpuOnly], ["h265", true]);
            resizeCapture(real[0], real[1]);
            await seconds(rig, 3);
            assert.ok(rt.local?.viewers.has(v.peerId), "a live continua");
            assert.equal(getState().lastError, null);
            same(videoOf(rt.local!.stream)[0], fake.generators[0], "a faixa corrigida");
            assert.equal(rt.local!.even!.multiple, multiple);
            assertNeverOriginal();
            assertReadClosed(1);
        });
    }

    // pares no comeco, mas reduzidos pelo limite da qualidade: o jogo troca a resolucao no meio (1920x1080 → 1360x768), ou o
    // Chromium reaproveita a captura da qualidade de antes (1080p → 720p na tela em pe do dono: o 1o quadro veio 608x1080)
    for (const [quality, asked, first, then] of [
        ["720p60", [1280, 720], [1280, 720], [1275, 720]], ["720p60", [1280, 720], [608, 1080], [405, 720]], ["1080p60", [1920, 1080], [2560, 1440], [1687, 1080]]
    ] as const) {
        test(`tela em ${quality} que começa par em ${first.join("x")} e passa para ${then.join("x")} no meio: a peça já está ligada e a live não para`, async () => {
            fake.firstFrame = { width: first[0], height: first[1] };
            await start(asked[0], asked[1], screenOptions({ quality }));
            const v = await watcher(`meio${first[0]}`, H265);
            resizeCapture(first[0], first[1]);
            await seconds(rig, 2);
            resizeCapture(then[0], then[1]);
            await seconds(rig, 2);
            assert.ok(rt.local?.viewers.has(v.peerId), "a live continua");
            assert.equal(getState().lastError, null);
            same(v.sender.track, fake.generators[0], "o envio usa a faixa corrigida");
            assertNeverOriginal();
        });
    }

    test("subir de 720p para 1080p sem parar: o limite de 720p da captura reaproveitada ainda vale, a peça segue ligada e a live não para", async () => {
        fake.firstFrame = { width: 1280, height: 720 };
        await start(1280, 720, screenOptions({ quality: "720p60" }));
        // entra depois da troca: com um envio que ainda nao mandou video, a troca espera (recaptureLock)
        await start(1920, 1080, screenOptions({ quality: "1080p60" }));
        assert.deepEqual([rt.local!.quality, rt.local!.even?.multiple, rt.local!.limit], ["1080p60", 8, { width: 1280, height: 720 }]);
        const v = await watcher("sobe", H265);
        resizeCapture(1280, 720);
        await seconds(rig, 2);
        resizeCapture(1275, 720);
        await seconds(rig, 2);
        assert.ok(rt.local?.viewers.has(v.peerId), "a live continua");
        assert.equal(getState().lastError, null);
        assertNeverOriginal();

        // parou e começou de novo, ou foi para outra tela: o limite é só o da qualidade
        stopStreaming("teste");
        fake.firstFrame = { width: 1920, height: 1080 };
        await start(1920, 1080, screenOptions({ quality: "1080p60" }));
        assert.ok(!rt.local!.even);
    });

    test("a peça não liga numa tela par que pediria uma: a live não é recusada, a captura vai direto pela placa", async () => {
        noGenerator();
        await start(1280, 720, screenOptions({ quality: "720p60" }));
        assertReadClosed(1);
        assert.ok(!rt.local!.even && !rt.local!.onlyVp9);
        same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
        const v = await watcher("parsempeca", H265);
        assert.deepEqual([sendPlanFor(v.peerId)?.codec, sendPlanFor(v.peerId)?.gpuOnly], ["h265", true]);
        assert.equal(getState().lastError, null);
    });

    test("2K escolhido numa tela de 1080p: o aviso sai já no começo, pelo tamanho real", async () => {
        fake.firstFrame = { width: 1920, height: 1080 };
        const since = logMark();
        await start(2560, 1440, screenOptions({ quality: "1440p60" }));
        assert.ok(since().includes("2K escolhido, a tela tem 1080p: enviando 1080p"), since().join("\n"));
    });

    for (const [asked, real] of [[[1280, 720], [1280, 720]], [[1920, 1080], [1366, 768]], [[1281, 720], [1280, 720]]] as const) {
        test(`tela pedida em ${asked.join("x")} que chega em ${real.join("x")} (par): nada liga, a captura vai direto; o 1º envio sai sem redução`, async () => {
            fake.firstFrame = { width: real[0], height: real[1] };
            await start(asked[0], asked[1], screenOptions());
            assertReadClosed(1);
            assert.deepEqual([fake.workers.length, fake.generators.length, fake.processors.length], [0, 0, 1], "nada no caminho dos quadros");
            assert.ok(!rt.local!.even);
            same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
            // antes do tick, com o tamanho pedido ainda no getSettings: sem reducao, o par chega par ao encoder
            const v = await watcher(`par${real[0]}`, H265);
            assert.equal(v.sender.encoding.scaleResolutionDownBy, 1);
            resizeCapture(real[0], real[1]);
            await seconds(rig, 2);
            assert.ok(rt.local?.viewers.has(v.peerId));
        });
    }

    test("tela: sem quadro até o prazo ou com erro, na dúvida a peça liga (o getSettings pode dizer o tamanho pedido); sem a API, direto; nada fica para trás", async () => {
        const NO_FRAME = "Captura pela placa: não deu para conferir o tamanho da tela pelo primeiro quadro";
        for (const [firstFrame, why] of [["never", `nenhum quadro em ${FIRST_FRAME_MS / 1000} s`], ["error", "fake read failed"], ["ended", "a captura acabou"]] as const) {
            for (const [width, height, quality, multiple] of [[1280, 720, "720p60", 8], [1275, 720, "720p60", 8], [1920, 1080, "1080p60", 12], [2560, 1440, "1440p60", 8]] as const) {
                fake = Object.assign(fakeCopyEnv(), { script: fake.script });
                setCaptureCopyEnvForTests(fake.env);
                fake.firstFrame = firstFrame;
                const since = logMark();
                const pending = start(width, height, screenOptions({ quality }));
                for (let i = 0; i < 50 && !fake.readers.length; i++) await turns(1);
                if (firstFrame === "never") {
                    await rig.clock.tickAsync(FIRST_FRAME_MS - 1);
                    assert.ok(!rt.local, "ainda esperando");
                    await rig.clock.tickAsync(1);
                }
                await pending;
                assertReadClosed(0);
                assert.ok(since().includes(`${NO_FRAME} (${why})`), since().join("\n"));
                assert.equal(rt.local!.even?.multiple, multiple, `${firstFrame} ${width}x${height}`);
                stopStreaming();
            }
        }
        setCaptureCopyEnvForTests({ ...fake.env, MediaStreamTrackProcessor: undefined });
        await start(1280, 720, screenOptions());
        assert.ok(rt.local && !rt.local.even);
    });

    test("tela: sair do canal e entrar em outro enquanto espera o 1º quadro: tudo para, o clone também, e nada vai ao ar", async () => {
        fake.firstFrame = "never";
        const pending = start(1280, 720, screenOptions());
        pending.catch(() => { });
        for (let i = 0; i < 50 && !fake.readers.length; i++) await turns(1);
        assert.equal(fake.readers[0].track.readyState, "live");
        await leaveCall(rig);
        await enterCall(rig);
        fake.readers[0].push(1275, 720);
        await assert.rejects(pending, /Você saiu do canal de voz enquanto a transmissão começava\./);
        assert.ok(!rt.local);
        assertReadClosed(1);
        assert.equal(latest().track.readyState, "ended");
        assert.equal(fake.generators[0].readyState, "ended", "a peça que ligou nesse meio tempo também");
    });

    test("a janela não lê o 1º quadro: liga direto, com a altura do getSettings", async () => {
        fake.firstFrame = { width: 1275, height: 720 };
        await start(2560, 1440);
        assert.equal(fake.readers.length, 0);
        assert.equal(rt.local!.even!.multiple, 8);
    });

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

    test("lista curta: na janela com o acerto e na tela, sim; numa janela sem ele, tudo como na 0.4.18 (a própria captura pode ficar ímpar)", async () => {
        const H265_ONLY = { v: 1, h264High: true, h265: true };
        const planOf = async (name: string, opts = windowOptions()) => {
            await start(1280, 720, opts);
            const v = await watcher(name, H265_ONLY);
            const p = sendPlanFor(v.peerId);
            return { v, plan: [p?.codec, p?.gpuOnly] };
        };
        assert.deepEqual((await planOf("comacerto")).plan, ["h265", true]);
        stopStreaming();
        await textureCapture(false);
        try {
            assert.deepEqual((await planOf("tela", screenOptions())).plan, ["h265", true], "tela inteira");
            stopStreaming();
            const { v, plan } = await planOf("semacerto");
            assert.ok(!rt.local!.even);
            assert.deepEqual(plan, ["h265", undefined], "H.265, com a lista inteira");
            // e sem o vigia do envio mudo, que so existe por causa da lista curta
            const sim = new EncoderSim({ mimeType: "video/H265", implementation: NVENC_HEVC, powerEfficient: true });
            v.sender.stats = () => sim.stats().map(s => (s.type === "candidate-pair" ? { ...s, responsesReceived: Math.floor(performance.now() / 2500) } : s));
            await seconds(rig, 3);
            sim.set({ fps: 0, kbps: 0 });
            await seconds(rig, 20);
            assert.equal(v.contained(), false);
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

    const NO_LINE = "Captura pela placa: não deu para ligar o acerto do tamanho dos quadros (sem MediaStreamTrackProcessor/Generator)";

    test("não ligou (null), tela ímpar: a transmissão nem começa e a captura para; a mensagem diz o que fazer", async () => {
        noGenerator();
        const since = logMark();
        await assert.rejects(start(1274, 819, screenOptions()), { message: EVEN_MISSING_TEXT });
        assert.ok(!rt.local);
        assert.equal(latest().track.readyState, "ended", "a captura para");
        assert.ok(since().includes(NO_LINE));
    });

    for (const [what, width] of [["par", 1280], ["ímpar", 1219]] as const) {
        test(`não ligou (null), janela ${what} (ex.: PC carregado, o Worker passou do prazo): transmite como na 0.4.18, pela placa e com a lista inteira; ficar ímpar no meio não para a live`, async () => {
            noGenerator();
            const since = logMark();
            await start(width, 800);
            assert.ok(since().includes(NO_LINE));
            same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
            const v = await watcher(`semacerto${width}`, { v: 1, h264High: true, h265: true });
            assert.deepEqual([sendPlanFor(v.peerId)?.codec, sendPlanFor(v.peerId)?.gpuOnly], ["h265", undefined], "a lista inteira");
            resizeCapture(1221, 803);
            await seconds(rig, 2);
            assert.ok(rt.local?.viewers.has(v.peerId), "a live continua");
            const late = await watcher(`semacertodepois${width}`, { v: 1, h264High: true, h265: true });
            assert.equal(sendPlanFor(late.peerId)?.codec, "h265", "quem entra depois também vai pela placa");
            assert.equal(getState().lastError, null);
        });
    }

    test("não ligou numa troca de fonte (para uma tela ímpar): a transmissão que estava no ar continua", async () => {
        await start(1219, 800);
        const { local } = rt;
        noGenerator();
        await assert.rejects(start(1274, 819, screenOptions()), { message: EVEN_MISSING_TEXT });
        same(rt.local, local, "a de antes");
        assert.equal(fake.generators[0].readyState, "live");
        assert.equal(latest().track.readyState, "ended", "a captura nova para");
    });

    test("não ligou numa tela ímpar com o VP9 escolhido na mão: a captura vai direto, em VP9; de volta à placa no meio, quem pede fica de fora com o motivo", async () => {
        noGenerator();
        pluginSettings.set("codec", "vp9");
        try {
            await start(1219, 800, screenOptions());
            same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
            const v = await watcher("navp9");
            same(v.sender.track, latest().track, "o envio usa a captura");
            assert.equal(sendPlanFor(v.peerId)?.codec, "vp9");
            assert.equal(sendPlanFor(v.peerId)?.gpuOnly, undefined, "a lista inteira, como hoje");
            // a captura muda para outro tamanho impar: nada para
            resizeCapture(1221, 803);
            await seconds(rig, 1);
            assert.ok(rt.local);
            // nem volta para a placa sozinha num tamanho par: ela comecou impar
            resizeCapture(1220, 804);
            await seconds(rig, 1);

            pluginSettings.set("codec", "h265");
            const added = rig.room.streamsAdded.length;
            const late = await watcher("outro");
            assert.equal(rig.room.streamsAdded.length, added);
            assert.ok(!rt.local!.viewers.has(late.peerId));
            assert.match(getState().lastError ?? "", /esta captura só serve para o VP9/);
        } finally {
            pluginSettings.set("codec", "h265");
        }
    });

    test("com a lista curta desligada (GPU_ONLY_LIST), tudo como antes: a captura vai direto", async () => {
        setGpuOnlyListForTests(false);
        try {
            noGenerator();
            await start(1219, 800);
            same(rt.local!.stream, latest().stream, "o mesmo stream do getDisplayMedia");
            const v = await watcher("desligada");
            same(v.sender.track, latest().track, "o envio usa a captura");
            assert.equal(sendPlanFor(v.peerId)?.gpuOnly, undefined);
        } finally {
            setGpuOnlyListForTests(null);
        }
    });

    test("tela par que fica ímpar no meio: para com a mensagem da captura (o H.265 sozinho na lista não aguenta); sem ninguém em H.265, segue", async () => {
        await start(1920, 1080, screenOptions());
        // por funcao: o TypeScript guardaria o null do assert de cima
        const live = () => rt.local;
        const h265 = await watcher("viraimpar", { v: 1, h264High: true, h265: true });
        assert.equal(sendPlanFor(h265.peerId)?.codec, "h265");
        resizeCapture(1366, 768);
        await seconds(rig, 1);
        assert.ok(live(), "par: nada");
        const since = logMark();
        resizeCapture(1365, 768);
        await seconds(rig, 1);
        assert.ok(!live());
        assert.equal(getState().lastError, FAILED_TEXT);
        assert.ok(since().includes("A captura passou para 1365x768 (ímpar) e a placa de vídeo só aceita tamanho par"), since().join("\n"));

        await start(1920, 1080, screenOptions());
        resizeCapture(1365, 768);
        await seconds(rig, 1);
        assert.ok(live(), "ninguém assistindo");
        assert.equal(live()!.onlyVp9, true, "mas ninguém entra pela placa nesta captura");
        const early = await watcher("viraimparcedo", { v: 1, h264High: true, h265: true });
        assert.ok(!live()!.viewers.has(early.peerId), "enquanto ela está ímpar");
        // de volta a um tamanho par, a placa serve de novo; e impar outra vez, nao
        resizeCapture(1366, 768);
        await seconds(rig, 1);
        const back = await watcher("voltapar", { v: 1, h264High: true, h265: true });
        assert.ok(live()!.viewers.has(back.peerId), "quem entra depois vai pela placa");
        assert.equal(sendPlanFor(back.peerId)?.codec, "h265");
        resizeCapture(1365, 768);
        await seconds(rig, 1);
        assert.ok(!live(), "ímpar de novo, com gente em H.265: para");

        // so com gente em H.264 (ele aguenta o impar, pelo OpenH264 de passagem), a live continua, como na 0.4.18
        await start(1920, 1080, screenOptions());
        const h264 = await watcher("viraimparh264");
        assert.equal(sendPlanFor(h264.peerId)?.codec, "h264");
        resizeCapture(1365, 768);
        await seconds(rig, 2);
        assert.ok(live()?.viewers.has(h264.peerId), "em H.264 a live continua");
        assert.equal(getState().lastError, null);
        stopStreaming();

        pluginSettings.set("codec", "vp9");
        try {
            await start(1920, 1080, screenOptions());
            const v = await watcher("viravp9");
            resizeCapture(1365, 768);
            await seconds(rig, 1);
            assert.ok(live()?.viewers.has(v.peerId), "em VP9 o ímpar não derruba ninguém");
        } finally {
            pluginSettings.set("codec", "h265");
        }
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
        fake.script = (w, d) => {
            script(w, d);
            if (d?.op === "run") queueMicrotask(() => w.fail("caiu ao começar"));
        };
        await start(1219, 800);
        await turns();
        assert.ok(!rt.local);
        assert.equal(getState().lastError, FAILED_TEXT);
        assert.equal(latest().track.readyState, "ended");
        assertNeverOriginal();
    });

    // 01/01/2027: com a janela ocupada na passagem da leitura, o Chromium perdia um quadro; depois de 2, a imagem parava
    test("regressão: trocar a qualidade não mexe na live no ar até o Worker novo assumir a leitura", async () => {
        await start(1219, 800);
        const v = await watcher("assume");
        videoSenderOf(v.pc)!.stats = videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 900, bytesSent: 1_500_000 });
        await seconds(rig, 1);
        const [worker] = fake.workers;
        const [generator] = fake.generators;
        const { track } = latest();
        const { script } = fake;
        fake.script = (w, d) => { if (w === worker || d?.op !== "run") script(w, d); };
        const added = rig.room.streamsAdded.length;

        const swapping = start(1219, 800, windowOptions({ quality: "720p60" }));
        await turns();
        assert.equal(fake.workers.length, 2);
        assert.deepEqual(fake.worker.ops(), ["run"]);
        assert.ok(!worker.ops().includes("stop"), "a peça antiga segue");
        assert.deepEqual([track.readyState, generator.readyState], ["live", "live"]);
        same(videoSenderOf(v.pc)?.track, generator, "quem assiste segue na faixa antiga");
        assert.equal(rig.room.streamsAdded.length, added);

        fake.worker.emit({ type: "running" });
        await swapping;
        await turns();
        assert.equal(worker.ops().at(-1), "stop");
        same(videoSenderOf(v.pc)?.track, fake.generators[1], "agora a faixa nova");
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

    // o que pode mudar enquanto a captura nova espera o 1o quadro (tela) ou a peca (janela)
    const waits = [
        ["o 1º quadro da tela", () => screenOptions({ access: undefined }), () => { fake.firstFrame = "never"; }, () => fake.readers.length, () => fake.readers[0].push(1280, 720)],
        ["a peça da janela", () => windowOptions({ access: undefined, source: { id: "window:99:0", name: "Outro", kind: "window" } }), () => { fake.hello = false; }, () => fake.workers.length - 1, () => fake.worker.emit({ type: "hello" })]
    ] as const;
    /** Troca da janela no ar (com senha) para outra captura, com `during` no meio da espera. Devolve o erro e a captura nova. */
    async function switching([, opts, hold, waiting, release]: typeof waits[number], during: () => unknown) {
        await start(1219, 800, windowOptions({ access: "password", password: "segredo123" }));
        const before = rt.local!;
        hold();
        const pending = start(1280, 720, opts()).then(() => null, (e: Error) => e.message);
        for (let i = 0; i < 50 && !waiting(); i++) await turns(1);
        assert.ok(waiting() && captures.length === 2, "na espera");
        await during();
        release();
        const error = await pending;
        return { before, error, track: latest().track };
    }

    for (const wait of waits) {
        test(`a captura nova acaba sozinha enquanto espera ${wait[0]}: nada morto no ar, o motivo aparece e a transmissão de antes continua`, async () => {
            const { before, error, track } = await switching(wait, () => latest().track.end());
            assert.match(error ?? "", /^A transmissão parou: .*placa de vídeo .*reiniciou/);
            assert.equal(getState().lastError, error);
            same(rt.local, before, "a de antes");
            assert.equal(captures[0].track.readyState, "live");
            assert.equal(track.readyState, "ended");
            assert.ok(fake.generators.slice(1).every(g => g.readyState === "ended"), "a peça da nova também para");
        });

        test(`parar a transmissão enquanto a captura nova espera ${wait[0]}: ela não volta sozinha (e aberta, sem a senha)`, async () => {
            const { error, track } = await switching(wait, () => stopStreaming());
            assert.equal(error, "A transmissão parou enquanto a captura nova começava. É só transmitir de novo.");
            assert.ok(!rt.local);
            assert.equal(track.readyState, "ended");
            assert.ok(fake.generators.every(g => g.readyState === "ended"));
        });

        test(`trocar de canal enquanto a captura nova espera ${wait[0]}: ela não vai para o canal novo`, async () => {
            const { error, track } = await switching(wait, async () => {
                await leaveCall(rig);
                await enterCall(rig);
            });
            assert.equal(error, "Você saiu do canal de voz enquanto a transmissão começava.");
            assert.ok(!rt.local);
            assert.equal(track.readyState, "ended");
            assert.ok(fake.generators.every(g => g.readyState === "ended"));
        });
    }

    test("parar a transmissão enquanto o sistema abre a captura nova: também não volta", async () => {
        await start(1219, 800, windowOptions({ access: "password", password: "segredo123" }));
        const getDisplayMedia = rig.rtc.mediaDevices.getDisplayMediaImpl;
        rig.rtc.mediaDevices.getDisplayMediaImpl = async constraints => {
            stopStreaming();
            return getDisplayMedia(constraints);
        };
        try {
            await assert.rejects(start(1920, 1080, screenOptions({ access: undefined })), /A transmissão parou enquanto a captura nova começava/);
        } finally {
            rig.rtc.mediaDevices.getDisplayMediaImpl = getDisplayMedia;
        }
        assert.ok(!rt.local);
        assert.equal(latest().track.readyState, "ended");
    });

    test("o ajudante de áudio morre enquanto a tela espera o 1º quadro: a live começa com o aviso de sem áudio", async () => {
        const webAudio = installWebAudio();
        let endAudio!: (r: unknown) => void;
        rig.native.telinha.startScreenAudio = async () => ({ ok: true, id: 8, sampleRate: 48000, channels: 2 });
        rig.native.telinha.readScreenAudio = () => new Promise(resolve => {
            endAudio = resolve;
        });
        fake.firstFrame = "never";
        try {
            const pending = start(1920, 1080, screenOptions({ withAudio: true }));
            for (let i = 0; i < 50 && !fake.readers.length; i++) await turns(1);
            endAudio({ pcm: null, ended: true, reason: "o ajudante fechou" });
            await turns();
            fake.readers[0].push(1920, 1080);
            await pending;
            assert.equal(getState().lastError, "A transmissão continua, mas sem áudio: o ajudante fechou.");
            assert.equal(getState().local?.hasAudio, false);
        } finally {
            stopStreaming();
            webAudio.restore();
            await textureCapture(true);
        }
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
        // 1797x1079 → 1800x1080
        assert.equal(scaleOf(v), 1.5);
        resize(1797, 1079);
        await turns();
        assert.equal(v.sender.setCalls.length, 1, "o 1º quadro confirma o tamanho: nada a reaplicar");

        // sai 1212x912: ÷1,5 continuaria par (808x608), mas o 720p pede ÷1,2
        resize(1201, 901);
        await turns();
        assert.equal(v.sender.setCalls.length, 2, "sem esperar o tick de 1 s");
        assert.equal(scaleOf(v), 1.2);
        assert.deepEqual(scaledSize(1212, 912, 1.2), { width: 1010, height: 760 });
        await seconds(rig, 2);
        assert.equal(v.sender.setCalls.length, 2, "o tick não repete");

        // outro tamanho com a mesma escala: nada muda para o encoder
        resize(1215, 915);
        await seconds(rig, 1);
        assert.equal(v.sender.setCalls.length, 2);
    });

    test("janela que começa acima de 1200 de altura: múltiplo de 8, e 1440p → 1080p exato", async () => {
        await start(2560, 1440, windowOptions({ quality: "1080p60" }));
        const since = logMark();
        const v = await watcher("alta");
        assert.equal(fake.worker.posted[0].multiple, 8);
        assert.equal(scaleOf(v), 4 / 3, "sem arredondar");
        assert.ok(since().some(l => l.includes("(captura 2560x1440 ÷1.333333 = 1920x1080)")), since().join("\n"));
        // encolheu: continua na familia 8
        resize(1301, 901);
        await turns();
        assert.equal(scaleOf(v), 1);
        assert.deepEqual(fake.worker.ops().filter(op => op === "run"), ["run"]);
    });

    test("janela que começa pequena e cresce para 1440: continua no múltiplo de 12 (1440 → 1200 no 1080p); transmitir de novo escolhe outra vez", async () => {
        await start(1280, 720, windowOptions({ quality: "1080p60" }));
        const v = await watcher("cresce");
        assert.equal(fake.worker.posted[0].multiple, 12);
        assert.equal(scaleOf(v), 1);
        resize(2560, 1440);
        await turns();
        assert.equal(scaleOf(v), 1.2);
        assert.deepEqual(scaledSize(2568, 1440, scaleOf(v)), { width: 2140, height: 1200 });
        stopStreaming();
        await start(2560, 1440, windowOptions({ quality: "1080p60" }));
        assert.equal(fake.worker.posted[0].multiple, 8);
    });

    // o que derrubava: a escala antiga no tamanho novo enquanto o setParameters nao termina (ou falha)
    test("arraste com o setParameters preso ou falhando: em todo tamanho, a escala que está valendo dá par", async () => {
        for (const [width, height, quality] of [[1797, 1079, "720p60"], [2557, 1439, "1080p60"]] as const) {
            await start(width, height, windowOptions({ quality }));
            const v = await watcher(`arraste${height}`, { v: 1, h264High: true, h265: true });
            const { even } = rt.local!;
            let release: (() => void) | null = null;
            let calls = 0;
            v.sender.setParametersImpl = () => {
                if (++calls % 2) throw new DOMException("ocupado", "InvalidStateError");
                return new Promise<void>(ok => { release = ok; });
            };
            let reduced = 0;
            for (let i = 0; i < 60; i++) {
                resize(width - 37 * (i * 11 % 29), height - 23 * (i * 13 % 31));
                const out = even!.outputSize()!;
                const { width: w, height: h } = scaledSize(out.width, out.height, scaleOf(v));
                if (w % 2 || h % 2) assert.fail(`${out.width}x${out.height} ÷${scaleOf(v)} = ${w}x${h}`);
                if (scaleOf(v) > 1) reduced++;
                if (i % 3 === 2) (release as (() => void) | null)?.();
                await turns(1);
            }
            assert.ok(calls > 5 && reduced > 10, `${calls} setParameters, ${reduced} tamanhos reduzidos`);
            (release as (() => void) | null)?.();
            stopStreaming();
        }
    });

    test("janela minimizada com a redução antiga ainda valendo (setParameters preso): nada abaixo de 144 chega ao encoder", async () => {
        await start(3840, 2160, windowOptions({ quality: "720p60" }));
        const v = await watcher("minimiza", { v: 1, h264High: true, h265: true });
        assert.equal(scaleOf(v), 3);
        v.sender.setParametersImpl = () => new Promise<void>(() => { });
        resize(160, 31);
        await turns();
        assert.equal(scaleOf(v), 3, "a nova ainda não valeu");
        assert.deepEqual(scaledSize(432, 432, 3), { width: 144, height: 144 });
        assert.deepEqual(rt.local!.even!.outputSize(), { width: 432, height: 432 });
        stopStreaming();
    });

    test("antes do 1º quadro a conta já é a do tamanho completado: uma janela estreita de 300x1100 conta como 432x1104", async () => {
        await start(300, 1100, windowOptions({ quality: "720p60" }));
        const since = logMark();
        await watcher("estreita");
        assert.ok(since().some(l => l.includes("(captura 432x1104 ÷1.5 = 288x736)")), since().join("\n"));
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

describe("H.265: o WebRTC não pode reduzir a resolução sozinho (degradationPreference)", () => {
    const BOTH = { v: 1, h264High: true, h265: true };
    const KEEP = "maintain-framerate-and-resolution";
    const preferenceOf = (p: object) => (p as { degradationPreference?: string; }).degradationPreference;

    /** Um espectador em H.265 cujos setParameters passam por `impl` desde o primeiro. */
    async function held(name: string, impl: (preference: string | undefined, call: number) => void) {
        rig.room.addStreamMode = "manual";
        try {
            const v = await watcher(name, BOTH);
            const tried: (string | undefined)[] = [];
            v.sender.setParametersImpl = params => {
                tried.push(preferenceOf(params));
                impl(tried.at(-1), tried.length);
            };
            const since = logMark();
            rig.room.settleStreams(true);
            await turns();
            return { v, tried, lines: () => since().filter(l => l.includes("setParameters") || l.includes("degradationPreference") || l.startsWith(`Envio para ${v.label}: `)) };
        } finally {
            rig.room.addStreamMode = "resolve";
        }
    }

    for (const error of ["InvalidStateError", "InvalidModificationError", "OperationError"]) {
        test(`${error} no 1º setParameters: a mesma preferência de novo na avaliação seguinte, sem ficar com a pior`, async () => {
            await start(1219, 800);
            const { v, tried, lines } = await held(`passa${error}`, (_, call) => {
                if (call === 1) throw new DOMException("ocupado", error);
            });
            assert.deepEqual(tried, [KEEP], "não tenta a seguinte");
            assert.equal(v.sender.setCalls.length, 0);
            await seconds(rig, 2);
            assert.deepEqual(tried, [KEEP, KEEP]);
            assert.equal(preferenceOf(v.sender.params), KEEP);
            assert.deepEqual(lines(), [
                `setParameters falhou para ${v.label}: ${error}: ocupado`,
                `Envio para ${v.label}: 1080p 60 fps, até 20000 kbps, mantém resolução e fps (num soluço só a imagem perde nitidez)`
            ]);
        });
    }

    test("recusada de verdade (TypeError do valor): usa a seguinte, não volta a tentar, e o log avisa do risco", async () => {
        await start(1219, 800, windowOptions({ quality: "720p60" }));
        const { v, tried, lines } = await held("recusada", p => {
            if (p === KEEP) throw new TypeError("valor desconhecido");
        });
        assert.deepEqual(tried, [KEEP, "maintain-framerate"]);
        assert.deepEqual(lines(), [
            `Envio para ${v.label}: degradationPreference recusado (TypeError: valor desconhecido); 720p 60 fps, até 12000 kbps aplicado, com "maintain-framerate": `
            + "prioriza fps (o WebRTC pode reduzir a resolução sozinho). Em H.265, uma redução feita pelo WebRTC pode dar tamanho ímpar, que a placa de vídeo não aceita"
        ]);
        resize(1501, 1001);
        await turns();
        assert.deepEqual(tried, [KEEP, "maintain-framerate", "maintain-framerate"]);
    });

    test("recusada de verdade e, na seguinte, um erro passageiro: começa de novo pela primeira", async () => {
        await start(1219, 800);
        const { tried } = await held("mistura", (p, call) => {
            if (p === KEEP) throw new TypeError("valor desconhecido");
            if (call === 2) throw new DOMException("ocupado", "InvalidStateError");
        });
        assert.deepEqual(tried, [KEEP, "maintain-framerate"], "nem tenta sem nenhuma");
        await seconds(rig, 2);
        assert.deepEqual(tried, [KEEP, "maintain-framerate", KEEP, "maintain-framerate"]);
    });

    test("sem o acerto do tamanho (tela par): a mesma regra, sem o aviso do tamanho ímpar", async () => {
        await start(1920, 1080, screenOptions());
        const { lines } = await held("direta", p => {
            if (p === KEEP) throw new TypeError("valor desconhecido");
        });
        assert.equal(lines().length, 1);
        assert.match(lines()[0], /prioriza fps \(o WebRTC pode reduzir a resolução sozinho\)$/);
    });
});

describe("acerto do tamanho: culpa do H.265", () => {
    const BOTH = { v: 1, h264High: true, h265: true };
    const suspect = () => (pluginSettings.get("hwH265Probe") as { suspect?: unknown; }).suspect;
    /** saindo normalmente: cada leitura traz mais quadros (parado, seria o envio mudo) */
    let n = 0;
    const h265 = () => videoSenderStats({ mimeType: "video/H265", encoderImplementation: NVENC_HEVC, powerEfficientEncoder: true, framesEncoded: 600 + ++n, bytesSent: 900_000 + n * 1000, frameWidth: 1224, frameHeight: 804 });
    const h264 = () => videoSenderStats({ mimeType: "video/H264", codecFmtp: fmtp("640032"), encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: 900, bytesSent: 1_500_000, frameWidth: 1224, frameHeight: 804 });

    /** Um espectador em H.265 numa janela 1219x800 que ha `secs` segundos mudou de tamanho e cai para o H.264 (o WebRTC trocou). */
    async function drop(name: string, secs: number) {
        await start(1200, 800);
        const v = await watcher(name, BOTH);
        let stats = h265;
        v.sender.stats = () => stats();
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

    for (const phase of [0, 1, 2, 3]) {
        test(`janela a 1 quadro/s e o acerto travado (fase ${phase}): a transmissão para com o motivo da captura; ninguém é contido e o H.265 não leva falha`, async () => {
            await start(1280, 720);
            const track = Object.defineProperty(latest().track, "stats", { get: () => ({ totalFrames: Math.floor(performance.now() / 1000) }) });
            assert.ok(track === latest().track);
            const v = await watcher(`devagar${phase}`, BOTH);
            const sim = new EncoderSim({ fps: 1, sourceFps: 1, kbps: 400, mimeType: "video/H265", implementation: NVENC_HEVC, powerEfficient: true });
            v.sender.stats = () => sim.stats().map(s => (s.type === "candidate-pair" ? { ...s, responsesReceived: Math.floor(performance.now() / 2500) } : s));
            await seconds(rig, 6 + phase);
            assert.equal(v.contained(), false);
            // o gerador para de aceitar quadros: o encoder fica sem nada para codificar. A proxima resposta ainda traz os que
            // entraram desde a anterior, entao o vigia do acerto comeca a contar depois do checkMuted
            stats = { written: 1_000_000 };
            sim.set({ fps: 0, kbps: 0 });
            for (let i = 0; i < 30 && rt.local; i++) await seconds(rig, 1);
            assert.ok(!rt.local, "o vigia do acerto parou a transmissão");
            assert.equal(getState().lastError, FAILED_TEXT);
            assert.equal(v.contained(), false);
            assert.ok(!suspect());
        });
    }

    test("queda com a janela ímpar parada: agora conta como falha do H.265 (o encoder nunca viu ímpar); o log diz os dois tamanhos", async () => {
        const lines = await drop("culpa", 7);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /\(o encoder H\.265 da placa de vídeo falhou\)/);
        assert.match(lines[0], /, captura janela 1219x800 \(sai 1224x804\), /);
        assert.ok(suspect(), "a 1ª falha fica salva como suspeita");
    });

    test("queda logo depois de mudar de tamanho: não conta; o motivo diz o tamanho da janela", async () => {
        const lines = await drop("semculpa", 2);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /porque a janela acabou de mudar de tamanho \(agora 1219x800\); não é defeito da placa de vídeo/);
        assert.ok(!suspect());
    });

    test("com o tamanho já no múltiplo, o log só diz o da captura", async () => {
        await start(1920, 1080);
        const v = await watcher("iguais", BOTH);
        let stats = h265;
        v.sender.stats = () => stats();
        resize(1920, 1080);
        await seconds(rig, 7);
        const since = logMark();
        stats = h264;
        await seconds(rig, 1);
        assert.ok(since().some(l => l.includes(", captura janela 1920x1080, ")));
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
