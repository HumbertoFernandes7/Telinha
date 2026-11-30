/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// PROCESSO MAIN SOMENTE: importado apenas pelo native.ts (nunca pelo renderer; o build recusa fs la).
//
// Registro do Telinha em arquivo (o renderer manda as linhas em lotes: core/diagLog.ts): %APPDATA%\Telinha\logs\
// renderer.log, ao lado do main.log do loader. Pequeno e com rotacao: um lote que passaria de DIAG_LOG_MAX_BYTES faz o
// arquivo virar renderer.log.1 (o .1 anterior some), entao o disco nunca guarda mais que ~2x isso. Serve para o
// diagnostico compartilhado levar o fim da sessao ANTERIOR (o Discord travou e foi reaberto: o buffer da memoria se
// perdeu). Tudo assincrono e em fila (uma operacao por vez, na ordem em que chegaram); erro vira false / [] (nunca lanca
// para o renderer). Nada roda no carregamento do modulo.
//
// Quando o renderer (ou um processo filho, como o da GPU) CAI, ele nao consegue dizer o motivo: o main, que sobrevive,
// grava uma linha de erro com a sessao do ultimo lote recebido, o motivo e o codigo de saida (ouvintes ligados uma vez,
// no primeiro lote gravado), e a "sessao anterior" do diagnostico compartilhado passa a mostrar a causa.

import { app } from "electron";
import { appendFileSync, mkdirSync, promises as fs } from "fs";
import { dirname, join } from "path";

export const DIAG_LOG_FILE = "renderer.log";
/** tamanho em que o arquivo roda para .1 */
export const DIAG_LOG_MAX_BYTES = 100 * 1024;
/** linhas que readDiagLogMain devolve (as ultimas) */
export const DIAG_LOG_TAIL_LINES = 500;
/** maior lote aceito do renderer (ele manda no maximo 100 linhas de ~1 KB) */
export const DIAG_LOG_MAX_APPEND_CHARS = 128 * 1024;

let dirForTests: string | null = null;

/** Testes: a pasta do registro (nunca a %APPDATA% de verdade). null = a de verdade. */
export function setDiagLogDirForTests(dir: string | null) {
    dirForTests = dir;
}

function logFile(): string {
    return join(dirForTests ?? join(app.getPath("appData"), "Telinha", "logs"), DIAG_LOG_FILE);
}

let queue: Promise<unknown> = Promise.resolve();

/** sessao (8 hex) da ultima linha do ultimo lote gravado; null = nada gravado (ou apagado) */
let lastSession: string | null = null;
const bound = new Set<string>();

/** codigos de saida do Windows que dizem alguma coisa (so para a dica no registro) */
const EXIT_CODE_HINTS: Record<number, string> = {
    0x80000003: "parada de segurança do Chromium (CHECK)",
    0xC0000005: "acesso inválido à memória",
    0xC0000409: "falha rápida detectada (fast fail)",
    0xC000001D: "instrução inválida",
    0xC00000FD: "estouro de pilha",
    0xE0000008: "sem memória"
};

function describeExitCode(exitCode: unknown): string {
    if (typeof exitCode !== "number") return "?";
    const code = exitCode >>> 0;
    const hint = EXIT_CODE_HINTS[code];
    return `0x${code.toString(16).toUpperCase().padStart(8, "0")}${hint ? `: ${hint}` : ""}`;
}

/**
 * Grava a linha de queda (ignora saida limpa e o caso de nao haver sessao conhecida). SINCRONO, fora da fila e sem rotacao, de
 * proposito: o Discord pode fechar o processo logo depois do evento (~200 bytes; a proxima gravacao normal roda o arquivo).
 */
function logGone(what: () => string, details: any) {
    try {
        const reason = details?.reason;
        if (lastSession === null || reason === "clean-exit") return;
        const file = logFile();
        mkdirSync(dirname(file), { recursive: true });
        const text = `${new Date().toISOString()} ${lastSession} error [processo principal] ${what()} caiu (motivo: ${reason ?? "?"}, código ${describeExitCode(details?.exitCode)})`;
        appendFileSync(file, text + "\n", "utf8");
    } catch { } // nada pode lancar daqui: um details estranho nao pode pular os outros ouvintes do mesmo evento
}

/** Liga (uma vez so por evento, nunca desliga; se app.on lancar, tenta de novo no proximo lote) os ouvintes de queda de processo. */
function listen(event: string, fn: (...args: any[]) => void) {
    if (bound.has(event)) return;
    try {
        app.on(event as any, fn);
        bound.add(event);
    } catch { }
}

function watchProcessGone() {
    listen("render-process-gone", (_event: unknown, _contents: unknown, details: any) => logGone(() => "A página do Discord", details));
    listen("child-process-gone", (_event: unknown, details: any) =>
        logGone(() => `O processo ${details?.type ?? "?"}${details?.name ? ` (${details.name})` : ""} do Discord`, details));
}

/** Uma operacao por vez, na ordem: a leitura nunca pega uma rotacao pela metade. `fn` nunca rejeita (trata os proprios erros). */
function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn);
    queue = run;
    return run;
}

/** Acrescenta um lote (linhas terminadas em "\n") ao registro, rodando para .1 antes de passar do limite. false = nao gravou. */
export function appendDiagLogMain(text: unknown): Promise<boolean> {
    if (typeof text !== "string" || !text || text.length > DIAG_LOG_MAX_APPEND_CHARS) return Promise.resolve(false);
    const chunk = text.endsWith("\n") ? text : text + "\n";
    return serial(async () => {
        try {
            const file = logFile();
            await fs.mkdir(dirname(file), { recursive: true });
            const size = await fs.stat(file).then(s => s.size, () => 0);
            if (size > 0 && size + Buffer.byteLength(chunk) > DIAG_LOG_MAX_BYTES) await fs.rename(file, file + ".1");
            await fs.appendFile(file, chunk, "utf8");
            const last = chunk.split(/\r?\n/).filter(Boolean).at(-1);
            const session = last && /^\S+ ([0-9a-f]{8}) /.exec(last)?.[1];
            if (session) lastSession = session;
            watchProcessGone();
            return true;
        } catch {
            return false;
        }
    });
}

/** Apaga o registro (renderer.log e renderer.log.1): a opcao foi desligada. Arquivo que nao existe nao e erro. false = nao apagou. */
export function clearDiagLogMain(): Promise<boolean> {
    return serial(async () => {
        lastSession = null;
        try {
            const file = logFile();
            await fs.rm(file, { force: true });
            await fs.rm(file + ".1", { force: true });
            return true;
        } catch {
            return false;
        }
    });
}

/** As ultimas DIAG_LOG_TAIL_LINES linhas do registro (renderer.log.1 + renderer.log), mais antiga primeiro. [] = nada. */
export function readDiagLogMain(): Promise<string[]> {
    return serial(async () => {
        try {
            const file = logFile();
            const read = (path: string) => fs.readFile(path, "utf8").catch(() => "");
            const text = await read(file + ".1") + await read(file);
            return text.split(/\r?\n/).filter(Boolean).slice(-DIAG_LOG_TAIL_LINES);
        } catch {
            return [];
        }
    });
}
