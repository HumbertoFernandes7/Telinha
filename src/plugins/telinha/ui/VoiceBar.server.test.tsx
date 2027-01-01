/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do aviso "… liberou você no servidor de live dele" na barra (ui/VoiceBar.tsx), no build de teste. Quando o endereco
// chega e quem pode manda-lo estao em core/server/owner.test.ts; o resto da barra, em VoiceBar.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/ui/VoiceBar.server.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { resetState } from "@plugins/telinha/store";
import { act, fireEvent, render, screen } from "@test/fakes/render";
import { FRIEND_ID, makeUser, ME_ID, pluginSettings, resetVencordFakes, SelectedChannelStore, UserStore, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { onWindows, serverAddress } from "@test/helpers/server-owner";

import { VoiceBar } from "./VoiceBar";

const ADDRESS = serverAddress(1);
const TEXT = "Ana liberou você no servidor de live dele";
const arrive = (address = ADDRESS) => act(() => {
    pluginSettings.set("liveServerAddress", address);
    pluginSettings.set("liveServerInfo", { ...pluginSettings.get("liveServerInfo") as object, dono: { id: FRIEND_ID, nome: "nome antigo", para: ME_ID } });
});
const invite = () => document.querySelector(".vc-telinha-bar-invite");
/** sem entregar o elemento ao assert: na falha ele escreveria a pagina inteira */
const hasInvite = () => invite() !== null;
const button = (name: string) => screen.getByRole("button", { name });

describe("o aviso de que alguem liberou esta pessoa", () => {
    let restoreUserAgent: () => void;

    before(() => {
        restoreUserAgent = onWindows();
    });

    after(() => restoreUserAgent());

    beforeEach(() => {
        resetVencordFakes();
        resetState();
        UserStore.addUsers(makeUser(FRIEND_ID, "ana.b", { globalName: "Ana" }));
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
    });

    test("o endereco chegou com a barra na tela: aparece, com o nome da conta, Ligar, Agora não e o porque na dica", () => {
        const { container } = render(<VoiceBar />);
        const before = container.innerHTML;
        assert.equal(hasInvite(), false);
        arrive();
        assert.equal(invite()?.textContent, `${TEXT}LigarAgora não`);
        assert.equal(invite()?.getAttribute("title"),
            "Aparece \"Enviar por\" na tela de transmitir. Pelo servidor, a imagem sai uma vez só do seu PC. O aparelho de Ana repassa e consegue ver a imagem.");
        invite()!.remove();
        assert.equal(container.innerHTML, before, "o resto da barra e o mesmo");
    });

    test("Ligar: liga a opcao e o aviso some; desligar depois nao o traz de volta", () => {
        render(<VoiceBar />);
        arrive();
        fireEvent.click(button("Ligar"));
        assert.equal(pluginSettings.get("liveServer"), true);
        assert.equal(hasInvite(), false);
        act(() => pluginSettings.set("liveServer", false));
        assert.equal(hasInvite(), false);
    });

    test("Agora não: some com a opcao desligada, e nao volta para este endereco, nem reabrindo o Discord", () => {
        const { unmount } = render(<VoiceBar />);
        arrive();
        fireEvent.click(button("Agora não"));
        assert.equal(pluginSettings.get("liveServer"), false);
        assert.equal(hasInvite(), false);
        arrive();
        assert.equal(hasInvite(), false);
        unmount();
        render(<VoiceBar />);
        assert.equal(hasInvite(), false);
        assert.equal(pluginSettings.get("liveServerAddress"), ADDRESS, "continua salvo, para ligar depois nas configuracoes");
    });

    test("com a opcao ja ligada: so Entendi, que fecha o aviso sem mexer na opcao", () => {
        render(<VoiceBar />);
        act(() => pluginSettings.set("liveServer", true));
        arrive();
        assert.equal(invite()?.textContent, `${TEXT}Entendi`);
        fireEvent.click(button("Entendi"));
        assert.equal(hasInvite(), false);
        assert.equal(pluginSettings.get("liveServer"), true);
    });

    test("fora do Windows, ou com o endereco colado a mao: sem aviso", () => {
        render(<VoiceBar />);
        act(() => pluginSettings.load({ liveServerAddress: ADDRESS }));
        assert.equal(hasInvite(), false);
        const undo = onWindows("Mozilla/5.0 (X11; Linux x86_64)");
        try {
            arrive();
            assert.equal(hasInvite(), false);
        } finally {
            undo();
        }
    });
});
