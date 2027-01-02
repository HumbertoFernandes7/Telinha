/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes de quem assiste pela live do servidor (core/viewing.ts + core/server/watch.ts): a conexao separada do video, o som
// pela conexao direta (antes e depois da imagem), cair e voltar sozinho sem trocar o MediaStream da tela, as recusas e os
// fins (nada fica aberto). As mensagens entram por core/server/wire.ts, como em uso; a conexao com o servidor e falsa e o
// tempo e o relogio falso.
// Nao entra no build (nada importa este arquivo).
// Rodar:  pnpm test:file src/plugins/telinha/core/viewing.server.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test,type TestContext } from "node:test";

import { rt } from "@plugins/telinha/core/context";
import { forgetLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { ICE_SERVERS, type ServerErrorReason, type ServerOfferMessage, STREAM_KIND_AUDIO, STREAM_KIND_SCREEN } from "@plugins/telinha/protocol";
import { settings } from "@plugins/telinha/settings";
import { eventually, type FakeClock, flushPromises, useFakeClock } from "@test/fakes/clock";
import type { FakeRoom } from "@test/fakes/trystero";
import { audioTrack, DEFAULT_VIDEO_CODECS, FakeMediaStream, FakeRTCPeerConnection, installWebRtc, rtpCapabilities, videoReceiverStats, type WebRtcEnv } from "@test/fakes/webrtc";
import { addStreamer, closeRoom, incomingStream, logMark, openRoom, receiveOn, viewerOf } from "@test/helpers/wpc-viewing";

import { trimOffer } from "./server/watch";
import { receiveServerMessage, receiveServerWatchReply, SERVER_OFFER_INTERVAL_MS } from "./server/wire";
import { clearAll, onJitterCushionChanged, onPeerGone, onPeerStream, onPresence, onWatchReply, sampleStats, submitPassword, unwatch, watch } from "./viewing";

const PEER = "peerA";
const LIVE = "0123456789abcdef";
const OTHER_LIVE = "fedcba9876543210";
const STALLED = "A imagem parou. Reconectando…";
const GAVE_UP = "A conexão com o servidor da live caiu. Clique para tentar de novo.";
const NO_ANSWER = "O servidor da live não respondeu.";
const H265: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST" };

const candidate = (i: number, address: string, transport = "udp") => `a=candidate:${i} 1 ${transport} 2122260223 ${address} ${50000 + i} typ host`;
const SDP = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 49 50", candidate(1, "192.168.0.10"), candidate(2, "0a1b2c3d.local"), candidate(3, "2804:14c::1"), candidate(4, "192.168.0.10", "tcp"), "a=mid:0", ""].join("\r\n");

/** A conexao com o servidor como no Chromium: nova ate a resposta, que ja traz a faixa; fechar encerra a faixa dela. */
class ServerPc extends FakeRTCPeerConnection {
    static gathering: RTCIceGatheringState = "complete";
    static offer: () => Promise<void> = async () => { };
    static all() {
        return FakeRTCPeerConnection.instances.filter(pc => pc instanceof ServerPc);
    }
    static open() {
        return ServerPc.all().filter(pc => pc.connectionState !== "closed");
    }

    connectionState: RTCPeerConnectionState = "new";
    iceGatheringState = ServerPc.gathering;
    onicegatheringstatechange: (() => void) | null = null;

    async setLocalDescription() {
        await ServerPc.offer();
        await super.setLocalDescription({ type: "offer", sdp: SDP });
    }

    async setRemoteDescription(d: RTCSessionDescriptionInit) {
        await super.setRemoteDescription(d);
        this.ontrack?.(new Event("track"));
    }

    get receiver() {
        return this.transceivers[0].receiver;
    }

    /** a conexao fechou e o video virou imagem */
    play() {
        this.setConnectionState("connected");
        this.receiver.stats = videoReceiverStats({ framesDecoded: 30, bytesReceived: 100_000, mimeType: "video/H265", frameWidth: 2560, frameHeight: 1440 });
    }

    close() {
        super.close();
        for (const r of this.getReceivers()) r.track.end();
    }
}

let rtc: WebRtcEnv;
let room: FakeRoom;
let direct: FakeRTCPeerConnection;
const realReceiver = rtpCapabilities.receiver;

before(() => {
    rtc = installWebRtc();
    (globalThis as { RTCPeerConnection: unknown; }).RTCPeerConnection = ServerPc;
    rtpCapabilities.receiver = { ...realReceiver, video: [...DEFAULT_VIDEO_CODECS, H265] };
});

after(() => {
    rtpCapabilities.receiver = realReceiver;
    rtc.restore();
});

beforeEach(() => {
    FakeRTCPeerConnection.instances.length = 0;
    ServerPc.gathering = "complete";
    ServerPc.offer = async () => { };
    room = openRoom();
    rt.serverAction = room.makeAction("server") as unknown as typeof rt.serverAction;
    direct = addStreamer(room, PEER);
});

afterEach(() => {
    closeRoom();
    rt.serverAction = null;
    assert.equal(ServerPc.open().length, 0, "nenhuma conexao com o servidor fica aberta");
});

const offers = () => room.sentOn("server", PEER).map(m => m.data as ServerOfferMessage);
const numbers = () => offers().map(o => o.n);
const watchOps = () => room.sentOn("watch", PEER).map(m => (m.data as { op: string; }).op);
const serverReply = (live = LIVE) => receiveServerWatchReply(PEER, { op: "server", live, audio: true });
const last = () => ServerPc.all().at(-1)!;

/** Espera a proxima oferta sair, com a conexao dela pronta. */
async function nextOffer(clock: FakeClock, count: number) {
    await clock.tickAsync(1, 1);
    await eventually(() => offers().length >= count);
    assert.equal(offers().length, count);
    await flushPromises();
    return last();
}

async function answer(over: { n?: number; live?: string; } = {}) {
    const { live, n } = offers().at(-1)!;
    receiveServerMessage(PEER, { op: "answer", live, n, sdp: "v=0\r\n", ...over });
    await flushPromises();
}

async function refuse(reason: ServerErrorReason, over: { n?: number; live?: string; owner?: string; mbps?: number; } = {}) {
    const { live, n } = offers().at(-1)!;
    receiveServerMessage(PEER, { op: "error", live, n, reason, ...over });
    await flushPromises();
}

/** Assiste pelo servidor ate a imagem aparecer. */
async function playing(t: TestContext) {
    const clock = useFakeClock(t);
    watch(PEER);
    serverReply();
    const pc = await nextOffer(clock, 1);
    await answer();
    pc.play();
    await clock.tickAsync(150, 50);
    const v = await viewerOf(PEER);
    assert.equal(v?.status, "playing");
    return { clock, pc, stream: v!.stream as unknown as FakeMediaStream };
}

/** O som da live, pela conexao direta. */
function sendSound() {
    const track = audioTrack();
    const { receiver } = direct.addReceivingTrack(track);
    onPeerStream(PEER, new FakeMediaStream([track]) as unknown as MediaStream, { kind: STREAM_KIND_AUDIO });
    return { track, receiver };
}

describe("a conexao do video", () => {
    test("oferta so de receber, em H.265, com o certificado de sempre; a imagem e a do servidor", async t => {
        const clock = useFakeClock(t);
        const lines = logMark();
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        assert.equal((await viewerOf(PEER))?.status, "connecting");
        assert.deepEqual(pc.config.iceServers, ICE_SERVERS);
        assert.equal(pc.config.certificates?.length, 1);
        assert.equal(pc.transceivers.length, 1);
        assert.equal(pc.transceivers[0].direction, "recvonly");
        assert.equal(pc.receiver.track.kind, "video");
        assert.deepEqual(pc.transceivers[0].codecPreferences?.map(c => c.mimeType), ["video/rtx", "video/H265"]);
        const [offer] = offers();
        assert.deepEqual([offer.op, offer.live, offer.n], ["offer", LIVE, 1]);
        assert.ok(offer.sdp.includes("192.168.0.10 50001"));
        assert.ok(offer.sdp.includes("0a1b2c3d.local"));
        assert.ok(!/2804:|tcp/.test(offer.sdp), "sem IPv6 e sem TCP");

        await answer();
        assert.deepEqual(pc.descriptionCalls.at(-1), { method: "setRemoteDescription", description: { type: "answer", sdp: "v=0\r\n" } });
        let v = await viewerOf(PEER);
        assert.equal(v?.status, "waiting-first-frame");
        pc.play();
        await clock.tickAsync(150, 50);
        v = await viewerOf(PEER);
        assert.equal(v?.status, "playing");
        assert.equal(v?.error, undefined);
        assert.ok(v!.stream!.getVideoTracks()[0] === pc.receiver.track as unknown);

        const text = lines().join("\n");
        assert.match(text, /oferta 1 para o servidor da live \(endereços: 1 reais, 1 \.local\)/);
        assert.ok(!/192\.168|0a1b2c3d|50001/.test(text), "nenhum endereco no log");
    });

    test("sem o certificado de sempre, vai com o do Chromium", async t => {
        await forgetLocalCertificate();
        t.after(() => void (FakeRTCPeerConnection.generateCertificateImpl = null));
        FakeRTCPeerConnection.generateCertificateImpl = () => Promise.reject(new Error("sem certificado"));
        const { pc } = await playing(t);
        assert.deepEqual(pc.config.certificates, []);
    });

    test("os enderecos param em 24, contados por tipo", () => {
        const many = Array.from({ length: 30 }, (_, i) => candidate(i, i < 10 ? `10.0.0.${i}` : `n${i}.local`));
        const out = trimOffer(["v=0", ...many, "a=mid:0", ""].join("\r\n"));
        assert.deepEqual([out.real, out.local], [10, 14]);
        assert.equal(out.sdp.split("\r\n").filter(l => l.startsWith("a=candidate:")).length, 24);
        assert.ok(out.sdp.endsWith("\r\na=mid:0\r\n"));
        assert.deepEqual(trimOffer("v=0\r\na=candidate:1\r\n"), { sdp: "v=0\r\n", real: 0, local: 0 }, "linha estragada");
    });

    test("espera os enderecos ate ficarem prontos, no maximo 2 s", async t => {
        ServerPc.gathering = "gathering";
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        await clock.tickAsync(1, 1);
        const pc = await eventually(() => ServerPc.all()[0]?.localDescription && last());
        await clock.tickAsync(500);
        assert.equal(offers().length, 0);
        pc.onicegatheringstatechange?.();
        await flushPromises();
        assert.equal(offers().length, 0, "ainda juntando");
        pc.iceGatheringState = "complete";
        pc.onicegatheringstatechange?.();
        await flushPromises();
        assert.equal(offers().length, 1);

        serverReply();
        await clock.tickAsync(1000);
        await eventually(() => ServerPc.all().length === 2 && last().localDescription);
        await clock.tickAsync(1900);
        assert.equal(offers().length, 1);
        await clock.tickAsync(200);
        assert.equal(offers().length, 2, "sem o aviso de pronto, sai com o que tem");
    });

    test("medidores e colchao olham a conexao do servidor; o som, a direta", async t => {
        settings.store.jitterCushion = 400;
        t.after(() => void delete (settings.store as { jitterCushion?: number; }).jitterCushion);
        const { clock, pc, stream } = await playing(t);
        const sound = sendSound();
        assert.equal(pc.receiver.jitterBufferTarget, 400);
        assert.equal(sound.receiver.jitterBufferTarget, 400);
        settings.store.jitterCushion = 0;
        onJitterCushionChanged();
        assert.deepEqual([pc.receiver.jitterBufferTarget, sound.receiver.jitterBufferTarget], [null, null]);

        sampleStats();
        await clock.tickAsync(2000);
        pc.receiver.stats = videoReceiverStats({ framesDecoded: 150, bytesReceived: 600_000, mimeType: "video/H265", frameWidth: 2560, frameHeight: 1440 });
        sampleStats();
        const v = await viewerOf(PEER);
        assert.deepEqual(v?.stats, { width: 2560, height: 1440, fps: 60, kbps: 2000 });
        assert.ok(v!.stream === stream as unknown);
    });

    test("VP9 nunca e pedido: sem quadro, o aviso de 45 s sai e a imagem ainda pode chegar", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        await answer();
        pc.setConnectionState("connected");
        pc.receiver.stats = videoReceiverStats({ framesDecoded: 0, mimeType: "video/H265" });
        await clock.tickAsync(46_000, 500);
        assert.equal(room.sentOn("codec").length, 0);
        const v = await viewerOf(PEER);
        assert.equal(v?.status, "error");
        assert.match(v!.error!, /45 s/);
        assert.equal(ServerPc.open().length, 1, "continua esperando");
        pc.play();
        sampleStats();
        assert.equal((await viewerOf(PEER))?.status, "playing");
    });

    test("senha aceita fica lembrada mesmo que o servidor recuse", async t => {
        const clock = useFakeClock(t);
        const nonce = "a".repeat(22);
        watch(PEER);
        onWatchReply(PEER, { op: "password", nonce });
        assert.equal(submitPassword(PEER, "segredo"), true);
        await eventually(() => watchOps().length === 2);
        serverReply();
        await nextOffer(clock, 1);
        await refuse("full");
        watch(PEER);
        onWatchReply(PEER, { op: "password", nonce });
        await eventually(() => watchOps().filter(op => op === "start").length === 4);
        assert.equal((await viewerOf(PEER))?.passwordPrompt, undefined, "nao pergunta de novo");
    });
});

