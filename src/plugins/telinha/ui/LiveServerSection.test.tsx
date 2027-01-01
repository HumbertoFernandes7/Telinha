/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes de "Quem pode transmitir pelo seu servidor" na pagina do plugin (ui/LiveServerSection.tsx), no build de teste e com o
// servidor falso: cada estado com o seu texto, a lista do dono, a busca, os cliques e o limite de 100; e quando cada opcao da
// live pelo servidor aparece na pagina. A fila dos cliques esta em core/server/owner.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/ui/LiveServerSection.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import type { ServerMotivo } from "@plugins/telinha/core/server/types";
import { settings } from "@plugins/telinha/settings";
import { act, fireEvent, render, screen, settle } from "@test/fakes/render";
import { FRIEND_ID, makeUser, ME_ID, OTHER_ID, pluginSettings, RelationshipStore, resetVencordFakes, UserStore } from "@test/fakes/vencord";
import { FakeOwnerServer, onWindows, serverAddress } from "@test/helpers/server-owner";

import { LiveServerSection } from "./LiveServerSection";

const ADDRESS = serverAddress(1);
const ZE = "600000000000000006";
const GONE = "700000000000000007";

let server: FakeOwnerServer;
let restoreUserAgent: () => void;

before(() => {
    restoreUserAgent = onWindows();
});

after(() => restoreUserAgent());

beforeEach(() => {
    resetVencordFakes();
    pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
    UserStore.addUsers(makeUser(FRIEND_ID, "ana.b", { globalName: "Ana" }), makeUser(OTHER_ID, "caio"), makeUser(ZE, "jose_99", { globalName: "Zé" }));
    RelationshipStore.setFriends(ZE, OTHER_ID, FRIEND_ID);
    server = new FakeOwnerServer();
});

async function open() {
    const view = render(<LiveServerSection />);
    await settle();
    return view;
}

const section = () => document.querySelector(".vc-telinha-server");
const rows = () => [...document.querySelectorAll<HTMLElement>(".vc-telinha-server-person")];
const names = () => rows().map(r => r.textContent);
const box = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const checked = () => rows().filter(r => r.querySelector("input")!.checked).map(r => r.textContent);
async function click(name: RegExp) {
    fireEvent.click(box(name));
    await settle();
}

describe("quando aparece na pagina", () => {
    const shown = () => (["liveServer", "liveServerAddress", "liveServerList"] as const).filter(key => !settings.def[key].hidden());

    test("desligada: so a propria opcao; ligada: o endereco e a parte do servidor tambem", () => {
        pluginSettings.set("liveServer", false);
        assert.deepEqual(shown(), ["liveServer"]);
        pluginSettings.set("liveServer", true);
        assert.deepEqual(shown(), ["liveServer", "liveServerAddress", "liveServerList"]);
    });

    test("fora do Windows: nada", () => {
        const undo = onWindows("Mozilla/5.0 (X11; Linux x86_64)");
        try {
            assert.deepEqual(shown(), []);
        } finally {
            undo();
        }
    });

    test("a pagina do Vencord chama o componente direto: o elemento e este", async () => {
        render(settings.def.liveServerList.component());
        await settle();
        assert.ok(section());
    });

    test("sem endereco, com um que nao vale, ou com o do tunel de teste (sem conta nem lista): nada, e nenhum cano abre", async () => {
        for (const address of ["", "  ", "TL1-torto", "http://127.0.0.1:8787#token"]) {
            pluginSettings.set("liveServerAddress", address);
            const { container, unmount } = await open();
            assert.equal(container.innerHTML, "");
            unmount();
        }
        assert.equal(server.links, 0);
    });
});

