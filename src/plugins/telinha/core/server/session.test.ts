/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Pacote normal num PC sem H.265: ele nao assiste pelo servidor, mas pode transmitir por ele, entao tambem registra a acao
// "server". Ate transmitir, nada sai por ela.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/session.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { test } from "node:test";

import { getLocalCaps, probeLocalCaps } from "@plugins/telinha/core/codec";
import { type LocalCapture, rt } from "@plugins/telinha/core/context";
import { startSession, stopSession } from "@plugins/telinha/core/session";
import { ACTION_SERVER } from "@plugins/telinha/protocol";
import { eventually } from "@test/fakes/clock";
import { installNative } from "@test/fakes/native";
import { trystero } from "@test/fakes/trystero";
import { FRIEND_ID, joinVoice, pluginSettings, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { installWebRtc } from "@test/fakes/webrtc";
import { hello } from "@test/helpers/wpa-session";

import { setServerHandlers } from "./wire";

test("PC sem H.265: a acao \"server\" existe, nada sai por ela e a oferta chega a quem transmite", async () => {
    const rtc = installWebRtc();
    const native = installNative();
    const offers: number[] = [];
    try {
        trystero.reset();
        await probeLocalCaps();
        assert.notEqual(getLocalCaps().h265HwDecode, true);
        startSession();
        joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
        const room = await eventually(() => trystero.lastRoom);
        await eventually(() => (rt.room as unknown) === room);
        await room.connectPeer("peerAmigo1", { hello: hello(FRIEND_ID, "amigo") });
        assert.equal(room.actions.has(ACTION_SERVER), true);
        assert.equal(room.sentOn("presence").at(-1)?.data.caps.server, undefined, "e quem transmite sabe que aqui nao abre");
        setServerHandlers({ host: (_, msg) => offers.push(msg.n) });
        rt.local = { viewers: new Set(["peerAmigo1"]), server: { live: "0123456789abcdef" } } as unknown as LocalCapture;
        room.receive(ACTION_SERVER, { op: "offer", live: "0123456789abcdef", n: 1, sdp: "v=0" }, "peerAmigo1");
        assert.deepEqual(offers, [1]);
        assert.equal(room.sentOn(ACTION_SERVER).length, 0);
    } finally {
        setServerHandlers({ host: undefined });
        rt.local = null;
        stopSession();
        pluginSettings.reset();
        native.restore();
        rtc.restore();
    }
});
