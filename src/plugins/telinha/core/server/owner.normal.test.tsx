/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O pacote NORMAL (sem a live pelo servidor), no Windows e com um amigo que manda o endereco: a lista e a entrega
// (core/server/owner.ts) nao existem, nada e mandado nem guardado, e a barra e a pagina do plugin ficam como sempre. A parte
// que funciona esta em owner.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/owner.normal.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { probeLocalCaps } from "@plugins/telinha/core/codec";
import { rt } from "@plugins/telinha/core/context";
import { startSession, stopSession } from "@plugins/telinha/core/session";
import { settings } from "@plugins/telinha/settings";
import { VoiceBar } from "@plugins/telinha/ui/VoiceBar";
import { eventually } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { act, render, settle } from "@test/fakes/render";
import { type FakeRoom, trystero } from "@test/fakes/trystero";
import { FRIEND_ID, joinVoice, ME_ID, pluginSettings, RelationshipStore, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, installWebRtc, rtpCapabilities, type WebRtcEnv } from "@test/fakes/webrtc";
import { onWindows, serverAddress } from "@test/helpers/server-owner";
import { hello, presence } from "@test/helpers/wpa-session";

import { deliverServerAddress, openServerList } from "./owner";

const ADDRESS = serverAddress(1);
const H265: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST" };
let room: FakeRoom;
let rtc: WebRtcEnv;
let native: NativeEnv;
let restoreUserAgent: () => void;

before(async () => {
    restoreUserAgent = onWindows();
    // um PC que abre H.265: o pacote normal assiste pelo servidor, e a acao "server" existe
    rtc = installWebRtc();
    rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: [...DEFAULT_VIDEO_CODECS, H265] };
    rtc.mediaCapabilities.hwDecode = ["42001f", "h265"];
    native = installNative();
    await probeLocalCaps();
    startSession();
    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    room = await eventually(() => trystero.lastRoom);
    await eventually(() => rt.serverAction);
    RelationshipStore.setFriends(FRIEND_ID);
    await room.connectPeer("peerAmigo1", { hello: hello(FRIEND_ID, "amigo") });
    room.receive("presence", presence(FRIEND_ID, "amigo", { caps: { h264HwDecode: false, server: 1 } }), "peerAmigo1");
    rt.peers.get("peerAmigo1")!.identity = "verified";
});

after(() => {
    stopSession();
    native.restore();
    rtc.restore();
    restoreUserAgent();
});

test("a pagina do plugin nao mostra nenhuma opcao da live pelo servidor, mesmo com ela salva ligada", () => {
    pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
    for (const key of ["liveServer", "liveServerAddress", "liveServerList"] as const) assert.equal(settings.def[key].hidden(), true, key);
});

test("o endereco que um amigo manda nao e guardado, e a barra fica igual", async () => {
    pluginSettings.load();
    const { container } = render(<VoiceBar />);
    await settle();
    const before = container.innerHTML;
    assert.ok(before);
    act(() => void room.receive("server", { op: "address", address: ADDRESS }, "peerAmigo1"));
    assert.equal(pluginSettings.get("liveServerAddress"), "");
    assert.deepEqual(pluginSettings.get("liveServerInfo"), { via: "direct" });
    act(() => pluginSettings.load({ liveServerAddress: ADDRESS, liveServerInfo: { via: "direct", dono: { id: FRIEND_ID, nome: "Ana" } } }));
    assert.equal(container.innerHTML, before, "nem com ele salvo por um build de teste");
});

test("nada e entregue, e a lista nao abre cano nenhum", async () => {
    pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS, liveServerInfo: { via: "direct", liberados: { conta: ME_ID, ids: [FRIEND_ID] } } });
    deliverServerAddress();
    assert.equal(room.sentOn("server").length, 0);
    const list = openServerList(ADDRESS);
    await settle();
    assert.equal((list.getState().status as { motivo?: string; }).motivo, "semResposta");
    list.close();
});
