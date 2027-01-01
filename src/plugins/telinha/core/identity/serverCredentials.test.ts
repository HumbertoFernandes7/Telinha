/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// getServerCredentials (core/identity/index.ts): a prova que vai ao servidor da live, com o Discord falso de index.test.ts.
// Em ordem: o descanso de 30 min da renovacao sem janela e um so por processo.
// Rodar:  pnpm test:file src/plugins/telinha/core/identity/serverCredentials.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { eventually } from "@test/fakes/clock";
import { dataStoreData, makeUser, ME_ID, modals, restCalls, restControl, UserStore } from "@test/fakes/vencord";
import { installWebRtc, type WebRtcEnv } from "@test/fakes/webrtc";
import { type FakeDiscord, installFakeDiscord, makeIdToken, makeRsaKey, type ShiftableNow, shiftableNow, type TestKey, tokenResponse } from "@test/helpers/wpa-identity";

import { getLocalCertificate, type LocalCertificate } from "./certificate";
import { MAX_TOKEN_AGE_MS, OAUTH_REDIRECT_URI } from "./config";
import { nonceForFingerprint } from "./fingerprint";
import { authorizeIdentity, forgetIdentity, getLocalIdentityState, getServerCredentials, type LocalIdentityState, subscribeLocalIdentity } from "./index";
import { decodeJwt } from "./jwt";

const TOKENS_KEY = "telinha-identity-tokens-v1";

describe("getServerCredentials", () => {
    let rtc: WebRtcEnv;
    let clock: ShiftableNow;
    let discord: FakeDiscord;
    let key: TestKey;
    let cert: LocalCertificate;
    const states: LocalIdentityState[] = [];

    const store = (over: object = {}) => dataStoreData.set(TOKENS_KEY, { [ME_ID]: { idToken: "guardado", expiresAt: Date.now() + 3_600_000, fingerprint: cert.fingerprint, ...over } });

    /** O Discord ja conhece o app: autoriza sem janela. `authorized: false` = nao conhece. */
    function discordAnswers(authorized: boolean) {
        restControl.handler = async ({ method, request }) => {
            if (method === "get") return { body: request.url.endsWith("/disclosures") ? { all_acked: true } : { authorized }, status: 200 };
            const { state } = request.query as Record<string, string>;
            return { body: { location: `${OAUTH_REDIRECT_URI}?code=C&state=${state}&iss=https%3A%2F%2Fdiscord.com` }, status: 200 };
        };
    }

    before(async () => {
        clock = shiftableNow();
        rtc = installWebRtc();
        key = makeRsaKey("k1");
        discord = installFakeDiscord({ keys: [key.jwk] });
        discord.tokenImpl = async () => tokenResponse({ id_token: await makeIdToken({ userId: ME_ID, fingerprint: cert.fingerprint, key }) });
        cert = await getLocalCertificate();
        subscribeLocalIdentity(s => states.push(s));
    });

    beforeEach(() => {
        states.length = restCalls.length = 0;
        discordAnswers(true);
    });

    after(() => {
        discord.restore();
        rtc.restore();
        clock.restore();
        UserStore.reset();
    });

    const assertQuiet = () => assert.deepEqual([restCalls.length, discord.calls.length, modals.list().length, states.length], [0, 0, 0, 0]);

    test("nunca autorizou aqui, ou sem usuario: null, sem perguntar nada ao Discord", async () => {
        assert.equal(await getServerCredentials(), null);
        store();
        UserStore.setCurrentUser(null);
        assert.equal(await getServerCredentials(), null);
        UserStore.reset();
        assertQuiet();
    });

    test("token guardado e aceito: ele e o certificado dele, sem rede e sem mexer no estado da sala", async () => {
        // vencido ha 6 dias ainda vale: a carencia e a mesma do servidor
        store({ expiresAt: Date.now() - MAX_TOKEN_AGE_MS + 24 * 3_600_000 });
        const credentials = (await getServerCredentials())!;
        assert.ok(credentials.certificate === cert.certificate);
        assert.equal(credentials.idToken, "guardado");
        assert.equal(getLocalIdentityState().status, "loading", "nem carregado");
        assertQuiet();
    });

    test("outra conta no mesmo PC comeca do zero: a prova da primeira nunca sai por ela", async () => {
        store();
        UserStore.setCurrentUser(makeUser("999999999999999999", "outra conta"));
        assert.equal(await getServerCredentials(), null);
        UserStore.reset();
        assertQuiet();
    });

    test("token vencido de vez, ou de outro certificado: renova sem janela, amarrado ao certificado de agora", async () => {
        for (const over of [{ expiresAt: Date.now() - MAX_TOKEN_AGE_MS - 1 }, { fingerprint: "sha-256:" + "cd".repeat(32) }]) {
            store(over);
            const credentials = (await getServerCredentials())!;
            assert.ok(credentials.certificate === cert.certificate);
            assert.equal(decodeJwt(credentials.idToken)!.payload.nonce, await nonceForFingerprint(cert.fingerprint));
            assert.ok(states.every(s => s.status === "ready"), "a sala nunca passa por \"autorizando\" nem erro");
        }
        assert.equal(modals.list().length, 0);
    });

    test("com a janela de autorizar aberta: null na hora, e isso nao conta como falha", async () => {
        store({ expiresAt: Date.now() - MAX_TOKEN_AGE_MS - 1 });
        const asked = authorizeIdentity();
        const modal = await eventually(() => modals.top());
        assert.equal(await getServerCredentials(), null);
        modals.close(modal.key);
        assert.equal(await asked, false);
        assert.ok(await getServerCredentials(), "fechou a janela: renova sem ela");
    });

    test("o Discord nao renova sem janela: null, sem modal, e so pergunta de novo em 30 min", async () => {
        discordAnswers(false);
        store({ expiresAt: Date.now() - MAX_TOKEN_AGE_MS - 1 });
        const before = getLocalIdentityState();
        assert.equal(await getServerCredentials(), null);
        assert.equal(restCalls.length, 1);
        assert.equal(await getServerCredentials(), null);
        assert.equal(restCalls.length, 1, "a live que reconecta a cada segundo nao martela o Discord");
        assert.ok(getLocalIdentityState() === before);
        assert.equal(modals.list().length, 0);

        clock.advance(30 * 60_000);
        discordAnswers(true);
        assert.ok(await getServerCredentials());
    });

    test("desvinculou: nao autoriza de novo escondido", async () => {
        await forgetIdentity();
        restCalls.length = 0;
        assert.equal(await getServerCredentials(), null);
        assert.equal(restCalls.length, 0);
    });
});