describe("som", () => {
    test("antes da imagem: entra no stream quando ela abre", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        const { track } = sendSound();
        assert.equal((await viewerOf(PEER))?.stream, null, "so o som ainda nao abre nada");
        serverReply();
        await nextOffer(clock, 1);
        await answer();
        const v = await viewerOf(PEER);
        assert.ok(v!.stream!.getAudioTracks()[0] === track as unknown);
        assert.equal(v!.stream!.getTracks().length, 2);
    });

    test("depois da imagem: entra no mesmo stream; faixa nova troca a antiga", async t => {
        const { stream } = await playing(t);
        assert.equal(stream.getAudioTracks().length, 0);
        const first = sendSound();
        assert.ok(stream.getAudioTracks()[0] === first.track);
        const second = sendSound();
        assert.equal(stream.getAudioTracks().length, 1);
        assert.ok(stream.getAudioTracks()[0] === second.track);
        onPeerStream(PEER, new FakeMediaStream([second.track]) as unknown as MediaStream, { kind: STREAM_KIND_AUDIO });
        assert.equal(stream.getAudioTracks().length, 1, "a mesma faixa de novo nao some");
        onPeerStream(PEER, new FakeMediaStream() as unknown as MediaStream, { kind: STREAM_KIND_AUDIO });
        assert.equal(stream.getTracks().length, 2);
        assert.ok((await viewerOf(PEER))!.stream === stream as unknown);
        assert.equal((await viewerOf(PEER))?.status, "playing");
    });

    test("sem pedido: pede para parar; numa live direta, nao se mistura com ela", async t => {
        useFakeClock(t);
        sendSound();
        assert.deepEqual(watchOps(), ["stop"]);
        watch(PEER);
        const { stream, fake } = incomingStream({ audio: true });
        receiveOn(direct, fake, { framesDecoded: 1 });
        onPeerStream(PEER, stream, { kind: STREAM_KIND_SCREEN });
        const [own] = fake.getAudioTracks();
        sendSound();
        assert.ok(fake.getTracks().length === 2 && fake.getAudioTracks()[0] === own);
    });
});

