/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do "ligar" pelos relays (relays.ts), por dentro do cano de verdade (channel.ts): a cifra e a assinatura sao de
// verdade; os 8 relays, o servidor e o WebRTC sao falsos. Quem so assiste, ou nao ligou a opcao: index.server.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/relays.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, test } from "node:test";

import { getLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { RELAY_URLS } from "@plugins/telinha/protocol";
import { getEventLog } from "@plugins/telinha/store";
import { eventually, flushPromises, useFakeClock } from "@test/fakes/clock";
import { type FakeRelay, type FakeRelays, type FakeSocket, installRelays, type NostrEvent } from "@test/fakes/relays";
import { createEvent } from "@test/fakes/trystero";
import { dataStoreData, ME_ID } from "@test/fakes/vencord";
import { installWebRtc, type WebRtcEnv } from "@test/fakes/webrtc";
import { ANSWER_SDP, envelope, FakeLiveRelay } from "@test/helpers/live-relay";

import { readServerAddress } from "./address";
import { openChannelLink, setRendezvous } from "./channel";
import { meetByRelays } from "./relays";
import { ServerError, type ServerLink } from "./types";

const ID_TOKEN = "prova-que-nao-pode-ir-para-o-log";
const ADDRESS = { kind: "relay", key: readServerAddress(envelope.servidor.endereco)! } as const;

describe("ligar pelos relays", () => {
    let rtc: WebRtcEnv;
    let relays: FakeRelays;
    let server: FakeLiveRelay;
    let link: ServerLink;

    before(async () => {
        rtc = installWebRtc();
        const { fingerprint } = await getLocalCertificate();
        rtc.restore();
        dataStoreData.set("telinha-identity-tokens-v1", { [ME_ID]: { idToken: ID_TOKEN, expiresAt: Date.now() + 3_600_000, fingerprint } });
    });

    beforeEach(() => {
        rtc = installWebRtc();
        relays = installRelays();
        server = new FakeLiveRelay();
        server.serve(relays);
        setRendezvous(meetByRelays);
        link = openChannelLink(ADDRESS)!;
    });

    afterEach(() => {
        link.close();
        setRendezvous(null);
        const secrets = [ID_TOKEN, ANSWER_SDP, envelope.servidor.topico, envelope.servidor.endereco.slice(4), ...relays.sockets.flatMap(contents), ...relays.sockets.flatMap(topics)];
        relays.restore();
        rtc.restore();
        const text = getEventLog().map(e => e.msg).join("\n");
        for (const secret of secrets) assert.ok(!text.includes(secret), `"${secret.slice(0, 40)}" no log`);
    });

    const frames = (socket: FakeSocket) => socket.sent.map(text => JSON.parse(text));
    /** os eventos que o plugin mandou por esta conexao, como sairam */
    const events = (socket: FakeSocket) => socket.sent.filter(text => text.startsWith("[\"EVENT\""));
    const contents = (socket: FakeSocket): string[] => events(socket).map(text => JSON.parse(text)[1].content);
    /** os topicos que esta conexao escuta */
    const topics = (socket: FakeSocket): string[] => frames(socket).filter(([type]) => type === "REQ").flatMap(([, , filter]) => filter["#x"]);
    const openSockets = () => relays.sockets.filter(socket => socket.readyState !== 3).length;

    /** Pergunta e guarda o que deu, para os testes que passam o tempo. */
    function asking() {
        const result: { error?: unknown; op?: string; } = {};
        link.ask("estado").then(r => void (result.op = r.op), e => void (result.error = e));
        return result;
    }

    const noAnswer = (error: unknown) => error instanceof ServerError && error.motivo === "semResposta";

    test("abre os 8 so na hora, escuta a volta antes de pedir, e fecha todos quando ela chega", async () => {
        await flushPromises();
        assert.equal(relays.sockets.length, 0, "nada antes do primeiro pedido");
        assert.equal((await link.ask("estado")).op, "ok");

        assert.deepEqual(relays.all.map(relay => relay.sockets.length), RELAY_URLS.map(() => 1));
        assert.equal(openSockets(), 0);
        for (const socket of relays.sockets) {
            const [[req, , filter], [event, { tags }]] = frames(socket);
            assert.deepEqual([req, Object.keys(filter), event, tags], ["REQ", ["kinds", "#x"], "EVENT", [["x", envelope.servidor.topico]]]);
        }
        assert.equal(new Set(relays.sockets.flatMap(events)).size, 1, "o mesmo evento em todos");
        assert.deepEqual(server.asked.map(({ op, prova }) => [op, prova]), [["ligar", ID_TOKEN]]);

        // o canal esta aberto: outro pedido nao volta aos relays
        await link.ask("estado");
        assert.equal(relays.sockets.length, 8);
    });

    test("relays que repetem tudo: um pedido, uma volta e um canal so", async () => {
        for (const relay of relays.all) {
            const { receive } = relay;
            relay.receive = (socket, text) => {
                receive(socket, text);
                receive(socket, text);
            };
        }
        assert.equal((await link.ask("estado")).op, "ok");
        await flushPromises();
        assert.deepEqual([server.asked.length, server.channels.length, relays.sockets.length, openSockets()], [1, 1, 8, 0]);
    });

    test("sete relays ruins, cada um de um jeito: o oitavo, que demora, basta", async t => {
        const clock = useFakeClock(t);
        const parse = t.mock.method(JSON, "parse");
        const junk = ["nada", "null", "7", "{}", "[]", "[\"EVENT\"]", "[\"EVENT\",\"volta\",null]", "[\"EVENT\",\"volta\",{\"content\":7}]", "[\"EVENT\",\"volta\",{\"content\":\"<html>\"}]", "[\"EVENT\",\"volta\",{\"content\":\"\"}]", new ArrayBuffer(8), undefined];
        const bad: ((relay: FakeRelay) => void)[] = [
            relay => relay.connect = socket => socket.drop(),
            relay => relay.connect = () => { },
            // recusa tudo, como os que o Trystero larga
            relay => relay.receive = (socket, text) => {
                const [type, id] = JSON.parse(text);
                socket.deliver(JSON.stringify(type === "REQ" ? ["CLOSED", id, "auth-required: entre antes"] : ["OK", id.id, false, "blocked: fora"]));
                socket.deliver(JSON.stringify(["NOTICE", "rate-limited"]));
            },
            relay => relay.receive = socket => junk.forEach(data => socket.deliver(data)),
            relay => relay.receive = socket => socket.deliver(JSON.stringify(["EVENT", "volta", { content: "A".repeat(20_000_000) }])),
            // aceita e nunca fala
            relay => relay.receive = () => { },
            // desliga no meio
            relay => relay.receive = socket => socket.drop()
        ];
        bad.forEach((make, i) => make(relays.at(i)));
        relays.at(7).connect = socket => void setTimeout(() => socket.accept(), 3000);

        const asked = asking();
        await eventually(() => relays.sockets.length === 8);
        await clock.tickAsync(2999);
        assert.deepEqual([server.asked.length, asked.error], [0, undefined]);
        await clock.tickAsync(1);
        await eventually(() => asked.op);
        assert.equal(asked.op, "ok");
        assert.equal(openSockets(), 0, "o que ainda estava abrindo tambem fecha");
        assert.ok(parse.mock.calls.every(call => String(call.arguments[0]).length < 1_000_000), "a mensagem gigante nem e lida");
    });

    test("sem internet: os 8 fecham na hora, e quem espera sabe na hora", async t => {
        // o relogio fica parado: sem isso, so os 8 s acabariam com a espera
        useFakeClock(t);
        for (const relay of relays.all) relay.connect = socket => socket.drop();
        const result = asking();
        await eventually(() => result.error);
        assert.ok(noAnswer(result.error));
    });

    test("volta escrita por um estranho, antes da boa e em todos: ignorada", async () => {
        const replyTo = (topic: string, content: string) => createEvent(topic, content).then(text => JSON.parse(text)[1] as NostrEvent);
        const serve = relays.onEvent!;
        let strange = 0;
        relays.onEvent = async event => {
            if (event.tags[0][1] !== envelope.servidor.topico) return;
            const [topic] = topics(relays.sockets[0]);
            // a volta boa de outro pedido, e um texto qualquer
            for (const content of [envelope.pedidos[0].voltas[0].fio, "AAAA"]) {
                const fake = await replyTo(topic, content);
                for (const relay of relays.all) relay.publish(fake);
                strange++;
            }
            serve(event);
        };
        assert.equal((await link.ask("estado")).op, "ok");
        assert.ok(strange >= 2);
        assert.equal(server.pcs[0].remoteDescription!.sdp, ANSWER_SDP);
    });

    test("sem volta: repete aos 1 e 2,5 s com os mesmos bytes, tambem em quem abriu tarde, e desiste aos 8 s", async t => {
        const clock = useFakeClock(t);
        server.reply = null;
        relays.at(7).connect = socket => void setTimeout(() => socket.accept(), 1500);
        const asked = asking();
        await eventually(() => relays.sockets.length === 8 && events(relays.sockets[0]).length);
        const counts = () => [events(relays.sockets[0]).length, events(relays.sockets[7]).length];
        for (const [ms, expected] of [[999, [1, 0]], [1, [2, 0]], [500, [2, 1]], [999, [2, 1]], [1, [3, 2]], [5499, [3, 2]]] as const) {
            await clock.tickAsync(ms, 1);
            assert.deepEqual(counts(), expected, `${clock.now() - 1_000_000} ms`);
        }
        assert.equal(new Set(relays.sockets.flatMap(events)).size, 1, "os mesmos bytes");
        assert.equal(server.asked.length, 1);
        assert.deepEqual([asked.error, openSockets()], [undefined, 8]);
        await clock.tickAsync(1);
        assert.ok(noAnswer(asked.error));
        assert.equal(openSockets(), 0);
        await clock.tickAsync(20_000);
        assert.deepEqual([...counts(), relays.sockets.length], [3, 2, 8]);
    });

    test("a primeira volta se perdeu: a repeticao traz outra, e depois dela nada mais sai", async t => {
        const clock = useFakeClock(t);
        const serve = relays.onEvent!;
        let copies = 0;
        // as 8 copias do primeiro pedido ficam sem volta
        relays.onEvent = event => ++copies > 8 && serve(event);
        const asked = asking();
        await eventually(() => copies === 8);
        await clock.tickAsync(1000);
        await eventually(() => asked.op);
        assert.equal(asked.op, "ok");
        await clock.tickAsync(20_000);
        assert.deepEqual(relays.sockets.map(socket => events(socket).length), RELAY_URLS.map(() => 2));
        assert.equal(openSockets(), 0);
    });

    test("fechado em qualquer ponto: nenhum relay sobra aberto, e nenhum abre depois", async t => {
        const clock = useFakeClock(t);
        server.reply = null;
        const opened = new Set<number>();
        // a cifra e a assinatura correm no tempo real: com o PC ocupado, demoram mais voltas
        for (let turns = 0; turns < 40 || (opened.size < 2 && turns < 500); turns++) {
            const before = relays.sockets.length;
            link = openChannelLink(ADDRESS)!;
            const asked = asking();
            for (let i = 0; i < turns; i++) await flushPromises();
            const atClose = relays.sockets.length;
            link.close();
            await clock.tickAsync(3000, 500);
            assert.ok(noAnswer(asked.error), `${turns}`);
            assert.deepEqual([relays.sockets.length, openSockets()], [atClose, 0], `${turns}`);
            opened.add(atClose - before);
        }
        assert.deepEqual([...opened], [0, 8], "fechou antes e depois de abrir os relays");
    });
});
