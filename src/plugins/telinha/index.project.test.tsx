/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O plugin inteiro com um servidor do Telinha: o uso do dia (core/server/usage.ts), fora de call, e a call que vem em seguida,
// que nao pode mudar por causa dele. Os horarios e as falhas estao em core/server/usage.test.ts. E quem nao autorizou o Telinha:
// o servidor e so para quem autorizou (a live que nem comeca esta em core/streaming.server.test.ts).
// Rodar:  pnpm test:file src/plugins/telinha/index.project.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";
import "@test/helpers/project-server";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";

import { rt } from "@plugins/telinha/core/context";
import { authorizeIdentity, getLocalIdentityState, getLocalIdToken } from "@plugins/telinha/core/identity";
import { getLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { CERT_ROTATE_BEFORE_MS, MAX_TOKEN_AGE_MS, OAUTH_REDIRECT_URI } from "@plugins/telinha/core/identity/config";
import { askAvailability, openServerLink, serverProblem, setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { setRendezvous } from "@plugins/telinha/core/server/channel";
import { serverAddressInUse } from "@plugins/telinha/core/server/flags";
import { openServerList } from "@plugins/telinha/core/server/owner";
import { ServerError } from "@plugins/telinha/core/server/types";
import { RELAY_URLS } from "@plugins/telinha/protocol";
import { getState } from "@plugins/telinha/store";
import { eventually, flushPromises, useFakeClock } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { type FakeRelays, installRelays } from "@test/fakes/relays";
import { trystero } from "@test/fakes/trystero";
import { dataStoreData, FRIEND_ID, joinVoice, ME_ID, modals, pluginSettings, restCalls, restControl, toasts, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { installWebRtc, type WebRtcEnv } from "@test/fakes/webrtc";
import { FakeLiveRelay } from "@test/helpers/live-relay";
import { onWindows } from "@test/helpers/server-owner";
import { type FakeDiscord, installFakeDiscord, makeIdToken, makeRsaKey, tokenResponse } from "@test/helpers/wpa-identity";
import { logged, logMark } from "@test/helpers/wpa-session";

import plugin from "./index";

const TOKENS_KEY = "telinha-identity-tokens-v1";
const MINUTE = 60_000;

let rtc: WebRtcEnv;
let native: NativeEnv;
let relays: FakeRelays;
let server: FakeLiveRelay;
let discord: FakeDiscord;
let restoreUserAgent: () => void;
const key = makeRsaKey("k1");

const newToken = async () => makeIdToken({ userId: ME_ID, fingerprint: (await getLocalCertificate()).fingerprint, key });
/** O Discord renova sem janela. */
function discordRenews() {
    discord.tokenImpl = async () => tokenResponse({ id_token: await newToken() });
    restControl.handler = async ({ method, request }) => {
        if (method === "get") return { body: request.url.endsWith("/disclosures") ? { all_acked: true } : { authorized: true }, status: 200 };
        return { body: { location: `${OAUTH_REDIRECT_URI}?code=C&state=${(request.query as Record<string, string>).state}&iss=https%3A%2F%2Fdiscord.com` }, status: 200 };
    };
}
/** Autorizou ha pouco, ou ha tanto tempo que a prova ja nao vale. */
async function authorized(expiresAt = Date.now() + 3_600_000) {
    dataStoreData.set(TOKENS_KEY, { [ME_ID]: { idToken: await newToken(), expiresAt, fingerprint: (await getLocalCertificate()).fingerprint } });
}
const quiet = () => assert.deepEqual([trystero.rooms.length, modals.list().length, toasts.length, rt.lastError, getState().inRoom], [0, 0, 0, null, false]);

before(() => {
    restoreUserAgent = onWindows();
    rtc = installWebRtc();
    native = installNative();
    discord = installFakeDiscord({ keys: [key.jwk] });
});

after(() => {
    discord.restore();
    native.restore();
    rtc.restore();
    restoreUserAgent();
});

beforeEach(() => {
    trystero.rooms.length = restCalls.length = toasts.length = 0;
    relays = installRelays();
    server = new FakeLiveRelay();
    server.serve(relays);
    dataStoreData.clear();
    pluginSettings.load({ codec: "vp9" });
});

afterEach(() => {
    joinVoice(null);
    plugin.stop();
    setServerLinkOpener(null);
    setRendezvous(null);
    relays.restore();
    restControl.handler = null;
});

test("fora de call, o uso vai sem abrir sala; a entrada na call seguinte e a de sempre", async t => {
    await authorized();
    const clock = useFakeClock(t, { startEpoch: Date.now() });
    const mark = logMark();
    plugin.start();
    await clock.tickAsync(MINUTE, 1000);
    await eventually(() => logged(/uso do dia anotado/, mark).length);
    assert.equal(server.usage.length, 1);
    quiet();

    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    await clock.tickAsync(2000, 100);
    await eventually(() => trystero.rooms.length === 1);
    await clock.tickAsync(2000, 100);
    assert.equal(getState().inRoom, true);
    assert.equal(relays.sockets.length, RELAY_URLS.length, "os do uso, e nenhum a mais");
    assert.equal(server.usage.length, 1, "entrar na call nao manda de novo");
    assert.deepEqual([modals.list().length, toasts.length, restCalls.length, rt.lastError], [0, 0, 0, null]);
});

test("o uso nao conseguiu renovar a prova vencida: a entrada na call, em seguida, renova sem janela como sempre", async t => {
    await authorized(Date.now() - MAX_TOKEN_AGE_MS - 1);
    restControl.handler = async () => { throw new Error("fora do ar"); };
    const clock = useFakeClock(t, { startEpoch: Date.now() });
    plugin.start();
    await clock.tickAsync(MINUTE, 1000);
    await eventually(() => restCalls.length === 1);
    for (let i = 0; i < 20; i++) await flushPromises();
    quiet();
    assert.equal(relays.sockets.length, 0);

    // o Discord voltou
    discordRenews();
    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    await clock.tickAsync(2000, 100);
    await eventually(() => getLocalIdentityState().status === "ready");
    await clock.tickAsync(2000, 100);
    assert.equal(modals.list().length, 0);
});

test("o PC ligou antes da internet e o uso nao renovou a prova vencida: a tela do servidor, logo depois, renova e nao manda autorizar", async t => {
    pluginSettings.set("liveServer", true);
    await authorized(Date.now() - MAX_TOKEN_AGE_MS - 1);
    restControl.handler = async () => { throw new Error("sem internet"); };
    const clock = useFakeClock(t, { startEpoch: Date.now() });
    plugin.start();
    await clock.tickAsync(MINUTE, 1000);
    await eventually(() => restCalls.length === 1);
    for (let i = 0; i < 20; i++) await flushPromises();

    discordRenews();
    server.answer = ({ n }) => ({ v: 1, n, op: "estado" });
    const answer = await askAvailability(openServerLink(true, "")!);
    assert.equal(answer instanceof ServerError ? serverProblem(answer) : answer, "free");
});

test("numa call, o uso vai do mesmo jeito", async t => {
    await authorized();
    const clock = useFakeClock(t, { startEpoch: Date.now() });
    plugin.start();
    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    await clock.tickAsync(MINUTE, 1000);
    await eventually(() => server.usage.length === 1);
    assert.equal(getState().inRoom, true);
});

test("o certificado chega na hora da troca no meio de uma call: nem o uso, nem as telas do servidor, nem \"Autorizar\" o trocam, e quem entra recebe a nossa prova; a call seguinte troca", async t => {
    pluginSettings.set("liveServer", true);
    const cert = await getLocalCertificate();
    // a hora da troca chega 30 s depois de ligar
    const clock = useFakeClock(t, { startEpoch: cert.expiresAt - CERT_ROTATE_BEFORE_MS - 30_000 });
    await authorized();
    discordRenews();
    plugin.start();
    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    await clock.tickAsync(2000, 100);
    const proof = () => getLocalIdToken({ fingerprint: rt.certFingerprint });
    await eventually(() => getState().inRoom && proof());
    assert.equal(rt.certFingerprint, cert.fingerprint);

    await clock.tickAsync(MINUTE, 1000);
    await eventually(() => server.usage.length === 1);
    assert.equal(server.usage[0].impressao, cert.fingerprint.slice(8), "o uso");
    assert.ok(proof(), "a sala continua com prova depois do uso");

    server.answer = ({ n, op }) => ({ v: 1, n, ...(op === "lista" ? { op, liberados: [], pessoas: [] } : { op: "estado" }) });
    assert.equal(await askAvailability(openServerLink(true, "")!), "free");
    assert.ok(proof(), "depois da tela de transmitir");
    const list = openServerList(serverAddressInUse(""));
    await eventually(() => list.getState().status === "owner");
    list.close();
    assert.ok(proof(), "depois da pagina do plugin");
    assert.deepEqual(server.pcs.map(pc => pc.getConfiguration().certificates), [[cert.certificate], [cert.certificate]]);

    assert.equal(await authorizeIdentity({ silent: true, via: "direct" }), true);
    assert.ok(proof(), "depois de autorizar de novo");

    joinVoice("500000000000000006", { users: [FRIEND_ID] });
    await clock.tickAsync(2000, 100);
    await eventually(() => getState().inRoom && proof());
    assert.notEqual(rt.certFingerprint, cert.fingerprint);
    assert.equal(modals.list().length, 0);
});

test("o CSP do Discord barra um relay no uso, fora de call: nada na tela", async () => {
    plugin.start();
    document.dispatchEvent(Object.assign(new Event("securitypolicyviolation"), { blockedURI: `${RELAY_URLS[0]}/` }));
    quiet();
});

test("sem autorizar o Telinha no Discord: \"Enviar por\" diz o que falta, e nenhum relay abre", async () => {
    pluginSettings.set("liveServer", true);
    plugin.start();
    joinVoice(VOICE_CHANNEL_ID, { users: [FRIEND_ID] });
    await eventually(() => getState().inRoom);
    const answer = await askAvailability(openServerLink(true, "")!);
    assert.ok(answer instanceof ServerError);
    assert.equal(serverProblem(answer), "Autorize o Telinha no Discord para usar o servidor.");
    assert.equal(relays.sockets.length, 0);
});
