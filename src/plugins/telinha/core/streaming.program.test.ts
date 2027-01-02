/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A live direta com a imagem do telinha-live.exe (core/directProgram.ts + core/streaming.ts): abrir, a captura do Chromium de
// reserva no mesmo clique, as quedas, trocar de fonte, o servidor ja cheio ao comecar e os codificadores da pagina que morrem. O
// nucleo de verdade, com o programa, o servidor, a ponte das imagens e o gerador de mentira.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.program.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test, type TestContext } from "node:test";

import { changeStreamQuality, getLocalPreviewStream } from "@plugins/telinha/actions";
import { setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { openTunnelLink } from "@plugins/telinha/core/server/link";
import { getState } from "@plugins/telinha/store";
import { installWebAudio } from "@test/fakes/audio";
import { installNative } from "@test/fakes/native";
import { pluginSettings } from "@test/fakes/vencord";
import { captureStream, type EncoderSim, type FakeRTCPeerConnection } from "@test/fakes/webrtc";
import { CLOSED, FakeImages, H265_OK, h265Pc, page, SEES_H265, sendH265 } from "@test/helpers/program-images";
import { ended, FakeProgram, FakeServer, ready, routes, TOKEN } from "@test/helpers/server-live";
import {
    canvas2d, connectViewer, createRig, destroyRig, enterCall, leaveCall, logMark, media, repliesTo, screenOptions, seconds, type StreamingRig, streamsTo, turns, videoSenderOf, type ViewerOptions, windowOptions
} from "@test/helpers/wpb-streaming";

import { captureBoostDiagnostics, refreshGpuCapture, resetCaptureBoostForTests, textureCaptureActive } from "./captureBoost";
import { getLocalCaps, setAv1HwFeature, setAv1ProbeOk, setH264HwStuck, setH265ProbeOk } from "./codec";
import { getPc, rt } from "./context";
import { isContained } from "./peerConnection";
import { HIDDEN_ENCODER_TEXT, resetProgramCaptureForTests } from "./programCapture";
import { resetProgramTrackForTests } from "./programTrack";
import { resetScreenAudioChromiumForTests } from "./screenAudioChromium";
import { H264_STALL_MS, MUTED_MS, QUALITY_LOCK_STARTING, RECAPTURE_STUCK_TEXT, sendPlanFor, startStreaming, stopStreaming } from "./streaming";
import { h265ProbeRecord, resetHwOnlySendFailuresForTests } from "./stuckEncoder";

const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0";
const RTX = { gpu: "NVIDIA GeForce RTX 3070" };
/** como o programa abre na live direta */
const ONLY_IMAGES = { source: "screen:0:0", maxHeight: 1080, fps: 60, server: false, images: true };
const STOPPED = "A captura da tela parou. É só transmitir de novo.";
const GAME = { id: "window:77:0", name: "Outro jogo", kind: "window" as const };

let program: FakeProgram;
let images: FakeImages;
/** o que abriu e fechou, na ordem: "abre 5", "fecha 5", "Chromium" */
let order: string[];

/** O programa e as imagens de mentira nos natives; `order` ve as duas capturas. */
function installProgram(rig: StreamingRig) {
    images = new FakeImages();
    images.install();
    program = new FakeProgram();
    program.opening = [ready(RTX), routes];
    order = [];
    const natives = program.natives();
    // como em liveMain.ts: um por vez, e o novo so abre com o anterior fechado
    let leaving: Promise<unknown> = Promise.resolve();
    Object.assign(rig.native.telinha, natives, images.natives(), {
        startLive: async (opts: { server?: boolean; }) => {
            await leaving;
            order.push(`abre ${5 + program.started.length}`);
            return natives.startLive(opts);
        },
        stopLive: (id?: number) => leaving = turns(3).then(() => {
            order.push(`fecha ${id}`);
            return natives.stopLive(id);
        })
    });
    rig.rtc.mediaDevices.getDisplayMediaImpl = async constraints => {
        order.push("Chromium");
        return captureStream({ audio: !!constraints.audio });
    };
}

/** A sonda salva do H.265 valeu (os codificadores deste PC sao vistos uma vez por processo). */
const h265Ready = async () => {
    for (let i = 0; i < 200 && !getLocalCaps().h265ProbeOk; i++) await turns(1);
};

describe("os codificadores da pagina morrem com a imagem do programa chegando", () => {
    let rig: StreamingRig;
    let since: () => string[];
    let seq = 0;
    const MUTED_S = MUTED_MS / 1000;
    const userAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");

    before(async () => {
        Object.defineProperty(navigator, "userAgent", { configurable: true, value: WINDOWS });
        setAv1HwFeature(true);
        rig = createRig({ beforeSession: h265Pc });
        await h265Ready();
        await enterCall(rig, []);
        for (const [key, value] of Object.entries({ autoQuality: false, requireVerifiedIdentity: false, codec: "h265" })) pluginSettings.set(key, value);
    });

    after(async () => {
        await destroyRig(rig);
        pluginSettings.reset();
        if (userAgent) Object.defineProperty(navigator, "userAgent", userAgent);
        else delete (navigator as { userAgent?: string; }).userAgent;
    });

    beforeEach(() => {
        installProgram(rig);
        pluginSettings.set("captureByProgram", true);
        pluginSettings.set("hwH265Probe", H265_OK);
        setH265ProbeOk(true);
        resetHwOnlySendFailuresForTests();
        since = logMark();
    });

    afterEach(async () => {
        stopStreaming();
        await turns();
        resetProgramTrackForTests();
        resetProgramCaptureForTests();
        images.remove();
    });

    async function watcher(name: string, rates: Partial<EncoderSim["rates"]> = {}, caps: ViewerOptions = SEES_H265) {
        const peerId = `m${seq}${name}`;
        const pc = await connectViewer(rig, peerId, String(850_000_000_000_000_000n + BigInt(++seq)), name, caps);
        rig.room.receive("watch", { op: "start" }, peerId);
        await turns();
        const sim = sendH265(pc, rates);
        return { peerId, contained: () => isContained(pc as unknown as RTCPeerConnection), mute: () => sim.set({ fps: 0, kbps: 0 }) };
    }

    async function playing(n: number) {
        for (let i = 0; i < n; i++) {
            for (let f = 0; f < 10; f++) images.frame();
            await seconds(rig);
        }
    }

    /** Quem pede para assistir agora ouve um nao, sem nenhum codificador novo. */
    async function refused(name: string) {
        const peerId = `m${seq}${name}`;
        await connectViewer(rig, peerId, String(850_000_000_000_000_000n + BigInt(++seq)), name, SEES_H265);
        rig.room.receive("watch", { op: "start" }, peerId);
        await turns();
        assert.deepEqual([streamsTo(rig.room, peerId).length, repliesTo(rig.room, peerId).at(-1)], [0, { op: "denied", reason: "nogpu" }]);
    }

    const assertNothingMarked = () =>
        assert.deepEqual([suspect(), h265ProbeRecord()?.verdict, getLocalCaps().h265ProbeOk, getLocalCaps().h264HwStuck ?? false], [undefined, "ok", true, false]);

    const suspect = () => (pluginSettings.get("hwH265Probe") as { suspect?: unknown; }).suspect;
    const DEAD = "Captura pelo programa: não serve até o Discord reiniciar (os codificadores de vídeo do Discord pararam todos juntos)";

    test("todos param juntos: cada um com o aviso de reiniciar, a placa e o H.265 sem culpa, e a proxima live pelo Chromium", async () => {
        await startStreaming(screenOptions());
        const a = await watcher("ana");
        const b = await watcher("beto");
        await playing(3);
        const halfOpen = await watcher("eva", { kbps: 0 });
        await playing(1);
        for (const w of [a, b, halfOpen]) w.mute();
        const c = await watcher("caio", { fps: 0, kbps: 0 });
        await playing(MUTED_S);
        assert.deepEqual([a.contained(), b.contained(), since().filter(l => l === DEAD).length], [true, true, 1]);
        assert.deepEqual([repliesTo(rig.room, a.peerId).at(-1), repliesTo(rig.room, b.peerId).at(-1)], [{ op: "stuck" }, { op: "stuck" }]);
        assert.match(getState().lastError ?? "", /ana.*beto.*reiniciar o Discord/);
        assert.ok(since().some(l => l.includes("pararam todos juntos, e a placa não leva a culpa)")), since().join("\n"));
        assert.ok(since().some(l => l.includes(" · imagem do programa (tela 1920x1080) · envios no ar: ")));

        // quem ainda abria (com ou sem algum quadro codificado) tambem para, e quem chega depois nem comeca: a placa nao fica
        // marcada por isso
        await playing(H264_STALL_MS / 1000 - MUTED_S + 1);
        for (const w of [halfOpen, c]) assert.deepEqual([w.contained(), repliesTo(rig.room, w.peerId).at(-1)], [true, { op: "stuck" }]);
        await refused("duda");
        assertNothingMarked();

        stopStreaming();
        await startStreaming(screenOptions());
        assert.equal(order.at(-1), "Chromium");
    });

    test("depois disso, uma live pelo Chromium tem a protecao de hoje: um envio mudo, e um que nao abre, contam contra o H.265", async () => {
        await startStreaming(screenOptions());
        const a = await watcher("ana");
        await playing(3);
        a.mute();
        await playing(MUTED_S + 1);
        assertNothingMarked();
        for (const unopened of [false, true]) {
            stopStreaming();
            pluginSettings.set("hwH265Probe", H265_OK);
            resetHwOnlySendFailuresForTests();
            await startStreaming(screenOptions());
            assert.ok(rt.local!.captureTrack);
            const mark = logMark();
            const b = await watcher(unopened ? "caio" : "beto", { hidden: unopened, ...(unopened ? { fps: 0, kbps: 0 } : {}) });
            await playing(3);
            b.mute();
            await playing(H264_STALL_MS / 1000);
            assert.deepEqual([b.contained(), !!suspect()], [true, true]);
            assert.ok(!mark().some(l => /pararam todos juntos|captura pelo programa/.test(l)), mark().join("\n"));
        }
    });

    for (const [what, caps, mimeType] of [["H.265", SEES_H265, "video/H265"], ["H.264, para quem nao tem H.265", { h264HwDecode: true }, "video/H264"]] as const) {
        test(`um envio em ${what} sem nenhum quadro nem o nome do codificador: contido, ninguem mais abre outro nesta live, nada fica marcado, e a proxima vai pelo Chromium`, async () => {
            await startStreaming(screenOptions());
            const a = await watcher("ana", { mimeType, fps: 0, kbps: 0 }, caps);
            await playing(H264_STALL_MS / 1000 + 1);
            assert.deepEqual([a.contained(), repliesTo(rig.room, a.peerId).at(-1)], [true, { op: "stuck" }]);
            assert.match(getState().lastError ?? "", /^A transmissão para ana .* travou ao começar/);
            const line = since().find(l => l.includes("não codificou nenhum quadro"))!;
            assert.ok(line.includes("0 codificados") && line.includes(HIDDEN_ENCODER_TEXT) && !line.includes("não informado"), line);
            await refused("beto");
            assertNothingMarked();

            stopStreaming();
            await startStreaming(screenOptions());
            assert.equal(order.at(-1), "Chromium");
            assert.match(since().findLast(l => l.startsWith("Captura pelo programa: live "))!, /\(um vídeo não começou, e com o nome do codificador escondido /);
        });
    }

    test("o que travou ja saiu, e outro pede para assistir: a barra diz por que ele ficou de fora, sem a dica do VP9, que ali nao muda nada", async () => {
        await startStreaming(screenOptions());
        const a = await watcher("ana", { fps: 0, kbps: 0 });
        await playing(H264_STALL_MS / 1000 + 1);
        rig.room.receive("watch", { op: "stop" }, a.peerId);
        await refused("beto");
        assert.equal(rt.lastError, "beto ficou de fora da live: o vídeo desta live parou na placa de vídeo, e ela não começa outro (transmita de novo).");
    });

    test("um envio nao comeca com outro saindo pela placa: ela esta cheia, como hoje, e a live segue pelo programa", async () => {
        await startStreaming(screenOptions());
        await watcher("ana");
        const b = await watcher("beto", { fps: 0, kbps: 0 });
        await playing(H264_STALL_MS / 1000 + 1);
        assert.deepEqual([b.contained(), rt.local!.encodersClosed], [true, undefined]);
        assert.match(getState().lastError ?? "", /^A placa de vídeo não deu conta de mais um vídeo, e beto/);
        const c = await watcher("caio");
        await playing(2);
        assert.equal(c.contained(), false);
        assertNothingMarked();
    });

    test("com quadros e sem o nome: e o da placa para a qualidade automatica, e o log diz por que o nome nao aparece", async () => {
        pluginSettings.set("autoQuality", true);
        await startStreaming(screenOptions());
        await watcher("ana");
        await watcher("beto", { mimeType: "video/H264" }, { h264HwDecode: true });
        await playing(12);
        pluginSettings.set("autoQuality", false);
        const coding = (name: string) => since().find(l => l.startsWith(`Codificando para ${name} `)) ?? "";
        assert.ok(coding("ana").endsWith(` (${HIDDEN_ENCODER_TEXT})`), coding("ana"));
        assert.ok(coding("beto").endsWith(` (${HIDDEN_ENCODER_TEXT}: não dá para confirmar que é o da placa, vale o que já se sabe dela)`), coding("beto"));
        for (const codec of ["H265", "H264"]) assert.ok(since().some(l => l.includes(`${codec} [hw]`)), `${codec}\n${since().join("\n")}`);
        assert.ok(captureBoostDiagnostics().includes(HIDDEN_ENCODER_TEXT));
    });

    test("VP9 escolhido com a live no ar: sem o nome, e o processador, e a qualidade automatica nao o conta como da placa", async t => {
        t.after(() => {
            pluginSettings.set("autoQuality", false);
            pluginSettings.set("codec", "h265");
        });
        pluginSettings.set("autoQuality", true);
        await startStreaming(screenOptions());
        pluginSettings.set("codec", "vp9");
        const a = await watcher("ana", { mimeType: "video/VP9" });
        assert.equal(sendPlanFor(a.peerId)?.codec, "vp9");
        await playing(12);
        const lines = since().filter(l => /^Envio p\/ .*: VP9 /.test(l));
        assert.ok(lines.length > 0 && !lines.some(l => l.includes("[hw]")), since().join("\n"));
    });

    test("com a captura do Chromium, um envio sem o nome continua sem palpite nenhum", async () => {
        pluginSettings.set("captureByProgram", false);
        pluginSettings.set("autoQuality", true);
        await startStreaming(screenOptions());
        await watcher("ana");
        await playing(12);
        pluginSettings.set("autoQuality", false);
        assert.ok(since().some(l => l.includes("H265")));
        assert.ok(!since().some(l => l.includes("[hw]") || l.includes(HIDDEN_ENCODER_TEXT)), since().join("\n"));
    });

    test("AV1 escolhido com a live no ar: quem chega vai no automatico, porque o AV1 no processador ninguem veria", async t => {
        t.after(() => {
            setAv1ProbeOk(false);
            pluginSettings.set("codec", "h265");
        });
        for (const [on, codec] of [[true, "h264"], [false, "av1"]] as const) {
            pluginSettings.set("codec", "h265");
            pluginSettings.set("captureByProgram", on);
            await startStreaming(screenOptions());
            pluginSettings.set("codec", "av1");
            setAv1ProbeOk(true);
            const a = await watcher(on ? "ana" : "beto", {}, { h264HwDecode: true, hwDecode: { v: 1, h265: true, av1: true } });
            assert.equal(sendPlanFor(a.peerId)?.codec, codec);
            stopStreaming();
        }
    });

    test("um envio comecou enquanto o programa novo abria: a troca e recusada, e a live de antes volta com a imagem e o som", async () => {
        const audio = installWebAudio();
        const sounds: unknown[] = [];
        const stops: number[] = [];
        Object.assign(rig.native.telinha, {
            startScreenAudio: async (sourceId: string) => ({ ok: true, id: sounds.push(sourceId), sampleRate: 48000, channels: 2 }),
            readScreenAudio: () => new Promise(() => { }),
            stopScreenAudio: async (id: number) => void stops.push(id)
        });
        await startStreaming(screenOptions({ withAudio: true }));
        const before = rt.local;
        const release = images.hold();
        const switching = assert.rejects(startStreaming({ source: GAME, quality: "1080p60", withAudio: true }), new RegExp(QUALITY_LOCK_STARTING.slice(0, 40)));
        await turns(20);
        const a = await watcher("ana", { fps: 0, kbps: 0 });
        release();
        await switching;
        await turns(20);
        assert.ok(rt.local === before);
        assert.deepEqual([order, program.started.at(-1).source], [["abre 5", "fecha 5", "abre 6", "fecha 6", "abre 7"], "screen:0:0"]);
        assert.ok(videoSenderOf(getPc(a.peerId) as unknown as FakeRTCPeerConnection)!.track === images.tracks.at(-1));
        assert.deepEqual([sounds, stops], [["screen:0:0"], []], "o som dela nem parou");
        stopStreaming();
        audio.restore();
    });

    test("um para e outro segue: e o envio dele, como hoje", async () => {
        await startStreaming(screenOptions());
        const a = await watcher("ana");
        await watcher("beto");
        await playing(3);
        a.mute();
        await playing(MUTED_S + 1);
        assert.deepEqual([a.contained(), !!suspect(), since().includes(DEAD)], [true, true, false]);
    });

    test("todos param com a captura do Chromium: como hoje", async () => {
        pluginSettings.set("captureByProgram", false);
        await startStreaming(screenOptions());
        const a = await watcher("ana", { hidden: false });
        await playing(3);
        a.mute();
        await playing(MUTED_S + 1);
        assert.deepEqual([a.contained(), !!suspect(), since().some(l => l.includes("pararam todos juntos"))], [true, true, false]);
    });

    // por ultimo: daqui em diante esta partida do Discord ja teve a placa travada
    for (const [what, rates] of [["codificou quadros, e nenhum saiu", { kbps: 0 }], ["nao soltou quadro nenhum, com o nome do codificador a vista", { fps: 0, kbps: 0, hidden: false }]] as const) {
        test(`um envio ${what}: a placa travou, como hoje, e a live nao fecha para os outros`, async t => {
            t.after(() => setH264HwStuck(false));
            await startStreaming(screenOptions());
            const a = await watcher("ana", rates);
            await playing(H264_STALL_MS / 1000 + 1);
            assert.deepEqual([a.contained(), h265ProbeRecord()?.verdict, rt.local!.encodersClosed], [true, "broken", undefined]);
        });
    }
});

describe("a live direta pelo programa", () => {
    let rig: StreamingRig;
    let server: FakeServer;
    let audio: ReturnType<typeof installWebAudio>;
    let since: () => string[];
    let sounds: unknown[];
    let soundStops: number[];
    let startSound: () => Promise<unknown>;

    const local = () => rt.local!;
    const pathLines = () => since().filter(l => l.startsWith("Captura pelo programa: live "));
    const sender = (peerId: string) => videoSenderOf(getPc(peerId) as unknown as FakeRTCPeerConnection)!;
    const kinds = (peerId: string) => streamsTo(rig.room, peerId).map(c => c.stream.getTracks().map(t => t.kind).sort().join("+"));
    const captures = () => rig.rtc.mediaDevices.displayMediaCalls.length;

    async function watch(peerId: string, name: string) {
        const userId = String(820_000_000_000_000_000n + BigInt(peerId.charCodeAt(4)));
        const pc = await connectViewer(rig, peerId, userId, name, SEES_H265);
        rig.room.receive("watch", { op: "start" }, peerId);
        await turns();
        if (videoSenderOf(pc)) sendH265(pc);
        return pc;
    }

    /** Um segundo por vez, com uma imagem nova em cada um, como o programa manda. */
    async function playing(n = 1) {
        for (let i = 0; i < n; i++) {
            images.frame();
            await seconds(rig);
        }
    }

    /** O programa no ar cai, e o proximo abre. */
    async function crash() {
        program.die();
        await turns(20);
    }

    beforeEach(async t => {
        (t as TestContext).mock.getter(navigator, "userAgent", () => WINDOWS);
        setServerLinkOpener(openTunnelLink);
        pluginSettings.load({ codec: "h265", requireVerifiedIdentity: false, liveServer: true, liveServerAddress: `http://127.0.0.1:8787#${TOKEN}`, captureByProgram: true });
        rig = createRig({ beforeSession: h265Pc });
        audio = installWebAudio();
        resetScreenAudioChromiumForTests();
        installProgram(rig);
        server = new FakeServer();
        sounds = [];
        soundStops = [];
        startSound = async () => ({ ok: true, id: 7 + sounds.length, sampleRate: 48000, channels: 2 });
        Object.assign(rig.native.telinha, {
            liveServerCall: (port: number, token: string, body: string) => server.call(port, token, body),
            startScreenAudio: (sourceId?: string) => {
                sounds.push(sourceId);
                return startSound();
            },
            readScreenAudio: () => new Promise(() => { }),
            stopScreenAudio: async (id: number) => void soundStops.push(id)
        });
        since = logMark();
        await enterCall(rig, []);
        await h265Ready();
    });

    afterEach(async () => {
        await destroyRig(rig);
        resetProgramTrackForTests();
        resetProgramCaptureForTests();
        setServerLinkOpener(null);
        audio.restore();
        images.remove();
        pluginSettings.reset();
    });

    // #region abrir

    test("desligada: a captura do Chromium, sem pedido novo ao processo principal nem linha nova no log", async () => {
        pluginSettings.set("captureByProgram", false);
        const before = rig.native.calls.length;
        await startStreaming(windowOptions({ withAudio: true }));
        const calls = rig.native.calls.slice(before).map(c => c.name);
        assert.deepEqual(calls.slice(0, 2), ["prepareDisplayMedia", "finishDisplayMedia"]);
        await watch("peerA", "Bia");
        await playing(3);
        for (const name of ["startLive", "stopLive", "startImages", "stopImages", "imagesReport", "startScreenAudio"])
            assert.ok(!rig.native.calls.some(c => c.name === name), name);
        assert.deepEqual([order, kinds("peerA")], [["Chromium"], ["audio+video"]]);
        assert.ok(!since().some(l => /programa/i.test(l)), since().join("\n"));
        assert.ok(!/programa/i.test(captureBoostDiagnostics()));
        assert.ok(local().captureTrack && local().limit && !local().program && !("program" in local()));
    });

    test("desligada: o getDisplayMedia sai depois do mesmo preparo, sem nenhuma espera a mais", async () => {
        pluginSettings.set("captureByProgram", false);
        let go!: () => void;
        rig.native.telinha.prepareDisplayMedia = () => new Promise<void>(resolve => void (go = resolve));
        const starting = startStreaming(windowOptions());
        assert.equal(rig.native.calls.at(-1)?.name, "prepareDisplayMedia", "no proprio clique");
        go();
        await starting;
    });

    test("com a \"Captura pela placa de vídeo\" ligada (de fabrica), a imagem do programa vai como veio: sem o acerto do tamanho nem a copia", async t => {
        const on = { loader: true, build: 26300, supported: true, saved: true, requested: true, applied: true, loaderNote: null, enableFeatures: null, saveError: null };
        const native = installNative({ ...rig.native.telinha, gpuCaptureStatus: async () => on });
        await refreshGpuCapture();
        t.after(() => {
            native.restore();
            resetCaptureBoostForTests();
        });
        assert.equal(textureCaptureActive(), true);
        for (const options of [screenOptions, windowOptions]) {
            await startStreaming(options());
            assert.ok(local().even?.track === images.tracks.at(-1) && !local().captureTrack);
            assert.deepEqual([local().copy, local().onlyVp9], [null, false]);
            stopStreaming();
        }
    });

    test("ligada: so o programa captura, so com as imagens, e quem assiste recebe a imagem dele", async () => {
        assert.equal(await startStreaming(screenOptions()), "direct");
        await watch("peerA", "Bia");
        await playing(3);

        assert.deepEqual([order, captures(), program.started], [["abre 5"], 0, [ONLY_IMAGES]]);
        assert.equal(images.starts.join(), "5");
        assert.ok(sender("peerA").track === images.tracks[0]);
        assert.ok(getLocalPreviewStream()!.getVideoTracks()[0] === images.tracks[0], "a previa tambem");
        assert.equal(images.tracks[0].contentHint, "motion");
        const { info, captureTrack, limit } = local();
        assert.deepEqual([info.width, info.height, info.fps, info.hasAudio], [1920, 1080, 60, false]);
        assert.deepEqual([captureTrack, limit, server.asked, rt.lastError], [undefined, undefined, [], null]);

        assert.ok(since().includes("Iniciando transmissão: tela \"Tela inteira\" em 1080p60 sem áudio, pelo programa do Telinha"), since().join("\n"));
        const path = "direta, com a imagem do programa (2560x1440 → 1920x1080 @ 60 fps, em NVIDIA GeForce RTX 3070)";
        assert.deepEqual(pathLines(), [`Captura pelo programa: live ${path}`]);
        assert.ok(since().some(l => l.startsWith("Modo da captura: pelo programa do Telinha · ")));
        assert.ok(captureBoostDiagnostics().includes(`captura pelo programa: ligada; última live: ${path}`), captureBoostDiagnostics());

        stopStreaming();
        await turns();
        assert.deepEqual([order, images.tracks[0].readyState], [["abre 5", "fecha 5"], "ended"]);
    });

    for (const [what, options, id] of [["tela", screenOptions, "screen:0:0"], ["janela", windowOptions, "window:1234:0"]] as const) {
        test(`som da ${what}: o do telinha-audio.exe, junto com a imagem na mesma conexao`, async () => {
            await startStreaming(options({ withAudio: true }));
            await watch("peerA", "Bia");
            assert.deepEqual([order, captures(), sounds, kinds("peerA"), local().info.hasAudio], [["abre 5"], 0, [id], ["audio+video"], true]);
            stopStreaming();
            assert.deepEqual(soundStops, [8]);
        });
    }

    test("o som acaba no meio: a live segue, com o aviso de sempre", async () => {
        rig.native.telinha.readScreenAudio = async () => ({ ended: true, reason: "o ajudante fechou", chunks: [] });
        await startStreaming(screenOptions({ withAudio: true }));
        await turns();
        assert.match(rt.lastError ?? "", /^A transmissão continua, mas sem áudio: /);
        assert.ok(local().program);
    });

    // #endregion
    // #region a captura do Chromium de reserva

    for (const [what, options, size, serves] of [
        ["tela 16:9 maior que a qualidade", screenOptions, [2560, 1440], true],
        ["tela quase 16:9 (2732x1536)", screenOptions, [2732, 1536], true],
        ["tela 16:9 menor que a qualidade (o programa a ampliaria)", screenOptions, [1280, 720], false],
        ["tela ultrawide", screenOptions, [3440, 1440], false],
        ["tela 16:10", screenOptions, [1920, 1200], false],
        ["janela 16:9 que enche", windowOptions, [2560, 1440], true],
        ["janela 16:9 do tamanho da qualidade", windowOptions, [1920, 1080], true],
        ["janela 16:9 pequena (o programa a ampliaria)", windowOptions, [1280, 720], false],
        ["janela com outra forma", windowOptions, [1600, 1200], false]
    ] as const) {
        test(`${what}: ${serves ? "programa" : "Chromium, com o programa ja fechado"}`, async () => {
            const [srcW, srcH] = size;
            program.opening = [ready({ ...RTX, srcW, srcH })];
            await startStreaming(options());
            assert.deepEqual(order, serves ? ["abre 5"] : ["abre 5", "fecha 5", "Chromium"]);
            assert.equal(images.starts.length, serves ? 1 : 0);
            assert.equal(!!local().captureTrack, !serves);
            if (!serves) assert.deepEqual(pathLines(), [`Captura pelo programa: live direta, com a captura do Chromium (${srcW}x${srcH} não enche 1920x1080)`]);
        });
    }

    /** Por que a live foi pela captura do Chromium. */
    const reserveReason = () => /^Captura pelo programa: live direta, com a captura do Chromium \((.+)\)$/.exec(pathLines().at(-1) ?? "")?.[1];

    test("nao ficou pronto em 3 s: fecha o programa e so depois captura, no mesmo clique", async () => {
        program.opening = [];
        const starting = startStreaming(windowOptions({ withAudio: true }));
        await seconds(rig, 2);
        assert.deepEqual(order, ["abre 5"]);
        await seconds(rig);
        await starting;
        assert.deepEqual([order, reserveReason()], [["abre 5", "fecha 5", "Chromium"], "não abriu em 3 s"]);
        assert.deepEqual([rt.lastError, local().info.hasAudio, soundStops], [null, true, [8]], "o som agora e o do Chromium; o outro parou");
    });

    test("liga, mas nenhuma imagem chega: a do Chromium em 3 s, no mesmo clique; na 2a vez seguida, a proxima live nem espera", async () => {
        images.silent = true;
        for (const id of [5, 6]) {
            order = [];
            const starting = startStreaming(screenOptions());
            await seconds(rig, 2);
            assert.deepEqual([order, rt.local], [[`abre ${id}`], null], "sem imagem, a live ainda nao foi ao ar");
            await seconds(rig);
            await starting;
            assert.deepEqual([order, reserveReason()], [[`abre ${id}`, `fecha ${id}`, "Chromium"], "não abriu em 3 s"]);
            stopStreaming();
        }
        order = [];
        await startStreaming(screenOptions());
        assert.deepEqual([order, reserveReason()], [["Chromium"], "não abriu a tempo duas vezes seguidas"]);
    });

    test("so duas demoras seguidas contam: uma abertura boa no meio zera a conta", async () => {
        for (const silent of [true, false, true, false]) {
            images.silent = silent;
            const starting = startStreaming(screenOptions());
            await seconds(rig, silent ? 3 : 0);
            await turns(20);
            await starting;
            assert.equal(!!local().program, !silent);
            stopStreaming();
            await turns();
        }
    });

    test("as imagens desligam antes da primeira: a do Chromium no mesmo clique, e a proxima live nem tenta", async () => {
        images.silent = true;
        images.fall();
        const starting = startStreaming(screenOptions());
        await turns(20);
        await seconds(rig);
        await starting;
        assert.deepEqual([order, reserveReason(), rt.lastError], [["abre 5", "fecha 5", "Chromium"], "a placa de vídeo reiniciou", null]);
        stopStreaming();
        order = [];
        await startStreaming(screenOptions());
        assert.deepEqual([order, reserveReason()], [["Chromium"], "as imagens do programa não chegaram"]);
    });

    test("ele nao sai: a reserva espera 1 s, e captura", async () => {
        program.startImpl = () => ({ ok: false, problem: "blocked", reason: "o Windows barrou" });
        rig.native.telinha.stopLive = () => new Promise(() => { });
        const starting = startStreaming(screenOptions());
        await turns(20);
        rig.clock.tick(999);
        await turns();
        assert.deepEqual(order, ["abre 5"]);
        rig.clock.tick(1);
        await starting;
        assert.deepEqual(order, ["abre 5", "Chromium"]);
    });

    test("a resposta que so vem depois de desistir nao deixa nada aberto", async () => {
        let open!: (r: unknown) => void;
        let sound!: (r: unknown) => void;
        program.startImpl = () => new Promise(resolve => void (open = resolve));
        startSound = () => new Promise(resolve => void (sound = resolve));
        const starting = startStreaming(windowOptions({ withAudio: true }));
        await seconds(rig, 3);
        await starting;
        assert.deepEqual(order, ["abre 5", "fecha undefined", "Chromium"], "sem id ainda: para o que estiver abrindo");
        sound({ ok: true, id: 8, sampleRate: 48000, channels: 2 });
        open({ ok: false, problem: "failed", reason: "a live foi parada" });
        await turns();
        assert.deepEqual([soundStops, images.starts], [[8], []]);
    });

    for (const [what, setup, reason, again] of [
        ["a ponte nao liga", () => void (page.TelinhaImages!.problem = "sem sharedTexture"), "sem sharedTexture", false],
        ["o programa nao abre", () => void (program.startImpl = () => ({ ok: false, problem: "blocked", reason: "o Windows barrou" })), "o Windows barrou", true],
        ["ele morre abrindo", () => void (program.opening = null), "o programa fechou sozinho", true],
        ["ele da erro abrindo", () => void (program.opening = [{ ev: "error", stage: "capture", hr: "0x1", text: "sem acesso" }]), "erro do programa em capture (0x1): sem acesso", true],
        ["ele abre na placa AMD", () => void (program.opening = [ready()]), "o programa abriu em AMD Radeon RX 7800 XT", false],
        ["ele fecha antes das imagens", () => void (images.answer = async () => CLOSED), "o programa fechou enquanto abria", true],
        ["as imagens nao ligam", () => void (images.answer = async () => ({ ok: false, reason: "sem textura" })), "as imagens do programa não ligaram", false]
    ] as const) {
        test(`${what}: a do Chromium, com o motivo no log${again ? "" : ", e a proxima live nem tenta"}`, async () => {
            setup();
            await startStreaming(screenOptions());
            await turns();
            assert.deepEqual([reserveReason(), captures(), rt.lastError, !!local().program], [reason, 1, null, false]);
            assert.equal(order.at(-1), "Chromium", "nenhum programa aberto junto");
            assert.equal(since().filter(l => l.startsWith("Iniciando transmissão")).length, 1);
            const opened = program.started.length;
            assert.equal(order.filter(o => o.startsWith("fecha")).length, opened);

            stopStreaming();
            await startStreaming(screenOptions());
            assert.equal(program.started.length, opened + (again ? 1 : 0));
        });
    }

    for (const codec of ["h264", "av1", "vp9"]) test(`formato de video fixado em ${codec}: o programa nem abre`, async () => {
        pluginSettings.set("codec", codec);
        await startStreaming(screenOptions());
        assert.deepEqual([order, reserveReason()], [["Chromium"], `o formato de vídeo está fixado em ${codec.toUpperCase()}`]);
    });

    test("no automatico serve com o H.265 da placa pronto, e sem ele o programa nem abre", async t => {
        pluginSettings.set("codec", "auto");
        await startStreaming(screenOptions());
        assert.deepEqual(order, ["abre 5"]);
        stopStreaming();
        await turns();
        setH265ProbeOk(false);
        t.after(() => setH265ProbeOk(true));
        order = [];
        await startStreaming(screenOptions());
        assert.deepEqual([order, reserveReason()], [["Chromium"], "a sonda WebCodecs do H.265 não passou neste PC"]);
    });

    test("o programa fecha depois da imagem, com o som ainda abrindo: a do Chromium", async () => {
        const opens = startSound;
        let sound!: () => void;
        startSound = () => new Promise(resolve => void (sound = () => resolve(opens())));
        const starting = startStreaming(windowOptions({ withAudio: true }));
        await turns(20);
        assert.deepEqual(images.starts, [5]);
        program.die();
        await turns();
        sound();
        await starting;
        assert.deepEqual([order, reserveReason()], [["abre 5", "fecha 5", "Chromium"], "o programa fechou logo depois de abrir"]);
        assert.deepEqual(soundStops, [8]);
    });

    test("o programa nao esta no PC (o antivirus o apagou): a do Chromium na hora, sem esperar nem baixar nada", async () => {
        let checks = 0;
        Object.assign(rig.native.addon!, {
            updateStatus: async () => ({ phase: "up-to-date", optionalMissing: [{ name: "telinha-live.exe", reason: "missing", gaveUp: false }] }),
            updateCheck: () => {
                checks++;
                return new Promise(() => { });
            }
        });
        await startStreaming(screenOptions());
        assert.deepEqual([order, reserveReason(), checks], [["Chromium"], "telinha-live.exe fora do lugar: missing", 0]);
    });

    test("o telinha-audio.exe foi barrado: fecha o programa, e o som tenta os caminhos de hoje", async () => {
        startSound = async () => ({ ok: false, reason: "o Windows barrou", helperProblem: "blocked" });
        await startStreaming(windowOptions({ withAudio: true }));
        assert.deepEqual(order, ["abre 5", "fecha 5", "Chromium"]);
        assert.match(reserveReason() ?? "", /o Windows barrou/);
        assert.equal(local().info.hasAudio, true, "o da janela, pelo Chromium");
    });

    test("sair da call enquanto o programa abre: nada fica aberto", async () => {
        program.opening = [];
        const starting = assert.rejects(startStreaming(screenOptions()), /Você saiu do canal de voz/);
        await turns();
        await leaveCall(rig);
        program.say(ready(RTX));
        await starting;
        await turns();
        assert.deepEqual([order, rt.local, images.tracks.map(t => t.readyState)], [["abre 5", "fecha 5"], null, ["ended"]]);
    });

    // #endregion
    // #region o programa cai no meio

    test("o programa cai: outro abre, e a imagem dele entra nos mesmos envios", async () => {
        await startStreaming(screenOptions({ withAudio: true }));
        await watch("peerA", "Bia");
        await playing(2);
        const before = local();
        await crash();
        assert.deepEqual([order, program.started.at(-1)], [["abre 5", "fecha 5", "abre 6"], ONLY_IMAGES]);
        assert.ok(rt.local === before && sender("peerA").track === images.tracks[1]);
        assert.deepEqual([kinds("peerA").length, rt.lastError, sounds.length, soundStops], [1, null, 1, []], "sem envio novo, sem aviso, e o som nem parou");
        assert.ok(since().includes("Captura pelo programa: o programa fechou sozinho; abrindo outro"));
        assert.ok(getLocalPreviewStream()!.getVideoTracks()[0] === images.tracks[1]);
    });

    test("o novo abre com a tela fora do 16:9: a live continua com ele", async () => {
        await startStreaming(screenOptions());
        program.opening = [ready({ ...RTX, srcW: 3440, srcH: 1440 })];
        await crash();
        assert.deepEqual([order, rt.lastError], [["abre 5", "fecha 5", "abre 6"], null]);
        assert.ok(local().even!.track === images.tracks[1]);
    });

    test("o aviso da imagem que parou nao fica na barra com a nova", async () => {
        await startStreaming(screenOptions());
        media.setFrame(media.played.at(-1)!, { width: 64, height: 36 });
        canvas2d.pixels = (w, h) => new Uint8ClampedArray(w * h * 4);
        await playing(5);
        canvas2d.pixels = null;
        assert.match(getState().local!.captureWarning ?? "", /^A imagem está preta/);
        await crash();
        assert.equal(getState().local!.captureWarning, null);
    });

    test("so as imagens dele param: o mesmo, e de novo na imagem nova", async () => {
        await startStreaming(screenOptions());
        await watch("peerA", "Bia");
        for (const [i, id] of [5, 6].entries()) {
            images.fall();
            await playing();
            images.report = { ...images.report, on: true, reason: null };
            await turns(20);
            assert.deepEqual(order.slice(-2), [`fecha ${id}`, `abre ${id + 1}`]);
            assert.ok(sender("peerA").track === images.tracks[i + 1]);
        }
        assert.equal(rt.lastError, null);
    });

    test("cai pela 3a vez em 60 s: para com o aviso, e a proxima live vai pelo Chromium", async () => {
        await startStreaming(screenOptions());
        for (let i = 0; i < 2; i++) {
            await crash();
            assert.ok(rt.local, `a ${i + 1}a queda nao para`);
        }
        await crash();
        assert.deepEqual([rt.local, rt.lastError, order.at(-1)], [null, STOPPED, "fecha 7"]);
        await startStreaming(screenOptions());
        assert.deepEqual([order.at(-1), reserveReason(), rt.lastError], ["Chromium", "o programa parou várias vezes em 1 minuto", null]);
    });

    test("quedas espalhadas nao param a live", async () => {
        await startStreaming(screenOptions());
        for (let i = 0; i < 4; i++) {
            await crash();
            await playing(31);
        }
        assert.ok(rt.local);
        assert.equal(program.started.length, 5);
    });

    test("o novo nao abre: tambem e queda, e acaba com o aviso", async () => {
        await startStreaming(screenOptions());
        program.startImpl = () => ({ ok: false, problem: "failed", reason: "sem memória" });
        await crash();
        assert.deepEqual([rt.local, rt.lastError, program.started.length], [null, STOPPED, 3]);
    });

    test("o novo abre e as imagens nao ligam: este PC nao serve mais, sem insistir", async () => {
        await startStreaming(screenOptions());
        images.answer = async () => ({ ok: false, reason: "sem textura" });
        await crash();
        assert.deepEqual([rt.local, rt.lastError, program.started.length], [null, STOPPED, 2]);
    });

    test("a janela fecha, no meio ou com outro programa abrindo: o aviso de hoje", async () => {
        for (const reopening of [false, true]) {
            await startStreaming(windowOptions());
            if (reopening) {
                program.startImpl = () => ({ ok: false, problem: "source", reason: "a janela sumiu" });
                await crash();
            } else {
                program.say(ended("source-closed"));
                await turns();
            }
            assert.equal(rt.local, null);
            assert.equal(rt.lastError, "A transmissão parou: a janela foi fechada ou a captura foi interrompida.");
        }
    });

    test("cair de novo bem na hora em que a imagem nova liga: nenhuma queda se perde", async () => {
        for (let gap = 0; gap < 30; gap++) {
            await startStreaming(screenOptions());
            const opened = program.started.length;
            const release = images.hold();
            await crash();
            release();
            for (let i = 0; i < gap; i++) await null;
            program.die();
            await turns(20);
            assert.deepEqual([program.started.length - opened, images.tracks.at(-1)!.readyState], [2, "live"], `${gap}`);
            stopStreaming();
            await turns();
        }
    });

    test("o programa recusa uma linha: ele segue, e a live tambem", async () => {
        await startStreaming(screenOptions());
        program.say({ ev: "error", stage: "command", hr: "0x0", text: "comando desconhecido" });
        await turns();
        assert.deepEqual([order, !!rt.local], [["abre 5"], true]);
    });

    test("parar com outro programa abrindo: nada fica aberto, e nada volta", async () => {
        await startStreaming(screenOptions());
        const release = images.hold();
        await crash();
        assert.deepEqual(images.starts, [5, 6]);
        stopStreaming();
        release();
        await turns(20);
        assert.deepEqual([order, rt.local, rt.lastError, images.tracks.at(-1)!.readyState], [["abre 5", "fecha 5", "abre 6", "fecha 6"], null, null, "ended"]);
    });

    // #endregion
    // #region trocar com a live no ar

    test("trocar a qualidade e a fonte: o programa de antes fecha, o novo abre, e quem assiste continua", async () => {
        await startStreaming(screenOptions({ withAudio: true }));
        const pc = await watch("peerA", "Bia");
        await playing(3);
        await changeStreamQuality("720p30");
        sendH265(pc);
        await playing(3);
        await startStreaming({ source: GAME, quality: "1080p60", withAudio: true });
        await turns();
        assert.deepEqual(order, ["abre 5", "fecha 5", "abre 6", "fecha 6", "abre 7"]);
        assert.deepEqual(program.started.slice(1).map(o => [o.source, o.maxHeight, o.fps]), [["screen:0:0", 720, 30], [GAME.id, 1080, 60]]);
        assert.deepEqual([...local().viewers], ["peerA"]);
        assert.ok(sender("peerA").track === images.tracks[2]);
        assert.deepEqual([sounds, captures(), local().info.hasAudio, rt.lastError], [["screen:0:0", "screen:0:0", GAME.id], 0, true, null]);
    });

    test("a fonte nova nao enche o 16:9: o Chromium entra com os dois programas fechados, e trocando so a qualidade o programa nem abre de novo", async () => {
        await startStreaming(screenOptions());
        const pc = await watch("peerA", "Bia");
        await playing(3);
        program.opening = [ready({ ...RTX, srcW: 800, srcH: 600 })];
        await startStreaming({ source: GAME, quality: "1080p60", withAudio: false });
        assert.deepEqual(order, ["abre 5", "fecha 5", "abre 6", "fecha 6", "Chromium"]);
        assert.ok(sender("peerA").track === local().captureTrack && !local().program);

        for (const quality of ["720p30", "1080p60"] as const) {
            sendH265(pc);
            await playing(3);
            await startStreaming({ source: GAME, quality, withAudio: false });
            assert.deepEqual([order.length, order.at(-1), program.started.length], [6, "Chromium", 2]);
            assert.match(pathLines().at(-1)!, /\(800x600 não enche /);
            order.pop();
        }

        // outra fonte volta para o programa: a captura do Chromium para
        const { captureTrack } = local();
        sendH265(pc);
        await playing(3);
        program.opening = [ready(RTX)];
        await startStreaming(screenOptions());
        assert.deepEqual([captureTrack!.readyState, order.at(-1), !!local().program], ["ended", "abre 7", true]);
    });

    test("a janela pequena demais para a qualidade serve numa menor: o programa volta", async () => {
        program.opening = [ready({ ...RTX, srcW: 1280, srcH: 720 })];
        await startStreaming(windowOptions());
        assert.equal(order.at(-1), "Chromium");
        program.opening = [ready({ ...RTX, srcW: 1280, srcH: 720, w: 1280, h: 720 })];
        await changeStreamQuality("720p30");
        assert.deepEqual([order.at(-1), !!local().program], ["abre 6", true]);
    });

    test("a fonte nova falha: a live de antes continua no ar, com a imagem de volta", async () => {
        await startStreaming(screenOptions({ withAudio: true }));
        await watch("peerA", "Bia");
        await playing(3);
        const before = local();
        const opens = program.startImpl;
        program.startImpl = () => {
            program.startImpl = opens;
            return { ok: false, problem: "source", reason: "a janela sumiu" };
        };
        rig.rtc.mediaDevices.getDisplayMediaImpl = () => Promise.reject(Object.assign(new Error("x"), { name: "NotReadableError" }));
        await assert.rejects(startStreaming({ source: GAME, quality: "1080p60", withAudio: true }));
        await turns(20);
        assert.ok(rt.local === before);
        assert.equal(program.started.at(-1).source, "screen:0:0");
        assert.ok(sender("peerA").track === images.tracks.at(-1) && images.tracks.at(-1)!.readyState === "live");
        assert.deepEqual([sounds, soundStops], [["screen:0:0"], []], "o som dela nem parou");
        // voltar nao conta como queda
        await crash();
        await crash();
        assert.ok(rt.local === before);
    });

    test("trocar de fonte com outro programa abrindo depois de uma queda: ele fecha, e nada mais abre por ela", async () => {
        await startStreaming(screenOptions());
        const release = images.hold();
        await crash();
        assert.deepEqual(images.starts, [5, 6]);
        const switching = startStreaming({ source: GAME, quality: "1080p60", withAudio: false });
        await turns(20);
        release();
        await switching;
        await turns(20);
        assert.deepEqual(order, ["abre 5", "fecha 5", "abre 6", "fecha 6", "abre 7"]);
        assert.deepEqual([program.started.at(-1).source, local().source.id], [GAME.id, GAME.id]);
    });

    test("a placa trava durante a captura de reserva: a troca e conferida de novo, e a live de antes fica", async t => {
        await startStreaming(screenOptions({ withAudio: true }));
        const before = local();
        const opens = startSound;
        let sound!: () => void;
        startSound = () => new Promise(resolve => void (sound = () => resolve(opens())));
        rig.rtc.mediaDevices.getDisplayMediaImpl = async () => {
            setH264HwStuck(true);
            return captureStream();
        };
        t.after(() => setH264HwStuck(false));
        const switching = assert.rejects(startStreaming({ source: GAME, quality: "1080p60", withAudio: true }), new RegExp(RECAPTURE_STUCK_TEXT.slice(0, 40)));
        await turns(20);
        program.die();
        await turns();
        sound();
        await switching;
        assert.ok(rt.local === before);
    });

    test("a opcao foi desligada com a live no ar: a troca fecha o programa antes do Chromium, e se ela falhar ele volta", async () => {
        await startStreaming(screenOptions());
        pluginSettings.set("captureByProgram", false);
        rig.rtc.mediaDevices.getDisplayMediaImpl = () => Promise.reject(Object.assign(new Error("x"), { name: "NotReadableError" }));
        await assert.rejects(startStreaming({ source: GAME, quality: "1080p60", withAudio: false }));
        await turns(20);
        assert.deepEqual([order, images.tracks.map(t => t.readyState)], [["abre 5", "fecha 5", "abre 6"], ["ended", "live"]]);
        rig.rtc.mediaDevices.getDisplayMediaImpl = async () => {
            order.push("Chromium");
            return captureStream();
        };
        await startStreaming({ source: GAME, quality: "1080p60", withAudio: false });
        assert.deepEqual([order.slice(-2), !!local().program], [["fecha 6", "Chromium"], false]);
    });

    test("quem pede para assistir com o som novo abrindo espera, e recebe so a captura nova", async () => {
        await startStreaming(screenOptions({ withAudio: true }));
        const opens = startSound;
        let sound!: () => void;
        startSound = () => new Promise(resolve => void (sound = () => resolve(opens())));
        const switching = startStreaming({ source: GAME, quality: "1080p60", withAudio: true });
        await turns(20);
        assert.deepEqual(images.starts, [5, 6], "o som so abre com a imagem pronta");
        await watch("peerA", "Bia");
        assert.deepEqual(kinds("peerA"), []);
        sound();
        await switching;
        await turns();
        assert.deepEqual(kinds("peerA"), ["audio+video"]);
        assert.ok(sender("peerA").track === images.tracks[1]);
    });

    // #endregion
    // #region "Pelo servidor" com ele cheio ao comecar

    for (const motivo of ["ocupado", "cheio"]) {
        test(`o servidor responde "${motivo}" ao comecar: vai direto, sozinha, sem erro`, async () => {
            server.refuse = { iniciar: motivo };
            assert.equal(await startStreaming(screenOptions({ via: "server" })), "direct");
            await watch("peerA", "Bia");
            await playing(3);
            assert.deepEqual([captures(), rt.lastError, !!local().program, !!local().server, getState().local?.qualityLock ?? null], [0, null, true, false, null]);
            assert.deepEqual(program.started.at(-1), ONLY_IMAGES);
            assert.ok(sender("peerA").track === images.tracks.at(-1));
            assert.match(pathLines().at(-1)!, /^Captura pelo programa: live direta, porque o servidor está cheio, com a imagem do programa \(/);
        });
    }

    test("o seletor ja sabia que ele esta cheio: nem pergunta, e o log diz por que foi direto", async () => {
        await startStreaming(screenOptions({ via: "full" }));
        assert.deepEqual([server.asked, order], [[], ["abre 5"]]);
        assert.match(pathLines()[0], /^Captura pelo programa: live direta, porque o servidor está cheio, /);
    });

    test("cheio, e o programa da live do servidor nao sai: a captura do Chromium espera 1 s, e entra", async () => {
        page.TelinhaImages!.problem = "sem sharedTexture";
        server.refuse = { iniciar: "cheio" };
        rig.native.telinha.stopLive = () => new Promise(() => { });
        const starting = startStreaming(screenOptions({ via: "server" }));
        await turns(20);
        rig.clock.tick(999);
        await turns(20);
        assert.deepEqual(order, ["abre 5"]);
        rig.clock.tick(1);
        await turns(20);
        assert.deepEqual(order, ["abre 5", "Chromium"]);
        await starting;
    });

    test("cheio e sem o programa servir: direto, com a captura do Chromium", async () => {
        page.TelinhaImages!.problem = "sem sharedTexture";
        server.refuse = { iniciar: "cheio" };
        assert.equal(await startStreaming(screenOptions({ via: "server" })), "direct");
        assert.equal(pathLines().at(-1), "Captura pelo programa: live direta, porque o servidor está cheio, com a captura do Chromium (sem sharedTexture)");
        assert.deepEqual([captures(), rt.lastError], [1, null]);
        assert.deepEqual(order, ["abre 5", "fecha 5", "fecha undefined", "Chromium"], "so com o programa dela ja fechado");
    });

    for (const waited of [2, 3]) {
        test(`a live pelo servidor levou ${waited} s para dar em cheio: o programa so tem o que resta dos 3 s do clique`, async () => {
            server.refuse = { iniciar: "cheio" };
            const opens = program.startImpl;
            program.startImpl = async () => {
                program.startImpl = () => {
                    program.opening = [];
                    return opens();
                };
                await new Promise(resolve => void setTimeout(resolve, waited * 1000));
                return opens();
            };
            const starting = startStreaming(screenOptions({ via: "server" }));
            await turns(20);
            await seconds(rig, waited);
            await turns(20);
            if (waited < 3) await seconds(rig);
            await starting;
            assert.deepEqual([program.started.length, order.at(-1)], [waited < 3 ? 2 : 1, "Chromium"]);
            assert.match(pathLines().at(-1)!, waited < 3 ? /\(não abriu em 3 s\)$/ : /\(já passaram 3 s do clique\)$/);
        });
    }

    for (const waited of [2, 3]) {
        test(`o seletor esperou ${waited} s pela resposta do servidor antes de comecar: os 3 s contam do clique`, async () => {
            program.opening = [];
            const starting = startStreaming(screenOptions({ via: "full", clickedAt: performance.now() - waited * 1000 }));
            await turns(20);
            assert.deepEqual(order, waited < 3 ? ["abre 5"] : ["Chromium"]);
            if (waited < 3) await seconds(rig);
            await turns(20);
            assert.equal(order.at(-1), "Chromium");
            await starting;
            assert.match(pathLines().at(-1)!, waited < 3 ? /\(não abriu em 3 s\)$/ : /\(já passaram 3 s do clique\)$/);
        });
    }

    test("conta nao liberada, servidor fora do ar, ou a opcao desligada: o erro de hoje, e nada captura", async () => {
        for (const [reason, on] of [["naoLiberado", true], ["fora", true], ["ocupado", false], ["cheio", false]] as const) {
            pluginSettings.set("captureByProgram", on);
            server.refuse = { iniciar: reason };
            await assert.rejects(startStreaming(screenOptions({ via: "server" })), /Clique em Transmitir para mandar direto do seu PC\.$/, reason);
            assert.deepEqual([rt.local, captures()], [null, 0], reason);
            assert.match(rt.lastError ?? "", /Clique em Transmitir/, reason);
        }
    });

    test("o servidor livre: pelo servidor, e o log e o diagnostico dizem", async () => {
        assert.equal(await startStreaming(screenOptions({ via: "server" })), "server");
        assert.deepEqual(pathLines(), ["Captura pelo programa: live pelo servidor"]);
        assert.ok(captureBoostDiagnostics().includes("captura pelo programa: ligada; última live: pelo servidor"));
    });

    // #endregion
});
