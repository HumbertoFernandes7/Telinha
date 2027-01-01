/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A live pelo servidor no plugin inteiro (index.tsx), no build de teste: o start entrega o cano ate o servidor, e o "Copiar
// diagnóstico" ganha a linha dela. No build publicado nada disso aparece (index.test.tsx).
// Rodar:  pnpm test:file src/plugins/telinha/index.server.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { test } from "node:test";

import { askAvailability, openServerLink, setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { installNative } from "@test/fakes/native";
import { fireEvent, render, screen, waitFor } from "@test/fakes/render";
import { clipboard, pluginSettings } from "@test/fakes/vencord";
import { installWebRtc } from "@test/fakes/webrtc";

import plugin from "./index";

const ADDRESS = "http://127.0.0.1:8787#segredo";

test("o start liga o \"Enviar por\" ao servidor, e o diagnostico diz da live sem o endereco", async t => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0" });
    const rtc = installWebRtc();
    const native = installNative({
        liveServerCall: async (_port: number, _token: string, body: string) => ({ status: 200, body: JSON.stringify({ v: 1, n: JSON.parse(body).n, op: "estado", live: "", max: 5, tetoKbps: 20_000 }) })
    });
    pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
    t.after(() => {
        plugin.stop();
        setServerLinkOpener(null);
        native.restore();
        rtc.restore();
    });

    assert.equal(openServerLink(true, ADDRESS), null, "antes do start");
    plugin.start();
    assert.equal(await askAvailability(openServerLink(true, ADDRESS)!), "free");

    render(<>{plugin.settingsAboutComponent!({})}</>);
    fireEvent.click(screen.getByRole("button", { name: "Copiar diagnóstico" }));
    await waitFor(() => assert.equal(clipboard.length, 1));
    assert.match(clipboard[0], /\nlive pelo servidor: opção ligada; endereço preenchido: sim; programa: não abriu nesta partida; última leitura: nenhuma\n\n/);
    assert.ok(!clipboard[0].includes("segredo"));
});
