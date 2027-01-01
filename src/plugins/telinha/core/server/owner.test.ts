/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes de quem pode transmitir pelo servidor (core/server/owner.ts), no build de teste: a lista do dono com o servidor falso
// (cliques em ordem, fechar no meio, perder o canal, recusas) e o endereco entregue e recebido numa sala falsa. O pacote normal,
// com a opcao desligada, esta em owner.normal.test.tsx, e a tela em ui/LiveServerSection.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/owner.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { type PeerEntry, rt } from "@plugins/telinha/core/context";
import { settings } from "@plugins/telinha/settings";
import { getEventLog } from "@plugins/telinha/store";
import { eventually, flushPromises, useFakeClock } from "@test/fakes/clock";
import { FRIEND_ID, makeUser, ME_ID, OTHER_ID, pluginSettings, RelationshipStore, UserStore } from "@test/fakes/vencord";
import { FakeOwnerServer, onWindows, serverAddress } from "@test/helpers/server-owner";
import { hello, logged, logMark, logSince, presence } from "@test/helpers/wpa-session";
import { type Call, joinCall } from "@test/helpers/wpc-session";

import { setServerLinkOpener } from "./availability";
import { answerServerInvite, deliverServerAddress, type LiveServerInfo, MAX_ALLOWED, openServerList, pendingServerInvite, type ServerList } from "./owner";
import { ServerError, type ServerMotivo } from "./types";

const ADDRESS = serverAddress(1);
const NEW_ADDRESS = serverAddress(2);
const person = (id: string) => ({ id, nome: `nome de ${id}` });
const info = () => pluginSettings.get("liveServerInfo") as LiveServerInfo;
const saved = () => pluginSettings.get("liveServerAddress");

let server: FakeOwnerServer;
let restoreUserAgent: () => void;

before(() => {
    restoreUserAgent = onWindows();
});

after(() => restoreUserAgent());

beforeEach(() => {
    pluginSettings.reset();
    pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
    server = new FakeOwnerServer();
});