describe("cair e voltar", () => {
    for (const times of [1, 2, 3]) {
        test(`cai e volta ${times}x: oferta nova em 1 s, mesmo stream, imagem parada ate a nova e o som no ar`, async t => {
            const { clock, pc, stream } = await playing(t);
            const { track } = sendSound();
            let now = pc;
            for (let i = 1; i <= times; i++) {
                const before = now;
                before.setConnectionState("failed");
                let v = await viewerOf(PEER);
                assert.equal(v?.status, "playing");
                assert.equal(v?.error, STALLED);
                await clock.tickAsync(950, 50);
                assert.equal(offers().length, i);
                await clock.tickAsync(50, 50);
                now = await nextOffer(clock, i + 1);
                await answer();
                await clock.tickAsync(300, 50);
                assert.ok(stream.getVideoTracks()[0] === before.receiver.track, "a ultima imagem fica ate a nova existir");
                assert.notEqual(before.connectionState, "closed");
                now.play();
                await clock.tickAsync(150, 50);
                v = await viewerOf(PEER);
                assert.equal(v?.status, "playing");
                assert.equal(v?.error, undefined);
                assert.ok(v!.stream === stream as unknown, "o mesmo MediaStream");
                assert.equal(stream.getTracks().length, 2);
                assert.ok(stream.getVideoTracks()[0] === now.receiver.track);
                assert.ok(stream.getAudioTracks()[0] === track);
                assert.ok(ServerPc.open().length === 1 && ServerPc.open()[0] === now, "a antiga fechou");
            }
            assert.deepEqual(numbers(), Array.from({ length: times + 1 }, (_, i) => i + 1));
            assert.deepEqual(watchOps(), ["start"]);
            assert.equal(now.receiver.jitterBufferTarget, 200, "o colchao vale na conexao nova");
        });

        test(`volta na tentativa ${times}, depois de 1, 3 e 8 s`, async t => {
            const { clock, pc, stream } = await playing(t);
            pc.setConnectionState("failed");
            for (let i = 1; i <= times; i++) {
                const wait = [1000, 3000, 8000][i - 1];
                await clock.tickAsync(wait - 50, 50);
                assert.equal(offers().length, i, `antes de ${wait} ms`);
                await clock.tickAsync(50, 50);
                const next = await nextOffer(clock, i + 1);
                if (i < times) {
                    await refuse(i === 1 ? "wait" : "server");
                    assert.equal(next.connectionState, "closed");
                    assert.equal((await viewerOf(PEER))?.error, STALLED);
                } else {
                    await answer();
                    next.play();
                    await clock.tickAsync(150, 50);
                }
            }
            const v = await viewerOf(PEER);
            assert.deepEqual([v?.status, v?.error], ["playing", undefined]);
            assert.ok(v!.stream === stream as unknown);
            // a contagem recomeca: a proxima queda tenta de novo em 1 s
            last().setConnectionState("failed");
            await clock.tickAsync(1000, 50);
            await nextOffer(clock, times + 2);
        });
    }

    test("quem nunca viu a imagem: 3 tentativas sem dar certo, para, fecha tudo e avisa quem transmite; clicar de novo funciona", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        sendSound();
        serverReply();
        const pc = await nextOffer(clock, 1);
        // a faixa chegou e a conexao abriu, mas nenhum quadro
        await answer();
        pc.setConnectionState("connected");
        pc.setConnectionState("failed");
        for (const [i, wait] of [1000, 3000, 8000].entries()) {
            await clock.tickAsync(wait, 50);
            await nextOffer(clock, i + 2);
            await refuse("wait");
        }
        let v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error, v?.stream], ["error", GAVE_UP, null]);
        assert.deepEqual(watchOps(), ["start", "stop"]);
        assert.equal(ServerPc.open().length, 0);
        await clock.tickAsync(60_000, 500);
        assert.equal(offers().length, 4, "nao insiste sozinho");

        watch(PEER);
        assert.deepEqual(watchOps(), ["start", "stop", "start"]);
        serverReply();
        const again = await nextOffer(clock, 5);
        assert.equal(offers().at(-1)!.n, 5, "quem transmite so aceita n maior na mesma live");
        await answer();
        again.play();
        await clock.tickAsync(150, 50);
        v = await viewerOf(PEER);
        assert.equal(v?.status, "playing");
    });

    test("quem ja viu a imagem nao desiste: depois de 1, 3 e 8 s, tenta a cada 10 s com a imagem parada, ate ela voltar", async t => {
        const { clock, pc, stream } = await playing(t);
        const { track } = sendSound();
        pc.setConnectionState("failed");
        for (const [i, wait] of [1000, 3000, 8000, 10_000, 10_000, 10_000].entries()) {
            await clock.tickAsync(wait - 50, 50);
            assert.equal(offers().length, i + 1, `antes de ${wait} ms`);
            await clock.tickAsync(50, 50);
            await nextOffer(clock, i + 2);
            await refuse("wait");
            const v = await viewerOf(PEER);
            assert.deepEqual([v?.status, v?.error], ["playing", STALLED], `depois da falha ${i + 1}`);
            assert.ok(v!.stream === stream as unknown && stream.getVideoTracks()[0] === pc.receiver.track, "a ultima imagem fica");
            assert.ok(ServerPc.open().length === 1 && ServerPc.open()[0] === pc);
        }
        assert.deepEqual(watchOps(), ["start"], "quem transmite continua contando com ele");
        await clock.tickAsync(10_000, 50);
        const next = await nextOffer(clock, 8);
        await answer();
        next.play();
        await clock.tickAsync(150, 50);
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error], ["playing", undefined]);
        assert.ok(v!.stream === stream as unknown && stream.getAudioTracks()[0] === track);
        // e a contagem recomeca
        next.setConnectionState("failed");
        await clock.tickAsync(1000, 50);
        await nextOffer(clock, 9);
    });

    test("{ op: \"server\" } no meio da espera de 10 s: tenta na hora, e volta", async t => {
        const { clock, pc } = await playing(t);
        pc.setConnectionState("failed");
        for (const [i, wait] of [1000, 3000, 8000].entries()) {
            await clock.tickAsync(wait, 50);
            await nextOffer(clock, i + 2);
            await refuse("server");
        }
        await clock.tickAsync(2000, 50);
        assert.equal(offers().length, 4, "no meio da espera");
        serverReply();
        const next = await nextOffer(clock, 5);
        await answer();
        next.play();
        await clock.tickAsync(150, 50);
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error], ["playing", undefined]);
        await clock.tickAsync(30_000, 50);
        assert.equal(offers().length, 5, "a espera antiga nao dispara outra");
    });

    test("quem transmite reconectando chama a cada poucos segundos: uma oferta por chamada, no intervalo aceito, mesmo sem nunca ter visto a imagem", async t => {
        for (const seen of [true, false]) {
            await t.test(seen ? "com a imagem parada" : "sem imagem ainda", async t => {
                FakeRTCPeerConnection.instances.length = 0;
                room.sent.length = 0;
                clearAll();
                let clock: FakeClock;
                if (seen) {
                    let pc: ServerPc;
                    ({ clock, pc } = await playing(t) as { clock: FakeClock; pc: ServerPc; });
                    pc.setConnectionState("failed");
                    await clock.tickAsync(1000, 50);
                    await nextOffer(clock, 2);
                } else {
                    clock = useFakeClock(t);
                    watch(PEER);
                    serverReply();
                    await nextOffer(clock, 1);
                }
                const before = offers().length;
                for (let i = 1; i <= 12; i++) {
                    await clock.tickAsync(8000, 100);
                    serverReply();
                    await nextOffer(clock, before + i);
                }
                assert.deepEqual(watchOps(), ["start"]);
                const next = last();
                await answer();
                next.play();
                await clock.tickAsync(150, 50);
                assert.equal((await viewerOf(PEER))?.status, "playing");
            });
        }
    });

    test("disconnected so conta depois de 5 s; voltando antes, nada acontece", async t => {
        const { clock, pc } = await playing(t);
        pc.setConnectionState("disconnected");
        await clock.tickAsync(4900);
        pc.setConnectionState("connected");
        await clock.tickAsync(10_000);
        assert.equal(offers().length, 1);
        assert.equal((await viewerOf(PEER))?.error, undefined);
        pc.setConnectionState("disconnected");
        await clock.tickAsync(5000);
        assert.equal((await viewerOf(PEER))?.error, STALLED);
        await clock.tickAsync(1000);
        await nextOffer(clock, 2);
    });

    test("volta sozinha durante a espera: nenhuma oferta nova", async t => {
        const { clock, pc } = await playing(t);
        pc.setConnectionState("failed");
        await clock.tickAsync(500);
        pc.setConnectionState("connected");
        assert.equal((await viewerOf(PEER))?.error, undefined);
        await clock.tickAsync(30_000);
        assert.equal(offers().length, 1);
        assert.ok(ServerPc.open()[0] === pc);
    });

    test("volta sozinha com a oferta nova no ar: se ela falhar ou ficar sem resposta, a imagem continua", async t => {
        for (const end of ["erro", "silencio"]) {
            await t.test(end, async t => {
                FakeRTCPeerConnection.instances.length = 0;
                room.sent.length = 0;
                clearAll();
                const { clock, pc } = await playing(t);
                pc.setConnectionState("failed");
                await clock.tickAsync(1000);
                await nextOffer(clock, 2);
                pc.setConnectionState("connected");
                if (end === "erro") await refuse("server");
                await clock.tickAsync(30_000);
                const v = await viewerOf(PEER);
                assert.deepEqual([v?.status, v?.error], ["playing", undefined]);
                assert.equal(offers().length, 2);
                assert.ok(ServerPc.open().length === 1 && ServerPc.open()[0] === pc);
            });
        }
    });

    test("{ op: \"server\" } de novo zera a contagem: a falha seguinte espera 1 s, nao 3", async t => {
        const { clock, pc } = await playing(t);
        await clock.tickAsync(5000);
        // uma tentativa ja contada
        pc.setConnectionState("failed");
        serverReply();
        await nextOffer(clock, 2);
        await refuse("wait");
        await clock.tickAsync(1000, 50);
        await nextOffer(clock, 3);
    });

    test("voltar sozinha zera a contagem: cair de novo espera 1 s, nao 3", async t => {
        const { clock, pc } = await playing(t);
        await clock.tickAsync(5000);
        pc.setConnectionState("failed");
        pc.setConnectionState("connected");
        pc.setConnectionState("failed");
        await clock.tickAsync(1000, 50);
        await nextOffer(clock, 2);
    });

    test("a imagem cai com a oferta nova ja no ar: nao abre uma terceira por cima", async t => {
        const { clock, pc } = await playing(t);
        await clock.tickAsync(5000);
        serverReply();
        const second = await nextOffer(clock, 2);
        pc.setConnectionState("failed");
        await clock.tickAsync(5000, 50);
        assert.equal(ServerPc.all().length, 2);
        await answer();
        second.play();
        await clock.tickAsync(150, 50);
        assert.ok(ServerPc.open().length === 1 && ServerPc.open()[0] === second);
    });

    test("conectou de novo mas a imagem nao veio em 15 s: outra tentativa", async t => {
        const { clock, pc } = await playing(t);
        pc.setConnectionState("failed");
        await clock.tickAsync(1000);
        const second = await nextOffer(clock, 2);
        await answer();
        second.setConnectionState("connected");
        await clock.tickAsync(14_900);
        assert.notEqual(second.connectionState, "closed");
        await clock.tickAsync(100);
        assert.equal(second.connectionState, "closed");
        await clock.tickAsync(3000);
        await nextOffer(clock, 3);
    });

    test("a primeira conexao que nunca fecha tambem tenta de novo, sem falar em imagem parada", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        await nextOffer(clock, 1);
        await answer();
        await clock.tickAsync(15_000);
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error], ["waiting-first-frame", undefined]);
        await clock.tickAsync(1000);
        const second = await nextOffer(clock, 2);
        await answer();
        second.play();
        await clock.tickAsync(300, 50);
        assert.equal((await viewerOf(PEER))?.status, "playing");
        assert.ok(ServerPc.open()[0] === second);
    });

    test("resposta que o Discord nao aceita: tenta de novo, e a linha recusada nao vai para o log", async t => {
        const clock = useFakeClock(t);
        const lines = logMark();
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        pc.setRemoteDescriptionImpl = () => Promise.reject(new DOMException("Failed to parse: a=ice-pwd:abcdef 10.0.0.1", "OperationError"));
        await answer();
        assert.match(lines().join("\n"), /resposta recusada \(OperationError\); oferta nova em 1 s/);
        assert.ok(!/ice-pwd|10\.0\.0\.1/.test(lines().join("\n")));
        await clock.tickAsync(1000);
        await nextOffer(clock, 2);
    });

    test("a oferta que nao sai conta como falha", async t => {
        const clock = useFakeClock(t);
        const real = rt.serverAction!;
        rt.serverAction = { ...real, send: () => Promise.reject(new Error("canal fechado")) } as typeof rt.serverAction;
        watch(PEER);
        serverReply();
        await clock.tickAsync(1, 1);
        await eventually(() => ServerPc.all().length === 1 && ServerPc.open().length === 0);
        rt.serverAction = real;
        await clock.tickAsync(1000);
        await nextOffer(clock, 1);
    });
});

