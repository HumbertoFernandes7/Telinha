/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O endereco que vale quando ha um servidor do Telinha (flags.ts → PROJECT_SERVER): o salvo ou, com ele vazio, o do projeto.
// Com ele se conecta, se abre a lista do dono e se entrega. O do projeto nunca vai para o campo, e o de um amigo so entra nele se a
// pessoa responder que quer. O resto da lista e da entrega esta em owner.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/owner.project.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/project-server";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { rt } from "@plugins/telinha/core/context";
import { settings } from "@plugins/telinha/settings";
import { LiveServerSection } from "@plugins/telinha/ui/LiveServerSection";
import { VoiceBar } from "@plugins/telinha/ui/VoiceBar";
import { flushPromises } from "@test/fakes/clock";
import { act, fireEvent, render, screen, settle, within } from "@test/fakes/render";
import { FRIEND_ID, makeUser, ME_ID, OTHER_ID, pluginSettings, RelationshipStore, UserStore } from "@test/fakes/vencord";
import { envelope } from "@test/helpers/live-relay";
import { FakeOwnerServer, onWindows, serverAddress } from "@test/helpers/server-owner";
import { hello, presence } from "@test/helpers/wpa-session";
import { type Call, joinCall } from "@test/helpers/wpc-session";

import { openServerLink, setServerLinkOpener } from "./availability";
import { parseServerAddress, serverAddressInUse } from "./flags";
import { serverLiveDiagnostics } from "./live";
import { answerServerInvite, answerServerOffer, deliverServerAddress, type LiveServerInfo, openServerList, pendingServerInvite, pendingServerOffer } from "./owner";

/** o de @test/helpers/project-server */
const PROJECT_ADDRESS: string = envelope.servidor.endereco;
const OTHER_ADDRESS = serverAddress(2);
const info = () => pluginSettings.get("liveServerInfo") as LiveServerInfo;
const saved = () => pluginSettings.get("liveServerAddress");

let call: Call;
let server: FakeOwnerServer;
let restoreUserAgent: () => void;
const sent = () => call.room.sentOn("server").map(m => m.data);

before(async () => {
    restoreUserAgent = onWindows();
    call = await joinCall({ users: [FRIEND_ID, OTHER_ID] });
    await flushPromises();
});

after(() => {
    call.close();
    restoreUserAgent();
});

beforeEach(async () => {
    for (const peerId of [...rt.peers.keys()]) call.room.disconnectPeer(peerId);
    call.room.sent.length = 0;
    UserStore.addUsers(makeUser(FRIEND_ID, "ana.b", { globalName: "Ana" }), makeUser(OTHER_ID, "caio"));
    RelationshipStore.setFriends(FRIEND_ID, OTHER_ID);
    pluginSettings.load({ liveServer: true });
    server = new FakeOwnerServer();
    server.users = [{ id: FRIEND_ID, nome: "ana.b", visto: "2027-01-01" }];
    await arrive("peerAmigo1", FRIEND_ID, "ana.b");
});

async function arrive(peerId: string, id: string, username: string) {
    await call.room.connectPeer(peerId, { hello: hello(id, username) });
    call.room.receive("presence", presence(id, username, { caps: { h264HwDecode: false, server: 1 } }), peerId);
    rt.peers.get(peerId)!.identity = "verified";
}

const receive = (address: string) => call.room.receive("server", { op: "address", address }, "peerAmigo1");

test("o endereco que vale: o salvo; vazio, o do servidor do Telinha; um salvo torto nao vira o do projeto", () => {
    for (const [text, expected] of [["", PROJECT_ADDRESS], ["  ", PROJECT_ADDRESS], [` ${OTHER_ADDRESS} `, OTHER_ADDRESS], ["TL1-torto", "TL1-torto"]]) {
        assert.equal(serverAddressInUse(text), expected);
    }
    const opened: unknown[] = [];
    setServerLinkOpener(address => {
        opened.push(address);
        return null;
    });
    openServerLink(true, "");
    openServerLink(true, OTHER_ADDRESS);
    openServerLink(true, "TL1-torto");
    openServerLink(false, "");
    assert.deepEqual(opened, [PROJECT_ADDRESS, OTHER_ADDRESS].map(text => parseServerAddress(text)));
});

test("o campo na pagina do plugin diz que pode ficar vazio, e nada o preenche", async () => {
    assert.equal(settings.def.liveServerAddress.description, "Pode deixar vazio: vale o servidor do Telinha. Só preencha se outra pessoa passou o endereço do servidor dela.");
    const list = openServerList(serverAddressInUse(""));
    await flushPromises();
    list.close();
    assert.equal(saved(), "");
});

