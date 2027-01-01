/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do cano ate o servidor da live (link.ts), com o liveServerCall do processo principal falso.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/link.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { getEventLog } from "@plugins/telinha/store";
import { flushPromises, useFakeClock } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";

import { openTunnelLink } from "./link";
import type { ServerError, ServerLink, ServerNotice } from "./types";

const TOKEN = "segredo-do-tunel";
const JOINED = { v: 1, op: "aviso", que: "amigoEntrou", amigo: "peerA" };
const refusedWith = (motivo: string) => (e: unknown) => (e as ServerError).name === "ServerError" && (e as ServerError).motivo === motivo;

describe("cano pelo tunel de teste", () => {
    let native: NativeEnv;
    let link: ServerLink;
    /** o que o servidor responde; recebe o pedido ja lido */
    let server: (request: any) => unknown;
    let asked: { port: number; token: string; request: any; }[];

    beforeEach(() => {
        asked = [];
        server = ({ n }) => ({ v: 1, n, op: "ok" });
        native = installNative({
            liveServerCall: async (port: number, token: string, body: string) => {
                const request = JSON.parse(body);
                asked.push({ port, token, request });
                const reply = await server(request);
                return typeof reply === "number" ? { status: reply, body: "nao" } : { status: 200, body: typeof reply === "string" ? reply : JSON.stringify(reply) };
            }
        });
        link = openTunnelLink({ kind: "tunnel", port: 8787, token: TOKEN })!;
    });

    afterEach(() => native.restore());

    test("endereco do servidor publicado (relays): nao e deste cano", () => {
        assert.equal(openTunnelLink({ kind: "relay", key: new Uint8Array(32) }), null);
    });

    test("o pedido leva v, n crescente, op e os campos; a resposta volta inteira", async () => {
        assert.deepEqual(await link.ask("tirar", { amigo: "peerA", n: 99, op: "outra" }), { v: 1, n: 1, op: "ok" });
        await link.ask("estado");
        assert.deepEqual(asked.map(a => a.request), [{ amigo: "peerA", v: 1, n: 1, op: "tirar" }, { v: 1, n: 2, op: "estado" }]);
        assert.deepEqual([asked[0].port, asked[0].token], [8787, TOKEN]);
    });

    test("recusa do servidor: o motivo e quem ocupa", async () => {
        server = ({ n }) => ({ v: 1, n, op: "erro", motivo: "ocupado", quem: "111" });
        await assert.rejects(link.ask("iniciar"), e => refusedWith("ocupado")(e) && (e as ServerError).quem === "111");
    });

    test("\"estado\" com live: conta como de outra pessoa, porque o modo de teste nao diz de quem e; sem live, nao ha quem", async () => {
        const state = { v: 1, op: "estado", max: 5, tetoKbps: 20_000 };
        for (const [live, more] of [["0123456789abcdef", { quem: "" }], ["", {}]] as const) {
            server = ({ n }) => ({ ...state, n, live });
            assert.deepEqual(await link.ask("estado"), { ...state, n: asked.length, live, ...more });
        }
    });

    test("fora do ar, HTTP diferente de 200, texto solto, outro n ou outra versao: sem resposta, e o log nao leva o token", async () => {
        const replies: ((r: any) => unknown)[] = [
            () => Promise.reject(new Error("connect ECONNREFUSED")), () => 401, () => "<html>", () => null, ({ n }) => ({ v: 1, n: n + 1, op: "ok" }),
            ({ n }) => ({ v: 2, n, op: "ok" }), ({ n }) => ({ v: 1, n })
        ];
        for (const [i, reply] of replies.entries()) {
            server = reply;
            await assert.rejects(link.ask(`op${i}`), refusedWith("semResposta"), `caso ${i}`);
        }
        const lines = getEventLog().map(e => e.msg).filter(m => m.startsWith("Servidor da live: \"op"));
        assert.equal(lines.length, replies.length);
        assert.ok(lines[1].includes("HTTP 401"), lines[1]);
        assert.ok(!lines.join("\n").includes(TOKEN));
    });

    test("prazo: 3 s, 8 s para \"entrar\", ou o pedido", async t => {
        const clock = useFakeClock(t);
        server = () => new Promise(() => { });
        for (const [op, timeoutMs, expected] of [["estado", undefined, 3000], ["entrar", undefined, 8000], ["estado", 500, 500]] as const) {
            let error: unknown;
            link.ask(op, {}, timeoutMs).catch(e => void (error = e));
            await clock.tickAsync(expected - 1);
            assert.equal(error, undefined, `${op}: ainda no prazo`);
            await clock.tickAsync(1);
            assert.ok(refusedWith("semResposta")(error), `${op}: ${expected} ms`);
        }
    });

    test("avisos: chegam antes da resposta, tambem num erro e numa resposta atrasada, ate quem ouvia sair", async t => {
        const clock = useFakeClock(t);
        const seen: string[] = [];
        const off = link.onNotice((n: ServerNotice) => seen.push(n.que));
        server = ({ n }) => ({ v: 1, n, op: "ok", avisos: [JOINED, null, { op: "outra", que: "nada" }] });
        await link.ask("estado").then(() => seen.push("resposta"));
        assert.deepEqual(seen.splice(0), ["amigoEntrou", "resposta"]);

        server = ({ n }) => ({ v: 1, n, op: "erro", motivo: "semLive", avisos: [{ ...JOINED, que: "encerrada" }] });
        await assert.rejects(link.ask("tirar"), refusedWith("semLive"));
        assert.deepEqual(seen.splice(0), ["encerrada"]);

        // o servidor manda cada aviso uma vez: o de uma resposta que passou do prazo ainda vale
        let answer!: (r: unknown) => void;
        server = () => new Promise(resolve => {
            answer = resolve;
        });
        const late = assert.rejects(link.ask("estado"), refusedWith("semResposta"));
        await clock.tickAsync(3000);
        await late;
        answer({ v: 1, n: asked.at(-1)!.request.n, op: "estado", live: "", avisos: [JOINED] });
        await flushPromises();
        assert.deepEqual(seen.splice(0), ["amigoEntrou"]);

        off();
        server = ({ n }) => ({ v: 1, n, op: "ok", avisos: [JOINED] });
        await link.ask("estado");
        assert.deepEqual(seen, []);
    });

    test("fechado: nao pergunta mais nada", async () => {
        link.onNotice(() => assert.fail("fechado nao avisa"));
        link.close();
        await assert.rejects(link.ask("estado"), refusedWith("semResposta"));
        assert.deepEqual(asked, []);
    });
});
