/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Build de teste num PC sem H.265: quem transmite pelo servidor tambem registra a acao "server". Arquivo proprio porque
// TEST_SERVER e lido ao carregar o modulo (por isso os import() depois de definir o global).
// Rodar:  pnpm test:file src/plugins/telinha/core/server/session.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { test } from "node:test";

import type { LocalCapture } from "@plugins/telinha/core/context";

test("PC sem H.265: a acao \"server\" existe e a oferta chega a quem transmite", async () => {
    (globalThis as { TELINHA_TEST_SERVER?: boolean; }).TELINHA_TEST_SERVER = true;
    const { getLocalCaps, probeLocalCaps } = await import("@plugins/telinha/core/codec");
    const { rt } = await import("@plugins/telinha/core/context");
    const { startSession, stopSession } = await import("@plugins/telinha/core/session");
    const { ACTION_SERVER } = await import("@plugins/telinha/protocol");
    const { eventually } = await import("@test/fakes/clock");
    const { installNative } = await import("@test/fakes/native");
    const { trystero } = await import("@test/fakes/trystero");
    const { FRIEND_ID, joinVoice, pluginSettings, VOICE_CHANNEL_ID } = await import("@test/fakes/vencord");
    const { installWebRtc } = await import("@test/fakes/webrtc");
    const { hello } = await import("@test/helpers/wpa-session");
    const { setServerHandlers } = await import("./wire");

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
        setServerHandlers({ host: (_, msg) => offers.push(msg.n) });
        rt.local = { viewers: new Set(["peerAmigo1"]), server: { live: "0123456789abcdef" } } as unknown as LocalCapture;
        room.receive(ACTION_SERVER, { op: "offer", live: "0123456789abcdef", n: 1, sdp: "v=0" }, "peerAmigo1");
        assert.deepEqual(offers, [1]);
    } finally {
        setServerHandlers({ host: undefined });
        rt.local = null;
        stopSession();
        pluginSettings.reset();
        native.restore();
        rtc.restore();
    }
});
