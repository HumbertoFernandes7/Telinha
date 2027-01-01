/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Chaves de compilacao da live pelo servidor. Com as duas falsas, a opcao "Live pelo servidor" e tudo o que e dela somem.

import { readServerAddress } from "./address";

/** define do esbuild, so em build de teste; sem ele (build normal e o fork do Vencord) o nome nem existe */
declare const TELINHA_TEST_SERVER: boolean | undefined;

export const TEST_SERVER = typeof TELINHA_TEST_SERVER !== "undefined" && TELINHA_TEST_SERVER === true;

/** a opcao existe na versao publicada, e nasce desligada (settings.ts) */
export const SERVER_SEND_RELEASED: boolean = true;

const TUNNEL_ADDRESS_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})#([A-Za-z0-9._~+/=-]{1,256})$/;

export type ServerAddress =
    /** o publicado: a chave publica do servidor, com quem se fala pelos relays */
    | { kind: "relay"; key: Uint8Array<ArrayBuffer>; }
    | { kind: "tunnel"; port: number; token: string; };

/** O endereco do servidor, ou null se nao vale. O tunel (http://127.0.0.1:<porta>#<token>) so vale no build de teste. */
export function parseServerAddress(text: string, testBuild = TEST_SERVER): ServerAddress | null {
    const key = readServerAddress(text);
    if (key) return { kind: "relay", key };
    const tunnel = testBuild ? TUNNEL_ADDRESS_RE.exec(text.trim()) : null;
    if (!tunnel || Number(tunnel[1]) > 65535) return null;
    return { kind: "tunnel", port: Number(tunnel[1]), token: tunnel[2] };
}

/** so os testes o definem (test/helpers/project-server.ts); no Discord o nome nem existe */
declare const TELINHA_PROJECT_SERVER: string | undefined;

/**
 * O endereco do servidor do Telinha: nao e segredo, porque so quem o dono liberou o usa. Vazio (os testes) = nao ha servidor
 * do Telinha: nada e mandado a ele (usage.ts), e quem nao tem endereco salvo continua sem nenhum.
 */
export const PROJECT_SERVER: string = typeof TELINHA_PROJECT_SERVER === "undefined" ? "TL1-ib2__j02dvFsmwONpg5reH3--MPpXBqlH8kR7G9g3myMuBKR" : TELINHA_PROJECT_SERVER;

/**
 * O endereco que vale: o salvo (liveServerAddress: so o que foi colado ou entregue) ou, sem ele, o do servidor do Telinha. O do
 * tunel, que ficou no campo de quem usou a versao de teste, e como nenhum: sem isto ele veria "não é válido" ate apagar.
 */
export const serverAddressInUse = (saved: string) =>
    !TEST_SERVER && TUNNEL_ADDRESS_RE.test(saved.trim()) ? PROJECT_SERVER : saved.trim() || PROJECT_SERVER;
