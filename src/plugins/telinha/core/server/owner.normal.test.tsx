/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O pacote NORMAL com a live pelo servidor desligada (o padrao), na call com um amigo: nada e entregue nem aberto
// (core/server/owner.ts), e a barra e a pagina do plugin ficam como sempre, ate alguem liberar esta pessoa. Com a opcao
// ligada, em owner.test.ts.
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

import { setServerLinkOpener } from "./availability";
import { deliverServerAddress } from "./owner";

const ADDRESS = serverAddress(1);
const H265: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST" };
let room: FakeRoom;
let rtc: WebRtcEnv;
let native: NativeEnv;
let restoreUserAgent: () => void;
/** os canos ate o servidor */
let opened = 0;

/** Roda fora do Windows, onde a opcao nao existe. */
function onLinux<T>(fn: () => T): T {
    const restore = onWindows("Mozilla/5.0 (X11; Linux x86_64)");
    try {
        return fn();
    } finally {
        restore();
    }
}

before(async () => {
    restoreUserAgent = onWindows();
    setServerLinkOpener(() => {
        opened++;
        return null;
    });
    // um PC que abre H.265, para o amigo mandar o endereco: ele so manda a quem sabe assistir pelo servidor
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
    setServerLinkOpener(null);
    stopSession();
    native.restore();
    rtc.restore();
    restoreUserAgent();
});

test("a pagina do plugin: so a opcao aparece; o endereco e a lista, so com ela ligada; fora do Windows, nada", () => {
    const shown = () => (["liveServer", "liveServerAddress", "liveServerList"] as const).filter(key => !settings.def[key].hidden());
    pluginSettings.load();
    assert.equal(pluginSettings.get("liveServer"), false);
    assert.deepEqual(shown(), ["liveServer"]);
    pluginSettings.load({ liveServerAddress: ADDRESS });
    assert.deepEqual(shown(), ["liveServer"], "nem com o endereco salvo");
    pluginSettings.load({ liveServer: true });
    assert.deepEqual(shown(), ["liveServer", "liveServerAddress", "liveServerList"]);
    assert.deepEqual(onLinux(shown), [], "nem com ela salva ligada");
});

test("desligada, a barra e a mesma de onde a opcao nao existe, e o endereco salvo nao e entregue", async () => {
    pluginSettings.load({ liveServerAddress: ADDRESS, liveServerInfo: { via: "direct", liberados: { conta: ME_ID, ids: [FRIEND_ID] } } });
    const bar = async () => {
        const view = render(<VoiceBar />);
        await settle();
        const html = view.container.innerHTML;
        view.unmount();
        return html;
    };
    const windows = await bar();
    assert.ok(windows);
    const restore = onWindows("Mozilla/5.0 (X11; Linux x86_64)");
    try {
        assert.ok(await bar() === windows);
    } finally {
        restore();
    }
    deliverServerAddress();
    assert.equal(room.sentOn("server").length, 0);
});

test("um amigo libera esta pessoa: a opcao continua desligada e nada abre; fora do Windows, nem o endereco fica", async () => {
    pluginSettings.load();
    const { container } = render(<VoiceBar />);
    await settle();
    const before = container.innerHTML;
    const arrive = () => act(() => void room.receive("server", { op: "address", address: ADDRESS }, "peerAmigo1"));

    onLinux(arrive);
    assert.equal(pluginSettings.get("liveServerAddress"), "");
    assert.deepEqual(pluginSettings.get("liveServerInfo"), { via: "direct" });
    assert.ok(container.innerHTML === before, "a barra fica igual");

    arrive();
    assert.equal(pluginSettings.get("liveServerAddress"), ADDRESS);
    assert.equal(pluginSettings.get("liveServer"), false);
    assert.ok(container.querySelector(".vc-telinha-bar-invite"), "a barra pergunta se quer ligar");
    assert.equal(opened, 0);
});
