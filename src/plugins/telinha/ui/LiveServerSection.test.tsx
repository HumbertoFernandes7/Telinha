/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes de "Quem pode transmitir pelo seu servidor" na pagina do plugin (ui/LiveServerSection.tsx), no build de teste e com o
// servidor falso: cada estado com o seu texto, a lista do dono (quem usa o Telinha), a busca, os cliques e o limite de 100; e
// quando cada opcao da live pelo servidor aparece na pagina. A fila dos cliques esta em core/server/owner.test.ts, e a tela de
// quem usa o servidor do Telinha em core/server/owner.project.test.tsx.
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
/** usam o Telinha, sem ser amigos do dono: a Bia o Discord conhece, o Leo nao */
const BIA = "800000000000000008";
const LEO = "900000000000000009";

/** O dia de `days` dias atras neste PC, como o servidor escreve. */
function dayAgo(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, "0")).join("-");
}
const uses = (id: string, nome: string, days = 0) => ({ id, nome, visto: dayAgo(days) });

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
    server.users = [uses(ZE, "jose_99"), uses(OTHER_ID, "caio"), uses(FRIEND_ID, "ana.b")];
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
    test("titulo, explicacao, e a ordem: quem pode transmitir, os amigos, os outros; cada parte em ordem alfabetica", async () => {
        server.allowed.set(ZE, "nome antigo");
        server.allowed.set(GONE, "Conta Antiga");
        UserStore.addUsers(makeUser(BIA, "bia_7", { globalName: "Bia" }));
        server.users!.push(uses(LEO, "aaron"), uses(BIA, "bia_7"));
        await open();
        assert.ok(screen.getByText("Quem pode transmitir pelo seu servidor"));
        assert.ok(screen.getByText("Aqui aparece quem usa o Telinha. Marque quem pode transmitir pelo seu servidor. A mudança vale na hora. Para assistir, ninguém precisa estar aqui."));
        assert.deepEqual(names(), ["Conta Antiga(não é seu amigo)", "Zé", "Ana", "caio", "aaron(não é seu amigo)", "Bia(não é seu amigo)"], "o nome e o do Discord; o do servidor so quando o Discord nao conhece");
        assert.deepEqual(checked(), ["Conta Antiga(não é seu amigo)", "Zé"]);
        assert.equal(rows()[1].querySelector("img")?.src.includes(ZE), true, "com a foto");
    });

    test("amigo que nao usa o Telinha nao aparece", async () => {
        server.users = server.users!.filter(p => p.id !== OTHER_ID);
        await open();
        assert.deepEqual(names(), ["Ana", "Zé"]);
    });

    test("quem nao e amigo aparece com aviso, e marcar vale igual: vai com o nome que se le na tela", async () => {
        server.users = [uses(LEO, "leo_123")];
        await open();
        await click(/leo_123/);
        assert.deepEqual([...server.allowed], [[LEO, "leo_123"]]);
        assert.deepEqual(checked(), ["leo_123(não é seu amigo)"]);
    });

    test("parar o mouse: o nome de usuario e ha quantos dias usou, no calendario deste PC", async () => {
        server.allowed.set(GONE, "Conta Antiga");
        // o servidor pode ja estar no dia seguinte
        server.users = [uses(ZE, "nome_de_antes", 0), uses(OTHER_ID, "caio", 1), uses(FRIEND_ID, "ana.b", 2), uses(BIA, "bia_7", 400), uses(LEO, "leo", -1)];
        await open();
        assert.deepEqual(rows().map(r => r.title), [
            "Conta Antiga",
            "Ana (ana.b), usou há 2 dias",
            "caio, usou ontem",
            "Zé (jose_99), usou hoje",
            "bia_7, usou há 400 dias",
            "leo, usou hoje"
        ]);
    });

    test("um servidor antigo nao diz quem usa o Telinha: ficam so os que estao na lista dele", async () => {
        server.users = undefined;
        server.allowed.set(ZE, "Zé");
        await open();
        assert.deepEqual(names(), ["Zé"]);
        assert.deepEqual(rows().map(r => r.title), ["Zé (jose_99)"]);
    });

    test("desfez a amizade: continua na lista, marcado e com o aviso, e da para tirar", async () => {
        server.allowed.set(OTHER_ID, "caio");
        RelationshipStore.setFriends(FRIEND_ID);
        await open();
        assert.deepEqual(names(), ["caio(não é seu amigo)", "Ana", "Zé(não é seu amigo)"]);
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
        const search = screen.getByRole("searchbox", { name: "Buscar pessoa" });
        for (const [text, expected] of [["ze", ["Zé"]], ["JOSE_9", ["Zé"]], [" ána ", ["Ana"]], ["", ["Ana", "caio", "Zé"]], ["xyz", []]] as const) {
            fireEvent.change(search, { target: { value: text } });
            assert.deepEqual(names(), expected, text);
        }
        assert.ok(screen.getByText("Ninguém encontrado."));
    });

    test("busca quem o Discord nao conhece pelo nome de usuario que veio do servidor", async () => {
        server.allowed.set(LEO, "Nome de quando liberei");
        server.users!.push(uses(LEO, "leo_123"));
        await open();
        fireEvent.change(screen.getByRole("searchbox"), { target: { value: "LEO_" } });
        assert.deepEqual(names(), ["Nome de quando liberei(não é seu amigo)"]);
        assert.equal(rows()[0].title, "Nome de quando liberei (leo_123), usou hoje");
    });

    test("ninguem usou ainda, mesmo com amigos: diz o que falta, sem uma busca que nao acha nada", async () => {
        for (const users of [[], undefined]) {
            server.users = users;
            const { unmount } = await open();
            assert.deepEqual(names(), []);
            assert.ok(screen.getByText("Ninguém apareceu ainda. Cada pessoa aparece depois de abrir o Discord com a versão nova do Telinha e autorizar."));
            assert.equal(screen.queryAllByRole("searchbox").length, 0);
            unmount();
        }
    });

    test("milhares de pessoas: 200 linhas de quem nao esta na lista, e o resto pela busca; quem foi marcado continua na tela", async () => {
        const many = (i: number) => String(10n ** 17n + BigInt(i));
        server.allowed.set(ZE, "Zé");
        // "u_0000" a "u_2999", depois dos amigos
        server.users!.push(...Array.from({ length: 3000 }, (_, i) => uses(many(i), `u_${String(i).padStart(4, "0")}`)));
        server.perPart = 600;
        await open();
        const note = () => [...section()!.querySelectorAll("*")].filter(e => !e.children.length && e.textContent!.startsWith("Mostrando")).map(e => e.textContent);
        assert.equal(rows().length, 1 + 200);
        assert.deepEqual([rows()[0].textContent, rows()[1].textContent, rows().at(-1)!.textContent], ["Zé", "Ana", "u_0197(não é seu amigo)"]);
        assert.deepEqual(note(), ["Mostrando 200 de 3002. Busque pelo nome."]);

        const search = document.querySelector<HTMLInputElement>("input[type=search]")!;
        fireEvent.change(search, { target: { value: "u_2999" } });
        assert.deepEqual([rows().length, note()], [1, []]);
        fireEvent.click(rows()[0].querySelector("input")!);
        await settle();
        fireEvent.change(search, { target: { value: "" } });
        assert.deepEqual([rows().length, rows().at(-1)!.textContent, note()], [202, "u_2999(não é seu amigo)", ["Mostrando 200 de 3001. Busque pelo nome."]]);
        fireEvent.click(rows().at(-1)!.querySelector("input")!);
        await settle();
        assert.equal(rows().at(-1)!.textContent, "u_2999(não é seu amigo)", "desmarcou sem querer: a linha nao some");
        fireEvent.change(search, { target: { value: "u_2" } });
        assert.deepEqual(note(), ["Mostrando 200 de 999. Busque pelo nome."]);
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
