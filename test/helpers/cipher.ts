/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A cifra de verdade (crypto.subtle) num teste com relogio falso: ela corre no tempo do PC, e num PC lento os segundos falsos
// passariam, com os prazos do codigo, antes de ela acabar. Espere cipherDone() antes de andar com o relogio.

import { flushPromises } from "@test/fakes/clock";

let running = 0;
const subtle = crypto.subtle as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
for (const name of ["generateKey", "importKey", "exportKey", "deriveBits", "encrypt", "decrypt", "sign", "verify", "digest"]) {
    const real = subtle[name];
    subtle[name] = (...args) => {
        running++;
        return real.apply(subtle, args).finally(() => running--);
    };
}

/** As contas a caminho, e as que elas ainda pedem, acabaram. */
export async function cipherDone(): Promise<void> {
    for (let quiet = 0; quiet < 20; quiet = running ? 0 : quiet + 1) await flushPromises();
}