describe("a lista", () => {
    const motivo = (list: ServerList) => {
        const { status } = list.getState();
        return status instanceof ServerError ? status.motivo : status;
    };
    const marked = (list: ServerList) => [...list.getState().marked];

    async function openList() {
        const list = openServerList(ADDRESS);
        assert.equal(motivo(list), "asking");
        await flushPromises();
        return list;
    }

    test("um cano so: abre com a tela, pede a lista uma vez, e fecha com ela", async () => {
        server.allowed.set(FRIEND_ID, "Ana");
        const list = await openList();
        assert.equal(motivo(list), "owner");
        assert.deepEqual(list.getState().listed.map(p => [p.id, p.nome]), [[FRIEND_ID, "Ana"]]);
        assert.deepEqual(marked(list), [FRIEND_ID]);
        list.toggle(person(OTHER_ID), true);
        list.toggle(person(FRIEND_ID), false);
        await flushPromises();
        assert.deepEqual(server.asked, ["lista", `liberar ${OTHER_ID}`, `remover ${FRIEND_ID}`]);
        assert.deepEqual([...server.allowed], [[OTHER_ID, `nome de ${OTHER_ID}`]]);
        assert.deepEqual(list.getState().listed.map(p => p.id), [FRIEND_ID], "a ordem da tela nao muda com o clique");
        assert.deepEqual([server.links, server.open], [1, 1]);
        list.close();
        assert.equal(server.open, 0);
    });

    test("cliques rapidos: a marca muda na hora, e vai um de cada vez, na ordem", async () => {
        const list = await openList();
        const release = server.hold();
        const ids = ["1", "2", "3", "4", "5"];
        for (const id of ids) list.toggle(person(id), true);
        list.toggle(person("2"), false);
        list.toggle(person("2"), true);
        list.toggle(person("3"), false);
        assert.deepEqual(marked(list).sort(), ["1", "2", "4", "5"], "antes de qualquer resposta");
        await flushPromises();
        assert.deepEqual(server.asked, ["lista", "liberar 1"], "o segundo espera a resposta do primeiro");
        release();
        await flushPromises();
        assert.deepEqual(server.asked.slice(1), [...ids.map(id => `liberar ${id}`), "remover 2", "liberar 2", "remover 3"]);
        assert.equal(server.atOnce, 1);
        assert.deepEqual([...server.allowed.keys()].sort(), ["1", "2", "4", "5"]);
        assert.deepEqual(marked(list).sort(), ["1", "2", "4", "5"]);
        list.close();
    });

    test("fechar com cliques a caminho: eles vao ate o fim, o cano fecha depois, e a tela reaberta mostra a lista ja com eles", async () => {
        const list = await openList();
        const release = server.hold();
        list.toggle(person("1"), true);
        list.toggle(person("2"), true);
        list.close();
        assert.equal(server.open, 1, "ainda falta gravar");
        const again = openServerList(ADDRESS);
        await flushPromises();
        assert.deepEqual(server.asked, ["lista", "liberar 1"], "a tela nova espera");
        assert.equal(motivo(again), "asking");
        release();
        await flushPromises();
        assert.deepEqual(server.asked, ["lista", "liberar 1", "liberar 2", "lista"]);
        assert.deepEqual(marked(again), ["1", "2"]);
        assert.equal(server.open, 1, "so o da tela aberta");
        again.close();
        assert.equal(server.open, 0);
    });

    test("fechar antes de a lista chegar: o cano fecha na hora e nada mais e pedido", async () => {
        const release = server.hold();
        const list = openServerList(ADDRESS);
        await flushPromises();
        list.close();
        assert.equal(server.open, 0);
        release();
        await flushPromises();
        assert.deepEqual(server.asked, ["lista"]);
    });

    test("o canal cai no meio: o mesmo clique vai de novo, e os outros seguem", async () => {
        const list = await openList();
        server.refuse("semResposta");
        list.toggle(person("1"), true);
        list.toggle(person("2"), true);
        await flushPromises();
        assert.deepEqual(server.asked.slice(1), ["liberar 1", "liberar 1", "liberar 2"]);
        assert.equal(motivo(list), "owner");
        assert.deepEqual(marked(list), ["1", "2"]);
        list.close();
    });

    test("o servidor sumiu no meio: para, diz que nao respondeu, e \"Tentar de novo\" mostra o que ele gravou", async () => {
        const list = await openList();
        list.toggle(person("1"), true);
        await flushPromises();
        server.refuse("semResposta", "semResposta");
        list.toggle(person("2"), true);
        list.toggle(person("3"), true);
        await flushPromises();
        assert.equal(motivo(list), "semResposta");
        assert.deepEqual(server.asked.slice(2), ["liberar 2", "liberar 2"], "o terceiro nem sai");
        list.toggle(person("4"), true);
        assert.deepEqual(marked(list), ["1"], "sem a lista na tela, clique nenhum vale");
        list.reload();
        assert.equal(motivo(list), "asking");
        await flushPromises();
        assert.equal(motivo(list), "owner");
        assert.deepEqual(marked(list), ["1"]);
        assert.equal(server.links, 1, "o cano e o mesmo: ele reabre o canal sozinho");
        list.close();
    });

    for (const refusal of ["naoGravou", "oferta"] as const) {
        test(`${refusal}: so aquela marca volta, com o aviso, e os outros cliques valem; o proximo clique tira o aviso`, async () => {
            server.allowed.set("9", "Nove");
            const list = await openList();
            server.refuse(refusal, refusal);
            list.toggle(person("1"), true);
            list.toggle(person("9"), false);
            list.toggle(person("2"), true);
            await flushPromises();
            assert.deepEqual(marked(list), ["9", "2"]);
            assert.equal(list.getState().notSaved, true);
            assert.equal(motivo(list), "owner");
            assert.deepEqual(info().liberados?.ids, ["9", "2"]);
            list.toggle(person("1"), true);
            assert.equal(list.getState().notSaved, false);
            await flushPromises();
            assert.deepEqual(marked(list), ["9", "2", "1"]);
            list.close();
        });
    }

    test("cliques demais para o servidor (20 a cada 10 s): espera e manda o mesmo, sem perder nem trocar a ordem", async t => {
        const clock = useFakeClock(t);
        const list = await openList();
        server.refuse("muitosPedidos", "muitosPedidos");
        list.toggle(person("1"), true);
        list.toggle(person("2"), true);
        await flushPromises();
        assert.deepEqual(server.asked.slice(1), ["liberar 1"]);
        await clock.tickAsync(900);
        assert.equal(server.asked.length, 2, "nao insiste em seguida");
        await clock.tickAsync(1200);
        assert.deepEqual(server.asked.slice(1), ["liberar 1", "liberar 1", "liberar 1", "liberar 2"]);
        assert.deepEqual(marked(list), ["1", "2"]);

        server.refuse(...Array<ServerMotivo>(16).fill("muitosPedidos"));
        list.toggle(person("3"), true);
        await clock.tickAsync(15_500);
        assert.equal(motivo(list), "muitosPedidos", "15 s e mais do que o servidor precisa: desiste");
        assert.deepEqual(marked(list), ["1", "2"]);
        list.close();
    });

    test("deixou de ser o dono no meio: os cliques param, e o endereco nao e mais entregue", async () => {
        const list = await openList();
        list.toggle(person("1"), true);
        await flushPromises();
        assert.deepEqual(info().liberados, { conta: ME_ID, ids: ["1"] });
        server.refuse("soDono");
        list.toggle(person("2"), true);
        list.toggle(person("3"), true);
        await flushPromises();
        assert.equal(motivo(list), "soDono");
        assert.deepEqual(server.asked.slice(2), ["liberar 2"]);
        assert.deepEqual(info(), { via: "direct" });
        list.close();
    });

    describe("quem usa o Telinha, em partes", () => {
        const ids = Array.from({ length: 7 }, (_, i) => String(9n * 10n ** 17n + BigInt(i)));
        const usersOf = (list: ServerList) => list.getState().users.map(p => p.id);

        beforeEach(() => {
            server.allowed.set(FRIEND_ID, "Ana");
            server.users = ids.map(id => ({ id, nome: `u${id}`, visto: "2027-01-01" }));
            server.perPart = 3;
        });

        test("pede a seguinte pelo ultimo ID ate acabar, e so entao mostra", async () => {
            const list = openServerList(ADDRESS);
            const counts: number[] = [];
            list.subscribe(() => counts.push(list.getState().users.length));
            await flushPromises();
            assert.deepEqual(server.asked, ["lista", `lista depois de ${ids[2]}`, `lista depois de ${ids[5]}`]);
            assert.deepEqual([usersOf(list), counts], [ids, [7]]);
            assert.deepEqual([...list.getState().marked], [FRIEND_ID]);
            list.close();
        });

        test("o canal cai ou o servidor pede calma no meio: a mesma parte vai de novo", async t => {
            const clock = useFakeClock(t);
            server.refuseAt(1, "semResposta", "muitosPedidos");
            const list = await openList();
            assert.equal(motivo(list), "asking");
            await clock.tickAsync(1000);
            assert.deepEqual(server.asked.slice(1), [ids[2], ids[2], ids[2], ids[5]].map(id => `lista depois de ${id}`));
            assert.deepEqual(usersOf(list), ids);
            list.close();
        });

        test("o servidor some no meio: diz que nao respondeu, sem uma lista pela metade", async () => {
            server.refuseAt(1, "semResposta", "semResposta");
            const list = await openList();
            assert.equal(motivo(list), "semResposta");
            list.reload();
            await flushPromises();
            assert.deepEqual([motivo(list), usersOf(list)], ["owner", ids]);
            list.close();
        });

        test("um servidor que diz que tem mais e manda nada, ou manda sempre: a lista acaba", async () => {
            const pessoas = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), nome: "x", visto: "2027-01-01" }));
            for (const [rest, expected] of [[[], 2], [pessoas, 20]] as const) {
                let asked = 0;
                setServerLinkOpener(() => ({
                    async ask() {
                        // sem isto, um laco que nao acaba travaria o teste
                        assert.ok(asked < 100);
                        return { v: 1, n: 1, op: "lista", liberados: [], pessoas: asked++ ? [...rest] : pessoas, mais: true };
                    },
                    onNotice: () => () => { },
                    close() { }
                }));
                const list = await openList();
                assert.deepEqual([motivo(list), asked], ["owner", expected]);
                list.close();
            }
        });
    });

    for (const refusal of ["soDono", "naoLiberado", "semProva", "provaVencida", "provaErrada", "semChaves", "relogio", "versao", "muitosPedidos", "semResposta"] as const) {
        test(`a lista recusada com ${refusal}: o motivo fica, sem insistir`, async () => {
            server.refuse(refusal);
            const list = await openList();
            assert.equal(motivo(list), refusal);
            assert.deepEqual(server.asked, ["lista"]);
            assert.equal(info().liberados, undefined);
            list.close();
        });
    }

    test("resposta que nao e a lista: como se nao respondesse", async () => {
        setServerLinkOpener(() => ({ ask: async () => ({ v: 1, n: 1, op: "ok" }), onNotice: () => () => { }, close() { } }));
        const list = await openList();
        assert.equal(motivo(list), "semResposta");
        list.close();
    });

    test("plugin parado (ninguem abre o cano): nao respondeu, sem erro", async () => {
        setServerLinkOpener(null);
        const list = await openList();
        assert.equal(motivo(list), "semResposta");
        list.close();
    });

    test("100 pessoas na lista: todas chegam e ficam guardadas", async () => {
        for (let i = 0; i < MAX_ALLOWED; i++) server.allowed.set(String(i), `p${i}`);
        const list = await openList();
        assert.equal(list.getState().marked.size, 100);
        assert.equal(info().liberados?.ids.length, 100);
        list.close();
    });

    test("o que fica guardado: a escolha de \"Enviar por\" nao se perde, e so vale enquanto o endereco for o mesmo", async () => {
        pluginSettings.set("liveServerInfo", { via: "server", respondidos: ["x"] });
        const list = await openList();
        assert.deepEqual(info(), { via: "server", respondidos: ["x"], liberados: { conta: ME_ID, ids: [] } });
        const release = server.hold();
        list.toggle(person("1"), true);
        pluginSettings.set("liveServerAddress", NEW_ADDRESS);
        assert.deepEqual(info(), { via: "server", respondidos: ["x"] }, "a lista era do outro servidor");
        release();
        await flushPromises();
        assert.deepEqual(info(), { via: "server", respondidos: ["x"] }, "a resposta atrasada nao volta com ela");
        list.close();
    });

    test("endereco recebido de um amigo: mesmo que o servidor diga que sou o dono, nada e guardado para entregar", async () => {
        pluginSettings.set("liveServerInfo", { via: "direct", dono: { id: FRIEND_ID, nome: "Ana", para: ME_ID } });
        server.allowed.set(OTHER_ID, "Caio");
        const list = await openList();
        assert.equal(motivo(list), "owner");
        assert.deepEqual(info(), { via: "direct", dono: { id: FRIEND_ID, nome: "Ana", para: ME_ID } });
        list.close();
    });

    test("endereco que chegou de outro PC desta mesma conta: aqui ela tambem e a dona, e a lista fica guardada", async () => {
        const dono = { id: ME_ID, nome: "eu", para: OTHER_ID };
        pluginSettings.set("liveServerInfo", { via: "direct", dono });
        const list = await openList();
        list.toggle(person("1"), true);
        await flushPromises();
        assert.deepEqual(info(), { via: "direct", dono, liberados: { conta: ME_ID, ids: ["1"] } });
        list.close();
    });

    describe("duas contas neste PC", () => {
        const liberados = { conta: ME_ID, ids: [FRIEND_ID] };
        const switchTo = (id: string) => UserStore.setCurrentUser(makeUser(id, "conta"));

        afterEach(() => switchTo(ME_ID));

        for (const refusal of ["soDono", "naoLiberado"] as const) {
            test(`a outra abre as configuracoes (${refusal}): a lista guardada da dona fica`, async () => {
                pluginSettings.set("liveServerInfo", { via: "direct", liberados });
                switchTo(OTHER_ID);
                server.refuse(refusal);
                const list = await openList();
                assert.equal(motivo(list), refusal);
                assert.deepEqual(info(), { via: "direct", liberados });
                list.close();
            });
        }

        test("a conta troca com cliques a caminho: a lista e guardada em nome de quem clicou", async () => {
            const list = await openList();
            const release = server.hold();
            list.toggle(person(FRIEND_ID), true);
            list.close();
            switchTo(OTHER_ID);
            release();
            await flushPromises();
            assert.deepEqual(info().liberados, liberados);
        });
    });
});