test("o diagnostico diz qual vale, sem o endereco", () => {
    assert.match(serverLiveDiagnostics()!, /endereço preenchido: não \(vale o do Telinha\);/);
    pluginSettings.set("liveServerAddress", OTHER_ADDRESS);
    assert.match(serverLiveDiagnostics()!, /endereço preenchido: sim;/);
});

describe("o dono do servidor do Telinha, sem colar nada", () => {
    test("ve a lista, marca, e quem esta na call recebe o endereco na hora", async () => {
        render(<LiveServerSection />);
        await settle();
        assert.deepEqual([...document.querySelectorAll(".vc-telinha-server-person")].map(r => r.textContent), ["Ana"]);
        assert.deepEqual(sent(), []);
        fireEvent.click(screen.getByRole("checkbox", { name: "Ana" }));
        await settle();
        assert.deepEqual(info(), { via: "direct", liberados: { conta: ME_ID, ids: [FRIEND_ID] } });
        assert.deepEqual(sent(), [{ op: "address", address: PROJECT_ADDRESS }]);
        assert.equal(saved(), "");
    });

    test("cola o mesmo endereco que ja valia: a tela pergunta de novo, e a entrega continua", async () => {
        server.allowed.set(FRIEND_ID, "Ana");
        render(<LiveServerSection />);
        await settle();
        assert.deepEqual(server.asked, ["lista"]);
        await act(async () => pluginSettings.set("liveServerAddress", PROJECT_ADDRESS));
        await settle();
        assert.deepEqual([server.asked.length, server.open], [2, 1]);
        assert.deepEqual(info().liberados, { conta: ME_ID, ids: [FRIEND_ID] });
    });

    test("um amigo entrega o endereco do servidor dele: nao toma o lugar, porque esta conta e a dona do que vale", () => {
        pluginSettings.set("liveServerInfo", { via: "server", liberados: { conta: ME_ID, ids: [] } });
        receive(OTHER_ADDRESS);
        assert.equal(saved(), "");
        assert.deepEqual(info(), { via: "server", liberados: { conta: ME_ID, ids: [] } });
        assert.deepEqual([pendingServerInvite(), pendingServerOffer()], [null, null]);
    });

    test("num PC em que ainda nao abriu a lista, um amigo se fez passar pelo dono: ao abrir, o servidor desfaz, e a entrega funciona", async () => {
        receive(PROJECT_ADDRESS);
        assert.equal(info().dono?.id, FRIEND_ID);
        server.allowed.set(FRIEND_ID, "Ana");
        render(<LiveServerSection />);
        await settle();
        assert.deepEqual(info(), { via: "direct", liberados: { conta: ME_ID, ids: [FRIEND_ID] } });
        assert.deepEqual(sent(), [{ op: "address", address: PROJECT_ADDRESS }]);
    });
});