describe("o dono", () => {
    test("titulo, explicacao, e quem ja esta na lista primeiro, cada parte em ordem alfabetica", async () => {
        server.allowed.set(ZE, "nome antigo");
        server.allowed.set(GONE, "Conta Antiga");
        await open();
        assert.ok(screen.getByText("Quem pode transmitir pelo seu servidor"));
        assert.ok(screen.getByText("Marque um amigo e ele já pode transmitir pelo seu servidor. A mudança vale na hora. Para assistir, ninguém precisa estar aqui."));
        assert.deepEqual(names(), ["Conta Antiga(não é mais seu amigo)", "Zé", "Ana", "caio"], "o nome e o do Discord; o do servidor so quando o Discord nao conhece");
        assert.deepEqual(checked(), ["Conta Antiga(não é mais seu amigo)", "Zé"]);
        assert.equal(rows()[1].querySelector("img")?.src.includes(ZE), true, "com a foto");
    });

    test("desfez a amizade: continua na lista, marcado e com o aviso, e da para tirar", async () => {
        server.allowed.set(OTHER_ID, "caio");
        RelationshipStore.setFriends(FRIEND_ID);
        await open();
        assert.deepEqual(names(), ["caio(não é mais seu amigo)", "Ana"]);
        await click(/caio/);
        assert.deepEqual(server.asked, ["lista", `remover ${OTHER_ID}`]);
        assert.deepEqual(checked(), []);
    });

    test("cada clique e um pedido, com o nome do Discord, e a ordem nao pula", async () => {
        await open();
        assert.deepEqual(names(), ["Ana", "caio", "Zé"]);
        await click(/Zé/);
        await click(/caio/);
        await click(/Zé/);
        assert.deepEqual(server.asked, ["lista", `liberar ${ZE}`, `liberar ${OTHER_ID}`, `remover ${ZE}`]);
        assert.deepEqual([...server.allowed], [[OTHER_ID, "caio"]]);
        assert.deepEqual(names(), ["Ana", "caio", "Zé"]);
        assert.deepEqual(checked(), ["caio"]);
    });

    test("com o servidor demorando, a tela nao trava: marca, busca e fecha; a marca aparece na hora", async () => {
        const { unmount } = await open();
        const release = server.hold();
        fireEvent.click(box(/Ana/));
        fireEvent.click(box(/Zé/));
        assert.deepEqual(checked(), ["Ana", "Zé"]);
        fireEvent.change(screen.getByRole("searchbox"), { target: { value: "ca" } });
        assert.deepEqual(names(), ["caio"]);
        unmount();
        assert.equal(server.open, 1);
        release();
        await settle();
        assert.deepEqual([...server.allowed.keys()], [FRIEND_ID, ZE], "o que foi marcado foi gravado");
        assert.equal(server.open, 0, "e o cano fechou");
    });

    test("nao gravou: a marca volta e a tela diz; o proximo clique tira o aviso", async () => {
        await open();
        server.refuse("naoGravou");
        await click(/Ana/);
        assert.deepEqual(checked(), []);
        assert.equal(screen.getByRole("alert").textContent, "O servidor não conseguiu gravar. Nada mudou.");
        await click(/Ana/);
        assert.deepEqual(checked(), ["Ana"]);
        assert.equal(screen.queryAllByRole("alert").length, 0);
    });

    test("busca pelo nome e pelo nome de usuario, sem ligar para acento nem maiuscula", async () => {
        await open();
        const search = screen.getByRole("searchbox", { name: "Buscar amigo" });
        for (const [text, expected] of [["ze", ["Zé"]], ["JOSE_9", ["Zé"]], [" ána ", ["Ana"]], ["", ["Ana", "caio", "Zé"]], ["xyz", []]] as const) {
            fireEvent.change(search, { target: { value: text } });
            assert.deepEqual(names(), expected, text);
        }
        assert.ok(screen.getByText("Nenhum amigo encontrado."));
    });

    test("sem amigos e sem ninguem na lista: diz, em vez de um quadro vazio", async () => {
        RelationshipStore.setFriends();
        await open();
        assert.deepEqual(names(), []);
        assert.ok(screen.getByText("Nenhum amigo encontrado."));
    });

    test("100 pessoas: avisa e so deixa desmarcar; com uma a menos, volta a deixar", async () => {
        for (let i = 0; i < 99; i++) server.allowed.set(String(i), `Pessoa ${i}`);
        await open();
        assert.equal(screen.queryAllByRole("status").length, 0);
        await click(/^Ana/);
        assert.equal(screen.getByRole("status").textContent, "A lista chegou a 100 pessoas.");
        assert.equal(box(/caio/).disabled, true);
        assert.equal(box(/^Ana/).disabled, false);
        await click(/Pessoa 7\b/);
        assert.equal(screen.queryAllByRole("status").length, 0);
        assert.equal(box(/caio/).disabled, false);
        assert.equal(server.allowed.size, 99);
    });

    test("deixou de ser o dono com a tela aberta: a lista sai, e fica o que esta conta ainda pode", async () => {
        await open();
        server.refuse("soDono");
        await click(/Ana/);
        assert.equal(section()!.textContent, "Você pode transmitir por este servidor.");
    });

    test("trocou o endereco com a tela aberta: fecha o cano antigo e pergunta ao servidor novo", async () => {
        await open();
        await act(async () => pluginSettings.set("liveServerAddress", serverAddress(2)));
        await settle();
        assert.deepEqual([server.links, server.open], [2, 1]);
        assert.deepEqual(server.asked, ["lista", "lista"]);
    });
});

describe("quem nao e o dono, e quando nao da", () => {
    const NO_ANSWER = "O servidor não respondeu.";
    const UNCHECKED = "O servidor não conseguiu conferir você agora.";
    const UNAUTHORIZED = "Autorize o Telinha no Discord para usar o servidor.";
    const RETRY = "Tentar de novo";
    const rowsOf: [ServerMotivo, string, boolean][] = [
        ["soDono", "Você pode transmitir por este servidor.", false],
        ["naoLiberado", "Você não está na lista deste servidor. Peça para o dono liberar você.", false],
        ["semProva", UNAUTHORIZED, true],
        ["provaVencida", UNAUTHORIZED, true],
        ["semResposta", NO_ANSWER, true],
        ["semChaves", UNCHECKED, true],
        ["relogio", UNCHECKED, true],
        ["provaErrada", UNCHECKED, true],
        ["versao", "Atualize o Telinha para usar o servidor.", true]
    ];
    for (const [motivo, text, retry] of rowsOf) {
        test(`${motivo}: "${text}"`, async () => {
            server.refuse(motivo);
            await open();
            assert.equal(section()!.textContent, text + (retry ? RETRY : ""));
            assert.equal(names().length, 0);
        });
    }

    test("liberado, com o nome de quem entregou o endereco", async () => {
        pluginSettings.set("liveServerInfo", { via: "direct", dono: { id: FRIEND_ID, nome: "nome antigo", para: ME_ID } });
        server.refuse("soDono");
        await open();
        assert.equal(section()!.textContent, "Você pode transmitir por este servidor. O dono é Ana.");
    });

    test("perguntando: \"Conectando ao servidor…\"; sem resposta, \"Tentar de novo\" pergunta outra vez", async () => {
        const release = server.hold();
        render(<LiveServerSection />);
        assert.equal(section()!.textContent, "Conectando ao servidor…");
        server.refuse("semResposta");
        release();
        await settle();
        assert.equal(section()!.textContent, NO_ANSWER + RETRY);
        fireEvent.click(screen.getByRole("button", { name: RETRY }));
        await settle();
        assert.deepEqual(names(), ["Ana", "caio", "Zé"]);
        assert.deepEqual([server.links, server.asked.length], [1, 2]);
    });
});
