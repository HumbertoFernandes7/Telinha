/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// "O servidor esta livre?" (core/server/availability.ts) no pacote NORMAL: sem as chaves de compilacao a opcao nao
// existe. E as frases de quando nao da para usar o servidor (a tela esta em ui/SourcePickerModal.server.test.tsx).
// Rodar:  pnpm test:file src/plugins/telinha/core/server/availability.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { settings } from "@plugins/telinha/settings";
import { useFakeClock } from "@test/fakes/clock";
import { FRIEND_ID, makeUser, ME_ID, OTHER_ID, RelationshipStore, resetStores, SelectedChannelStore, UserStore, VOICE_CHANNEL_ID, VoiceStateStore } from "@test/fakes/vencord";
import { envelope } from "@test/helpers/live-relay";

import {
    ANSWER_TIMEOUT_MS, askAvailability, openServerLink, SERVER_START_ERRORS, type ServerAnswer, serverProblem, serverSendSupported, serverStartError, setServerLinkOpener
} from "./availability";
import { ServerError, type ServerLink, type ServerMotivo, type ServerReply } from "./types";

function link(ask: () => Promise<ServerReply>) {
    const calls: unknown[][] = [];
    let closed = 0;
    const fake: ServerLink = {
        ask: (...args) => {
            calls.push(args);
            return ask();
        },
        onNotice: () => () => { },
        close: () => void closed++
    };
    return { fake, calls, closed: () => closed };
}

const LIVE = "0123456789abcdef";
const state = (live: string, quem?: string): ServerReply => ({ v: 1, n: 1, op: "estado", live, max: 5, tetoKbps: 20000, quem });

test("pacote normal, mesmo no Windows: sem a opcao na pagina e sem cano", t => {
    t.mock.getter(navigator, "userAgent", () => "Mozilla/5.0 (Windows NT 10.0)");
    let opened = 0;
    setServerLinkOpener(() => {
        opened++;
        return null;
    });
    t.after(() => setServerLinkOpener(null));

    assert.equal(serverSendSupported(), false);
    assert.equal(openServerLink(true, envelope.servidor.endereco), null);
    assert.equal(opened, 0);
    assert.equal(settings.def.liveServer.hidden(), true);
    assert.equal(settings.def.liveServerAddress.hidden(), true);
});

describe("askAvailability", () => {
    const refused = new ServerError("naoLiberado");
    const cases: [string, () => Promise<ServerReply>, "free" | ServerMotivo, string?][] = [
        ["sem live", async () => state(""), "free"],
        ["live deste PC, que sobrou: o servidor nao diz de quem e, e comecar outra toma o lugar dela", async () => state(LIVE), "free"],
        ["live de outra pessoa", async () => state(LIVE, FRIEND_ID), "ocupado", FRIEND_ID],
        ["live de alguem que o tunel nao diz quem e", async () => state(LIVE, ""), "ocupado", ""],
        ["recusa do servidor", async () => Promise.reject(refused), "naoLiberado"],
        ["sem resposta", async () => Promise.reject(new ServerError("semResposta")), "semResposta"],
        ["outro erro", async () => Promise.reject(new Error("x")), "semResposta"],
        ["resposta de outro pedido", async () => ({ v: 1, n: 1, op: "ok" }), "semResposta"]
    ];
    for (const [name, ask, expected, quem] of cases) {
        test(`${name}: ${expected}, manda so "estado" e deixa o cano aberto`, async () => {
            const l = link(ask);
            const answer = await askAvailability(l.fake);
            assert.equal(answer === "free" ? answer : answer.motivo, expected);
            if (answer !== "free") assert.equal(answer.quem, quem);
            assert.deepEqual(l.calls, [["estado", {}, ANSWER_TIMEOUT_MS]]);
            assert.equal(l.closed(), 0, "e nele que o servidor avisa quando muda");
        });
    }

    test("cano que nunca responde: desiste aos 8 s, nao antes", async t => {
        const clock = useFakeClock(t);
        const l = link(() => new Promise<ServerReply>(() => { }));
        let answer: ServerAnswer | undefined;
        void askAvailability(l.fake).then(a => void (answer = a));

        await clock.tickAsync(7900);
        assert.equal(answer, undefined);
        await clock.tickAsync(100);
        assert.equal((answer as ServerError | undefined)?.motivo, "semResposta");
    });
});

describe("o que dizer quando nao da", () => {
    const DIRECT = " Clique em Transmitir para mandar direto do seu PC.";

    beforeEach(() => {
        resetStores();
        UserStore.addUsers(makeUser(FRIEND_ID, "ana.b", { globalName: "Ana" }), makeUser(OTHER_ID, "caio"));
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
    });

    const check = (e: ServerError, hint: string, error = hint + DIRECT) => {
        assert.equal(serverProblem(e), hint);
        assert.equal(serverStartError(e), error);
    };

    test("ocupado por um amigo fora da call: o nome dele no Discord", () => {
        RelationshipStore.setFriends(FRIEND_ID);
        check(new ServerError("ocupado", FRIEND_ID), "Servidor ocupado: Ana está transmitindo.");
    });

    test("ocupado por alguem da call que nao e amigo: o nome tambem (sem nome de exibicao, o de usuario)", () => {
        VoiceStateStore.setUsersInChannel(VOICE_CHANNEL_ID, [ME_ID, OTHER_ID]);
        check(new ServerError("ocupado", OTHER_ID), "Servidor ocupado: caio está transmitindo.");
    });

    test("ocupado por quem nao e amigo nem esta na call, mesmo que o Discord conheca: sem nome", () => {
        VoiceStateStore.setUsersInChannel("500000000000000009", [OTHER_ID]);
        for (const quem of [OTHER_ID, "999999999999999999", "toString", "", undefined]) {
            check(new ServerError("ocupado", quem), "Servidor ocupado: outra pessoa está transmitindo.", SERVER_START_ERRORS.busy);
        }
    });

    test("fora de call, um amigo ainda tem nome", () => {
        SelectedChannelStore.setVoiceChannel(null);
        RelationshipStore.setFriends(FRIEND_ID);
        check(new ServerError("ocupado", FRIEND_ID), "Servidor ocupado: Ana está transmitindo.");
        check(new ServerError("ocupado", OTHER_ID), "Servidor ocupado: outra pessoa está transmitindo.", SERVER_START_ERRORS.busy);
    });

    test("ocupado pela propria conta em outro PC, mesmo com ela na call", () => {
        VoiceStateStore.setUsersInChannel(VOICE_CHANNEL_ID, [ME_ID]);
        check(new ServerError("ocupado", ME_ID), "Servidor ocupado: você já transmite por ele em outro PC.");
    });

    const rows: [ServerMotivo[], string][] = [
        [["semResposta", "semLive", "oferta", "naoGravou"], "O servidor não respondeu."],
        [["naoLiberado"], "Você não está mais liberado neste servidor."],
        [["semProva", "provaVencida"], "Autorize o Telinha no Discord para usar o servidor."],
        [["semChaves", "relogio", "muitosPedidos", "provaErrada"], "O servidor não conseguiu conferir você agora."],
        [["versao"], "Atualize o Telinha para usar o servidor."]
    ];
    for (const [motivos, text] of rows) {
        test(`${motivos.join(", ")}: "${text}"`, () => {
            for (const motivo of motivos) check(new ServerError(motivo), text);
        });
    }

    test("sem resposta, ao comecar: a mesma frase de quando o nucleo desiste", () => {
        assert.equal(serverStartError(new ServerError("semResposta")), SERVER_START_ERRORS.noReply);
    });
});
