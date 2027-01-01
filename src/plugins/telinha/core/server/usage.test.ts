/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do uso do dia (core/server/usage.ts), com o servidor do Telinha falso atras dos relays falsos: quando vai, o que vai, e
// tudo o que nao pode acontecer por causa dele. A cifra e de verdade e corre fora do relogio falso, que so anda com ela parada
// (pass). O plugin inteiro, com a call que vem em seguida: index.project.test.tsx; sem servidor do Telinha: index.server.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/usage.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/project-server";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test, type TestContext } from "node:test";

import { authorizeIdentity, prepareIdentity } from "@plugins/telinha/core/identity";
import { getLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { MAX_TOKEN_AGE_MS, OAUTH_REDIRECT_URI } from "@plugins/telinha/core/identity/config";
import { settings } from "@plugins/telinha/settings";
import { eventually, type FakeClock, flushPromises, useFakeClock } from "@test/fakes/clock";
import { type FakeRelays, installRelays } from "@test/fakes/relays";
import { dataStoreData, dataStoreImpl, makeUser, ME_ID, modals, OTHER_ID, pluginSettings, restCalls, restControl, toasts, UserStore } from "@test/fakes/vencord";
import { installWebRtc, type WebRtcEnv } from "@test/fakes/webrtc";
import { cipherDone } from "@test/helpers/cipher";
import { envelope, FakeLiveRelay } from "@test/helpers/live-relay";
import { serverAddress } from "@test/helpers/server-owner";
import { type FakeDiscord, installFakeDiscord, makeIdToken, makeRsaKey, type TestKey, tokenResponse } from "@test/helpers/wpa-identity";
import { logged, logMark, logSince } from "@test/helpers/wpa-session";
import type { ReactElement } from "react";

import { startUsageReports, stopUsageReports } from "./usage";

const TOKENS_KEY = "telinha-identity-tokens-v1";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** meio-dia, neste PC: o dia vira so dali a 12 h */
const NOON = new Date(2027, 0, 1, 12).getTime();

describe("o uso do dia", () => {
    let rtc: WebRtcEnv;
    let relays: FakeRelays;
    let server: FakeLiveRelay;
    let discord: FakeDiscord;
    let key: TestKey;
    let fingerprint: string;
    let mark: ReturnType<typeof logMark>;

    /** Contas que ja autorizaram o Telinha neste PC. */
    const authorized = (...ids: string[]) => dataStoreData.set(TOKENS_KEY, Object.fromEntries(ids.map(id => [id, { idToken: `prova-de-${id}`, expiresAt: Date.now() + MAX_TOKEN_AGE_MS, fingerprint }])));
    const people = () => server.usage.map(({ nome, prova }) => [nome, prova]);
    const openSockets = () => relays.sockets.filter(s => s.readyState !== 3).length;
    const lines = () => logSince(mark).filter(e => e.msg.startsWith("Servidor do Telinha")).map(e => `${e.level}: ${e.msg}`);

    /** Passa o tempo, um minuto de cada vez, com a cifra de cada um acabada: o prazo de 8 s do pedido nao vence antes dela. */
    async function pass(clock: FakeClock, ms: number) {
        for (let left = ms; left > 0; left -= MINUTE) {
            clock.tick(Math.min(MINUTE, left));
            await cipherDone();
        }
    }

    function opensDiscord(t: TestContext, startEpoch = NOON): FakeClock {
        const clock = useFakeClock(t, { startEpoch });
        startUsageReports();
        return clock;
    }

    async function reopens() {
        stopUsageReports();
        startUsageReports();
        await cipherDone();
    }

    /** Passa o tempo e espera o `n`-esimo uso ser anotado. */
    async function notedAfter(clock: FakeClock, ms: number, n: number) {
        await pass(clock, ms);
        await cipherDone();
        assert.equal(logged(/uso do dia anotado/, mark).length, n);
    }

    before(async () => {
        rtc = installWebRtc();
        key = makeRsaKey("k1");
        discord = installFakeDiscord({ keys: [key.jwk] });
        ({ fingerprint } = await getLocalCertificate());
    });

    after(() => {
        discord.restore();
        rtc.restore();
    });

    beforeEach(() => {
        relays = installRelays();
        server = new FakeLiveRelay();
        server.serve(relays);
        mark = logMark();
        restCalls.length = 0;
        UserStore.setCurrentUser(makeUser(ME_ID, "eu.mesmo", { globalName: "Nome de Exibição" }));
        authorized(ME_ID);
    });

    afterEach(() => {
        stopUsageReports();
        assert.deepEqual([modals.list().length, toasts.length, server.asked.length], [0, 0, 0], "nenhuma janela, nenhum aviso e nenhum canal");
        const log = logSince(mark).map(e => e.msg).join("\n");
        for (const secret of ["eu.mesmo", "Nome de", ME_ID, "prova-de", "TL1-", fingerprint.slice(8)]) assert.ok(!log.includes(secret), `"${secret}" no registro`);
        relays.restore();
        dataStoreData.delete("telinha-server-usage-v1");
        UserStore.reset();
        pluginSettings.reset();
    });

    test("ao abrir o Discord: 60 s depois, e so entao, um pedido com a prova, a impressao e o nome de usuario, e nada mais", async t => {
        const clock = opensDiscord(t);
        await pass(clock, MINUTE - 1);
        assert.equal(relays.sockets.length, 0, "a abertura do Discord nao sente");

        await notedAfter(clock, 1, 1);
        assert.deepEqual(server.usage, [{ v: 1, op: "uso", prova: `prova-de-${ME_ID}`, impressao: fingerprint.slice(8), nome: "eu.mesmo" }]);
        assert.match(server.usage[0].impressao, /^[0-9a-f]{64}$/);
        assert.deepEqual([relays.sockets.length, openSockets()], [8, 0], "uma vez em cada relay, e todos fechados");
        assert.deepEqual(lines(), ["info: Servidor do Telinha: uso do dia anotado"]);

        // o dia inteiro: nem com o Discord aberto, nem abrindo de novo
        await pass(clock, 11 * 60 * MINUTE);
        await reopens();
        await pass(clock, 40 * MINUTE);
        assert.deepEqual([server.usage.length, relays.sockets.length], [1, 8]);
    });

    test("o dia virou com o Discord aberto: outro uso, ate 30 min depois; e um por dia", async t => {
        const clock = opensDiscord(t);
        await notedAfter(clock, MINUTE, 1);
        // meia-noite daqui a 11 h e 59 min; as conferidas sao a cada 30 min desde que o plugin ligou
        await pass(clock, 12 * 60 * MINUTE - MINUTE - 1);
        assert.equal(server.usage.length, 1);
        await notedAfter(clock, 30 * MINUTE, 2);
        await pass(clock, 20 * 60 * MINUTE);
        assert.equal(server.usage.length, 2);
    });

    test("vai sempre ao servidor do Telinha, nunca ao de outra pessoa, com a opcao ligada ou desligada, em qualquer sistema", async t => {
        const clock = useFakeClock(t, { startEpoch: NOON });
        for (const [i, liveServer] of [true, false].entries()) {
            pluginSettings.load({ liveServer, liveServerAddress: serverAddress(2) });
            assert.equal(settings.def.liveServer.hidden(), true, "aqui nao e Windows");
            dataStoreData.delete("telinha-server-usage-v1");
            await reopens();
            await notedAfter(clock, MINUTE, i + 1);
        }
        const topics = relays.sockets.flatMap(s => s.sent).map(text => JSON.parse(text)).filter(([type]) => type === "EVENT").map(([, event]) => event.tags[0][1]);
        assert.deepEqual([...new Set(topics)], [envelope.servidor.topico]);
    });

    describe("a autorizacao do Discord", () => {
        test("sem ela nada e mandado, e nenhuma janela abre; quem autoriza e anotado logo depois", async t => {
            dataStoreData.delete(TOKENS_KEY);
            const clock = opensDiscord(t);
            await prepareIdentity();
            await pass(clock, 2 * 60 * MINUTE);
            assert.deepEqual([relays.sockets.length, restCalls.length, modals.list().length], [0, 0, 0]);

            const idToken = await makeIdToken({ userId: ME_ID, fingerprint, key });
            discord.tokenImpl = () => tokenResponse({ id_token: idToken });
            const done = authorizeIdentity();
            const modal = await eventually(() => modals.top());
            const { callback, state } = (modals.element(modal.key) as ReactElement<{ state: string; callback(r: object): void; }>).props;
            callback({ location: `${OAUTH_REDIRECT_URI}?code=C&state=${state}&iss=https%3A%2F%2Fdiscord.com` });
            modals.close(modal.key);
            assert.equal(await done, true);
            await notedAfter(clock, 0, 1);
            assert.deepEqual(people(), [["eu.mesmo", idToken]]);
        });

        test("a prova guardada que fica pronta (ao abrir o Discord, ao entrar numa call) nao apressa nada", async t => {
            const clock = opensDiscord(t);
            await prepareIdentity();
            await cipherDone();
            assert.equal(relays.sockets.length, 0);
            await notedAfter(clock, MINUTE, 1);
        });

        test("prova vencida: renova sem janela; o Discord nao deixa: nada vai", async t => {
            const clock = opensDiscord(t);
            dataStoreData.set(TOKENS_KEY, { [ME_ID]: { idToken: "velha", expiresAt: Date.now() - MAX_TOKEN_AGE_MS - 1, fingerprint } });
            restControl.handler = async () => ({ body: { authorized: false }, status: 200 });
            await pass(clock, MINUTE);
            await eventually(() => restCalls.length === 1);
            await cipherDone();
            assert.deepEqual([relays.sockets.length, modals.list().length], [0, 0]);

            const idToken = await makeIdToken({ userId: ME_ID, fingerprint, key });
            discord.tokenImpl = () => tokenResponse({ id_token: idToken });
            restControl.handler = async ({ method, request }) => {
                if (method === "get") return { body: request.url.endsWith("/disclosures") ? { all_acked: true } : { authorized: true }, status: 200 };
                return { body: { location: `${OAUTH_REDIRECT_URI}?code=C&state=${(request.query as Record<string, string>).state}&iss=https%3A%2F%2Fdiscord.com` }, status: 200 };
            };
            await notedAfter(clock, 30 * MINUTE, 1);
            assert.deepEqual(people(), [["eu.mesmo", idToken]]);
        });
    });

    test("a conta mudou no mesmo PC: manda a dela, com a prova dela; voltar para a primeira no mesmo dia nao manda de novo", async t => {
        authorized(ME_ID, OTHER_ID);
        const clock = opensDiscord(t);
        await notedAfter(clock, MINUTE, 1);
        UserStore.setCurrentUser(makeUser(OTHER_ID, "outra.conta"));
        await notedAfter(clock, 30 * MINUTE, 2);
        UserStore.setCurrentUser(makeUser(ME_ID, "eu.mesmo"));
        await pass(clock, 60 * MINUTE);
        assert.deepEqual(people(), [["eu.mesmo", `prova-de-${ME_ID}`], ["outra.conta", `prova-de-${OTHER_ID}`]]);
    });

    test("ninguem entrou no Discord ainda: nada, e a conferida seguinte pega", async t => {
        UserStore.setCurrentUser(null);
        const clock = opensDiscord(t);
        await pass(clock, MINUTE);
        assert.equal(relays.sockets.length, 0);
        UserStore.setCurrentUser(makeUser(ME_ID, "eu.mesmo"));
        await notedAfter(clock, 30 * MINUTE, 1);
    });

    test("o relogio do PC estava um mes adiantado: corrigido, o dia de verdade e anotado", async t => {
        const clock = opensDiscord(t, NOON + 31 * DAY);
        authorized(ME_ID);
        await notedAfter(clock, MINUTE, 1);
        stopUsageReports();
        clock.restore();
        await notedAfter(opensDiscord(t), MINUTE, 2);
    });

    describe("quando falha", () => {
        // cada uma com o que o registro diz
        const failures: [string, () => void, RegExp, number?][] = [
            ["sem internet", () => relays.all.forEach(r => r.connect = s => s.drop()), /nenhum relay atendeu/],
            ["o servidor calado, por 8 s", () => { server.usageReply = null; }, /semResposta/, 8000],
            ["o servidor recusa", () => { server.usageReply = { v: 1, op: "erro", motivo: "provaErrada" }; }, /provaErrada/]
        ];
        for (const [i, [name, fail, text, wait = 0]] of failures.entries()) {
            test(`${name}: uma linha so no registro, nada na tela, e a conferida seguinte tenta de novo`, async t => {
                // um dia para cada: a linha do registro e uma a cada 6 h
                const clock = opensDiscord(t, NOON + i * DAY);
                fail();
                await pass(clock, MINUTE);
                if (wait) {
                    await eventually(() => server.usage.length);
                    await pass(clock, wait - 1);
                    assert.deepEqual([openSockets(), lines().length], [8, 0], "ainda no prazo");
                    await pass(clock, 1);
                }
                await eventually(() => lines().length);
                assert.match(lines()[0], text);
                assert.match(lines()[0], /^info: Servidor do Telinha: uso do dia não anotado, tento de novo em 30 min \(/);
                assert.equal(openSockets(), 0);
                const tried = relays.sockets.length;
                await pass(clock, 29 * MINUTE - wait - 1);
                assert.equal(relays.sockets.length, tried, "nao insiste antes");
                await pass(clock, 1);
                await eventually(() => relays.sockets.length === tried + 8);
                await cipherDone();
                assert.equal(lines().length, 1);

                // voltou
                relays.all.forEach(r => r.connect = s => s.accept());
                server.usageReply = { v: 1, op: "anotado" };
                await notedAfter(clock, 30 * MINUTE, 1);
            });
        }
    });

    describe("o plugin para", () => {
        test("antes dos 60 s: nada vai, nem depois; ligado de novo, conta 60 s outra vez", async t => {
            const clock = opensDiscord(t);
            await pass(clock, 59_000);
            stopUsageReports();
            await pass(clock, 3 * 60 * MINUTE);
            assert.equal(relays.sockets.length, 0);

            startUsageReports();
            await pass(clock, 59_000);
            assert.equal(relays.sockets.length, 0);
            await notedAfter(clock, 1000, 1);
        });

        test("no meio: os relays fecham na hora, e nada mais acontece", async t => {
            const clock = opensDiscord(t);
            server.usageReply = null;
            await pass(clock, MINUTE);
            await eventually(() => server.usage.length);
            assert.equal(openSockets(), 8);
            stopUsageReports();
            await cipherDone();
            assert.equal(openSockets(), 0);
            await pass(clock, 60 * MINUTE);
            assert.deepEqual([relays.sockets.length, lines()], [8, []]);
        });

        test("em cada passo antes dos relays: nenhum abre, e o Discord nem e consultado", async t => {
            const clock = opensDiscord(t);
            // vencida: se seguisse, renovaria
            dataStoreData.set(TOKENS_KEY, { [ME_ID]: { idToken: "velha", expiresAt: Date.now() - MAX_TOKEN_AGE_MS - 1, fingerprint } });
            const reading = Promise.withResolvers<void>();
            const get = t.mock.method(dataStoreImpl, "get", async () => void await reading.promise);
            await pass(clock, MINUTE);
            stopUsageReports();
            get.mock.restore();
            reading.resolve();
            await cipherDone();
            assert.deepEqual([relays.sockets.length, restCalls.length], [0, 0]);

            authorized(ME_ID);
            for (let turns = 0; turns < 12; turns++) {
                const before = relays.sockets.length;
                startUsageReports();
                clock.tick(MINUTE);
                for (let i = 0; i < turns; i++) await flushPromises();
                const atStop = relays.sockets.length;
                stopUsageReports();
                await cipherDone();
                assert.deepEqual([relays.sockets.length, openSockets()], [atStop, 0], `${turns}`);
                if (atStop > before) break;
            }
        });

        test("ligar duas vezes e ligar uma", async t => {
            const clock = opensDiscord(t);
            startUsageReports();
            await notedAfter(clock, MINUTE, 1);
            await cipherDone();
            assert.equal(relays.sockets.length, 8);
        });
    });
});