describe("quem usa o servidor do Telinha, sem colar nada", () => {
    const dono = { id: FRIEND_ID, nome: "Ana", para: ME_ID };
    const inUse = () => serverAddressInUse(saved() as string);

    /** Outra call com a mesma pessoa, que entrega de novo: o Telinha dela manda uma vez por conexao. */
    async function nextCall(address: string, id = FRIEND_ID, username = "ana.b") {
        for (const peerId of [...rt.peers.keys()]) call.room.disconnectPeer(peerId);
        await arrive("peerAmigo1", id, username);
        receive(address);
    }

    describe("o dono dele o libera", () => {
        test("o campo continua vazio: so guarda quem liberou, e o aviso sai dai; \"Pelo servidor\", ja escolhido, fica", async () => {
            pluginSettings.set("liveServerInfo", { via: "server" });
            assert.equal(pendingServerInvite(), null);
            receive(PROJECT_ADDRESS);
            assert.equal(saved(), "");
            assert.deepEqual(info(), { via: "server", dono });
            assert.deepEqual(pendingServerInvite(), dono);

            answerServerInvite();
            assert.equal(pendingServerInvite(), null);
            const before = info();
            await nextCall(PROJECT_ADDRESS);
            assert.equal(info(), before, "a cada call ele entrega de novo: nada muda");
        });

        test("ligar a opcao antes disso nao responde ao aviso, que ainda nem existia", () => {
            pluginSettings.set("liveServer", false);
            pluginSettings.set("liveServer", true);
            receive(PROJECT_ADDRESS);
            assert.equal(pendingServerInvite()?.id, FRIEND_ID);
        });

        test("uma versao anterior guardou no campo o endereco entregue, e ele mudou: a pessoa vai junto, sem outro aviso", () => {
            pluginSettings.load({ liveServer: true, liveServerAddress: OTHER_ADDRESS, liveServerInfo: { via: "server", dono, respondidos: [OTHER_ADDRESS] } });
            receive(PROJECT_ADDRESS);
            assert.equal(saved(), "");
            assert.deepEqual([info().via, info().dono, pendingServerInvite()], ["server", dono, null]);
        });

        test("outro amigo entrega o mesmo endereco: o dono continua o primeiro", async () => {
            receive(PROJECT_ADDRESS);
            await nextCall(PROJECT_ADDRESS, OTHER_ID, "caio");
            assert.deepEqual(info(), { via: "direct", dono });
        });

        test("com a pagina do plugin aberta: ela pergunta de novo ao servidor e passa a dizer que pode", async () => {
            server.refuse("naoLiberado", "soDono");
            render(<LiveServerSection />);
            await settle();
            const text = () => document.querySelector(".vc-telinha-server")?.textContent;
            assert.match(text()!, /^Você não está na lista/);
            act(() => void receive(PROJECT_ADDRESS));
            await settle();
            assert.equal(text(), "Você pode transmitir por este servidor. O dono é Ana.");
            assert.equal(server.open, 1);
        });
    });

    describe("um amigo entrega o endereco do servidor dele", () => {
        test("nao troca sozinho, e sem resposta vale o do Telinha, call apos call", async () => {
            pluginSettings.set("liveServerInfo", { via: "server" });
            for (let i = 0; i < 2; i++) {
                await nextCall(OTHER_ADDRESS);
                assert.equal(inUse(), PROJECT_ADDRESS);
                assert.deepEqual(info(), { via: "server", oferta: { ...dono, endereco: OTHER_ADDRESS } });
                assert.deepEqual([pendingServerOffer()?.id, pendingServerInvite()], [FRIEND_ID, null]);
            }
        });

        test("\"Agora não\": fica no do Telinha, e a call seguinte nao pergunta de novo, nem mexendo na opcao; outro endereco, sim", async () => {
            pluginSettings.set("liveServerInfo", { via: "server" });
            receive(OTHER_ADDRESS);
            answerServerOffer(pendingServerOffer()!, false);
            assert.deepEqual(info(), { via: "server", respondidos: [OTHER_ADDRESS] });
            pluginSettings.set("liveServer", false);
            pluginSettings.set("liveServer", true);
            await nextCall(OTHER_ADDRESS);
            assert.equal(inUse(), PROJECT_ADDRESS);
            assert.equal(pendingServerOffer(), null);

            await nextCall(serverAddress(3), OTHER_ID, "caio");
            assert.equal(pendingServerOffer()?.id, OTHER_ID);
            answerServerOffer(pendingServerOffer()!, false);
            await nextCall(OTHER_ADDRESS);
            assert.equal(pendingServerOffer(), null, "a resposta ao segundo nao apaga a primeira");
        });

        test("\"Agora não\" ao dele, e depois \"Entendi\" ao aviso do dono do Telinha: as duas respostas ficam", async () => {
            receive(OTHER_ADDRESS);
            answerServerOffer(pendingServerOffer()!, false);
            await nextCall(PROJECT_ADDRESS, OTHER_ID, "caio");
            assert.equal(pendingServerInvite()?.id, OTHER_ID);
            answerServerInvite();
            await nextCall(OTHER_ADDRESS);
            assert.deepEqual([pendingServerOffer(), pendingServerInvite()], [null, null]);
        });

        test("\"Usar o dele\": salva, liga a opcao, e \"Pelo servidor\" e escolhido de novo; apagado do campo, a call seguinte nao o traz de volta", async () => {
            pluginSettings.load({ liveServer: false, liveServerInfo: { via: "server" } });
            receive(OTHER_ADDRESS);
            answerServerOffer(pendingServerOffer()!, true);
            assert.deepEqual([saved(), pluginSettings.get("liveServer")], [OTHER_ADDRESS, true]);
            assert.deepEqual(info(), { via: "direct", dono, respondidos: [OTHER_ADDRESS] });
            assert.deepEqual([pendingServerOffer(), pendingServerInvite()], [null, null], "nao avisa o que a pessoa acabou de escolher");

            pluginSettings.set("liveServerAddress", "");
            await nextCall(OTHER_ADDRESS);
            assert.equal(inUse(), PROJECT_ADDRESS);
            assert.equal(pendingServerOffer(), null);
        });

        test("\"Usar o dele\", e ele troca o endereco do servidor: apagado do campo, nem o novo nem o antigo, que ele volta a usar, sao perguntados", async () => {
            const newAddress = serverAddress(3);
            receive(OTHER_ADDRESS);
            answerServerOffer(pendingServerOffer()!, true);
            for (const address of [newAddress, OTHER_ADDRESS, newAddress]) {
                await nextCall(address);
                assert.deepEqual([saved(), pendingServerInvite()], [address, null], "o mesmo dono: vai junto, sem outro aviso");
            }

            pluginSettings.set("liveServerAddress", "");
            for (const address of [OTHER_ADDRESS, newAddress]) {
                await nextCall(address);
                assert.deepEqual([inUse(), pendingServerOffer()], [PROJECT_ADDRESS, null]);
            }
            assert.deepEqual(info().respondidos, [OTHER_ADDRESS, newAddress], "cada um uma vez");
        });

        test("nem de quem ja liberou no do Telinha troca calado: qualquer amigo pode mandar os dois enderecos", () => {
            receive(PROJECT_ADDRESS);
            receive(OTHER_ADDRESS);
            assert.equal(inUse(), PROJECT_ADDRESS);
            assert.equal(pendingServerOffer()?.endereco, OTHER_ADDRESS);
        });

        test("dois amigos com servidor: a pergunta e a do primeiro, e so ele a muda", async () => {
            receive(OTHER_ADDRESS);
            await nextCall(serverAddress(3), OTHER_ID, "caio");
            assert.deepEqual([pendingServerOffer()?.id, pendingServerOffer()?.endereco], [FRIEND_ID, OTHER_ADDRESS]);
            await nextCall(serverAddress(4));
            assert.deepEqual([pendingServerOffer()?.id, pendingServerOffer()?.endereco], [FRIEND_ID, serverAddress(4)]);
        });

        test("a pergunta e da conta que foi liberada; colar um endereco, ou uma versao nova ja trazer o oferecido, acaba com ela", () => {
            receive(OTHER_ADDRESS);
            UserStore.setCurrentUser(makeUser(OTHER_ID, "conta"));
            try {
                assert.equal(pendingServerOffer(), null);
            } finally {
                UserStore.setCurrentUser(makeUser(ME_ID, "eu"));
            }
            assert.ok(pendingServerOffer());
            pluginSettings.set("liveServerAddress", serverAddress(3));
            assert.equal(pendingServerOffer(), null);
            pluginSettings.load({ liveServer: true, liveServerInfo: { via: "direct", oferta: { ...dono, endereco: PROJECT_ADDRESS } } });
            assert.equal(pendingServerOffer(), null);
        });

        test("na barra com a opcao desligada, como vem de fabrica: so os dois botoes da pergunta, sem \"Ligar\"", () => {
            pluginSettings.load({ liveServer: false });
            render(<VoiceBar />);
            act(() => void receive(OTHER_ADDRESS));
            const buttons = document.querySelectorAll(".vc-telinha-bar-invite button");
            assert.deepEqual([...buttons].map(b => b.textContent), ["Usar o dele", "Agora não"]);
        });

        test("na barra com a pergunta e o aviso do dono do Telinha: um de cada vez, a pergunta primeiro", async () => {
            render(<VoiceBar />);
            const invite = () => document.querySelector(".vc-telinha-bar-invite") as HTMLElement | null;
            await act(() => nextCall(PROJECT_ADDRESS, OTHER_ID, "caio"));
            assert.equal(invite()?.textContent, "caio liberou você no servidor de live deleEntendi");
            await act(() => nextCall(OTHER_ADDRESS));
            assert.equal(invite()?.textContent, "Ana liberou você no servidor dele.Usar o deleAgora não");
            fireEvent.click(within(invite()!).getByRole("button", { name: "Agora não" }));
            assert.equal(invite()?.textContent, "caio liberou você no servidor de live deleEntendi");
            fireEvent.click(within(invite()!).getByRole("button", { name: "Entendi" }));
            assert.equal(invite(), null);
        });

        test("na barra: a pergunta, com o nome da conta e o porque na dica; os dois botoes", () => {
            pluginSettings.set("liveServerInfo", { via: "server" });
            render(<VoiceBar />);
            const invite = () => document.querySelector(".vc-telinha-bar-invite");
            const button = (name: string) => within(invite() as HTMLElement).getByRole("button", { name });
            act(() => void receive(OTHER_ADDRESS));
            assert.equal(invite()?.textContent, "Ana liberou você no servidor dele.Usar o deleAgora não");
            assert.equal(invite()?.getAttribute("title"), "Hoje vale o servidor do Telinha. Com o de Ana, a imagem passa pelo aparelho de Ana, que consegue ver.");
            fireEvent.click(button("Agora não"));
            assert.deepEqual([invite() === null, saved()], [true, ""]);

            act(() => void receive(serverAddress(3)));
            fireEvent.click(button("Usar o dele"));
            assert.deepEqual([invite() === null, saved()], [true, serverAddress(3)]);
        });
    });

    test("nada e entregue por quem nao e o dono", () => {
        deliverServerAddress();
        pluginSettings.set("liveServerInfo", { via: "direct", liberados: { conta: OTHER_ID, ids: [FRIEND_ID] } });
        deliverServerAddress();
        assert.deepEqual(sent(), []);
    });
});
