/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O endereco do servidor do Telinha que esta no codigo (core/server/flags.ts → PROJECT_SERVER): com uma letra trocada ele
// calaria tudo sem avisar ninguem. Arquivo proprio porque os outros testes rodam com o de test/setup.ts, lido ao carregar o
// modulo (por isso o import() depois de tirar o global).
// Rodar:  pnpm test:file src/plugins/telinha/core/server/flags.published.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { test } from "node:test";

test("um endereco publicado inteiro", async () => {
    delete (globalThis as { TELINHA_PROJECT_SERVER?: string; }).TELINHA_PROJECT_SERVER;
    const { parseServerAddress, PROJECT_SERVER, serverAddressInUse } = await import("./flags");
    assert.equal(parseServerAddress(PROJECT_SERVER)?.kind, "relay", PROJECT_SERVER);
    assert.equal(serverAddressInUse("  "), PROJECT_SERVER);
    // o que a versao de teste deixou no campo nao vale aqui
    assert.equal(serverAddressInUse(" http://127.0.0.1:8787#umTokenDeTeste "), PROJECT_SERVER);
    assert.equal(serverAddressInUse("TL1-torto"), "TL1-torto");
});