describe("respostas", () => {
    test("n velho, outra live ou repetida: ignorada", async t => {
        const { clock, pc } = await playing(t);
        pc.setConnectionState("failed");
        await clock.tickAsync(1000);
        const second = await nextOffer(clock, 2);
        await answer({ n: 1 });
        await answer({ n: 3 });
        await answer({ live: OTHER_LIVE });
        await refuse("full", { n: 1 });
        await refuse("wait", { live: OTHER_LIVE });
        assert.equal(second.descriptionCalls.length, 1, "so a oferta");
        assert.equal((await viewerOf(PEER))?.status, "playing");
        await answer();
        await answer();
        assert.equal(second.descriptionCalls.length, 2, "uma resposta por oferta");
        receiveServerMessage(PEER, { op: "waiting", live: LIVE, n: 2, owner: "123456789012345678" });
        second.play();
        await clock.tickAsync(150, 50);
        assert.equal((await viewerOf(PEER))?.error, undefined);
    });

    test("resposta a uma oferta que ja foi abandonada: ignorada", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        serverReply();
        assert.equal(pc.connectionState, "closed");
        await answer();
        await refuse("wait");
        assert.equal(pc.descriptionCalls.length, 1);
        await clock.tickAsync(1000);
        await nextOffer(clock, 2);
    });

    test("resposta velha com a conexao nova ainda sendo montada: nao entra nela", async t => {
        const { clock, pc } = await playing(t);
        ServerPc.gathering = "gathering";
        pc.setConnectionState("failed");
        await clock.tickAsync(1001, 50);
        const second = await eventually(() => ServerPc.all().length === 2 && last().localDescription && last());
        assert.equal(offers().length, 1);
        // a ultima oferta mandada ainda e a 1, mas a conexao em andamento ja e outra
        await answer();
        assert.equal(second.descriptionCalls.length, 1, "so a oferta local");
        await refuse("wait");
        assert.notEqual(second.connectionState, "closed");
        await clock.tickAsync(2000, 50);
        assert.equal(offers().length, 2);
        await answer();
        second.play();
        await clock.tickAsync(150, 50);
        assert.ok(ServerPc.open().length === 1 && ServerPc.open()[0] === second);
    });

    test("sem resposta em 20 s: avisa, para e fecha", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        await nextOffer(clock, 1);
        await clock.tickAsync(19_900);
        assert.equal((await viewerOf(PEER))?.status, "connecting");
        await clock.tickAsync(100);
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error], ["error", NO_ANSWER]);
        assert.deepEqual(watchOps(), ["start", "stop"]);
    });

    /** Deixa passar a espera e os 20 s sem resposta da oferta seguinte (a de numero `count`). */
    async function unansweredOffer(clock: FakeClock, wait: number, count: number) {
        await clock.tickAsync(wait, 50);
        const next = await nextOffer(clock, count);
        await clock.tickAsync(19_900, 50);
        assert.notEqual(next.connectionState, "closed");
        await clock.tickAsync(100, 50);
        assert.equal(next.connectionState, "closed");
    }

    test("sem resposta com a imagem ja vista: pede para assistir de novo na 1a e desiste na 3a seguida", async t => {
        const { clock, pc } = await playing(t);
        pc.setConnectionState("failed");
        for (const [i, wait] of [1000, 3000].entries()) {
            await unansweredOffer(clock, wait, i + 2);
            const v = await viewerOf(PEER);
            assert.deepEqual([v?.status, v?.error], ["playing", STALLED], `falta ${i + 1}`);
            assert.deepEqual(watchOps(), ["start", "start"]);
        }
        await unansweredOffer(clock, 8000, 4);
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error], ["error", NO_ANSWER]);
        assert.deepEqual(watchOps(), ["start", "start", "stop"]);
        await clock.tickAsync(60_000, 500);
        assert.equal(offers().length, 4);
        assert.equal(ServerPc.open().length, 0);
    });

    for (const [name, respond] of [["uma recusa", () => refuse("wait")], ["{ op: \"server\" }", async () => serverReply()]] as const) {
        test(`${name} zera as faltas de resposta`, async t => {
            const { clock, pc } = await playing(t);
            pc.setConnectionState("failed");
            await unansweredOffer(clock, 1000, 2);
            await unansweredOffer(clock, 3000, 3);
            await clock.tickAsync(8000, 50);
            await nextOffer(clock, 4);
            await respond();
            // "server" manda outra na hora; a recusa, depois da espera
            await clock.tickAsync(10_000, 50);
            await nextOffer(clock, 5);
            await clock.tickAsync(20_000, 50);
            await clock.tickAsync(10_000, 50);
            await nextOffer(clock, 6);
            await clock.tickAsync(20_000, 50);
            assert.equal((await viewerOf(PEER))?.status, "playing", "so 2 seguidas desde a resposta");
        });
    }

    test("quem transmite reconectando chama de novo a cada 25 s, com as ofertas sem resposta: nao desiste", async t => {
        const { clock, pc } = await playing(t);
        pc.setConnectionState("failed");
        await clock.tickAsync(1000, 50);
        await nextOffer(clock, 2);
        for (let i = 0; i < 6; i++) {
            await clock.tickAsync(25_000, 100);
            serverReply();
            await clock.tickAsync(1000, 100);
        }
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error], ["playing", STALLED]);
        assert.ok(!watchOps().includes("stop"));
    });

    test("pedido de novo numa live com senha: responde com a lembrada, sem mostrar o campo", async t => {
        const clock = useFakeClock(t);
        const nonce = "a".repeat(22);
        watch(PEER);
        onWatchReply(PEER, { op: "password", nonce });
        assert.equal(submitPassword(PEER, "segredo"), true);
        await eventually(() => watchOps().length === 2);
        serverReply();
        const pc = await nextOffer(clock, 1);
        await answer();
        pc.play();
        await clock.tickAsync(150, 50);
        pc.setConnectionState("failed");
        await unansweredOffer(clock, 1000, 2);
        assert.equal(watchOps().length, 3);
        onWatchReply(PEER, { op: "password", nonce: "b".repeat(22) });
        await eventually(() => watchOps().length === 4);
        assert.equal(typeof (room.sentOn("watch", PEER).at(-1)!.data as { proof?: string; }).proof, "string");
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.passwordPrompt], ["playing", undefined]);
    });

    const stops: [ServerErrorReason, string, { owner?: string; mbps?: number; }?][] = [
        ["full", "O servidor da live está cheio."],
        ["weak", "Sua internet não acompanha esta live (12 Mbps).", { mbps: 12 }],
        ["weak", "Sua internet não acompanha esta live."],
        ["codec", "Esta live vai em H.265, e a sua placa de vídeo não abre esse formato."],
        ["noProof", "Para assistir por este servidor, autorize o Telinha no Discord."],
        ["expired", "Sua autorização do Telinha venceu. Autorize de novo para assistir."],
        ["notAllowed", "O servidor desta live é de outra pessoa, e você não está na lista. Peça para ele liberar você."]
    ];
    for (const [reason, text, extra] of stops) {
        test(`${reason}${extra ? " com detalhe" : ""}: para de vez`, async t => {
            const { clock } = await playing(t);
            await refuse(reason, extra);
            const v = await viewerOf(PEER);
            assert.deepEqual([v?.status, v?.error, v?.stream], ["error", text, null]);
            assert.equal(v?.denied, reason === "codec" ? "noh265" : undefined);
            assert.deepEqual(watchOps(), ["start", "stop"]);
            assert.equal(ServerPc.open().length, 0);
            await clock.tickAsync(30_000);
            assert.equal(offers().length, 1);
        });
    }

    test("server com a imagem no ar (o servidor encerrou a conexao): volta sozinho", async t => {
        const { clock, pc } = await playing(t);
        await refuse("server");
        assert.equal((await viewerOf(PEER))?.error, STALLED);
        await refuse("server");
        pc.setConnectionState("failed");
        await clock.tickAsync(1000);
        await nextOffer(clock, 2);
        await clock.tickAsync(2000);
        assert.equal(offers().length, 2, "os avisos da mesma queda valem uma tentativa so");
    });
});

