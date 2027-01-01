/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O endereco do servidor da live (address.ts) e o envelope do "ligar" (envelope.ts) contra servidor/testdata/envelope.json, os
// exemplos que o servidor em Go tambem le. O formato esta escrito no proprio arquivo ("leiaMe").
// Rodar:  pnpm test:file src/plugins/telinha/core/server/envelope.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, test, type TestContext } from "node:test";

import { toHex } from "@plugins/telinha/core/identity/encoding";
import { envelope, pkcs8 } from "@test/helpers/live-relay";

import { readServerAddress } from "./address";
import { sealRequest } from "./envelope";

const { servidor, enderecosRuins, pedidos } = envelope;
const serverKey = readServerAddress(servidor.endereco)!;

describe("endereco", () => {
    test("o do exemplo da a chave do servidor, tambem com espaco em volta", () => {
        assert.equal(toHex(serverKey), servidor.publica);
        assert.equal(toHex(readServerAddress(` ${servidor.endereco}\n`)!), servidor.publica);
    });

    test("os ruins do exemplo", () => {
        assert.ok(enderecosRuins.length > 5);
        for (const { nome, texto } of enderecosRuins) assert.equal(readServerAddress(texto), null, nome);
    });

    test("uma letra trocada e pega em qualquer posicao", () => {
        const { endereco } = servidor;
        for (let i = 4; i < endereco.length; i++) {
            const typo = endereco.slice(0, i) + (endereco[i] === "A" ? "B" : "A") + endereco.slice(i + 1);
            assert.equal(readServerAddress(typo), null, `letra ${i}`);
        }
    });

    test("a conferencia e o SHA-256 de verdade, com qualquer chave", () => {
        for (let i = 0; i < 200; i++) {
            const key = randomBytes(32);
            const check = createHash("sha256").update("telinha-live-1|endereco").update(key).digest().subarray(0, 4);
            const address = "TL1-" + Buffer.concat([key, check]).toString("base64url");
            assert.equal(toHex(readServerAddress(address) ?? new Uint8Array()), key.toString("hex"), address);
        }
    });
});

describe("envelope", () => {
    /** O sorteio do envelope sai do exemplo: a chave de uso unico e o nonce. */
    async function sealExample(t: TestContext, { usoUnico, nonce, claro }: typeof pedidos[number]) {
        const { subtle } = crypto;
        const privateKey = await subtle.importKey("pkcs8", pkcs8(usoUnico), { name: "X25519" }, true, ["deriveBits"]);
        const { x } = await subtle.exportKey("jwk", privateKey);
        const publicKey = await subtle.importKey("jwk", { kty: "OKP", crv: "X25519", x }, { name: "X25519" }, true, []);
        const pair = t.mock.method(subtle, "generateKey", async () => ({ privateKey, publicKey }));
        const random = t.mock.method(crypto, "getRandomValues", (into: Uint8Array) => {
            into.set(Buffer.from(nonce, "hex"));
            return into;
        });
        try {
            return await sealRequest(serverKey, JSON.parse(claro));
        } finally {
            pair.mock.restore();
            random.mock.restore();
        }
    }

    for (const pedido of pedidos) {
        test(`pedido "${pedido.nome}": o mesmo texto, letra por letra, e os topicos; abre as voltas boas e recusa as ruins`, async t => {
            const request = await sealExample(t, pedido);
            assert.equal(request.text, pedido.fio);
            assert.equal(request.topic, servidor.topico);
            assert.equal(request.replyTopic, pedido.topicoVolta);

            assert.ok(pedido.voltas.length && pedido.voltasRuins.length > 5);
            for (const { nome, claro, fio } of pedido.voltas) assert.deepEqual(await request.open(fio), JSON.parse(claro), nome);
            for (const { nome, fio } of pedido.voltasRuins) assert.equal(await request.open(fio), null, nome);
        });
    }

    test("cada pedido tem a chave dele: nada se repete, e a volta de um nao abre no outro", async () => {
        const [a, b] = await Promise.all([sealRequest(serverKey, { v: 1 }), sealRequest(serverKey, { v: 1 })]);
        assert.equal(a.topic, b.topic);
        assert.notEqual(a.replyTopic, b.replyTopic);
        const [x, y] = [a, b].map(r => Buffer.from(r.text, "base64url"));
        assert.ok(!x.subarray(9, 41).equals(y.subarray(9, 41)), "chave de uso unico");
        assert.ok(!x.subarray(41, 53).equals(y.subarray(41, 53)), "nonce");
    });
});
