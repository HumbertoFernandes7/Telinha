/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// "Captura pelo programa do Telinha" (opcao programCapture, em teste): a imagem que o telinha-live.exe captura alimenta tambem os
// envios diretos (programTrack.ts). Aqui se decide se ela serve neste PC; sem servir, tudo fica como na 0.4.20.

import { settings } from "@plugins/telinha/settings";

import { log } from "./log";
import { serverSendSupported } from "./server/availability";
import { type PageImages, ServerError } from "./server/types";
import { environment } from "./stuckEncoder";

/** Uma RX 9070 XT derrubou o Discord no 2o codificador H.265 (30/11/2026): AMD fica de fora ate ser testada. */
const AMD_TEXT = "placa de vídeo AMD, ainda não testada";

/** o que esta partida do Discord ja mostrou que nao serve */
let refused: string | null = null;
/** por onde foi a ultima live, e por que */
let lastPath = "nenhuma live nesta partida";
/** os codificadores da pagina morreram (notePageEncodersDead) */
let encodersDead = false;

/** Por que a captura pelo programa nao serve agora; null = serve. Consultada uma vez por transmissao. Nunca rejeita. */
export async function programCaptureProblem(): Promise<string | null> {
    if (!settings.store.programCapture) return "a opção está desligada";
    if (!serverSendSupported()) return "só existe no Windows";
    const page = (globalThis as any).TelinhaImages as PageImages | undefined;
    if (!page) return "o carregador do Telinha não ligou a ponte das imagens";
    return page.problem ?? refused ?? ((await environment()).vendorId === "1002" ? AMD_TEXT : null);
}

/** Nao serve mais ate o Discord reiniciar. */
export function refuseProgramCapture(why: string) {
    refused = why;
    log.warn(`Captura pelo programa: não serve até o Discord reiniciar (${why})`);
}

/** A placa que o programa abriu serve? E ela que vale: num PC com duas, a de environment() pode ser a outra. */
export function programGpuServes(gpu: string): boolean {
    if (!/\b(AMD|Radeon)\b/i.test(gpu)) return true;
    refuseProgramCapture(AMD_TEXT);
    return false;
}

/**
 * Os codificadores da pagina morreram: uma imagem do programa solta cedo demais corta o canal dela com a placa de video, e
 * eles so voltam com o Discord reiniciado (prova de 02/01/2027). Nem a placa nem o formato tem culpa.
 */
export function notePageEncodersDead() {
    encodersDead = true;
    refuseProgramCapture("os codificadores de vídeo do Discord pararam todos juntos");
}

export const pageEncodersDead = () => encodersDead;

/** O servidor da live esta cheio, e isso nao impede a live: ela vai direto deste PC, com quem chegar depois. */
export function fullGoesDirect(answer: unknown): boolean {
    return !!settings.store.programCapture && answer instanceof ServerError && (answer.motivo === "ocupado" || answer.motivo === "cheio");
}

/** Por onde a live foi, e por que: uma linha no log e no diagnostico. */
export function noteLivePath(path: string) {
    if (!settings.store.programCapture) return;
    lastPath = path;
    log.info(`Captura pelo programa: live ${path}`);
}

/** Para o "Copiar diagnóstico"; null = desligada. */
export function programCaptureDiagnostics(): string | null {
    return settings.store.programCapture ? `captura pelo programa: ligada; última live: ${lastPath}` : null;
}

/** So para testes. */
export function resetProgramCaptureForTests() {
    refused = null;
    lastPath = "nenhuma live nesta partida";
    encodersDead = false;
}
