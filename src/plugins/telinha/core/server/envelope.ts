/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O envelope dos pedidos "ligar" e "uso", que vao ao servidor da live por relays publicos: so quem tem a chave privada do servidor o le,
// e so quem fez o pedido le a volta. O servidor faz a mesma conta em Go; os exemplos dos dois lados, com o formato escrito
// byte a byte, estao em servidor/testdata/envelope.json.

import { base64UrlDecode, base64UrlEncode, toHex, utf8 } from "@plugins/telinha/core/identity/encoding";

type Bytes = Uint8Array<ArrayBuffer>;

const MARK = "telinha-live-1";
const NONCE_BYTES = 12;

export interface SealedRequest {
    /** onde o servidor escuta */
    topic: string;
    /** onde a volta chega */
    replyTopic: string;
    /** o que vai no relay; repetir o pedido e mandar este mesmo texto */
    text: string;
    /** a mensagem da volta; null = nao e a deste pedido (qualquer um pode escrever no topico dela) */
    open(reply: string): Promise<any>;
}

function join(...parts: Bytes[]): Bytes {
    const all = new Uint8Array(parts.reduce((size, p) => size + p.length, 0));
    let at = 0;
    for (const part of parts) {
        all.set(part, at);
        at += part.length;
    }
    return all;
}

async function derive(secret: Bytes, salt: Bytes, use: string, size: number): Promise<Bytes> {
    const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf8(`${MARK}|${use}`) }, key, size * 8));
}

/** Fecha `message` para o dono de `serverKey` (readServerAddress). Cada chamada usa uma chave nova. */
export async function sealRequest(serverKey: Bytes, message: object): Promise<SealedRequest> {
    const { subtle } = crypto;
    const once = await subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]) as CryptoKeyPair;
    const onceKey = new Uint8Array(await subtle.exportKey("raw", once.publicKey));
    const server = await subtle.importKey("raw", serverKey, { name: "X25519" }, false, []);
    const secret = new Uint8Array(await subtle.deriveBits({ name: "X25519", public: server }, once.privateKey, 256));
    const salt = join(onceKey, serverKey);
    const noSalt = new Uint8Array();

    // o filtro deixa o servidor largar, sem fazer a conta cara, o que vier de quem so viu o topico passar no relay
    const filterKey = await subtle.importKey("raw", await derive(serverKey, noSalt, "filtro", 32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const filter = new Uint8Array(await subtle.sign("HMAC", filterKey, onceKey)).slice(0, 8);
    const head = join(Uint8Array.of(1), filter, onceKey);

    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const requestKey = await subtle.importKey("raw", await derive(secret, salt, "pedido", 32), "AES-GCM", false, ["encrypt"]);
    const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: head }, requestKey, utf8(JSON.stringify(message))));

    const replyKey = await subtle.importKey("raw", await derive(secret, salt, "resposta", 32), "AES-GCM", false, ["decrypt"]);
    const replyTopic = toHex(await derive(secret, salt, "volta", 20));
    return {
        topic: toHex(await derive(serverKey, noSalt, "topico", 20)),
        replyTopic,
        text: base64UrlEncode(join(head, nonce, sealed)),
        async open(reply) {
            const bytes = base64UrlDecode(reply);
            if (!bytes) return null;
            try {
                const additionalData = utf8(`${MARK}|${replyTopic}`);
                const clear = await subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, NONCE_BYTES), additionalData }, replyKey, bytes.slice(NONCE_BYTES));
                return JSON.parse(new TextDecoder().decode(clear));
            } catch {
                return null;
            }
        }
    };
}
