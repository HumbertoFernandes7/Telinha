/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Chaves de compilacao da live pelo servidor. Com as duas falsas, a opcao e o campo do endereco nao existem.

/** define do esbuild, so em build de teste; sem ele (build normal e o fork do Vencord) o nome nem existe */
declare const TELINHA_TEST_SERVER: boolean | undefined;

export const TEST_SERVER = typeof TELINHA_TEST_SERVER !== "undefined" && TELINHA_TEST_SERVER === true;

/** falso ate a versao que publica a transmissao pelo servidor */
export const SERVER_SEND_RELEASED: boolean = false;

/** endereco publicado: a chave do servidor e a conferencia dela, 48 letras base64url */
const RELAY_ADDRESS_RE = /^TL1-[A-Za-z0-9_-]{48}$/;
const TUNNEL_ADDRESS_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})#([A-Za-z0-9._~+/=-]{1,256})$/;

export type ServerAddress =
    | { kind: "relay"; address: string; }
    | { kind: "tunnel"; port: number; token: string; };

/** O endereco do servidor, ou null se nao vale. O tunel (http://127.0.0.1:<porta>#<token>) so vale no build de teste. */
export function parseServerAddress(text: string, testBuild = TEST_SERVER): ServerAddress | null {
    const address = text.trim();
    if (RELAY_ADDRESS_RE.test(address)) return { kind: "relay", address };
    const tunnel = testBuild ? TUNNEL_ADDRESS_RE.exec(address) : null;
    if (!tunnel || Number(tunnel[1]) > 65535) return null;
    return { kind: "tunnel", port: Number(tunnel[1]), token: tunnel[2] };
}
