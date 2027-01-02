/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O servidor da live lotou (core/server/live.ts → goDirect + core/streaming.ts → useProgramImages/sendDirectFromServer): com a
// "Captura pelo programa do Telinha", quem nao coube recebe direto deste PC, com a imagem do mesmo programa, sem erro nem aviso;
// desligada, tudo como na 0.4.20. E o servidor caiu com gente assim: um programa so com as imagens segura a imagem dela ate ele
// voltar. O nucleo de verdade, com o programa, o servidor, a ponte das imagens e o gerador de mentira.
// O que quem assiste faz quando o video passa a vir direto: viewing.server.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.serverFull.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";

import { getLocalPreviewStream } from "@plugins/telinha/actions";
import { setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { openTunnelLink } from "@plugins/telinha/core/server/link";
import { ACTION_SERVER, buildHello, PROTOCOL_VERSION } from "@plugins/telinha/protocol";
import { getState } from "@plugins/telinha/store";
import type { StreamOptions } from "@plugins/telinha/types";
import { installWebAudio } from "@test/fakes/audio";
import { pluginSettings } from "@test/fakes/vencord";
import type { FakeMediaStream, FakeRTCPeerConnection } from "@test/fakes/webrtc";
import { CLOSED, FakeImages, h265Pc, page, sendH265 } from "@test/helpers/program-images";
import { ended, FakeProgram, FakeServer, ready, routes, stats, TOKEN } from "@test/helpers/server-live";
import {
    canvas2d, createRig, destroyRig, enterCall, leaveCall, logMark, media, removalsFrom, repliesTo, screenOptions, seconds, setMembers, type StreamingRig, streamsTo, turns, videoSenderOf
} from "@test/helpers/wpb-streaming";

import { setH264HwProbing, setH264HwStuck } from "./codec";
import { getPc, rt } from "./context";
import { programCaptureProblem, resetProgramCaptureForTests } from "./programCapture";
import { resetProgramTrackForTests } from "./programTrack";
import { resetScreenAudioChromiumForTests } from "./screenAudioChromium";
import { H264_STALL_MS, kickViewer, startStreaming, stopStreaming } from "./streaming";

const FULL_TEXT = "ficou de fora: o servidor da live está cheio.";
const REOPENING = "Reconectando ao servidor da live…";
const OTHER_LIVE = "fedcba9876543210";
/** como o programa abre: com o servidor, e so com as imagens */
const WHOLE = { source: "screen:0:0", maxHeight: 1080, fps: 60, kbps: 12_000, images: true };
const SPARE = { source: "screen:0:0", maxHeight: 1080, fps: 60, server: false, images: true };

describe("o servidor da live lotou", () => {
    let rig: StreamingRig;
    let program: FakeProgram;
    let server: FakeServer;
    let images: FakeImages;
    let audio: ReturnType<typeof installWebAudio>;
    let since: () => string[];
    /** faixas que entrariam duas vezes na mesma conexao: a de verdade lanca InvalidAccessError */
    let doubled: string[];
    let lastN: number;

    const peers = ["peerA", "peerB", "peerC"];
    const idOf = (peerId: string) => String(810_000_000_000_000_000n + BigInt(peers.indexOf(peerId)));
    const local = () => rt.local!;
    const live = () => local().server!.live;
    const invites = (peerId: string) => repliesTo(rig.room, peerId).filter(m => m.op === "server").length;
    const serverReplies = (peerId: string) => rig.room.sentOn(ACTION_SERVER, peerId).map(m => m.data as { op: string; n: number; });
    const askedFor = (op: string, peerId: string) => server.asked.filter(r => r.op === op && r.amigo === peerId).length;
    const kinds = (peerId: string) => streamsTo(rig.room, peerId).map(c => [(c.metadata as { kind: string; }).kind.replace("telinha-", ""), c.stream.getTracks().map(t => t.kind).sort().join("+")].join(": "));
    const sentTracks = (peerId: string) => getPc(peerId)!.getSenders().flatMap(s => s.track ?? []);
    const callsOf = (name: string) => rig.native.calls.filter(c => c.name === name);

    /** Um segundo por vez, com uma imagem nova em cada um, como o programa manda. */
    async function playing(n = 1) {
        for (let i = 0; i < n; i++) {
            images.frame();
            await seconds(rig);
        }
    }

    function offer(peerId: string, n: number) {
        rig.room.receive(ACTION_SERVER, { op: "offer", live: live(), n, sdp: `oferta ${n}` }, peerId);
    }

    /** O amigo pede para assistir e manda a oferta, como a 0.4.20 (duas no mesmo segundo nao passam: wire.ts). */
    async function watch(peerId: string, n = ++lastN) {
        await playing();
        rig.room.receive("watch", { op: "start" }, peerId);
        offer(peerId, n);
        await turns();
    }

    /** Passa o tempo, com imagem, ate acontecer; devolve quantos segundos levou. */
    async function playingUntil(done: () => boolean, limit: number): Promise<number> {
        for (let s = 0; s <= limit; s++) {
            if (done()) return s;
            await playing();
        }
        return assert.fail(`nada em ${limit} s`);
    }

    const sender = (peerId: string) => videoSenderOf(getPc(peerId) as unknown as FakeRTCPeerConnection)!;

    /** O servidor sai do ar, e a live fica reconectando. */
    async function serverOut() {
        server.refuse = { todos: "fora" };
        await playingUntil(() => getState().local!.captureWarning === REOPENING, 20);
    }

    /** O servidor reiniciou: o que responde agora nao sabe de live nenhuma. */
    function restartServer(other = "") {
        server = new FakeServer();
        server.live = other;
    }

    /** No ar com peerA no servidor e peerB direto. */
    async function oneOfEach() {
        await onAir({ withAudio: true });
        server.refuse = {};
        await watch("peerA");
        server.refuse = { entrar: "cheio" };
        await watch("peerB");
    }

    /** No ar, com os amigos na sala e o servidor cheio. */
    async function onAir(opts: Partial<StreamOptions> = {}) {
        await startStreaming(screenOptions({ via: "server", ...opts }));
        for (const [i, peerId] of peers.entries()) {
            const username = ["Bia", "Caio", "Duda"][i];
            await rig.room.connectPeer(peerId, { hello: buildHello(idOf(peerId), username) });
            rig.room.receive("presence", { v: PROTOCOL_VERSION, discordUserId: idOf(peerId), username, streaming: false, caps: { h264HwDecode: true, hwDecode: { v: 1, h265: true }, server: 1 } }, peerId);
        }
        server.refuse = { entrar: "cheio" };
    }

    beforeEach(async t => {
        (t as TestContext).mock.getter(navigator, "userAgent", () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0");
        setServerLinkOpener(openTunnelLink);
        pluginSettings.load({ codec: "h265", requireVerifiedIdentity: false, liveServer: true, liveServerAddress: `http://127.0.0.1:8787#${TOKEN}`, captureByProgram: true });
        rig = createRig({ beforeSession: h265Pc });
        audio = installWebAudio();
        resetScreenAudioChromiumForTests();
        images = new FakeImages();
        images.install();
        program = new FakeProgram();
        program.opening = [ready({ gpu: "NVIDIA GeForce RTX 3070" }), routes];
        server = new FakeServer();
        Object.assign(rig.native.telinha, program.natives(), images.natives(), {
            liveServerCall: (port: number, token: string, body: string) => server.call(port, token, body),
            startScreenAudio: async () => ({ ok: true, id: 8, sampleRate: 48000, channels: 2 }),
            readScreenAudio: () => new Promise(() => { })
        });
        since = logMark();
        await enterCall(rig, peers.map(idOf));
        doubled = [];
        lastN = 0;
        const addStream = rig.room.addStream.bind(rig.room);
        rig.room.addStream = (stream, opts) => {
            const held = sentTracks(opts!.target as string);
            doubled.push(...stream.getTracks().filter(t => held.includes(t)).map(t => t.kind));
            return addStream(stream, opts);
        };
    });

    afterEach(async () => {
        setH264HwProbing(false);
        setH264HwStuck(false);
        await destroyRig(rig);
        resetProgramTrackForTests();
        resetProgramCaptureForTests();
        setServerLinkOpener(null);
        audio.restore();
        images.remove();
        pluginSettings.reset();
        assert.deepEqual(doubled, [], "a mesma faixa nunca entra duas vezes na conexao");
    });

    // #region a opcao

    test("desligada: cheio e o erro de sempre, e o programa abre com os argumentos de sempre", async () => {
        pluginSettings.set("captureByProgram", false);
        await onAir({ withAudio: true });
        await watch("peerA");
        assert.deepEqual(program.started, [{ source: "screen:0:0", maxHeight: 1080, fps: 60, kbps: 12_000 }]);
        assert.deepEqual(repliesTo(rig.room, "peerA"), [{ op: "server", live: live(), audio: true }]);
        assert.deepEqual(serverReplies("peerA"), [{ op: "error", live: live(), n: 1, reason: "full" }]);
        assert.equal(rt.lastError, `Bia ${FULL_TEXT}`);
        assert.deepEqual([kinds("peerA"), removalsFrom(rig.room, "peerA").length], [["audio: audio"], 1]);
        assert.deepEqual([...local().viewers], []);
        assert.deepEqual([images.starts, images.stops, callsOf("imagesReport").length], [[], 0, 0]);
        assert.ok(!since().some(l => l.startsWith("Captura pelo programa")), "nem linha nova no log");
    });

    test("ligada mas sem servir neste PC: igual, com o motivo no log", async () => {
        page.TelinhaImages!.problem = "sem sharedTexture";
        await onAir();
        await watch("peerA");
        assert.ok(!("images" in program.started[0]));
        assert.equal(serverReplies("peerA")[0].op, "error");
        assert.ok(since().includes("Captura pelo programa: não serve (sem sharedTexture)"), since().join("\n"));
    });

    test("o programa abriu na placa AMD: as imagens nunca ligam, e a proxima live nem pede", async () => {
        program.opening = [ready({ gpu: "AMD Radeon RX 9070 XT" }), routes];
        await onAir();
        await watch("peerA");
        assert.deepEqual([program.started[0].images, serverReplies("peerA")[0].op, images.starts.length], [true, "error", 0]);
        stopStreaming();
        await startStreaming(screenOptions({ via: "server" }));
        assert.ok(!("images" in program.started[1]));
    });

    // #endregion
    // #region entrar

    for (const motivo of ["cheio", "semBanda"]) {
        test(`${motivo}: o som avulso sai, e video e som vao juntos direto daqui, sem erro nem aviso`, async () => {
            await onAir({ withAudio: true });
            server.refuse = { entrar: motivo };
            await watch("peerA");

            assert.deepEqual(program.started, [WHOLE]);
            assert.deepEqual(images.starts, [5]);
            assert.deepEqual(kinds("peerA"), ["audio: audio", "screen: audio+video"]);
            assert.deepEqual(removalsFrom(rig.room, "peerA").map(r => r.stream.getTracks().map(t => t.kind)), [["audio"]]);
            assert.ok(sentTracks("peerA").includes(images.tracks[0]), "a imagem e a do programa");
            assert.deepEqual([serverReplies("peerA"), rt.lastError], [[], null]);
            assert.deepEqual([...local().viewers], ["peerA"]);
            assert.ok(since().includes("O servidor da live está cheio: Bia (peerA) vai receber direto deste PC"), since().join("\n"));
            // a unica captura e a do programa, e ele so recebeu o "connect": nenhum pedido que mexa na taxa do servidor
            assert.equal(rig.rtc.mediaDevices.displayMediaCalls.length, 0);
            assert.deepEqual(program.sent.map(c => c.cmd), ["connect"]);
        });
    }

    test("quem coube continua no servidor", async () => {
        await onAir();
        server.refuse = {};
        await watch("peerA");
        server.refuse = { entrar: "cheio" };
        await watch("peerB");
        assert.deepEqual([kinds("peerA"), kinds("peerB")], [[], ["screen: video"]]);
        assert.equal(serverReplies("peerA")[0].op, "answer");
        assert.equal(askedFor("tirar", "peerA"), 0);
    });

    test("o som avulso ainda estava entrando: espera ele entrar para tirar", async () => {
        await onAir({ withAudio: true });
        rig.room.addStreamMode = "manual";
        await watch("peerA");
        assert.deepEqual([kinds("peerA"), removalsFrom(rig.room, "peerA").length], [["audio: audio"], 0]);
        rig.room.settleStreams();
        await turns();
        assert.deepEqual([kinds("peerA").length, removalsFrom(rig.room, "peerA").length], [2, 1]);
        assert.equal((local().server as unknown as { sending: Map<string, unknown>; }).sending.size, 0, "e nao guarda o que ja entrou");
        rig.room.settleStreams();
    });

    test("saiu e voltou com o som avulso de antes ainda entrando: espera o de agora", async () => {
        await onAir({ withAudio: true });
        rig.room.addStreamMode = "manual";
        await watch("peerA");
        rig.room.receive("watch", { op: "stop" }, "peerA");
        await playing();
        rig.room.receive("watch", { op: "start" }, "peerA");
        rig.room.settleStreams(true, 1);
        await turns();
        offer("peerA", ++lastN);
        await turns();
        assert.deepEqual(kinds("peerA"), ["audio: audio", "audio: audio"]);
        rig.room.settleStreams();
        await turns();
        assert.equal(kinds("peerA").at(-1), "screen: audio+video");
        rig.room.settleStreams();
    });

    test("quem chega enquanto as imagens ligam espera a mesma ligacao, chamado de novo para nao desistir; depois, entra na hora", async () => {
        await onAir();
        const release = images.hold();
        await watch("peerA");
        await watch("peerB");
        // "a live vai pelo servidor" de novo: a 0.4.20 recomeca os 20 s de espera, com outra oferta
        assert.deepEqual([invites("peerA"), invites("peerB")], [2, 2]);
        offer("peerA", 2);
        await seconds(rig, 7);
        assert.deepEqual([streamsTo(rig.room, "peerA").length, serverReplies("peerA").length, askedFor("entrar", "peerA")], [0, 0, 1]);
        release();
        await turns();
        await watch("peerC");
        assert.deepEqual(peers.map(p => kinds(p)), [["screen: video"], ["screen: video"], ["screen: video"]]);
        assert.deepEqual([images.starts.length, invites("peerC")], [1, 1]);
    });

    test("saiu enquanto elas ligavam, com outro esperando: nada vai para ele", async () => {
        await onAir();
        const release = images.hold();
        await watch("peerA");
        await watch("peerB");
        rig.room.receive("watch", { op: "stop" }, "peerA");
        release();
        await turns();
        assert.deepEqual([kinds("peerA"), kinds("peerB"), [...local().viewers]], [[], ["screen: video"], ["peerB"]]);
    });

    test("oferta e pedido repetidos de quem ja e direto: ignorados, sem recusa", async () => {
        await onAir();
        await watch("peerA");
        const before = repliesTo(rig.room, "peerA").length;
        await watch("peerA", 2);
        offer("peerA", 3);
        await turns();
        assert.deepEqual([askedFor("entrar", "peerA"), serverReplies("peerA").length, repliesTo(rig.room, "peerA").length, streamsTo(rig.room, "peerA").length], [1, 0, before, 1]);
    });

    test("o servidor responde tarde a uma oferta de antes: a recusa e calada, e a vaga que ela pegou la fica livre", async () => {
        await onAir();
        const call = server.call.bind(server);
        const late: (() => void)[] = [];
        server.call = async (port, token, body) => {
            const op = JSON.parse(body);
            if (op.op === "entrar" && op.oferta !== "oferta 3") await new Promise<void>(resolve => void late.push(resolve));
            return call(port, token, body);
        };
        for (const n of [1, 2, 3]) await watch("peerA", n);
        assert.deepEqual(kinds("peerA"), ["screen: video"]);

        late[0]();
        await turns();
        assert.deepEqual([askedFor("entrar", "peerA"), askedFor("tirar", "peerA")], [2, 0]);
        server.refuse = {};
        late[1]();
        await turns();
        assert.deepEqual([askedFor("entrar", "peerA"), askedFor("tirar", "peerA")], [3, 1]);
        assert.deepEqual(serverReplies("peerA"), []);
        assert.ok(local().viewers.has("peerA"));
    });

    test("sem formato para mandar direto a ele: a recusa de uma live direta", async () => {
        await onAir({ withAudio: true });
        setH264HwStuck(true);
        await watch("peerA");
        assert.deepEqual(repliesTo(rig.room, "peerA").at(-1), { op: "denied", reason: "nogpu" });
        assert.match(rt.lastError!, /^Bia ficou de fora da live: /);
        assert.deepEqual([kinds("peerA"), local().viewers.size, sentTracks("peerA").length], [["audio: audio"], 0, 0]);
        assert.equal(images.stops, 1);
    });

    test("com a placa sendo testada, o pedido volta do comeco quando a sonda acaba: o servidor primeiro", async () => {
        await onAir();
        pluginSettings.set("codec", "auto");
        setH264HwProbing(true);
        await watch("peerA");
        assert.deepEqual([kinds("peerA"), repliesTo(rig.room, "peerA").filter(m => m.op === "denied")], [[], []]);
        server.refuse = {};
        setH264HwProbing(false);
        await seconds(rig, 2);
        offer("peerA", 2);
        await turns();
        assert.equal(serverReplies("peerA").at(-1)?.op, "answer");
    });

    test("a midia nao entra na conexao dele: sai da live, e as imagens desligam", async () => {
        await onAir();
        rig.room.addStreamMode = "reject";
        await watch("peerA");
        assert.deepEqual([local().viewers.size, images.stops, askedFor("tirar", "peerA")], [0, 1, 1]);
    });

    // #endregion
    // #region no ar

    test("a qualidade automatica e os vigias valem enquanto alguem recebe direto; a barra e a previa nao mudam", async () => {
        await onAir();
        program.say(...Array.from({ length: 10 }, () => stats({ encoded: 30 })));
        await turns();
        const warning = getState().local!.captureWarning;
        assert.match(warning!, /^A live está saindo a 30 de 60 quadros por segundo/);
        const written: unknown[] = [];
        Object.defineProperty(local(), "captureWarning", { get: () => warning, set: v => void written.push(v) });
        const preview = getLocalPreviewStream();
        assert.equal(getState().local!.autoQuality, null);

        await watch("peerA");
        // internet estreita so para ele: a qualidade dele baixa, e a barra, que fala da live inteira, nao diz nada
        sendH265(getPc("peerA") as unknown as FakeRTCPeerConnection, { availableKbps: 500 });
        await playing(40);
        assert.equal(sender("peerA").encoding.scaleResolutionDownBy, 1.5);
        assert.equal(getState().local!.autoQuality, null);
        assert.ok(getLocalPreviewStream() === preview);
        // imagem preta: numa live direta, o monitor escreveria o aviso dele por cima
        const monitored = media.played.at(-1)!;
        assert.ok((monitored.srcObject as MediaStream).getTracks().includes(images.tracks[0] as unknown as MediaStreamTrack));
        media.setFrame(monitored, { width: 64, height: 36 });
        canvas2d.pixels = (w, h) => new Uint8ClampedArray(w * h * 4);
        await playing(5);
        canvas2d.pixels = null;
        assert.deepEqual(written, [], "o aviso da barra continua o do programa");
        assert.equal(getState().local!.qualityLock, "Para mudar, pare e transmita de novo.");

        kickViewer("peerA");
        await turns();
        assert.ok(monitored.srcObject === null, "o vigia parou");
        assert.ok(getLocalPreviewStream() === preview);
    });

    test("expulsar, sair, sair da sala e sair da call: o stream certo sai dele, e so o ultimo desliga as imagens", async () => {
        await onAir({ withAudio: true });
        server.refuse = {};
        await watch("peerC");
        server.refuse = { entrar: "cheio" };
        await watch("peerB");
        const ways: [string, () => void][] = [
            ["expulso", () => kickViewer("peerA")],
            ["parou", () => rig.room.receive("watch", { op: "stop" }, "peerA")],
            ["saiu da call", () => setMembers(rig, peers.slice(1).map(idOf))]
        ];
        for (const [name, leave] of ways) {
            await watch("peerA");
            assert.equal(kinds("peerA").at(-1), "screen: audio+video", name);
            leave();
            await turns();
            assert.deepEqual(sentTracks("peerA").length, 0, name);
            assert.deepEqual([local().viewers.has("peerA"), images.stops], [false, 0], name);
            rt.blocked.clear();
            setMembers(rig, peers.map(idOf));
        }
        assert.equal(askedFor("tirar", "peerA"), 3);

        // quem esta no servidor so tem o som daqui: sai ele, e volta com ele
        rig.room.receive("watch", { op: "stop" }, "peerC");
        assert.equal(sentTracks("peerC").length, 0);
        server.refuse = {};
        await watch("peerC");

        rig.room.disconnectPeer("peerB");
        await turns();
        assert.equal(images.stops, 1);
        assert.ok(images.tracks[0].readyState === "ended");
        assert.deepEqual(sentTracks("peerC").map(t => t.kind), ["audio"], "o som dele nao para com as imagens");
        await playing(5);
        assert.deepEqual([images.starts.length, program.stops.length], [1, 0], "desligar nao e cair, e o programa segue");
    });

    test("quem sai e volta tenta o servidor primeiro; sem ninguem direto, as imagens ligam de novo no proximo", async () => {
        await onAir({ withAudio: true });
        await watch("peerA");
        rig.room.receive("watch", { op: "stop" }, "peerA");
        await turns();
        server.refuse = {};
        await watch("peerA");
        assert.deepEqual([askedFor("entrar", "peerA"), serverReplies("peerA").at(-1)?.op, kinds("peerA").at(-1)], [2, "answer", "audio: audio"]);
        server.refuse = { entrar: "cheio" };
        await watch("peerB");
        assert.deepEqual([images.starts, images.stops], [[5, 5], 1]);
        assert.ok(sentTracks("peerB").includes(images.tracks[1]));
    });

    // so sem som: o Trystero de verdade poe as faixas depois de uma espera, e a do som ja estaria la pelo som avulso. Ela sairia junto,
    // e a pessoa ficaria sem som ate sair. Sao milissegundos, e a sala de mentira poe as faixas na hora: nao da para ver aqui
    test("saiu e voltou, e coube no servidor, com o envio direto ainda entrando: o que chega tarde e tirado", async () => {
        await onAir();
        await watch("peerB");
        rig.room.addStreamMode = "manual";
        await watch("peerA");
        const sent = streamsTo(rig.room, "peerA")[0].stream;
        rig.room.receive("watch", { op: "stop" }, "peerA");
        server.refuse = {};
        await watch("peerA");
        const before = removalsFrom(rig.room, "peerA").length;
        rig.room.settleStreams();
        await turns();
        const late = removalsFrom(rig.room, "peerA").slice(before);
        assert.ok(late.length === 1 && late[0].stream === sent);
        assert.ok(local().viewers.has("peerA"));
    });

    test("parar a live: cada um perde o que recebia, e tudo desliga", async () => {
        await onAir({ withAudio: true });
        server.refuse = {};
        await watch("peerA");
        server.refuse = { entrar: "cheio" };
        await watch("peerB");
        stopStreaming();
        await turns();
        assert.deepEqual([sentTracks("peerA").length, sentTracks("peerB").length], [0, 0]);
        assert.deepEqual([images.stops, program.stops], [1, [5]]);
        await seconds(rig, 5);
        assert.equal(images.starts.length, 1);
    });

    // #endregion
    // #region as imagens nao ligam, ou param

    test("nao ligam: todos os que esperavam recebem o \"cheio\" de hoje, com o n da ultima oferta, e isso vale ate o Discord reiniciar", async () => {
        await onAir();
        const release = images.hold();
        await watch("peerA");
        await watch("peerB");
        offer("peerA", 3);
        release({ ok: false, reason: "sem certeza da placa" });
        await turns();
        const full = (n: number) => [{ op: "error", live: live(), n, reason: "full" }];
        assert.deepEqual([serverReplies("peerA"), serverReplies("peerB")], [full(3), full(2)]);
        assert.deepEqual([rt.lastError, local().viewers.size], [`Caio ${FULL_TEXT}`, 0]);

        await watch("peerC");
        assert.deepEqual([serverReplies("peerC"), images.starts.length], [full(3), 1]);
        stopStreaming();
        await startStreaming(screenOptions({ via: "server" }));
        assert.ok(!("images" in program.started[1]));
        assert.equal(await programCaptureProblem(), "as imagens do programa não ligaram");
    });

    test("param no meio: ligam de novo uma vez, na mesma conexao; param outra vez logo depois: \"cheio\"", async () => {
        await onAir({ withAudio: true });
        await watch("peerA");
        await playing(2);
        const sender = videoSenderOf(getPc("peerA") as unknown as FakeRTCPeerConnection)!;
        images.fall();
        const release = images.hold();
        await playing();
        assert.equal(images.starts.length, 2);
        // quem chega nesse meio espera junto
        await watch("peerB");
        images.report = { ...images.report, on: true };
        release();
        await turns();
        assert.ok(sender.track === images.tracks[1], "a faixa nova entrou no mesmo envio");
        assert.ok((media.played.at(-1)!.srcObject as MediaStream).getTracks().includes(images.tracks[1] as unknown as MediaStreamTrack), "e o vigia olha para ela");
        assert.deepEqual([kinds("peerA").length, kinds("peerB"), serverReplies("peerA").length], [2, ["audio: audio", "screen: audio+video"], 0]);
        assert.ok(images.tracks[1].readyState === "live" && !(local().stream as unknown as FakeMediaStream).getTracks().includes(images.tracks[0]));

        await playing(5);
        images.fall();
        await playing();
        assert.equal(images.starts.length, 2, "nao insiste");
        assert.deepEqual([serverReplies("peerA").at(-1)?.op, serverReplies("peerB").at(-1)?.op, local().viewers.size], ["error", "error", 0]);
        assert.equal(sentTracks("peerA").length, 0);
    });

    test("param de novo mais de 1 minuto depois: outra queda, outra vez", async () => {
        await onAir();
        await watch("peerA");
        for (let falls = 1; falls <= 3; falls++) {
            images.fall();
            await playing();
            images.report = { ...images.report, on: true };
            assert.equal(images.starts.length, falls + 1);
            await playing(61);
        }
        assert.ok(local().viewers.has("peerA"));
    });

    test("todos saem, ou a live para, enquanto ligam: desligam ao chegar, e isso nao conta contra o PC", async () => {
        await onAir();
        for (const leave of [() => rig.room.receive("watch", { op: "stop" }, "peerA"), () => stopStreaming()]) {
            const release = images.hold();
            await watch("peerA");
            leave();
            release();
            await turns();
            assert.ok(images.tracks.at(-1)!.readyState === "ended");
            assert.deepEqual([streamsTo(rig.room, "peerA").length, serverReplies("peerA").length], [0, 0]);
        }
        assert.equal(await programCaptureProblem(), null);
    });

    // #endregion
    // #region o programa reabre

    test("o programa cai enquanto as imagens ligam: quem esperava recebe do programa seguinte, e nada conta contra o PC", async () => {
        await onAir();
        const release = images.hold();
        await watch("peerA");
        server.refuse = { todos: "fora" };
        images.answer = async () => ({ ok: true, w: 1920, h: 1080 });
        release(CLOSED);
        await turns();
        assert.deepEqual([images.starts, serverReplies("peerA").length, [...local().viewers]], [[5], 0, ["peerA"]], "so espera o proximo");
        program.die();
        await turns();
        assert.deepEqual([program.started, images.starts, kinds("peerA")], [[WHOLE, SPARE], [5, 6], ["screen: video"]]);
        const before = invites("peerA");
        restartServer();
        await playing(5);
        assert.deepEqual([program.started.length, invites("peerA"), serverReplies("peerA").length], [3, before, 0]);
        assert.equal(await programCaptureProblem(), null);
    });

    test("o programa cai com gente direto: a imagem volta com o programa novo, sem chamar ninguem para o servidor", async () => {
        await onAir();
        await watch("peerA");
        const before = invites("peerA");
        program.die();
        await playing(5);
        // com o servidor respondendo, um so com as imagens no meio so atrasaria
        assert.deepEqual([program.started, images.starts], [[WHOLE, WHOLE], [5, 6]]);
        assert.ok(sentTracks("peerA").includes(images.tracks[1]));
        assert.deepEqual([invites("peerA"), serverReplies("peerA").length, streamsTo(rig.room, "peerA").length], [before, 0, 1]);
    });

    for (const opening of [true, false]) {
        test(`o pedido ao programa que caiu so responde ${opening ? "com o novo ainda abrindo" : "depois de o novo abrir"}: liga no novo, uma vez`, async () => {
            await onAir();
            await watch("peerA");
            images.fall();
            const release = images.hold();
            await playing();
            const { opening: lines } = program;
            if (opening) program.opening = [];
            program.die();
            await seconds(rig, 5);
            assert.deepEqual([program.started.length, images.starts], [2, [5, 5]]);
            images.answer = async () => ({ ok: true, w: 1920, h: 1080 });
            images.report = { ...images.report, on: true };
            release(CLOSED);
            await turns();
            if (opening) {
                assert.equal(images.starts.length, 2, "o que ainda abre nao recebe o pedido");
                program.say(...lines!);
                await turns();
            }
            assert.deepEqual(images.starts, [5, 5, 6]);
            assert.ok(local().viewers.has("peerA") && sentTracks("peerA").includes(images.tracks.at(-1)!));
            assert.equal(await programCaptureProblem(), null);
        });
    }

    // #endregion
    // #region o servidor cai

    test("com gente direto: o programa fica so com as imagens, e volta inteiro com o servidor; cada troca uma vez, no mesmo envio", async () => {
        await oneOfEach();
        const sent = sender("peerB");
        const before = [invites("peerB"), streamsTo(rig.room, "peerB").length, removalsFrom(rig.room, "peerB").length];
        await serverOut();
        assert.deepEqual([program.started, program.stops, images.starts], [[WHOLE, SPARE], [5], [5, 6]]);
        assert.ok(sent.track === images.tracks[1], "a faixa nova entrou no mesmo envio");
        assert.ok(images.tracks[0].readyState === "ended");

        // quem esta no servidor continua chamado para la enquanto espera; quem recebe direto, nunca
        const waiting = invites("peerA");
        offer("peerA", ++lastN);
        offer("peerB", ++lastN);
        await playing(20);
        assert.equal(invites("peerA"), waiting + 1);
        assert.deepEqual([program.started.length, images.starts.length, getState().local!.captureWarning], [2, 2, REOPENING]);
        assert.deepEqual(program.sent.map(c => c.cmd), ["connect"], "o programa so com as imagens nao fala com o servidor");

        restartServer();
        await playingUntil(() => getState().local!.captureWarning === null, 6);
        assert.deepEqual([program.started, program.stops, images.starts], [[WHOLE, SPARE, WHOLE], [5, 6], [5, 6, 7]]);
        assert.ok(sent.track === images.tracks[2]);
        assert.deepEqual([invites("peerB"), streamsTo(rig.room, "peerB").length, removalsFrom(rig.room, "peerB").length], before);
        assert.deepEqual([invites("peerA"), serverReplies("peerB"), [...local().viewers]], [waiting + 2, [], ["peerA", "peerB"]]);
        offer("peerA", ++lastN);
        await playing(20);
        assert.deepEqual([serverReplies("peerA").at(-1)?.op, server.ops(), program.started.length], ["answer", ["iniciar", "entrar"], 3]);
    });

    for (const on of [true, false]) {
        test(`sem ninguem direto: os mesmos passos com a opcao ${on ? "ligada" : "desligada"}`, async () => {
            pluginSettings.set("captureByProgram", on);
            await onAir();
            server.refuse = {};
            await watch("peerA");
            await serverOut();
            await playing(10);
            assert.deepEqual([program.started.length, program.stops, program.waits.slice(0, 4)], [1, [5], [1000, 2000, 5000, 5000]]);
            restartServer();
            await playingUntil(() => getState().local!.captureWarning === null, 6);
            assert.deepEqual([program.started.length, program.started[1], program.stops, images.starts], [2, program.started[0], [5], []]);
            assert.deepEqual(server.asked.slice(0, 3).map(r => r.op), ["estado", "estado", "iniciar"]);
        });
    }

    test("o servidor demora a responder: as imagens nao esperam por ele", async () => {
        await onAir();
        await watch("peerA");
        server.refuse = { todos: "mudo" };
        program.die();
        await turns();
        assert.equal(program.started.length, 1);
        await playing();
        assert.deepEqual([program.started, program.waits], [[WHOLE, SPARE], [500]]);
        assert.ok(sender("peerA").track === images.tracks[1]);
    });

    test("o programa so com as imagens ainda abria quando o servidor voltou: a resposta atrasada dele nao atrapalha o outro", async () => {
        await onAir();
        await watch("peerA");
        const { startImpl } = program;
        let release!: (result: unknown) => void;
        program.startImpl = () => new Promise(resolve => void (release = resolve));
        server.refuse = { todos: "fora" };
        program.die();
        await turns();
        program.startImpl = startImpl;
        restartServer();
        await playing(2);
        release({ ok: true, id: 6, pid: 1 });
        await playing(5);
        assert.deepEqual([program.started, program.stops, images.starts], [[WHOLE, SPARE, WHOLE], [5, undefined], [5, 7]]);
        assert.deepEqual([getState().local!.captureWarning, server.ops()], [null, ["iniciar"]]);
    });

    test("o servidor cai antes de responder \"cheio\": quem ja esperava a volta vai direto, e nao e mais chamado", async () => {
        await onAir();
        const call = server.call.bind(server);
        let late!: () => void;
        server.call = async (port, token, body) => {
            if (JSON.parse(body).op === "entrar") await new Promise<void>(resolve => void (late = resolve));
            return call(port, token, body);
        };
        await watch("peerA");
        server.refuse = { estado: "fora", entrar: "cheio" };
        program.die();
        await playing();
        offer("peerA", ++lastN);
        late();
        await turns();
        const before = invites("peerA");
        await playing(5);
        assert.deepEqual([invites("peerA"), kinds("peerA"), program.started], [before, ["screen: video"], [WHOLE, SPARE]]);
    });

    test("o ultimo direto sai com o servidor fora: o programa fecha, e nenhum abre ate ele voltar", async () => {
        await oneOfEach();
        await serverOut();
        rig.room.receive("watch", { op: "stop" }, "peerB");
        await playing(15);
        assert.deepEqual([program.started.length, program.stops, images.stops], [2, [5, 6], 2]);
        restartServer();
        await playingUntil(() => getState().local!.captureWarning === null, 6);
        assert.deepEqual([program.started.length, program.stops, images.starts.length], [3, [5, 6], 2]);
    });

    test("o servidor volta e a tentativa falha no meio: a imagem volta na hora, e so depois vem a espera", async () => {
        await onAir();
        await watch("peerA");
        restartServer();
        server.refuse = { iniciar: "fora" };
        program.die();
        await turns();
        assert.deepEqual([program.started, program.stops, program.waits], [[WHOLE, WHOLE, SPARE], [5, 6], [500, 1000]]);
        assert.ok(sender("peerA").track === images.tracks.at(-1) && images.starts.at(-1) === 7);
        server.refuse = {};
        await playingUntil(() => getState().local!.captureWarning === null, 3);
        assert.deepEqual([program.started.at(-1), program.stops], [WHOLE, [5, 6, 7]]);
        assert.ok(sender("peerA").track === images.tracks.at(-1) && images.starts.at(-1) === 8);
    });

    test("o programa so com as imagens recusa uma linha, e segue; morre, e outro abre; na terceira queda em 1 minuto a live acaba", async () => {
        await onAir();
        await watch("peerA");
        await serverOut();
        program.say({ ev: "error", stage: "command", hr: "0x0", text: "images: linha invalida" });
        await playing();
        assert.deepEqual([program.started.length, program.stops], [2, [5]]);
        for (const opened of [3, 4]) {
            program.die();
            await playing(5);
            assert.deepEqual([program.started.length, program.started.at(-1)], [opened, SPARE]);
            assert.ok(sender("peerA").track === images.tracks.at(-1) && images.starts.at(-1) === opened + 4);
        }
        program.die();
        await turns();
        assert.equal(rt.local, null);
        assert.match(rt.lastError!, /^O programa da live parou/);
        assert.equal(program.started.length, 4);
    });

    test("a janela fecha com o programa so com as imagens: acaba com o texto de sempre", async () => {
        await onAir();
        await watch("peerA");
        await serverOut();
        program.say(ended("source-closed"));
        await turns();
        assert.equal(rt.local, null);
        assert.match(rt.lastError!, /a janela foi fechada/);
        assert.equal(program.started.length, 2);
    });

    test("as imagens param de vez com o servidor fora: \"cheio\" na hora, e quem espera o servidor continua esperando", async () => {
        await oneOfEach();
        await serverOut();
        for (let i = 0; i < 2; i++) {
            images.fall();
            await playing();
            images.report = { ...images.report, on: true };
        }
        assert.deepEqual([serverReplies("peerB").at(-1)?.op, [...local().viewers]], ["error", ["peerA"]]);
        await playing(6);
        assert.deepEqual([program.started.length, program.stops], [2, [5, 6]]);
    });

    // #endregion
    // #region o servidor se foi

    const gone: [string, () => Promise<unknown>][] = [
        ["outra live toma o servidor", async () => void (server.live = OTHER_LIVE)],
        ["ele volta com outra live", async () => {
            await serverOut();
            restartServer(OTHER_LIVE);
        }],
        ["ele nao volta em 2 minutos", async () => {
            await serverOut();
            await playing(118);
        }]
    ];
    for (const [name, lose] of gone) {
        test(`${name}: quem recebia direto continua, e quem estava no servidor passa para o direto`, async () => {
            await oneOfEach();
            const mine = local();
            const sent = sender("peerB");
            const before = [invites("peerB"), streamsTo(rig.room, "peerB").length];
            await lose();
            await playingUntil(() => kinds("peerA").length === 2, 8);

            assert.ok(rt.local === mine);
            assert.deepEqual([getState().local!.captureWarning, rt.lastError, [...mine.viewers]], [null, null, ["peerA", "peerB"]]);
            assert.deepEqual([kinds("peerA"), removalsFrom(rig.room, "peerA").length], [["audio: audio", "screen: audio+video"], 1], "o som avulso sai antes");
            assert.deepEqual([invites("peerB"), streamsTo(rig.room, "peerB").length, serverReplies("peerB")], [...before, []]);
            assert.deepEqual([program.started, program.stops], [[WHOLE, SPARE], [5]]);
            for (const s of [sender("peerA"), sent]) assert.ok(s.track === images.tracks[1]);
            assert.ok(!server.ops().includes("encerrar"), "a live do outro fica como esta");

            // daqui em diante o servidor nao existe para esta live, nem para quem chega sem saber receber dele
            const asked = server.asked.length;
            rig.room.receive("presence", { v: PROTOCOL_VERSION, discordUserId: idOf("peerC"), username: "Duda", streaming: false, caps: { h264HwDecode: true } }, "peerC");
            await watch("peerC");
            offer("peerA", ++lastN);
            await playing(30);
            assert.deepEqual([kinds("peerC"), server.asked.length, program.started.length], [["screen: audio+video"], asked, 2]);
            assert.ok(since().includes("Sem o servidor da live: Duda (peerC) vai receber direto deste PC"), since().join("\n"));

            stopStreaming();
            await playing(5);
            assert.deepEqual([program.stops, images.stops, server.asked.length], [[5, 6], 2, asked]);
            assert.ok(images.tracks.every(t => t.readyState === "ended"));
        });
    }

    test("sem ninguem direto, a live tambem segue; se as imagens nao ligam, ai ela acaba", async () => {
        await onAir();
        server.refuse = {};
        await watch("peerA");
        server.live = OTHER_LIVE;
        await playingUntil(() => kinds("peerA").length === 1, 4);
        assert.deepEqual(program.started, [WHOLE, SPARE]);
        rig.room.receive("watch", { op: "stop" }, "peerA");
        await playing(2);
        const release = images.hold();
        await watch("peerB");
        assert.deepEqual([kinds("peerB"), getState().local!.viewers], [[], ["peerB"]], "a barra ja conta com ele");
        release();
        await turns();
        assert.deepEqual([kinds("peerB"), program.started.length, images.starts], [["screen: video"], 2, [6, 6]]);

        images.fall();
        images.answer = async () => ({ ok: false, reason: "a placa de vídeo reiniciou" });
        await playing();
        assert.equal(rt.local, null);
        assert.match(rt.lastError!, /^O programa da live parou/);
    });

    test("o programa cai enquanto as imagens ligam, ja sem o servidor: a live espera o proximo, em vez de acabar", async () => {
        await onAir();
        server.refuse = {};
        await watch("peerA");
        const release = images.hold();
        server.live = OTHER_LIVE;
        await playingUntil(() => images.starts.length === 1, 4);
        images.answer = async () => ({ ok: true, w: 1920, h: 1080 });
        release(CLOSED);
        await turns();
        program.die();
        await turns();
        assert.deepEqual([program.started, images.starts, kinds("peerA")], [[WHOLE, SPARE, SPARE], [6, 7], ["screen: video"]]);
    });

    test("ela acabou com o som de alguem ainda entrando: quando ele entra, nao acaba tambem com a live seguinte", async () => {
        await onAir({ withAudio: true });
        server.refuse = {};
        rig.room.addStreamMode = "manual";
        await watch("peerA");
        images.answer = async () => ({ ok: false, reason: "sem certeza da placa" });
        server.live = OTHER_LIVE;
        await playingUntil(() => !rt.local, 4);
        restartServer();
        await startStreaming(screenOptions({ via: "server" }));
        rig.room.settleStreams();
        await turns();
        assert.ok(rt.local);
    });

    // #endregion
    // #region os codificadores fecham (streaming.ts → closeEncoders)

    const ENCODERS_TEXT = "ficou de fora da live: o vídeo desta live parou na placa de vídeo, e ela não começa outro (transmita de novo).";
    const NO_IMAGES = { source: "screen:0:0", maxHeight: 1080, fps: 60, kbps: 12_000 };

    /** O video direto deste amigo nao comeca, e com o nome do codificador escondido ninguem mais abre outro nesta live. */
    async function encodersClose(peerId: string) {
        sendH265(getPc(peerId) as unknown as FakeRTCPeerConnection, { fps: 0, kbps: 0 });
        for (let s = 0; s <= H264_STALL_MS / 1000 + 1; s++) {
            for (let f = 0; f < 10; f++) images.frame();
            await playing();
        }
        assert.deepEqual([!!local().encodersClosed, repliesTo(rig.room, peerId).at(-1)], [true, { op: "stuck" }]);
    }

    test("os codificadores fecham: quem recebe do servidor continua, quem cabe nele entra, e quem nao cabe ouve o \"cheio\" de sempre, sem ligar nada", async () => {
        await oneOfEach();
        await encodersClose("peerB");
        assert.deepEqual([[...local().viewers], serverReplies("peerA").at(-1)?.op, askedFor("tirar", "peerA")], [["peerA", "peerB"], "answer", 0]);
        assert.deepEqual([program.started.length, program.stops, images.stops], [1, [], 0], "quem ja esta no direto fica como esta");

        for (const left of [false, true]) {
            if (left) rig.room.receive("watch", { op: "stop" }, "peerB");
            await watch("peerC");
            assert.deepEqual([serverReplies("peerC").at(-1), rt.lastError], [{ op: "error", live: live(), n: lastN, reason: "full" }, `Duda ${FULL_TEXT}`]);
            assert.deepEqual([repliesTo(rig.room, "peerC").filter(m => m.op !== "server"), kinds("peerC").includes("screen: audio+video")], [[], false]);
            assert.deepEqual([images.starts.length, images.stops], [1, left ? 1 : 0]);
        }

        server.refuse = {};
        await watch("peerC");
        assert.deepEqual([serverReplies("peerC").at(-1)?.op, [...local().viewers]], ["answer", ["peerA", "peerC"]]);
    });

    test("os codificadores fecham e o servidor cai: quem recebia direto ouve o \"cheio\" na hora, sem abrir programa para isso, e ele volta sem as imagens", async () => {
        await oneOfEach();
        await encodersClose("peerB");
        await serverOut();
        assert.deepEqual([serverReplies("peerB").at(-1)?.op, [...local().viewers], program.started], ["error", ["peerA"], [WHOLE]]);
        restartServer();
        await playingUntil(() => getState().local!.captureWarning === null, 6);
        offer("peerA", ++lastN);
        await playing(2);
        assert.deepEqual([program.started, images.starts.length, serverReplies("peerA").at(-1)?.op], [[WHOLE, NO_IMAGES], 1, "answer"]);
    });

    for (const [name, lose] of gone) {
        test(`os codificadores fecham, e ${name}: a live acaba com o aviso, como sem as imagens`, async () => {
            await oneOfEach();
            await encodersClose("peerB");
            await lose();
            await playingUntil(() => !rt.local, 8);
            assert.match(rt.lastError!, /^O servidor da live (parou de responder|não voltou em 2 minutos) e a transmissão parou\. /);
            await playing(5);
            assert.deepEqual([program.started, program.stops], [[WHOLE], [5]]);
        });
    }

    test("os codificadores fecham ja sem o servidor: como numa live direta, ela segue, e quem chega fica de fora com o motivo na barra", async () => {
        await oneOfEach();
        server.live = OTHER_LIVE;
        await playingUntil(() => kinds("peerA").length === 2, 8);
        await encodersClose("peerA");
        for (const peerId of ["peerA", "peerB"]) rig.room.receive("watch", { op: "stop" }, peerId);
        await watch("peerC");
        assert.ok(rt.local);
        assert.deepEqual([repliesTo(rig.room, "peerC").at(-1), rt.lastError], [{ op: "denied", reason: "nogpu" }, `Duda ${ENCODERS_TEXT}`]);
    });

    // #endregion
    // #region parar no meio

    /** o que sobra fechado: o programa de antes da queda e o do passo, sem id se ele ainda abria */
    const steps: [string, () => void, unknown[]][] = [
        ["perguntando ao servidor", () => void (server.refuse = { todos: "mudo" }), [5]],
        ["abrindo so com as imagens", () => {
            server.refuse = { todos: "fora" };
            program.startImpl = () => new Promise(() => { });
        }, [5, undefined]],
        ["esperando ele", () => {
            server.refuse = { todos: "fora" };
            program.opening = [];
        }, [5, 6]],
        ["ligando as imagens dele", () => {
            server.refuse = { todos: "fora" };
            images.hold();
        }, [5, 6]],
        ["com a imagem dele no ar", () => void (server.refuse = { todos: "fora" }), [5, 6]],
        ["abrindo inteiro", () => {
            restartServer();
            program.startImpl = () => new Promise(() => { });
        }, [5, undefined]],
        ["depois de perder o servidor", () => restartServer(OTHER_LIVE), [5, 6]]
    ];
    for (const [step, arrange, stops] of steps) for (const way of ["parar", "sair da call"]) {
        test(`${way} ${step}: fecha tudo na hora, e nada abre depois`, async () => {
            await onAir();
            await watch("peerA");
            arrange();
            program.die();
            await turns();
            assert.ok(rt.local);
            if (way === "parar") stopStreaming();
            else await leaveCall(rig);
            await turns();
            assert.deepEqual([rt.local, program.stops], [null, stops]);
            const started = program.started.length;
            server.refuse = {};
            program.startImpl = () => ({ ok: true, id: 99, pid: 1 });
            await seconds(rig, 130);
            assert.deepEqual([program.started.length, program.stops], [started, stops]);
            assert.ok(images.tracks.every(t => t.readyState === "ended"));
        });
    }

    test("parar entre um passo e outro: cada programa aberto foi fechado", async () => {
        await onAir();
        await watch("peerA");
        for (let gap = 0; gap < 120; gap++) {
            // a resposta do servidor demora ou falha na hora
            server.refuse = { todos: gap % 2 ? "mudo" : "fora" };
            program.die();
            if (gap % 2) {
                await turns();
                rig.clock.tick(500);
            }
            for (let i = 0; i < gap / 2; i++) await null;
            stopStreaming();
            await turns();
            assert.deepEqual([program.stops.length, rt.local], [program.started.length, null], `${gap}`);
            assert.ok(images.tracks.every(t => t.readyState === "ended"), `${gap}`);
            restartServer();
            await startStreaming(screenOptions({ via: "server" }));
            server.refuse = { entrar: "cheio" };
            await watch("peerA");
        }
        assert.ok(program.started.filter(o => o.server === false).length > 40);
    });

    // #endregion

    test("sair da call com gente direto: nada fica aberto", async () => {
        await onAir({ withAudio: true });
        await watch("peerA");
        await leaveCall(rig);
        await turns();
        assert.deepEqual([rt.local, images.stops, program.stops], [null, 1, [5]]);
    });
});
