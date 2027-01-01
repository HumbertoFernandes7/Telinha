/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes das chaves de compilacao, do endereco do servidor, da tabela de taxa, do ServerError e das mascaras do log.
// Rodar:  pnpm test:file src/plugins/telinha/core/server/flags.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { errorText, log, maskPrivate } from "@plugins/telinha/core/log";
import { getEventLog } from "@plugins/telinha/store";
import { envelope } from "@test/helpers/live-relay";

import { parseServerAddress, SERVER_SEND_RELEASED, TEST_SERVER } from "./flags";
import { SERVER_KBPS } from "./rates";
import { ServerError } from "./types";

const ADDRESS = envelope.servidor.endereco;
const TOKEN = "tok.EN-123_456+/=";
const TUNNEL = `http://127.0.0.1:8787#${TOKEN}`;

describe("chaves e endereco", () => {
    test("no pacote normal a live pelo servidor existe, e o tunel de teste nao vale", () => {
        assert.equal(TEST_SERVER, false);
        assert.equal(SERVER_SEND_RELEASED, true);
        assert.equal(parseServerAddress(TUNNEL), null);
        assert.deepEqual(parseServerAddress(` ${ADDRESS}\n`), { kind: "relay", key: new Uint8Array(Buffer.from(envelope.servidor.publica, "hex")) });
    });

    test("letra trocada no endereco: nao vale, nem no build de teste", () => {
        for (const { nome, texto } of envelope.enderecosRuins) assert.deepEqual([parseServerAddress(texto), parseServerAddress(texto, true)], [null, null], nome);
    });

    test("build de teste: o tunel so em 127.0.0.1, com porta e token", () => {
        assert.deepEqual(parseServerAddress(TUNNEL, true), { kind: "tunnel", port: 8787, token: TOKEN });
        for (const bad of [
            "", "TL1-abc", ADDRESS + "x", "http://127.0.0.1:8787", "http://127.0.0.1:0#t", "http://127.0.0.1:65536#t",
            "http://192.168.0.110:8787#t", "http://127.0.0.1:8787#a b", "http://127.0.0.1:8787#a\"b", "http://127.0.0.1:8787#a<b"
        ]) assert.equal(parseServerAddress(bad, true), null, bad);
    });

    test("tabela de taxa: as 6 qualidades", () => {
        assert.deepEqual(Object.keys(SERVER_KBPS).sort(), ["1080p30", "1080p60", "1440p30", "1440p60", "720p30", "720p60"]);
        assert.equal(SERVER_KBPS["1080p60"], 12000);
    });

    test("ServerError leva o motivo (e quem, quando vem)", () => {
        const e = new ServerError("ocupado", "123");
        assert.equal(e.motivo, "ocupado");
        assert.equal(e.quem, "123");
        assert.equal(errorText(e), "ServerError: servidor da live: ocupado");
    });
});

describe("endereco e token nunca no log", () => {
    const text = `falha em ${TUNNEL} e ${ADDRESS} (cortado ${ADDRESS.slice(0, 20)}) com Authorization: Bearer ${TOKEN}`;

    test("log, texto de erro e diagnostico", () => {
        log.warn(text);
        for (const out of [getEventLog().at(-1)!.msg, errorText(new Error(text)), maskPrivate(text)]) {
            assert.equal(out.includes("tok.EN"), false, out);
            assert.equal(out.includes("TL1-"), false, out);
            assert.equal(out.includes("127.0.0.1"), false, out);
        }
    });

    test("a mascara do tunel vai ate o proximo espaco", () => {
        assert.equal(maskPrivate("em http://127.0.0.1:8787#ab\"cd<ef>gh' fim"), "em [endereço] fim");
    });

    test("endereco colado em outra palavra", () => {
        assert.equal(maskPrivate(`x_${ADDRESS} fim`), "x_[endereço] fim");
    });

    test("chaves de video num JSON", () => {
        const key = "0123456789abcdef".repeat(2);
        const json = JSON.stringify({ sobe: key, desce: key, up: key, down: key, live: key });
        const masked = JSON.stringify({ sobe: "[chave]", desce: "[chave]", up: "[chave]", down: "[chave]", live: key });
        assert.equal(maskPrivate(json), masked);
        assert.equal(errorText(json), masked);
    });
});
