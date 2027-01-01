/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O endereco publicado do servidor da live: "TL1-" e 48 letras base64url, que sao a chave publica X25519 dele (32 bytes) e
// 4 bytes de conferencia. Nao e segredo.

import { base64UrlDecode, utf8 } from "@plugins/telinha/core/identity/encoding";

const ADDRESS_RE = /^TL1-([A-Za-z0-9_-]{48})$/;
const CHECK_TEXT = utf8("telinha-live-1|endereco");

const rotate = (x: number, n: number) => x >>> n | x << 32 - n;

/**
 * Os 4 primeiros bytes do SHA-256 de CHECK_TEXT + chave. A mao porque o do WebCrypto so responde depois, e a pagina de
 * configuracao confere o que foi digitado na hora. O texto tem sempre 55 bytes, que e o maximo de um bloco so.
 */
function checkOf(key: Uint8Array): number {
    const block = new Uint8Array(64);
    block.set(CHECK_TEXT);
    block.set(key, CHECK_TEXT.length);
    block[55] = 0x80;
    const view = new DataView(block.buffer);
    view.setUint32(60, 55 * 8);

    // as constantes do SHA-256: a fracao das raizes dos primeiros primos
    const primes: number[] = [];
    for (let n = 2; primes.length < 64; n++) if (!primes.some(p => n % p === 0)) primes.push(n);
    const fraction = (x: number) => (x % 1) * 2 ** 32 | 0;
    const start = primes.slice(0, 8).map(p => fraction(Math.sqrt(p)));

    const w: number[] = [];
    let state = start;
    for (let i = 0; i < 64; i++) {
        if (i < 16) w[i] = view.getInt32(i * 4);
        else {
            const x = w[i - 15];
            const y = w[i - 2];
            w[i] = w[i - 16] + w[i - 7] + (rotate(x, 7) ^ rotate(x, 18) ^ x >>> 3) + (rotate(y, 17) ^ rotate(y, 19) ^ y >>> 10) | 0;
        }
        const [a, b, c, d, e, f, g, h] = state;
        const t = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + (e & f ^ ~e & g) + fraction(Math.cbrt(primes[i])) + w[i] | 0;
        state = [t + (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + (a & b ^ a & c ^ b & c) | 0, a, b, c, d + t | 0, e, f, g];
    }
    return start[0] + state[0] | 0;
}

/** A chave publica do servidor, ou null se o endereco nao e um ou tem letra trocada. */
export function readServerAddress(text: string): Uint8Array<ArrayBuffer> | null {
    const letters = ADDRESS_RE.exec(text.trim());
    if (!letters) return null;
    const bytes = base64UrlDecode(letters[1])!;
    const key = bytes.slice(0, 32);
    return new DataView(bytes.buffer).getInt32(32) === checkOf(key) ? key : null;
}
