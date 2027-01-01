/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes dos contratos da live pelo servidor: as mensagens entre os Telinhas (protocol.ts, passo 12), a conferencia e a
// entrega delas (wire.ts) dentro de uma sala falsa, e caps.server na presenca.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/wire.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, describe, mock, test } from "node:test";

import { getLocalCaps, probeLocalCaps } from "@plugins/telinha/core/codec";
import { type LocalCapture, rt } from "@plugins/telinha/core/context";
import { selfPresence } from "@plugins/telinha/core/presence";
import { startSession, stopSession } from "@plugins/telinha/core/session";
import {
    ACTION_SERVER, isPresenceMessage, parseServerMessage, parseWatchReply, type PresenceMessage, PROTOCOL_VERSION, sanitizePresence, SERVER_ERROR_REASONS,
    SERVER_MAX_SDP_CHARS
} from "@plugins/telinha/protocol";
import { eventually } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { type FakeRoom, trystero } from "@test/fakes/trystero";
import { FRIEND_ID, joinVoice, OTHER_ID, pluginSettings, RelationshipStore, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, installWebRtc, rtpCapabilities, type WebRtcEnv } from "@test/fakes/webrtc";
import { hello, logged, logMark, macrotask, presence } from "@test/helpers/wpa-session";

import { checkEarlyAddresses, SERVER_OFFER_INTERVAL_MS, setServerHandlers } from "./wire";

const LIVE = "0123456789abcdef";
const OTHER_LIVE = "fedcba9876543210";
const ADDRESS = "TL1-" + "Ab_-".repeat(12);
const OFFER = { op: "offer", live: LIVE, n: 1, sdp: "v=0" };
const H265_MAIN: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST" };

describe("mensagens da acao \"server\"", () => {
    test("cada tipo bom passa so com os campos conhecidos", () => {
        assert.deepEqual(parseServerMessage({ ...OFFER, idToken: "a.b.c", x: 1 }), { ...OFFER, idToken: "a.b.c" });
        assert.deepEqual(parseServerMessage({ ...OFFER, idToken: "t".repeat(8193) }), OFFER, "token grande demais fica de fora");
        assert.deepEqual(parseServerMessage({ op: "answer", live: LIVE, n: 1_000_000, sdp: "v=0", x: 1 }), { op: "answer", live: LIVE, n: 1_000_000, sdp: "v=0" });
        assert.deepEqual(parseServerMessage({ op: "waiting", live: LIVE, n: 2, owner: FRIEND_ID }), { op: "waiting", live: LIVE, n: 2, owner: FRIEND_ID });
        for (const reason of SERVER_ERROR_REASONS) assert.equal((parseServerMessage({ op: "error", live: LIVE, n: 1, reason }) as { reason: string; }).reason, reason);
        assert.deepEqual(parseServerMessage({ op: "error", live: LIVE, n: 1, reason: "weak", mbps: 12, owner: FRIEND_ID }), { op: "error", live: LIVE, n: 1, reason: "weak", owner: FRIEND_ID, mbps: 12 });
        assert.deepEqual(parseServerMessage({ op: "error", live: LIVE, n: 1, reason: "novo", mbps: -1, owner: "x" }), { op: "error", live: LIVE, n: 1, reason: "server" });
        assert.deepEqual(parseServerMessage({ op: "address", address: ADDRESS, x: 1 }), { op: "address", address: ADDRESS });
    });

    test("mbps so entre 0 e 1000", () => {
        const error = { op: "error", live: LIVE, n: 1, reason: "weak" };
        assert.deepEqual(parseServerMessage({ ...error, mbps: 1000 }), { ...error, mbps: 1000 });
        for (const mbps of [1001, Infinity, 0]) assert.deepEqual(parseServerMessage({ ...error, mbps }), error);
    });

    test("torta, grande, n invalido ou live fora do formato: nada", () => {
        const bad: unknown[] = [
            null, "offer", [], {}, { ...OFFER, op: "outra" },
            ...[undefined, 0, 1_000_001, 1.5, "1", NaN].map(n => ({ ...OFFER, n })),
            ...[undefined, "0123", LIVE.toUpperCase(), LIVE + "0", 5].map(live => ({ ...OFFER, live })),
            ...[undefined, "", 1, "s".repeat(SERVER_MAX_SDP_CHARS + 1)].map(sdp => ({ ...OFFER, sdp })),
            { op: "answer", live: LIVE, n: 1 }, { op: "waiting", live: LIVE, n: 1 }, { op: "waiting", live: LIVE, n: 1, owner: "eu" },
            { op: "address" }, { op: "address", address: ADDRESS + "x" }, { op: "address", address: ADDRESS.slice(0, -1) },
            { op: "address", address: "http://127.0.0.1:8787#segredo" }
        ];
        for (const [i, msg] of bad.entries()) assert.equal(parseServerMessage(msg), null, `caso ${i}`);
        assert.notEqual(parseServerMessage({ ...OFFER, sdp: "s".repeat(SERVER_MAX_SDP_CHARS) }), null);
    });

    test("resposta { op: \"server\" } da acao watch e o motivo noh265", () => {
        assert.deepEqual(parseWatchReply({ op: "server", live: LIVE, audio: false, x: 1 }), { op: "server", live: LIVE, audio: false });
        for (const bad of [{ op: "server", live: LIVE }, { op: "server", live: "x", audio: true }, { op: "server", audio: true }]) assert.equal(parseWatchReply(bad), null);
        assert.deepEqual(parseWatchReply({ op: "denied", reason: "noh265" }), { op: "denied", reason: "noh265" });
    });

    test("presenca com caps.server: valida, so o valor 1 passa", () => {
        const base = { v: PROTOCOL_VERSION, discordUserId: FRIEND_ID, username: "amigo", streaming: false };
        const msg = { ...base, caps: { h264HwDecode: true, server: 1 } } as PresenceMessage;
        assert.equal(isPresenceMessage(msg), true);
        assert.deepEqual(sanitizePresence(msg).caps, { h264HwDecode: true, server: 1 });
        for (const server of [true, "1", 2]) assert.deepEqual(sanitizePresence({ ...base, caps: { h264HwDecode: true, server } } as unknown as PresenceMessage).caps, { h264HwDecode: true });
    });

    test("presenca nova lida por uma versao antiga (sem o campo server): o resto sai igual", () => {
        const base = { v: PROTOCOL_VERSION, discordUserId: FRIEND_ID, username: "amigo", streaming: true, caps: { h264HwDecode: true, h265HwDecode: true } } as PresenceMessage;
        const msg = { ...base, caps: { ...base.caps, server: 1 as const } };
        assert.equal(isPresenceMessage(msg), true);
        const seen = sanitizePresence(msg);
        const { server, ...caps } = seen.caps;
        assert.equal(server, 1);
        assert.equal(JSON.stringify({ ...seen, caps }), JSON.stringify(sanitizePresence(base)));
    });
});

