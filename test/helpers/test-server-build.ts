/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Build de teste da live pelo servidor. TEST_SERVER (core/server/flags.ts) e lido ao carregar o modulo: importe este
// arquivo antes de qualquer modulo do plugin.

(globalThis as { TELINHA_TEST_SERVER?: boolean; }).TELINHA_TEST_SERVER = true;