describe("{ op: \"server\" } de novo", () => {
    test("mesma live: oferta nova com n+1; a imagem fica ate a nova; se falhar, insiste", async t => {
        const { clock, pc } = await playing(t);
        await clock.tickAsync(5000);
        serverReply();
        await nextOffer(clock, 2);
        assert.ok(ServerPc.open().includes(pc));
        await refuse("wait");
        assert.equal((await viewerOf(PEER))?.error, STALLED);
        await clock.tickAsync(1000);
        const third = await nextOffer(clock, 3);
        await answer();
        third.play();
        await clock.tickAsync(150, 50);
        assert.ok(ServerPc.open().length === 1 && ServerPc.open()[0] === third);
        assert.deepEqual(numbers(), [1, 2, 3]);
    });

    test("outra live: recomeca no n 1", async t => {
        const { clock } = await playing(t);
        await clock.tickAsync(5000);
        serverReply(OTHER_LIVE);
        const next = await nextOffer(clock, 2);
        assert.deepEqual([offers()[1].live, offers()[1].n], [OTHER_LIVE, 1]);
        await answer();
        next.play();
        await clock.tickAsync(150, 50);
        assert.equal((await viewerOf(PEER))?.status, "playing");
    });

    test("enxurrada: uma oferta por vez, com o intervalo que quem transmite aceita", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        const at: number[] = [];
        for (let i = 0; i < 100; i++) {
            const before = offers().length;
            serverReply();
            await clock.tickAsync(50, 50);
            await flushPromises();
            if (offers().length > before) at.push(clock.now());
            assert.ok(ServerPc.open().length <= 1);
        }
        assert.ok(at.length >= 4 && at.length <= 5, `${at.length} ofertas em 5 s`);
        for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] > SERVER_OFFER_INTERVAL_MS);
    });

    test("com a oferta ainda sendo montada: a mesma serve, para a live nova", async t => {
        let ready = () => { };
        ServerPc.offer = () => new Promise(resolve => ready = resolve);
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        await clock.tickAsync(1, 1);
        await eventually(() => ServerPc.all().length === 1);
        await flushPromises();
        serverReply(OTHER_LIVE);
        ready();
        await nextOffer(clock, 1);
        assert.equal(offers()[0].live, OTHER_LIVE);
        assert.equal(ServerPc.all().length, 1);
    });

    test("fora de hora (live direta na tela, erro ou encerrada): ignorada", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        const { stream, fake } = incomingStream();
        receiveOn(direct, fake, { framesDecoded: 1 });
        onPeerStream(PEER, stream, { kind: STREAM_KIND_SCREEN });
        await clock.tickAsync(150, 50);
        serverReply();
        await clock.tickAsync(1000);
        assert.ok((await viewerOf(PEER))!.stream === stream);
        onWatchReply(PEER, { op: "denied", reason: "declined" });
        serverReply();
        onPresence(PEER, { ...rt.peers.get(PEER)!.presence!, streaming: false });
        serverReply();
        await clock.tickAsync(1000);
        assert.equal(ServerPc.all().length, 0);
        rt.peers.get(PEER)!.presence!.streaming = true;
        watch(PEER);
        rt.peers.delete(PEER);
        serverReply();
        await clock.tickAsync(1000);
        assert.equal(ServerPc.all().length, 0);
    });
});