describe("dentro da sala", () => {
    let rtc: WebRtcEnv;
    let native: NativeEnv;
    let room: FakeRoom;
    const offers: [string, number][] = [];
    const received: [string, string][] = [];
    const server = { live: LIVE } as LocalCapture["server"];

    before(async () => {
        rtc = installWebRtc();
        rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: [...DEFAULT_VIDEO_CODECS, H265_MAIN] };
        rtc.mediaCapabilities.hwDecode = ["42001f", "h265"];
        native = installNative();
        trystero.reset();
        RelationshipStore.setFriends(FRIEND_ID);
        await probeLocalCaps();
        startSession();
        joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID, OTHER_ID] });
        room = await eventually(() => trystero.lastRoom);
        await eventually(() => (rt.room as unknown) === room);
        await room.connectPeer("peerAmigo1", { hello: hello(FRIEND_ID, "amigo") });
        await room.connectPeer("peerOutro1", { hello: hello(OTHER_ID, "outro") });
        setServerHandlers({ host: (peerId, msg) => offers.push([peerId, msg.n]) });
        setServerHandlers({ viewer: (peerId, msg) => received.push([peerId, msg.op]) });
    });

    after(() => {
        setServerHandlers({ host: undefined, viewer: undefined });
        rt.local = null;
        stopSession();
        pluginSettings.reset();
        RelationshipStore.setFriends();
        native.restore();
        rtc.restore();
    });

    test("quem sabe receber registra a acao e anuncia caps.server; sem a parte nativa a presenca e a de antes", () => {
        assert.equal(getLocalCaps().h265HwDecode, true);
        assert.equal(room.actions.has(ACTION_SERVER), true);
        const now = selfPresence();
        assert.equal(now.caps.server, 1);
        native.restore();
        const old = selfPresence();
        native = installNative();
        const { server: _, ...caps } = now.caps;
        assert.equal(JSON.stringify(old), JSON.stringify({ ...now, caps }), "fora caps.server, igual byte a byte");
    });

    test("oferta: so de quem assiste a esta live, uma a cada 800 ms e n sempre maior", () => {
        let clock = 1_000_000;
        const now = mock.method(performance, "now", () => clock);
        try {
            const send = (n: number, live = LIVE, from = "peerAmigo1") => room.receive(ACTION_SERVER, { ...OFFER, n, live }, from);
            send(1);
            rt.local = { viewers: new Set(["peerAmigo1"]) } as unknown as LocalCapture;
            send(2);
            assert.deepEqual(offers, [], "sem live, ou live direta");
            rt.local.server = server;
            send(3, OTHER_LIVE);
            send(3, LIVE, "peerOutro1");
            send(3, LIVE, "desconhecido");
            assert.deepEqual(offers, [], "live errada, quem nao assiste, quem nao esta na sala");
            send(5);
            clock += SERVER_OFFER_INTERVAL_MS - 1;
            send(6);
            clock += 1;
            send(5);
            send(4);
            send(6);
            assert.deepEqual(offers, [["peerAmigo1", 5], ["peerAmigo1", 6]]);
            clock += SERVER_OFFER_INTERVAL_MS;
            rt.local.server = { live: OTHER_LIVE } as LocalCapture["server"];
            send(1, OTHER_LIVE);
            assert.deepEqual(offers.at(-1), ["peerAmigo1", 1], "outra live recomeca o n");
        } finally {
            now.mock.restore();
            rt.local = null;
        }
    });

    test("oferta 1 s depois da anterior passa, mesmo com o relogio do PC voltando", () => {
        let clock = 5_000_000;
        const now = mock.method(performance, "now", () => clock);
        mock.timers.enable({ apis: ["Date"], now: 9_000_000 });
        rt.local = { viewers: new Set(["peerAmigo1"]), server: { live: "00000000000000aa" } } as unknown as LocalCapture;
        offers.length = 0;
        try {
            room.receive(ACTION_SERVER, { ...OFFER, live: "00000000000000aa", n: 1 }, "peerAmigo1");
            mock.timers.setTime(1_000);
            clock += 1000;
            room.receive(ACTION_SERVER, { ...OFFER, live: "00000000000000aa", n: 2 }, "peerAmigo1");
            assert.deepEqual(offers, [["peerAmigo1", 1], ["peerAmigo1", 2]]);
        } finally {
            mock.timers.reset();
            now.mock.restore();
            rt.local = null;
        }
    });

    test("oferta de peer incompativel ou falso: descartada", () => {
        const entry = rt.peers.get("peerAmigo1")!;
        const { identity } = entry;
        rt.local = { viewers: new Set(["peerAmigo1"]), server: { live: "00000000000000bb" } } as unknown as LocalCapture;
        offers.length = 0;
        let clock = 8_000_000;
        const now = mock.method(performance, "now", () => clock);
        const send = (n: number) => {
            clock += SERVER_OFFER_INTERVAL_MS;
            room.receive(ACTION_SERVER, { ...OFFER, live: "00000000000000bb", n }, "peerAmigo1");
        };
        try {
            entry.incompatible = true;
            send(1);
            entry.incompatible = false;
            entry.identity = "invalid";
            send(2);
            assert.deepEqual(offers, []);
            entry.identity = identity;
            send(3);
            assert.deepEqual(offers, [["peerAmigo1", 3]]);
        } finally {
            entry.incompatible = false;
            entry.identity = identity;
            now.mock.restore();
            rt.local = null;
        }
    });

    test("answer/error/waiting e { op: \"server\" }: so de quem pedimos para assistir", () => {
        const answer = { op: "answer", live: LIVE, n: 1, sdp: "v=0" };
        const reply = { op: "server", live: LIVE, audio: true };
        room.receive(ACTION_SERVER, answer, "peerAmigo1");
        room.receive("watch", reply, "peerAmigo1");
        assert.deepEqual(received, []);
        const viewer = { peerId: "peerAmigo1", status: "connecting" } as never;
        rt.viewing.set("peerAmigo1", viewer);
        try {
            room.receive(ACTION_SERVER, answer, "peerAmigo1");
            room.receive("watch", reply, "peerAmigo1");
            assert.deepEqual(received.splice(0), [["peerAmigo1", "answer"], ["peerAmigo1", "server"]]);
            assert.equal((viewer as { awaitingApproval?: boolean; }).awaitingApproval, undefined, "\"server\" nao vira \"esperando aprovacao\"");
        } finally {
            rt.viewing.delete("peerAmigo1");
        }
    });

    test("endereco: so de amigo com a identidade verificada", () => {
        const msg = { op: "address", address: ADDRESS };
        const amigo = rt.peers.get("peerAmigo1")!;
        const outro = rt.peers.get("peerOutro1")!;
        room.receive(ACTION_SERVER, msg, "peerAmigo1");
        outro.identity = "verified";
        room.receive(ACTION_SERVER, msg, "peerOutro1");
        assert.deepEqual(received, [], "sem identidade, ou sem amizade");
        amigo.identity = "verified";
        room.receive(ACTION_SERVER, msg, "peerAmigo1");
        assert.deepEqual(received.splice(0), [["peerAmigo1", "address"]]);
        const { isFriend } = RelationshipStore;
        RelationshipStore.isFriend = () => {
            throw new Error("store quebrado");
        };
        try {
            room.receive(ACTION_SERVER, msg, "peerAmigo1");
            assert.deepEqual(received, []);
        } finally {
            RelationshipStore.isFriend = isFriend;
        }
    });

    test("endereco antes da prova do dono: espera, e vale quando ele e amigo com a identidade verificada; o de quem nao prova, nunca", () => {
        const amigo = rt.peers.get("peerAmigo1")!;
        const outro = rt.peers.get("peerOutro1")!;
        amigo.identity = "pending";
        outro.identity = "invalid";
        for (const peerId of ["peerAmigo1", "peerAmigo1", "peerOutro1"]) room.receive(ACTION_SERVER, { op: "address", address: ADDRESS }, peerId);
        checkEarlyAddresses();
        amigo.identity = "unverified";
        checkEarlyAddresses();
        assert.deepEqual(received, []);
        amigo.identity = "verified";
        amigo.admitted = false;
        checkEarlyAddresses();
        amigo.admitted = true;
        assert.deepEqual(received, [], "nao admitido");
        checkEarlyAddresses();
        checkEarlyAddresses();
        assert.deepEqual(received.splice(0), [["peerAmigo1", "address"]], "uma vez so");

        outro.identity = "verified";
        checkEarlyAddresses();
        assert.deepEqual(received, [], "verificado, mas nao e amigo");
        const { isFriend } = RelationshipStore;
        RelationshipStore.isFriend = () => true;
        try {
            checkEarlyAddresses();
            assert.deepEqual(received.splice(0), [["peerOutro1", "address"]], "viraram amigos no meio da call");
        } finally {
            RelationshipStore.isFriend = isFriend;
        }

        // o que esperava ja foi passado por outro mais novo
        amigo.identity = "pending";
        room.receive(ACTION_SERVER, { op: "address", address: ADDRESS }, "peerAmigo1");
        amigo.identity = "verified";
        room.receive(ACTION_SERVER, { op: "address", address: ADDRESS }, "peerAmigo1");
        checkEarlyAddresses();
        assert.deepEqual(received.splice(0), [["peerAmigo1", "address"]]);
    });

    test("mensagem torta, peer nao admitido ou handler que lanca: nada sai do handler", async () => {
        const mark = logMark();
        room.receive(ACTION_SERVER, { op: "offer" }, "peerAmigo1");
        assert.equal(logged(/Mensagem "server" inválida/, mark).length, 1);
        const entry = rt.peers.get("peerAmigo1")!;
        entry.admitted = false;
        room.receive(ACTION_SERVER, { op: "offer" }, "peerAmigo1");
        entry.admitted = true;
        room.receive("presence", presence(FRIEND_ID, "amigo"), "peerAmigo1");
        await macrotask();
        setServerHandlers({
            viewer: () => {
                throw new Error(`falhou em ${ADDRESS}`);
            }
        });
        room.receive(ACTION_SERVER, { op: "address", address: ADDRESS }, "peerAmigo1");
        assert.deepEqual(logged(/ignorada:/, mark).map(e => e.msg.includes(ADDRESS)), [false]);
    });
});
