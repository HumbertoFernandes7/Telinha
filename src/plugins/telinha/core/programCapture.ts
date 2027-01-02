/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// "Captura pelo programa do Telinha" (opcao captureByProgram): a imagem que o telinha-live.exe captura alimenta tambem os
// envios diretos (programTrack.ts). Aqui se decide se ela serve neste PC; sem servir, tudo fica como na 0.4.20.

import { type CodecSetting, settings } from "@plugins/telinha/settings";

import { getLocalCaps, whyNoHwOnlyHere } from "./codec";
import { log } from "./log";
import { serverSendSupported } from "./server/availability";
import { type PageImages, ServerError } from "./server/types";
import { environment } from "./stuckEncoder";

/** Uma RX 9070 XT derrubou o Discord no 2o codificador H.265 (30/11/2026): AMD fica de fora ate ser testada. */
const AMD_TEXT = "placa de vídeo AMD, ainda não testada";

/**
 * Sem uma captura do Chromium aberta na pagina, o getStats nao traz encoderImplementation nem powerEfficientEncoder, nem com o
 * H.265 saindo pela placa (medido em 02/01/2027). Falta do nome nao e processador.
 */
export const HIDDEN_ENCODER_TEXT = "nome do codificador escondido pelo Chromium (captura pelo programa)";

/** o que esta partida do Discord ja mostrou que nao serve */
let refused: string | null = null;
/** aberturas seguidas que passaram do prazo */
let lateOpens = 0;
/** por onde foi a ultima live, e por que */
let lastPath = "nenhuma live nesta partida";

/** A opcao vale neste PC? Fora do Windows ela vem ligada e escondida, e tudo fica como sem ela. */
export function programCaptureOn(): boolean {
    return settings.store.captureByProgram && serverSendSupported();
}

/** Por que a captura pelo programa nao serve agora; null = serve. Consultada uma vez por transmissao. Nunca rejeita. */
export async function programCaptureProblem(): Promise<string | null> {
    if (!settings.store.captureByProgram) return "a opção está desligada";
    if (!serverSendSupported()) return "só existe no Windows";
    const page = (globalThis as any).TelinhaImages as PageImages | undefined;
    if (!page) return "o carregador do Telinha não ligou a ponte das imagens";
    return page.problem ?? refused ?? ((await environment()).vendorId === "1002" ? AMD_TEXT : formatProblem());
}

/** So com o H.265 da placa: o AV1 e o H.264 caem para o processador sem trocar de codec, e com o nome escondido ninguem veria. */
function formatProblem(): string | null {
    const codec = (settings.store.codec ?? "auto") as CodecSetting;
    return codec === "auto" || codec === "h265" ? whyNoHwOnlyHere("h265", getLocalCaps()) : `o formato de vídeo está fixado em ${codec.toUpperCase()}`;
}

/** Nao serve mais ate o Discord reiniciar. */
export function refuseProgramCapture(why: string) {
    refused = why;
    log.warn(`Captura pelo programa: não serve até o Discord reiniciar (${why})`);
}

/** O programa abriu a tempo? Duas vezes seguidas sem abrir, as proximas lives nem esperam por ele. */
export function noteOpening(inTime: boolean) {
    lateOpens = inTime ? 0 : lateOpens + 1;
    if (lateOpens === 2) refuseProgramCapture("não abriu a tempo duas vezes seguidas");
}

/** A placa que o programa abriu serve? E ela que vale: num PC com duas, a de environment() pode ser a outra. */
export function programGpuServes(gpu: string): boolean {
    if (!/\b(AMD|Radeon)\b/i.test(gpu)) return true;
    refuseProgramCapture(AMD_TEXT);
    return false;
}

/** O servidor da live esta cheio, e isso nao impede a live: ela vai direto deste PC, com quem chegar depois. */
export function fullGoesDirect(answer: unknown): boolean {
    return programCaptureOn() && answer instanceof ServerError && (answer.motivo === "ocupado" || answer.motivo === "cheio");
}

/** Por onde a live foi, e por que: uma linha no log e no diagnostico. */
export function noteLivePath(path: string) {
    if (!programCaptureOn()) return;
    lastPath = path;
    log.info(`Captura pelo programa: live ${path}`);
}

/** Para o "Copiar diagnóstico"; null = desligada, ou fora do Windows. */
export function programCaptureDiagnostics(): string | null {
    return programCaptureOn() ? `captura pelo programa: ligada; última live: ${lastPath}` : null;
}

/** So para testes. */
export function resetProgramCaptureForTests() {
    refused = null;
    lateOpens = 0;
    lastPath = "nenhuma live nesta partida";
}
