/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O servidor do Telinha com um endereco: o de servidor/testdata/envelope.json, que o FakeLiveRelay (live-relay.ts) abre.
// PROJECT_SERVER (core/server/flags.ts) e lido ao carregar o modulo: importe este arquivo antes de qualquer modulo do plugin.
// Sem ele, todo teste roda sem servidor do Telinha (test/setup.ts).

import { readFileSync } from "node:fs";
import { join } from "node:path";

const { servidor } = JSON.parse(readFileSync(join(__dirname, "..", "..", "servidor", "testdata", "envelope.json"), "utf8"));

(globalThis as { TELINHA_PROJECT_SERVER?: string; }).TELINHA_PROJECT_SERVER = servidor.endereco;
