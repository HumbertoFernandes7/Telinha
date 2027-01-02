/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O programa da live (telinha-live.exe) visto do plugin: o que a live pelo servidor (live.ts) e a direta
// (core/directProgram.ts) fazem igual.

import { errorText, log } from "@plugins/telinha/core/log";
import { getNative } from "@plugins/telinha/core/nativeApi";

import type { LiveEvent } from "./types";

/** o programa conta os numeros dele 1 vez por segundo: a leitura volta antes disto e serve de relogio */
const READ_MS = 1000;
/** o programa que falha mais que isto em CRASH_WINDOW_MS nao e reaberto */
const MAX_CRASHES = 2;
export const CRASH_WINDOW_MS = 60_000;

export interface ProgramReader {
    /** ele ainda e o de agora; fechado, o que ele disser nao e do proximo */
    current(): boolean;
    event(e: LiveEvent): void;
    /** cada leitura, depois dos eventos dela */
    read?(ended: boolean): void;
    end(reason: string): void;
}

/** Cada leitura chama a proxima sem temporizador, que o Chromium atrasa com a janela escondida (15 s sem ler encerram o programa). */
export async function readProgram(id: number, to: ProgramReader) {
    try {
        while (to.current()) {
            const { events, ended } = await getNative().readLive(id, READ_MS);
            for (const event of events) {
                if (!to.current()) return;
                to.event(event);
            }
            if (!to.current()) return;
            to.read?.(ended);
            if (ended) return to.end("o programa fechou sozinho");
        }
    } catch (e) {
        if (!to.current()) return;
        // tambem um evento torto: sem este laco, ninguem mais veria o fim do programa nem o do servidor
        log.warn(`Programa da live: falha ao ler (${errorText(e)})`);
        to.end("falha ao ler o programa");
    }
}

/** As falhas do programa numa live. */
export class CrashCount {
    /** performance.now() das ultimas */
    private times: number[] = [];

    /** Mais uma. true = nao adianta reabrir. */
    add(): boolean {
        const now = performance.now();
        this.times = [...this.times.filter(at => now - at < CRASH_WINDOW_MS), now];
        return this.times.length > MAX_CRASHES;
    }
}