describe("fim", () => {
    const ends: [string, () => void, string | undefined][] = [
        ["parar de assistir", () => unwatch(PEER), undefined],
        ["expulso", () => onWatchReply(PEER, { op: "denied", reason: "kicked" }), "error"],
        ["a live acabou", () => onPresence(PEER, { ...rt.peers.get(PEER)!.presence!, streaming: false }), "ended"],
        ["quem transmite saiu", () => onPeerGone(PEER), "ended"],
        ["sair da call", () => clearAll(), undefined]
    ];
    for (const [name, act, status] of ends) {
        test(`${name}: com a imagem no ar, fecha na hora`, async t => {
            const { clock, pc, stream } = await playing(t);
            sendSound();
            act();
            assert.equal(pc.connectionState, "closed");
            const v = await viewerOf(PEER);
            assert.equal(v?.status, status);
            assert.ok(!v?.stream);
            await clock.tickAsync(60_000, 500);
            assert.equal(ServerPc.all().length, 1, "nenhuma tentativa depois");
            assert.equal(offers().length, 1);
            sendSound();
            assert.equal(stream.getAudioTracks().length, 1, "o som que chega depois nao entra em nada");
        });

        test(`${name}: reconectando, as duas conexoes fecham e as tentativas param`, async t => {
            const { clock, pc } = await playing(t);
            pc.setConnectionState("failed");
            await clock.tickAsync(1000);
            await nextOffer(clock, 2);
            await answer();
            assert.equal(ServerPc.open().length, 2);
            act();
            assert.equal(ServerPc.open().length, 0);
            assert.equal((await viewerOf(PEER))?.status, status);
            await clock.tickAsync(60_000, 500);
            assert.equal(offers().length, 2);
        });

        test(`${name}: esperando a proxima tentativa, ela nao sai`, async t => {
            const { clock, pc } = await playing(t);
            pc.setConnectionState("failed");
            act();
            await clock.tickAsync(60_000, 500);
            assert.equal(ServerPc.all().length, 1);
        });
    }

    test("parar com a oferta sendo montada: ela nao sai e a conexao fecha", async t => {
        let ready = () => { };
        ServerPc.offer = () => new Promise(resolve => ready = resolve);
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        await clock.tickAsync(1, 1);
        await eventually(() => ServerPc.all().length === 1);
        unwatch(PEER);
        ready();
        await clock.tickAsync(5000);
        assert.equal(offers().length, 0);
        assert.equal(ServerPc.open().length, 0);

        // o certificado ainda nao chegou: a conexao nem e criada
        watch(PEER);
        serverReply();
        clock.tick(1);
        unwatch(PEER);
        await clock.tickAsync(5000);
        assert.equal(ServerPc.all().length, 1);
    });

    test("parar com o envio da oferta pendente, que depois falha: nada novo", async t => {
        const clock = useFakeClock(t);
        const real = rt.serverAction!;
        let reject = (_: Error) => { };
        rt.serverAction = { ...real, send: () => new Promise((_, r) => reject = r) } as typeof rt.serverAction;
        watch(PEER);
        serverReply();
        await clock.tickAsync(1, 1);
        await eventually(() => ServerPc.all().length === 1);
        await flushPromises();
        unwatch(PEER);
        rt.serverAction = real;
        reject(new Error("canal fechado"));
        await clock.tickAsync(60_000, 500);
        assert.equal(ServerPc.all().length, 1);
        assert.equal(offers().length, 0);
    });

    test("parar com a resposta sendo aplicada, que depois falha: nada novo", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        let reject = (_: Error) => { };
        pc.setRemoteDescriptionImpl = () => new Promise((_, r) => reject = r);
        await answer();
        unwatch(PEER);
        reject(new DOMException("closed", "InvalidStateError"));
        await clock.tickAsync(60_000, 500);
        assert.equal(ServerPc.all().length, 1);
        assert.equal(offers().length, 1);
    });

    test("expulso com a leitura do 1o quadro pendente: a sessao nao volta a ter imagem", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        let release = () => { };
        const real = pc.receiver.getStats.bind(pc.receiver);
        pc.receiver.stats = videoReceiverStats({ framesDecoded: 30, mimeType: "video/H265" });
        pc.receiver.getStats = () => new Promise(r => release = () => r(real() as never));
        await answer();
        onWatchReply(PEER, { op: "denied", reason: "kicked" });
        release();
        await clock.tickAsync(1000, 50);
        const v = await viewerOf(PEER);
        assert.equal(v?.status, "error");
        assert.ok(!v?.stream);
    });

    test("tentar de novo depois do aviso de 45 s: para a anterior antes de pedir", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        await answer();
        pc.setConnectionState("connected");
        await clock.tickAsync(46_000, 500);
        watch(PEER);
        assert.equal(pc.connectionState, "closed");
        assert.deepEqual(watchOps(), ["start", "stop", "start"]);
    });

    test("o servidor lotou e quem transmite manda direto, antes de qualquer resposta: o stream entra, e a espera pelo servidor acaba", async t => {
        const clock = useFakeClock(t);
        watch(PEER);
        serverReply();
        const pc = await nextOffer(clock, 1);
        const { stream, fake } = incomingStream();
        receiveOn(direct, fake, { framesDecoded: 1 });
        onPeerStream(PEER, stream, { kind: STREAM_KIND_SCREEN });
        assert.equal(pc.connectionState, "closed");
        await clock.tickAsync(60_000, 500);
        const v = await viewerOf(PEER);
        assert.deepEqual([v?.status, v?.error ?? null, offers().length], ["playing", null, 1]);
        assert.ok(v!.stream === stream);
    });

    test("quem transmite passa a mandar direto: o stream direto entra e a conexao do servidor fecha", async t => {
        const { clock, pc } = await playing(t);
        const { stream, fake } = incomingStream();
        receiveOn(direct, fake, { framesDecoded: 1 });
        onPeerStream(PEER, stream, { kind: STREAM_KIND_SCREEN });
        assert.equal(pc.connectionState, "closed");
        await clock.tickAsync(150, 50);
        const v = await viewerOf(PEER);
        assert.equal(v?.status, "playing");
        assert.ok(v!.stream === stream);
    });
});
