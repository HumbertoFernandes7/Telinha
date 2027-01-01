/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do cano ate o servidor da live pelo canal de dados (channel.ts): os relays, o WebRTC e o servidor sao falsos, e a
// cifra e de verdade. A live inteira por ele esta em core/streaming.server.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/channel.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, test, type TestContext } from "node:test";

import { getLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { ICE_SERVERS } from "@plugins/telinha/protocol";
import { getEventLog } from "@plugins/telinha/store";
import { eventually, flushPromises, useFakeClock } from "@test/fakes/clock";
import { dataStoreData, dataStoreImpl, ME_ID } from "@test/fakes/vencord";
import { FakeRTCPeerConnection, installWebRtc, type WebRtcEnv } from "@test/fakes/webrtc";
import { ANSWER_SDP, envelope, FakeLiveRelay, HELLO } from "@test/helpers/live-relay";

import { readServerAddress } from "./address";
import { openChannelLink, setRendezvous } from "./channel";
import { ServerError, type ServerLink, type ServerNotice } from "./types";

const TOKENS_KEY = "telinha-identity-tokens-v1";
const ID_TOKEN = "prova-que-nao-pode-ir-para-o-log";
const ADDRESS = { kind: "relay", key: readServerAddress(envelope.servidor.endereco)! } as const;
const JOINED = { v: 1, op: "aviso", que: "amigoEntrou", amigo: "peerA" };
const refusedWith = (motivo: string) => (e: unknown) => e instanceof ServerError && e.motivo === motivo;

describe("cano pelo canal de dados", () => {
    let rtc: WebRtcEnv;
    let relay: FakeLiveRelay;
    let link: ServerLink;
    let certificate: RTCCertificate;
    const pcs = () => FakeRTCPeerConnection.instances;

    before(async () => {
        rtc = installWebRtc();
        const cert = await getLocalCertificate();
        ({ certificate } = cert);
        rtc.restore();
        dataStoreData.set(TOKENS_KEY, { [ME_ID]: { idToken: ID_TOKEN, expiresAt: Date.now() + 3_600_000, fingerprint: cert.fingerprint } });
    });

    beforeEach(() => {
        rtc = installWebRtc();
        relay = new FakeLiveRelay();
        setRendezvous(relay.meet);
        link = openChannelLink(ADDRESS)!;
    });

    afterEach(() => {
        link.close();
        setRendezvous(null);
        rtc.restore();
        const text = getEventLog().map(e => e.msg).join("\n");
        for (const secret of [ID_TOKEN, ANSWER_SDP, "192.0.2."]) assert.ok(!text.includes(secret), `"${secret}" no log`);
    });

    /** Pergunta e guarda o erro, para os testes que passam o tempo. */
    function asking(op = "estado", timeoutMs?: number) {
        const result: { error?: unknown; reply?: unknown; } = {};
        link.ask(op, {}, timeoutMs).then(r => void (result.reply = r), e => void (result.error = e));
        return result;
    }

    /** Canal aberto, com o relogio falso. */
    async function opened(t: TestContext) {
        const clock = useFakeClock(t);
        await link.ask("estado");
        return clock;
    }

    test("so com o endereco publicado, e com quem leve o pedido", () => {
        assert.equal(openChannelLink({ kind: "tunnel", port: 8787, token: "x" }), null);
        setRendezvous(null);
        assert.equal(openChannelLink(ADDRESS), null);
    });

    test("abre no primeiro pedido: prova e oferta pelo relay, e o pedido so dentro do canal", async t => {
        const candidate = (i: number, rest: string) => `a=candidate:${i} 1 ${rest} typ host`;
        const good = Array.from({ length: 15 }, (_, i) => candidate(i, `udp 1 192.0.2.${i} 5000`));
        const sdp = ["v=0", candidate(90, "tcp 1 192.0.2.90 9"), candidate(91, "udp 1 2001:db8::1 5000"), ...good, "a=sctp-port:5000", ""].join("\r\n");
        t.mock.method(FakeRTCPeerConnection.prototype, "setLocalDescription", async function (this: FakeRTCPeerConnection) {
            this.iceGatheringState = "gathering";
            this.localDescription = { type: "offer", sdp };
        });
        const clock = useFakeClock(t);
        await flushPromises();
        assert.equal(pcs().length, 0, "nada antes do primeiro pedido");

        let sent: unknown;
        relay.answer = request => {
            sent = request;
            return { v: 1, n: request.n, op: "pronto", sobe: "chave" };
        };
        const asked = link.ask("iniciar", { live: "0123456789abcdef", n: 99, op: "outra" });
        await eventually(() => pcs()[0]?.localDescription);
        await clock.tickAsync(1999);
        assert.equal(relay.asked.length, 0, "espera 2 s pelos enderecos");
        await clock.tickAsync(1);
        assert.deepEqual(await asked, { v: 1, n: 1, op: "pronto", sobe: "chave" });

        const [pc] = pcs();
        assert.equal(pcs().length, 1);
        assert.deepEqual(pc.config, { iceServers: ICE_SERVERS, certificates: [certificate] });
        assert.deepEqual(pc.dataChannels.map(c => [c.label, c.init]), [["telinha-live", undefined]], "ordenado e confiavel: o padrao");
        assert.deepEqual(relay.asked, [{ v: 1, op: "ligar", prova: ID_TOKEN, oferta: ["v=0", ...good.slice(0, 12), "a=sctp-port:5000", ""].join("\r\n") }]);
        assert.deepEqual(pc.remoteDescription, { type: "answer", sdp: ANSWER_SDP });
        assert.deepEqual(sent, { live: "0123456789abcdef", v: 1, n: 1, op: "iniciar" });
    });

    test("pedidos juntos usam o mesmo canal, na ordem, e cada resposta acha o seu", async () => {
        const seen: any[] = [];
        relay.answer = request => void seen.push(request);
        const answers = Promise.all([link.ask("entrar", { amigo: "a" }), link.ask("tirar", { amigo: "a" })]);
        await eventually(() => seen.length === 2);
        relay.say({ v: 1, n: 2, op: "ok" });
        relay.say({ v: 1, n: 1, op: "entrou", amigo: "a", resposta: "sdp" });
        assert.deepEqual((await answers).map(a => a.op), ["entrou", "ok"]);
        assert.deepEqual(seen.map(r => [r.n, r.op]), [[1, "entrar"], [2, "tirar"]]);
        assert.equal(relay.asked.length, 1);
    });

    test("recusa do servidor: o motivo e quem ocupa; o que nao e resposta e ignorado", async () => {
        relay.answer = ({ n }) => {
            relay.channels[0].receive("<html>");
            relay.channels[0].receive(new ArrayBuffer(4));
            for (const junk of [null, 7, { v: 2, n, op: "ok" }, { v: 1, n }, { v: 1, n: n + 1, op: "ok" }, HELLO]) relay.say(junk);
            return { v: 1, n, op: "erro", motivo: "ocupado", quem: "111" };
        };
        await assert.rejects(link.ask("iniciar"), e => refusedWith("ocupado")(e) && (e as ServerError).quem === "111");
    });

    test("avisos chegam sozinhos, ate quem ouvia sair", async () => {
        const seen: string[] = [];
        const off = link.onNotice((n: ServerNotice) => seen.push(n.que));
        await link.ask("estado");
        relay.say(JOINED);
        off();
        relay.say(JOINED);
        assert.deepEqual(seen, ["amigoEntrou"]);
    });

    test("cada passo da abertura tem o prazo dele, e no fim nada fica aberto", async t => {
        const clock = useFakeClock(t);
        // a preparacao (aqui, o DataStore travado)
        const get = t.mock.method(dataStoreImpl, "get", () => new Promise(() => { }));
        let asked = asking();
        await clock.tickAsync(7999);
        assert.equal(asked.error, undefined);
        await clock.tickAsync(1);
        assert.ok(refusedWith("semResposta")(asked.error));
        get.mock.restore();

        // os relays: os 8 s sao deles, e nao sobram dos enderecos, que aqui levam os 2 s inteiros
        const gathering = t.mock.method(FakeRTCPeerConnection.prototype, "setLocalDescription", async function (this: FakeRTCPeerConnection) {
            this.iceGatheringState = "gathering";
        });
        relay.reply = null;
        asked = asking();
        await eventually(() => pcs()[0]?.iceGatheringState === "gathering");
        await clock.tickAsync(2000);
        await eventually(() => relay.asked.length === 1);
        gathering.mock.restore();
        await clock.tickAsync(7999);
        assert.deepEqual([asked.error, relay.signals[0].aborted], [undefined, false]);
        await clock.tickAsync(1);
        assert.ok(refusedWith("semResposta")(asked.error));
        assert.equal(relay.signals[0].aborted, true, "quem leva o pedido para de insistir");

        // a conexao: o servidor responde e nao diz "oi"; nenhum pedido vai antes disso
        relay = new FakeLiveRelay();
        relay.hello = null;
        relay.answer = () => assert.fail("pedido antes do \"oi\"");
        setRendezvous(relay.meet);
        link = openChannelLink(ADDRESS)!;
        asked = asking();
        await eventually(() => relay.pcs[0]?.remoteDescription);
        await clock.tickAsync(4999);
        assert.equal(asked.error, undefined);
        await clock.tickAsync(1);
        assert.ok(refusedWith("semResposta")(asked.error));
        assert.deepEqual(pcs().map(pc => pc.connectionState), ["closed", "closed"]);
    });

    test("\"oi\" de outra versao: recusa com o motivo", async () => {
        for (const hello of [{ ...HELLO, versao: 2 }, { ...HELLO, v: 2 }]) {
            relay.hello = hello;
            await assert.rejects(link.ask("estado"), refusedWith("versao"));
            assert.equal(relay.pcs.at(-1)!.connectionState, "closed");
        }
    });

    test("recusado ja no \"ligar\": o motivo do servidor; volta torta ou resposta que o Chromium recusa: sem resposta", async t => {
        const cases: [object, string][] = [
            [{ v: 1, op: "erro", motivo: "naoLiberado" }, "naoLiberado"], [{ v: 1, op: "outra" }, "semResposta"], [{ v: 2, op: "ligou", resposta: "x" }, "semResposta"]
        ];
        for (const [reply, motivo] of cases) {
            relay.reply = reply;
            await assert.rejects(link.ask("estado"), refusedWith(motivo), JSON.stringify(reply));
        }
        // a volta que nao abre: alguem escreveu no topico, e quem levou o pedido nao conferiu
        setRendezvous(async () => "AAAA");
        await assert.rejects(openChannelLink(ADDRESS)!.ask("estado"), refusedWith("semResposta"));

        relay.reply = { v: 1, op: "ligou", resposta: ANSWER_SDP };
        t.mock.method(FakeRTCPeerConnection.prototype, "setRemoteDescription", async () => {
            throw new DOMException(`Failed to parse "${ANSWER_SDP}"`, "OperationError");
        });
        await assert.rejects(link.ask("estado"), refusedWith("semResposta"));
        assert.ok(pcs().every(pc => pc.connectionState === "closed"));
    });

    test("sem autorizacao do Discord: \"semProva\", e nada vai aos relays", async () => {
        const tokens = dataStoreData.get(TOKENS_KEY);
        dataStoreData.delete(TOKENS_KEY);
        await assert.rejects(link.ask("estado"), refusedWith("semProva"));
        assert.deepEqual([relay.asked.length, pcs().length], [0, 0]);
        // autorizou: o mesmo cano ja serve
        dataStoreData.set(TOKENS_KEY, tokens);
        assert.equal((await link.ask("estado")).op, "ok");
    });

    test("o canal cai: quem esperava falha na hora, e o proximo pedido abre outro", async () => {
        const falls: [string, (pc: FakeRTCPeerConnection) => void][] = [
            ["o servidor fechou", pc => pc.dataChannels[0].close()], ["a conexao caiu", pc => pc.setConnectionState("failed")]
        ];
        for (const [i, [name, fall]] of falls.entries()) {
            await link.ask("estado");
            assert.equal(relay.asked.length, i + 1, name);
            const { answer } = relay;
            let waiting = 0;
            relay.answer = () => void waiting++;
            const both = [asking("tirar"), asking("entrar")];
            await eventually(() => waiting === 2);
            fall(relay.pcs.at(-1)!);
            await flushPromises();
            for (const { error } of both) assert.ok(refusedWith("semResposta")(error), name);
            assert.equal(relay.pcs.at(-1)!.connectionState, "closed", name);
            relay.answer = answer;
        }
        assert.equal((await link.ask("estado")).op, "ok");
        assert.equal(relay.asked.length, 3);
    });

    test("prazo da resposta: 3 s, 8 s para \"entrar\", ou o pedido, do canal aberto; o canal continua, e a atrasada nao atrapalha", async t => {
        const clock = await opened(t);
        relay.answer = () => undefined;
        for (const [op, timeoutMs, expected] of [["estado", undefined, 3000], ["entrar", undefined, 8000], ["estado", 500, 500]] as const) {
            const asked = asking(op, timeoutMs);
            await clock.tickAsync(expected - 1);
            assert.equal(asked.error, undefined, `${op}: ainda no prazo`);
            await clock.tickAsync(1);
            assert.ok(refusedWith("semResposta")(asked.error), `${op}: ${expected} ms`);
        }
        relay.say({ v: 1, n: 2, op: "ok" });
        relay.answer = ({ n }) => ({ v: 1, n, op: "ok" });
        assert.equal((await link.ask("estado")).op, "ok");
        assert.equal(relay.asked.length, 1);
    });

    test("sem resposta e sem contato (o servidor reiniciou): larga o canal em vez de esperar o Chromium desistir dele", async t => {
        const clock = await opened(t);
        relay.answer = () => undefined;
        const [first, second] = [asking("estado"), asking("entrar")];
        await clock.tickAsync(1000);
        relay.pcs[0].setConnectionState("disconnected");
        await clock.tickAsync(1999);
        assert.equal(relay.pcs[0].connectionState, "disconnected", "uma falha curta da rede nao derruba");
        await clock.tickAsync(1);
        assert.ok([first, second].every(({ error }) => refusedWith("semResposta")(error)));
        assert.equal(relay.pcs[0].connectionState, "closed");

        relay.answer = ({ n }) => ({ v: 1, n, op: "ok" });
        await link.ask("estado");
        assert.equal(relay.asked.length, 2);
    });

    test("recusado ao reabrir: \"semResposta\", porque o servidor nao leu o pedido", async () => {
        await link.ask("estado");
        relay.channels[0].close();
        relay.reply = { v: 1, op: "erro", motivo: "muitosPedidos" };
        await assert.rejects(link.ask("tirar", { amigo: "peerA" }), refusedWith("semResposta"));
    });

    test("fechado em qualquer ponto da abertura: nenhuma conexao sobra aberta", async () => {
        for (let turns = 0; turns < 60; turns++) {
            link = openChannelLink(ADDRESS)!;
            const asked = asking();
            for (let i = 0; i < turns; i++) await null;
            link.close();
            await flushPromises();
            assert.ok(refusedWith("semResposta")(asked.error), `${turns}`);
            assert.ok(pcs().every(pc => pc.connectionState === "closed"), `${turns}`);
        }
        assert.ok(pcs().length, "chegou a abrir conexao");
    });

    test("fechado: larga tudo, abrindo ou aberto, e nao pergunta mais nada", async () => {
        relay.reply = null;
        link.onNotice(() => assert.fail("fechado nao avisa"));
        const asked = asking();
        await eventually(() => relay.asked.length === 1);
        link.close();
        await flushPromises();
        assert.ok(refusedWith("semResposta")(asked.error));
        assert.deepEqual([relay.signals[0].aborted, pcs()[0].connectionState], [true, "closed"]);
        await assert.rejects(link.ask("estado"), refusedWith("semResposta"));
        assert.equal(relay.asked.length, 1);

        relay = new FakeLiveRelay();
        setRendezvous(relay.meet);
        link = openChannelLink(ADDRESS)!;
        await link.ask("estado");
        const before = getEventLog().length;
        link.close();
        assert.equal(relay.pcs[0].connectionState, "closed");
        assert.equal(getEventLog().length, before, "fechar nao e queda");
    });
});
