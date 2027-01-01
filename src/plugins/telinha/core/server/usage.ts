/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O ultimo acesso: uma vez por dia e por conta, ao abrir o Discord, conta ao servidor do Telinha (flags.ts → PROJECT_SERVER)
// que esta pessoa usa o Telinha. Vao a prova do Discord (dela sai o ID), a impressao do certificado a que ela esta amarrada e
// o nome de usuario, e mais nada; o servidor guarda o ID, o nome e o dia, e so o dono dele os ve, na tela de liberar
// (ui/LiveServerSection.tsx). O README diz isso.
//
// Sem a autorizacao do Discord nada vai, e um endereco salvo, que e o servidor de outra pessoa, nunca recebe isto. Roda fora de
// call, pelos relays (relays.ts), sem mexer na sala, e o que da ou nao certo so aparece no registro do Telinha.

import * as DataStore from "@api/DataStore";
import { getLocalIdentityState, getServerCredentials, subscribeLocalIdentity } from "@plugins/telinha/core/identity";
import { errorText, log, logThrottled } from "@plugins/telinha/core/log";
import { UserStore } from "@webpack/common";

import { readServerAddress } from "./address";
import { RELAY_MS } from "./channel";
import { sealRequest } from "./envelope";
import { PROJECT_SERVER } from "./flags";
import { meetByRelays } from "./relays";
import { ServerError } from "./types";

/** a abertura do Discord nao pode ficar mais lenta por causa disto */
const FIRST_CHECK_MS = 60_000;
/** pega o que falhou antes, o dia que virou com o Discord aberto e a conta que mudou */
const CHECK_INTERVAL_MS = 30 * 60_000;
/** sem internet, o registro nao ganha uma linha a cada conferida */
const FAILURE_LOG_MS = 6 * 60 * 60_000;

/** ID da conta → o ultimo dia anotado, no calendario deste PC */
const STORE_KEY = "telinha-server-usage-v1";

/** Manda o uso de hoje da conta atual, se ainda falta. Nunca rejeita. */
async function report(serverKey: Uint8Array<ArrayBuffer>, attempt: AbortController): Promise<void> {
    const { signal } = attempt;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
        const noted = await DataStore.get<Record<string, string>>(STORE_KEY);
        // junto do getServerCredentials, que le a conta na hora: a prova e o nome sao da mesma
        const user = UserStore.getCurrentUser();
        const day = new Date().toDateString();
        // igual, e nao "ate hoje": um relogio que esteve adiantado nao cala os dias seguintes
        if (signal.aborted || !user || noted?.[user.id] === day) return;
        const { id, username } = user;
        const credentials = await getServerCredentials("usage");
        if (!credentials) return;

        const impressao = credentials.fingerprint.replace("sha-256:", "");
        const request = await sealRequest(serverKey, { v: 1, op: "uso", prova: credentials.idToken, impressao, nome: username });
        deadline = setTimeout(() => attempt.abort(new ServerError("semResposta")), RELAY_MS);
        const reply = await request.open(await meetByRelays(request, signal));
        if (reply.op !== "anotado") throw new ServerError(reply.motivo);
        await DataStore.update<Record<string, string>>(STORE_KEY, all => ({ ...all, [id]: day }));
        log.info("Servidor do Telinha: uso do dia anotado");
    } catch (e) {
        // o plugin parou, ou a conferida seguinte tomou o lugar desta
        if ((e as Error).name === "AbortError") return;
        logThrottled("server-usage", "info", `Servidor do Telinha: uso do dia não anotado, tento de novo em 30 min (${errorText(e)})`, FAILURE_LOG_MS);
    } finally {
        clearTimeout(deadline);
    }
}

let stop: (() => void) | null = null;

export function startUsageReports() {
    const serverKey = readServerAddress(PROJECT_SERVER);
    if (!serverKey || stop) return;
    let attempt = new AbortController();
    const check = () => {
        attempt.abort();
        attempt = new AbortController();
        void report(serverKey, attempt);
    };
    const first = setTimeout(check, FIRST_CHECK_MS);
    const interval = setInterval(check, CHECK_INTERVAL_MS);
    let before = getLocalIdentityState().status;
    const unsubscribe = subscribeLocalIdentity(({ status }) => {
        // so quem acabou de autorizar: a prova guardada tambem vira "ready" ao abrir o Discord e ao entrar numa call
        if (before === "authorizing" && status === "ready") check();
        before = status;
    });
    stop = () => {
        clearTimeout(first);
        clearInterval(interval);
        unsubscribe();
        attempt.abort();
    };
}

export function stopUsageReports() {
    stop?.();
    stop = null;
}
