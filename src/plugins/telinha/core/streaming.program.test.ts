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
import { pluginSettings } from "@test/fakes/vencord";
import { captureStream, DEFAULT_VIDEO_CODECS, EncoderSim, type FakeRTCPeerConnection, negotiatedCodecs, rtpCapabilities } from "@test/fakes/webrtc";
import { CLOSED, FakeImages, page } from "@test/helpers/program-images";
import { ended, FakeProgram, FakeServer, ready, routes, TOKEN } from "@test/helpers/server-live";
import {
    connectViewer, createRig, destroyRig, enterCall, leaveCall, logMark, repliesTo, screenOptions, seconds, type StreamingRig, streamsTo, turns, videoSenderOf, windowOptions
} from "@test/helpers/wpb-streaming";

import { captureBoostDiagnostics } from "./captureBoost";
import { getLocalCaps, setH265ProbeOk } from "./codec";
import { getPc, rt } from "./context";
import { isContained } from "./peerConnection";
import { resetProgramCaptureForTests } from "./programCapture";
import { resetProgramTrackForTests } from "./programTrack";
import { resetScreenAudioChromiumForTests } from "./screenAudioChromium";
import { H264_STALL_MS, MUTED_MS, QUALITY_LOCK_STARTING, startStreaming, stopStreaming } from "./streaming";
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

const NVENC_HEVC = "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)";
const H265: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" };

