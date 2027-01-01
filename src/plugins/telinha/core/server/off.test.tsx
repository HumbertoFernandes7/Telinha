/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O plugin inteiro (index.tsx) no pacote NORMAL, com a live pelo servidor desligada, o padrao: quem nao liga a opcao nao pode
// notar que ela existe. A live direta e igual a de onde a funcao nao existe (fora do Windows), e assistir continua funcionando
// nos dois. A tela de transmitir esta em ui/SourcePickerModal.server.test.tsx; a barra e a pagina, em owner.normal.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/off.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { stopStreaming, watch } from "@plugins/telinha/actions";
import { rt } from "@plugins/telinha/core/context";
import plugin from "@plugins/telinha/index";
import { ACTION_SERVER } from "@plugins/telinha/protocol";
import { eventually } from "@test/fakes/clock";
import { installNative } from "@test/fakes/native";
import { installRelays } from "@test/fakes/relays";
import { settle } from "@test/fakes/render";
import { trystero } from "@test/fakes/trystero";
import { FRIEND_ID, joinVoice, pluginSettings, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, installWebRtc, rtpCapabilities } from "@test/fakes/webrtc";
import { onWindows, serverAddress } from "@test/helpers/server-owner";
import { friendArrives, goLive } from "@test/helpers/wpc-session";

import { SERVER_START_ERRORS } from "./availability";

const LINUX = "Mozilla/5.0 (X11; Linux x86_64) discord/1.0";
const H265: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST" };
/** os natives do programa da live e do servidor, e a verificacao que baixa o programa */
const SERVER_NATIVES = ["startLive", "readLive", "waitLive", "sendLive", "stopLive", "liveServerCall", "updateCheck"];

/** O plugin ligado, numa call com um amigo que esta transmitindo; este PC abre H.265. No fim do teste, para tudo. */
async function inCall(t: TestContext, userAgent?: string) {
    const restoreUserAgent = onWindows(userAgent);
    const rtc = installWebRtc();
    rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: [...DEFAULT_VIDEO_CODECS, H265] };
    rtc.mediaCapabilities.hwDecode = ["42001f", "h265"];
    const native = installNative();
    // sem o programa, como quem veio da 0.4.19: quem nao o usa nao pode sentir falta dele
    native.addon!.updateStatus = async () => ({ phase: "up-to-date", optionalMissing: [{ name: "telinha-live.exe", reason: "missing", warning: "", tries: 0, gaveUp: false }] });
    const relays = installRelays();
    t.after(() => {
        plugin.stop();
        pluginSettings.reset();
        relays.restore();
        native.restore();
        rtc.restore();
        restoreUserAgent();
    });
    // sem placa de video de mentira, so o VP9 transmite
    pluginSettings.load({ codec: "vp9", liveServerAddress: serverAddress() });
    const rooms = trystero.rooms.length;
    plugin.start();
    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    const room = await eventually(() => trystero.rooms.length > rooms && (rt.room as unknown) === trystero.lastRoom && trystero.lastRoom);
    await eventually(() => rt.serverAction);
    await friendArrives(room, "peerA", { streaming: true });
    return { rtc, native, relays, room };
}

test("a live direta e a mesma de onde a funcao nao existe: nenhum programa, relay, canal ou verificacao, nem outro passo", async t => {
    const live = async (userAgent?: string) => {
        let seen: unknown;
        await t.test(userAgent ? "fora do Windows" : "Windows", async t => {
            const { rtc, native, relays, room } = await inCall(t, userAgent);
            native.calls.length = 0;
            await goLive();
            const { info, server } = rt.local!;
            const steps = native.calls.map(c => c.name);
            stopStreaming();
            await settle();

            assert.equal(server, undefined);
            assert.deepEqual(native.calls.map(c => c.name).filter(name => SERVER_NATIVES.includes(name)), []);
            assert.equal(relays.sockets.length, 0);
            assert.equal(room.sentOn(ACTION_SERVER).length, 0);
            assert.equal(rtc.mediaDevices.displayMediaCalls.length, 1);
            seen = { info, steps };
        });
        return seen;
    };
    const windows = await live();
    assert.ok(windows);
    assert.deepEqual(windows, await live(LINUX));
});

test("um \"pelo servidor\" que chegue com a opcao desligada e recusado, sem abrir nada", async t => {
    const { native, relays } = await inCall(t);
    native.calls.length = 0;
    await assert.rejects(goLive({ via: "server" }), { message: SERVER_START_ERRORS.noReply });
    assert.equal(rt.local, null);
    assert.deepEqual(native.calls, []);
    assert.equal(relays.sockets.length, 0);
});

for (const [name, userAgent] of [["no Windows", undefined], ["fora do Windows", LINUX]] as const) {
    test(`assistir a uma live que vem pelo servidor continua funcionando ${name}, sem a opcao`, async t => {
        const { relays, room } = await inCall(t, userAgent);
        assert.equal(room.sentOn("presence", "peerA").at(-1)!.data.caps.server, 1, "e assim que quem transmite sabe que pode mandar");
        watch("peerA");
        room.receive("watch", { op: "server", live: "0123456789abcdef", audio: false }, "peerA");
        await eventually(() => room.sentOn(ACTION_SERVER, "peerA").length);
        assert.equal(room.sentOn(ACTION_SERVER, "peerA")[0].data.op, "offer");
        assert.equal(relays.sockets.length, 0);
    });
}