describe("o endereco, na sala", () => {
    let call: Call;
    let friend: PeerEntry;
    const sent = (peerId?: string) => call.room.sentOn("server", peerId).map(m => m.data);

    /** O amigo entra como o Telinha dele entra; a identidade e a presenca chegam depois. */
    async function arrive(peerId = "peerAmigo1", id = FRIEND_ID, name = "nome do hello") {
        await call.room.connectPeer(peerId, { hello: hello(id, name) });
        call.room.receive("presence", presence(id, name, { caps: { h264HwDecode: false, server: 1 } }), peerId);
        const entry = rt.peers.get(peerId)!;
        entry.identity = "verified";
        return entry;
    }

    before(async () => {
        pluginSettings.reset();
        call = await joinCall({ users: [FRIEND_ID, OTHER_ID] });
        await flushPromises();
    });

    after(() => {
        call.close();
        RelationshipStore.setFriends();
        pluginSettings.reset();
    });

    beforeEach(async () => {
        for (const peerId of [...rt.peers.keys()]) call.room.disconnectPeer(peerId);
        call.room.sent.length = 0;
        UserStore.addUsers(makeUser(FRIEND_ID, "ana.b", { globalName: "Ana" }), makeUser(OTHER_ID, "caio"));
        RelationshipStore.setFriends(FRIEND_ID, OTHER_ID);
        friend = await arrive();
    });

    describe("o dono entrega", () => {
        const released = (...ids: string[]): LiveServerInfo => ({ via: "direct", liberados: { conta: ME_ID, ids } });
        const DELIVERY = { op: "address", address: ADDRESS };

        beforeEach(() => {
            pluginSettings.load({ liveServer: true, liveServerAddress: ` ${ADDRESS} `, liveServerInfo: released(FRIEND_ID) });
        });

        test("a quem esta na lista: uma vez por conexao, e so a ele", async () => {
            await arrive("peerOutro1", OTHER_ID);
            deliverServerAddress();
            deliverServerAddress();
            assert.deepEqual(sent(), [DELIVERY]);
            assert.deepEqual(sent("peerAmigo1"), [DELIVERY]);
            assert.deepEqual(sent("peerOutro1"), []);

            call.room.disconnectPeer("peerAmigo1");
            await arrive("peerAmigo2");
            deliverServerAddress();
            assert.deepEqual(sent("peerAmigo2"), [DELIVERY], "ele voltou");
        });

        test("a sessao confere sozinha, a cada segundo: nao importa a ordem em que as coisas chegam", async () => {
            friend.identity = "unverified";
            await new Promise(resolve => setTimeout(resolve, 1200));
            assert.deepEqual(sent(), []);
            friend.identity = "verified";
            await eventually(() => sent().length);
            assert.deepEqual(sent(), [DELIVERY]);
        });

        // cada caso tira uma coisa so do que o teste acima entrega; o do Windows devolve como desfazer
        const missing: [string, () => unknown][] = [
            ["identidade nao verificada", () => { friend.identity = "unverified"; }],
            ["identidade falsa", () => { friend.identity = "invalid"; }],
            ["nao admitido", () => { friend.admitted = false; }],
            ["fora da call", () => { friend.inVoice = false; }],
            ["Telinha que nao entende a mensagem", () => { delete friend.presence!.caps.server; }],
            ["presenca ainda nao chegou", () => { friend.presence = null as never; }],
            ["fora da lista", () => pluginSettings.set("liveServerInfo", released(OTHER_ID))],
            ["lista nunca vista neste PC", () => pluginSettings.set("liveServerInfo", { via: "direct" })],
            ["lista de outra conta deste PC", () => pluginSettings.set("liveServerInfo", { via: "direct", liberados: { conta: OTHER_ID, ids: [FRIEND_ID] } })],
            ["opcao desligada", () => pluginSettings.set("liveServer", false)],
            ["fora do Windows", () => onWindows("Mozilla/5.0 (X11; Linux x86_64)")],
            ["endereco do tunel de teste, que leva o token", () => pluginSettings.load({ liveServer: true, liveServerAddress: "http://127.0.0.1:8787#token", liveServerInfo: released(FRIEND_ID) })],
            ["sem endereco", () => pluginSettings.load({ liveServer: true, liveServerInfo: released(FRIEND_ID) })]
        ];
        for (const [name, change] of missing) {
            test(`nao entrega: ${name}`, () => {
                const undo = change();
                try {
                    deliverServerAddress();
                } finally {
                    if (typeof undo === "function") undo();
                }
                assert.deepEqual(sent(), []);
            });
        }

        test("liberar quem ja esta na call entrega na hora; antes da resposta do servidor, nao", async () => {
            pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
            const list = openServerList(ADDRESS);
            await flushPromises();
            assert.deepEqual(sent(), []);
            const release = server.hold();
            list.toggle({ id: FRIEND_ID, nome: "Ana" }, true);
            await flushPromises();
            assert.deepEqual(sent(), [], "ainda nao gravou");
            release();
            await flushPromises();
            assert.deepEqual(sent("peerAmigo1"), [DELIVERY]);
            list.close();
        });

        test("o dono trocou o endereco: o novo vai na mesma conexao, depois de o servidor novo mostrar a lista", async () => {
            deliverServerAddress();
            pluginSettings.set("liveServerAddress", NEW_ADDRESS);
            deliverServerAddress();
            assert.equal(sent().length, 1, "a lista guardada era do servidor antigo");
            server.allowed.set(FRIEND_ID, "Ana");
            const list = openServerList(NEW_ADDRESS);
            await flushPromises();
            assert.deepEqual(sent(), [DELIVERY, { op: "address", address: NEW_ADDRESS }]);
            list.close();
        });

        test("o envio falhou: tenta de novo na volta seguinte, e o registro nao leva o endereco", async () => {
            const mark = logMark();
            const action = rt.serverAction!;
            rt.serverAction = { ...action, send: () => Promise.reject(new Error("canal fechado")) } as typeof action;
            deliverServerAddress();
            await flushPromises();
            rt.serverAction = action;
            deliverServerAddress();
            assert.deepEqual(sent(), [DELIVERY]);
            assert.equal(logged(/não chegou a .*canal fechado/, mark).length, 1);
            assert.equal(logSince(mark).some(e => e.msg.includes("TL1-")), false);
        });
    });

    describe("o amigo recebe", () => {
        const receive = (address = ADDRESS, peerId = "peerAmigo1") => call.room.receive("server", { op: "address", address, nome: "Nome na mensagem" }, peerId);

        beforeEach(() => pluginSettings.load());

        test("de amigo com a identidade verificada: guarda, e o aviso leva o nome da conta, nao o que o Telinha dele diz", () => {
            const mark = logMark();
            receive();
            assert.equal(saved(), ADDRESS);
            assert.deepEqual(info(), { via: "direct", dono: { id: FRIEND_ID, nome: "Ana", para: ME_ID } });
            assert.deepEqual(pendingServerInvite(), { id: FRIEND_ID, nome: "Ana", para: ME_ID });
            assert.equal(pluginSettings.get("liveServer"), false, "ligar e da pessoa");
            assert.equal(logged(/entregou o endereço/, mark).length, 1);
            assert.equal(getEventLog().some(e => e.msg.includes("TL1-")), false, "o registro vai no diagnostico");
        });

        const refused: [string, () => void, string?][] = [
            ["identidade nao verificada", () => { friend.identity = "unverified"; }],
            ["identidade falsa", () => { friend.identity = "invalid"; }],
            ["nao e amigo no Discord", () => RelationshipStore.setFriends(OTHER_ID)],
            ["letra trocada", () => { }, ADDRESS.slice(0, -1) + (ADDRESS.endsWith("A") ? "B" : "A")],
            ["endereco do tunel de teste", () => { }, "http://127.0.0.1:8787#token"]
        ];
        for (const [name, change, address] of refused) {
            test(`ignora: ${name}`, () => {
                change();
                receive(address);
                assert.equal(saved(), "");
                assert.deepEqual(info(), { via: "direct" });
                assert.equal(pendingServerInvite(), null);
            });
        }

        test("o endereco chega antes de o dono provar quem e: vale assim que ele prova, sem ele mandar de novo", async () => {
            friend.identity = "pending";
            receive();
            assert.equal(saved(), "");
            friend.identity = "verified";
            await eventually(saved);
            assert.equal(saved(), ADDRESS);
            assert.equal(pendingServerInvite()?.id, FRIEND_ID);
        });

        test("outra conta deste PC nao ve o aviso: quem foi liberada foi a que recebeu", () => {
            receive();
            UserStore.setCurrentUser(makeUser(OTHER_ID, "conta"));
            try {
                assert.equal(pendingServerInvite(), null);
            } finally {
                UserStore.setCurrentUser(makeUser(ME_ID, "eu"));
            }
            assert.equal(pendingServerInvite()?.id, FRIEND_ID);
        });

        test("o servidor de outro dono: avisa mesmo com a opcao ligada, e \"Pelo servidor\" precisa ser escolhido de novo", async () => {
            receive();
            settings.store.liveServer = true;
            settings.store.liveServerInfo = { ...settings.plain.liveServerInfo, via: "server" };
            settings.store.liveServerAddress = "";
            await arrive("peerOutro1", OTHER_ID);
            receive(NEW_ADDRESS, "peerOutro1");
            assert.equal(info().via, "direct");
            assert.equal(pendingServerInvite()?.id, OTHER_ID);
            answerServerInvite();
            assert.equal(pendingServerInvite(), null);
        });

        test("fora do Windows: nada guardado, nada avisado", () => {
            const undo = onWindows("Mozilla/5.0 (X11; Linux x86_64)");
            try {
                receive();
                assert.equal(saved(), "");
            } finally {
                undo();
            }
        });

        test("ja tem o de outro dono: ignora, mesmo o endereco sendo igual", async () => {
            receive();
            await arrive("peerOutro1", OTHER_ID);
            for (const address of [NEW_ADDRESS, ADDRESS]) receive(address, "peerOutro1");
            assert.equal(saved(), ADDRESS);
            assert.equal(info().dono?.id, FRIEND_ID);
        });

        test("ja tem um colado a mao: ninguem troca nem vira o dono dele", () => {
            pluginSettings.set("liveServerAddress", ADDRESS);
            for (const address of [NEW_ADDRESS, ADDRESS]) receive(address);
            assert.equal(saved(), ADDRESS);
            assert.equal(info().dono, undefined);
        });

        test("o mesmo dono trocou o endereco: troca calado para quem ja respondeu ao aviso", () => {
            receive();
            answerServerInvite();
            pluginSettings.set("liveServerInfo", { ...info(), via: "server" });
            receive(NEW_ADDRESS);
            assert.equal(saved(), NEW_ADDRESS);
            assert.equal(info().dono?.id, FRIEND_ID);
            assert.equal(info().via, "server", "a escolha de \"Enviar por\" fica");
            assert.equal(pendingServerInvite(), null);
        });

        test("o mesmo dono trocou o endereco antes da resposta: o aviso continua, e vale para o novo", () => {
            receive();
            receive(NEW_ADDRESS);
            assert.equal(pendingServerInvite()?.id, FRIEND_ID);
            answerServerInvite();
            assert.equal(pendingServerInvite(), null);
        });

        test("o mesmo endereco de novo (ele entra a cada call): nada muda, e \"Agora não\" continua valendo", () => {
            receive();
            answerServerInvite();
            const before = info();
            receive();
            assert.equal(info(), before);
            assert.equal(pendingServerInvite(), null);
        });

        test("apagou o endereco a mao: antes de responder ao aviso, o dele volta; depois, so outro", () => {
            receive();
            pluginSettings.set("liveServerAddress", "");
            assert.equal(info().dono, undefined);
            receive();
            assert.equal(pendingServerInvite()?.id, FRIEND_ID);
            answerServerInvite();
            pluginSettings.set("liveServerAddress", "");
            receive();
            assert.equal(saved(), "");
            receive(NEW_ADDRESS);
            assert.equal(pendingServerInvite()?.id, FRIEND_ID, "outro endereco: avisa");
        });

        test("ligar a opcao, por qualquer caminho, responde ao aviso: desligar depois nao o traz de volta", () => {
            receive();
            settings.store.liveServer = true;
            assert.equal(pendingServerInvite(), null);
            settings.store.liveServer = false;
            assert.equal(pendingServerInvite(), null);
        });

        test("conta que o Discord nao conhece: sem nome, e nunca o da mensagem", () => {
            UserStore.reset();
            receive();
            assert.deepEqual(info().dono, { id: FRIEND_ID, nome: "", para: ME_ID });
        });

        test("quem recebeu o endereco nunca o passa adiante", async () => {
            receive();
            settings.store.liveServer = true;
            await arrive("peerOutro1", OTHER_ID);
            server.allowed.set(OTHER_ID, "Caio");
            const list = openServerList(ADDRESS);
            await flushPromises();
            deliverServerAddress();
            assert.deepEqual(sent(), []);
            list.close();
        });
    });
});