// primeiro no arquivo: os codificadores deste PC sao vistos uma vez por processo, e aqui tem de haver o H.265 da placa
describe("os codificadores da pagina morrem com a imagem do programa chegando", () => {
    let rig: StreamingRig;
    let since: () => string[];
    let seq = 0;
    const MUTED_S = MUTED_MS / 1000;
    const H265_OK = { at: new Date(2026, 10, 2).getTime(), env: {}, verdict: "ok", detail: "30 pacotes de 30 quadros", codec: "hvc1.1.6.L123.B0" };
    const userAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");

    before(async () => {
        Object.defineProperty(navigator, "userAgent", { configurable: true, value: WINDOWS });
        rig = createRig({
            beforeSession: rtc => {
                rtpCapabilities.sender = { ...rtpCapabilities.sender, video: [...DEFAULT_VIDEO_CODECS, H265] };
                rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: [...DEFAULT_VIDEO_CODECS, H265] };
                rtc.mediaCapabilities.hwEncode = rtc.mediaCapabilities.hwDecode = ["42001f", "h265"];
                pluginSettings.load({ hwH265Probe: H265_OK });
            }
        });
        for (let i = 0; i < 200 && !getLocalCaps().h265ProbeOk; i++) await turns(1);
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
        pluginSettings.set("programCapture", true);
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

    async function watcher(name: string, rates: Partial<EncoderSim["rates"]> = {}) {
        const peerId = `m${name}`;
        const pc = await connectViewer(rig, peerId, String(850_000_000_000_000_000n + BigInt(++seq)), name, { h264HwDecode: true, hwDecode: { v: 1, h265: true } });
        rig.room.receive("watch", { op: "start" }, peerId);
        await turns();
        const sender = videoSenderOf(pc)!;
        sender.params.codecs = negotiatedCodecs([H265]);
        const sim = new EncoderSim({ mimeType: "video/H265", implementation: NVENC_HEVC, powerEfficient: true, ...rates });
        sender.stats = () => sim.stats().map(s => (s.type === "candidate-pair" ? { ...s, responsesReceived: Math.floor(performance.now() / 2500) } : s));
        return { peerId, contained: () => isContained(pc as unknown as RTCPeerConnection), mute: () => sim.set({ fps: 0, kbps: 0 }) };
    }

    async function playing(n: number) {
        for (let i = 0; i < n; i++) {
            for (let f = 0; f < 10; f++) images.frame();
            await seconds(rig);
        }
    }

    const suspect = () => (pluginSettings.get("hwH265Probe") as { suspect?: unknown; }).suspect;
    const DEAD = "Captura pelo programa: não serve até o Discord reiniciar (os codificadores de vídeo do Discord pararam todos juntos)";

    test("todos param juntos: cada um com o aviso de reiniciar, a placa e o H.265 sem culpa, e a proxima live pelo Chromium", async () => {
        await startStreaming(screenOptions());
        const a = await watcher("ana");
        const b = await watcher("beto");
        await playing(3);
        a.mute();
        b.mute();
        await playing(MUTED_S + 1);
        assert.deepEqual([a.contained(), b.contained(), since().filter(l => l === DEAD).length], [true, true, 1]);
        assert.deepEqual([repliesTo(rig.room, a.peerId).at(-1), repliesTo(rig.room, b.peerId).at(-1)], [{ op: "stuck" }, { op: "stuck" }]);
        assert.match(getState().lastError ?? "", /ana.*beto.*reiniciar o Discord/);
        assert.ok(since().some(l => l.includes("pararam todos juntos, e a placa não leva a culpa)")), since().join("\n"));
        assert.ok(since().some(l => l.includes(" · imagem do programa (tela 1920x1080) · envios no ar: ")));

        // quem chega depois tambem nao comeca: a placa nao fica marcada por isso
        const c = await watcher("caio", { fps: 0, kbps: 0 });
        await playing(H264_STALL_MS / 1000 + 1);
        assert.deepEqual([c.contained(), repliesTo(rig.room, c.peerId).at(-1)], [true, { op: "stuck" }]);
        assert.deepEqual([suspect(), h265ProbeRecord()?.verdict, getLocalCaps().h265ProbeOk, getLocalCaps().h264HwStuck ?? false], [undefined, "ok", true, false]);

        stopStreaming();
        await startStreaming(screenOptions());
        assert.equal(order.at(-1), "Chromium");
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
        pluginSettings.set("programCapture", false);
        await startStreaming(screenOptions());
        const a = await watcher("ana");
        await playing(3);
        a.mute();
        await playing(MUTED_S + 1);
        assert.deepEqual([a.contained(), !!suspect(), since().some(l => l.includes("pararam todos juntos"))], [true, true, false]);
    });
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
        const pc = await connectViewer(rig, peerId, userId, name);
        rig.room.receive("watch", { op: "start" }, peerId);
        await turns();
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
        pluginSettings.load({ codec: "vp9", requireVerifiedIdentity: false, liveServer: true, liveServerAddress: `http://127.0.0.1:8787#${TOKEN}`, programCapture: true });
        rig = createRig();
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
        pluginSettings.set("programCapture", false);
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
        pluginSettings.set("programCapture", false);
        let go!: () => void;
        rig.native.telinha.prepareDisplayMedia = () => new Promise<void>(resolve => void (go = resolve));
        const starting = startStreaming(windowOptions());
        assert.equal(rig.native.calls.at(-1)?.name, "prepareDisplayMedia", "no proprio clique");
        go();
        await starting;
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
        ["tela 16:9 menor que a qualidade", screenOptions, [1280, 720], true],
        ["tela quase 16:9 (1366x768)", screenOptions, [1366, 768], true],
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

    test("o programa nao esta no PC e o conserto nao resolveu: a do Chromium, sem abrir nada", async () => {
        Object.assign(rig.native.addon!, {
            updateStatus: async () => ({ phase: "up-to-date", optionalMissing: [{ name: "telinha-live.exe", reason: "missing", gaveUp: false }] }),
            updateCheck: async () => { }
        });
        await startStreaming(screenOptions());
        assert.deepEqual([order, reserveReason()], [["Chromium"], "telinha-live.exe fora do lugar: missing"]);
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
        await watch("peerA", "Bia");
        await playing(3);
        await changeStreamQuality("720p30");
        await startStreaming({ source: GAME, quality: "1080p60", withAudio: true });
        await turns();
        assert.deepEqual(order, ["abre 5", "fecha 5", "abre 6", "fecha 6", "abre 7"]);
        assert.deepEqual(program.started.slice(1).map(o => [o.source, o.maxHeight, o.fps]), [["screen:0:0", 720, 30], [GAME.id, 1080, 60]]);
        assert.deepEqual([...local().viewers], ["peerA"]);
        assert.ok(sender("peerA").track === images.tracks[2]);
        assert.deepEqual([sounds, captures(), local().info.hasAudio, rt.lastError], [["screen:0:0", "screen:0:0", GAME.id], 0, true, null]);
    });

    test("a fonte nova nao serve para o programa: o Chromium entra com os dois programas fechados", async () => {
        await startStreaming(screenOptions());
        await watch("peerA", "Bia");
        await playing(3);
        program.opening = [ready({ ...RTX, srcW: 800, srcH: 600 })];
        await startStreaming({ source: GAME, quality: "1080p60", withAudio: false });
        assert.deepEqual(order, ["abre 5", "fecha 5", "abre 6", "fecha 6", "Chromium"]);
        assert.ok(sender("peerA").track === local().captureTrack && !local().program);
        // e de volta para o programa: a captura do Chromium para
        const { captureTrack } = local();
        program.opening = [ready(RTX)];
        await startStreaming({ source: GAME, quality: "1080p60", withAudio: false });
        assert.deepEqual([captureTrack!.readyState, order.at(-1), !!local().program], ["ended", "abre 7", true]);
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

    test("a opcao foi desligada com a live no ar: a troca fecha o programa antes do Chromium, e se ela falhar ele volta", async () => {
        await startStreaming(screenOptions());
        pluginSettings.set("programCapture", false);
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

    test("cheio e sem o programa servir: direto, com a captura do Chromium", async () => {
        page.TelinhaImages!.problem = "sem sharedTexture";
        server.refuse = { iniciar: "cheio" };
        assert.equal(await startStreaming(screenOptions({ via: "server" })), "direct");
        assert.equal(pathLines().at(-1), "Captura pelo programa: live direta, porque o servidor está cheio, com a captura do Chromium (sem sharedTexture)");
        assert.deepEqual([captures(), rt.lastError], [1, null]);
    });

    test("conta nao liberada, servidor fora do ar, ou a opcao desligada: o erro de hoje, e nada captura", async () => {
        for (const [reason, on] of [["naoLiberado", true], ["fora", true], ["ocupado", false], ["cheio", false]] as const) {
            pluginSettings.set("programCapture", on);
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
