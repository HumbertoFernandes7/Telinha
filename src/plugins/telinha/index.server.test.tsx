/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A live pelo servidor no plugin inteiro (index.tsx), no build de teste: o start entrega o cano ate o servidor, os relays so
// abrem para quem vai transmitir por ele, e o "Copiar diagnóstico" ganha a linha dela. O pacote normal com a opcao desligada
// esta em core/server/off.test.tsx, e com o servidor do Telinha (flags.ts → PROJECT_SERVER) em index.project.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/index.server.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { startStreaming, watch } from "@plugins/telinha/actions";
import { getLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { askAvailability, openServerLink, setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { setRendezvous } from "@plugins/telinha/core/server/channel";
import { settings } from "@plugins/telinha/settings";
import { eventually, flushPromises, useFakeClock } from "@test/fakes/clock";
import { installNative } from "@test/fakes/native";
import { installRelays } from "@test/fakes/relays";
import { fireEvent, render, screen, waitFor } from "@test/fakes/render";
import { trystero } from "@test/fakes/trystero";
import { clipboard, dataStoreData, FRIEND_ID, joinVoice, ME_ID, pluginSettings, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { installWebRtc } from "@test/fakes/webrtc";
import { envelope, FakeLiveRelay } from "@test/helpers/live-relay";
import { friendArrives } from "@test/helpers/wpc-session";

import plugin from "./index";

const ADDRESS = "http://127.0.0.1:8787#segredo";
const STATE = { v: 1, op: "estado", live: "", max: 5, tetoKbps: 20_000 };

/** O plugin parado, com o Windows, o WebRTC e a parte nativa falsos; no fim do teste, para tudo. */
function setup(t: TestContext) {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0" });
    const rtc = installWebRtc();
    const native = installNative({
        liveServerCall: async (_port: number, _token: string, body: string) => ({ status: 200, body: JSON.stringify({ ...STATE, n: JSON.parse(body).n }) })
    });
    t.after(() => {
        plugin.stop();
        setServerLinkOpener(null);
        setRendezvous(null);
        native.restore();
        rtc.restore();
    });
}

test("o start liga o \"Enviar por\" ao servidor, e o diagnostico diz da live sem o endereco", async t => {
    setup(t);
    pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });

    assert.equal(openServerLink(true, ADDRESS), null, "antes do start");
    plugin.start();
    assert.equal(await askAvailability(openServerLink(true, ADDRESS)!), "free");
    // o endereco publicado vai pelo canal de dados
    assert.ok(openServerLink(true, envelope.servidor.endereco));

    render(<>{plugin.settingsAboutComponent!({})}</>);
    fireEvent.click(screen.getByRole("button", { name: "Copiar diagnóstico" }));
    await waitFor(() => assert.equal(clipboard.length, 1));
    assert.match(clipboard[0], /\nlive pelo servidor: opção ligada; endereço preenchido: sim; programa: não abriu nesta partida; última leitura: nenhuma\n\n/);
    assert.ok(!clipboard[0].includes("segredo"));
});

test("os relays so abrem para quem vai transmitir pelo servidor: com a opcao desligada, ou so assistindo, nenhum", async t => {
    setup(t);
    const relays = installRelays();
    t.after(() => relays.restore());
    const server = new FakeLiveRelay();
    server.answer = ({ n }) => ({ ...STATE, n });
    server.serve(relays);
    dataStoreData.set("telinha-identity-tokens-v1", { [ME_ID]: { idToken: "prova", expiresAt: Date.now() + 3_600_000, fingerprint: (await getLocalCertificate()).fingerprint } });
    pluginSettings.load({ liveServer: false, liveServerAddress: envelope.servidor.endereco });
    plugin.start();
    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    const room = await eventually(() => trystero.lastRoom);
    await friendArrives(room, "peerA", { streaming: true });

    // assiste a uma live que vem pelo servidor, com a opcao desligada e depois ligada
    for (const [i, liveServer] of [false, true].entries()) {
        pluginSettings.set("liveServer", liveServer);
        watch("peerA");
        room.receive("watch", { op: "server", live: `000000000000000${i}`, audio: false }, "peerA");
        await eventually(() => room.sentOn("server", "peerA").length > i);
        assert.equal(relays.sockets.length, 0, `assistindo, opção ${liveServer}`);
    }

    // desligada: nem a tela de transmitir pergunta, nem um "pelo servidor" que ficou escolhido passa
    pluginSettings.set("liveServer", false);
    assert.equal(openServerLink(settings.store.liveServer, settings.store.liveServerAddress), null);
    await assert.rejects(startStreaming({ source: { id: "screen:0:0", name: "Tela", kind: "screen" }, quality: "1080p60", withAudio: false, access: "all", via: "server" }));
    assert.equal(relays.sockets.length, 0);

    // ligada: a tela de transmitir pergunta, e so entao
    pluginSettings.set("liveServer", true);
    assert.equal(await askAvailability(openServerLink(settings.store.liveServer, settings.store.liveServerAddress)!), "free");
    assert.deepEqual(relays.all.map(relay => relay.sockets.length), relays.all.map(() => 1));
});

test("sem servidor do Telinha: nada diz que a pessoa usou, e quem nao tem endereco fica como sempre", async t => {
    setup(t);
    const relays = installRelays();
    t.after(() => relays.restore());
    joinVoice(null);
    dataStoreData.set("telinha-identity-tokens-v1", { [ME_ID]: { idToken: "prova", expiresAt: Date.now() + 3_600_000, fingerprint: (await getLocalCertificate()).fingerprint } });
    pluginSettings.load({ liveServer: true });
    const clock = useFakeClock(t, { startEpoch: Date.now() });
    plugin.start();
    await clock.tickAsync(2 * 24 * 60 * 60_000, 10 * 60_000);
    // a prova guardada e a cifra correm fora do relogio falso
    for (let i = 0; i < 50; i++) await flushPromises();
    assert.equal(relays.sockets.length, 0);
    assert.equal(dataStoreData.has("telinha-server-usage-v1"), false);

    assert.equal(openServerLink(true, ""), null, "\"Enviar por\" nao aparece");
    const { container } = render(settings.def.liveServerList.component());
    assert.equal(container.innerHTML, "");
    assert.equal(settings.def.liveServerAddress.description, "Chega sozinho quando o dono do servidor libera você. Não é segredo: quem não está na lista não usa.");
});
