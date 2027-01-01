/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// "O servidor esta livre?" (core/server/availability.ts) no pacote NORMAL: sem as chaves de compilacao a opcao nao
// existe. A tela com o build de teste esta em ui/SourcePickerModal.server.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/availability.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { settings } from "@plugins/telinha/settings";
import { useFakeClock } from "@test/fakes/clock";
import { envelope } from "@test/helpers/live-relay";

import { ANSWER_TIMEOUT_MS, askAvailability, openServerLink, serverSendSupported, setServerLinkOpener } from "./availability";
import { ServerError, type ServerLink, type ServerReply } from "./types";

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

const state = (live: string): ServerReply => ({ v: 1, n: 1, op: "estado", live, max: 5, tetoKbps: 20000 });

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
    const cases: [string, () => Promise<ServerReply>, string][] = [
        ["sem live", async () => state(""), "free"],
        ["com live", async () => state("0123456789abcdef"), "busy"],
        ["erro ocupado", async () => Promise.reject(new ServerError("ocupado")), "busy"],
        ["sem resposta", async () => Promise.reject(new ServerError("semResposta")), "noReply"],
        ["outro erro", async () => Promise.reject(new Error("x")), "noReply"],
        ["resposta de outro pedido", async () => ({ v: 1, n: 1, op: "ok" }), "noReply"]
    ];
    for (const [name, ask, expected] of cases) {
        test(`${name}: ${expected}, manda so "estado" e fecha o cano`, async () => {
            const l = link(ask);
            assert.equal(await askAvailability(l.fake), expected);
            assert.deepEqual(l.calls, [["estado", {}, ANSWER_TIMEOUT_MS]]);
            assert.equal(l.closed(), 1);
        });
    }

    test("cano que nunca responde: desiste aos 8 s, nao antes", async t => {
        const clock = useFakeClock(t);
        const l = link(() => new Promise<ServerReply>(() => { }));
        let answer: string | undefined;
        void askAvailability(l.fake).then(a => void (answer = a));

        await clock.tickAsync(7900);
        assert.equal(answer, undefined);
        await clock.tickAsync(100);
        assert.equal(answer, "noReply");
        assert.equal(l.closed(), 1);
    });
});
