/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { Quality } from "@plugins/telinha/types";

/** Taxa da live pelo servidor, em kbps. A da live direta fica em core/quality/levels.ts e nao muda. */
export const SERVER_KBPS: Record<Quality, number> = {
    "720p30": 5000, "720p60": 7000,
    "1080p30": 8000, "1080p60": 12000,
    "1440p30": 13000, "1440p60": 16000
};
