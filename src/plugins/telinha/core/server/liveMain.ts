/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// PROCESSO MAIN SOMENTE: importado apenas pelo native.ts (nunca pelo renderer; o build recusa child_process la).
//
// telinha-live.exe (native-capture/): captura a tela ou janela, codifica uma vez e manda para o servidor da live. Aqui ele
// abre, fala e morre: um JSON por linha, eventos no stdout e comandos no stdin. O plugin le os eventos por long poll
// (readLive), como no audio da tela (core/audio/screenAudioMain.ts). As chaves do video so passam pelo stdin: nunca nos
// argumentos, e nada daqui vai para log. Nada roda no carregamento do modulo.

import { helperDir, spawnErrorProblem, spawnErrorReason, stopChild, windowsBuild } from "@plugins/telinha/core/audio/screenAudioMain";
import { ICE_SERVERS } from "@plugins/telinha/protocol";
import { type ChildProcessWithoutNullStreams, spawn } from "child_process";
import { once } from "events";
import { existsSync } from "fs";
import { request } from "http";
import { join } from "path";

import { TEST_SERVER } from "./flags";
import { type ImageCommand, LIVE_HELPER, type LiveCommand, type LiveEvent, type LiveImageEvent, type LiveStart, type StartLiveOptions } from "./types";

const WHO = "o programa da live";
/** Windows 11: dali em diante da para capturar sem a borda amarela em volta da tela. */
const NO_BORDER_MIN_BUILD = 22000;
/** diz ao programa o endereco publico dele: e por ele que o servidor chega em quem transmite de outra casa */
const STUN = String(ICE_SERVERS[0].urls).replace("stun:", "");
const READY_TIMEOUT_MS = 5000;
const IDLE_STOP_S = 15; // o plugin parou de ler (Discord recarregado ou travado): encerra o programa
const READ_MAX_WAIT_MS = 5000;
const LEAVE_MAX_MS = 2000; // quanto o proximo programa espera o anterior sair (stopChild mata em 800 ms)
const MAX_LINE_CHARS = 64 * 1024;
const MAX_EVENTS = 100; // nao lidos; passa disso so se o plugin parou de ler, e o mais velho sai
const SERVER_CALL_TIMEOUT_MS = 8000; // o maior prazo do plugin (entrar)
const MAX_MESSAGE_CHARS = 64 * 1024; // as mensagens vao ate 32 KB, e a resposta leva os avisos junto

const EVENTS: ReadonlySet<unknown> = new Set<(LiveEvent | LiveImageEvent)["ev"]>(["ready", "routes", "net", "stats", "size", "bitrate", "end", "error", "textures", "image"]);
const KEY_RE = /^[0-9a-f]{32}$/i;
const SALT_RE = /^[0-9a-f]{8}$/i;
const ROUTES_RE = /^\d{1,3}(\.\d{1,3}){3}:\d{1,5}(,\d{1,3}(\.\d{1,3}){3}:\d{1,5}){0,5}$/;
const TOKEN_RE = /^[\w.~+/=-]{1,256}$/;

/** Quem recebe as imagens do programa (core/server/imagesMain.ts): na hora, fora da fila do plugin. */
export interface ImageSink {
    /** um "error" daqui e o pedido de ligar as imagens que falhou */
    onEvent(event: LiveImageEvent | Extract<LiveEvent, { ev: "error"; }>): void;
    /** ele vai fechar, ou ja fechou, e com ele os handles: depois disto nenhum pode ser aberto */
    onClosing(): void;
}

interface Program {
    id: number;
    child: ChildProcessWithoutNullStreams;
    server: boolean;
    /** pode mandar as imagens */
    images: boolean;
    sink: ImageSink | null;
    /** eventos que o plugin ainda nao leu */
    queue: LiveEvent[];
    ended: boolean;
    /** abrindo: o prazo do "ready"; aberto: a conta de segundos sem leitura */
    timer: ReturnType<typeof setTimeout>;
    idle: number;
    /** acorda a leitura pendente */
    wake: (() => void) | null;
    /** responde o startLive (so a primeira resposta vale) */
    settle: (result: LiveStart) => void;
}

/** o ultimo aberto; encerrado, fica aqui para o plugin ler o que sobrou */
let current: Program | null = null;
let nextId = 1;
/** muda a cada pedido de parada: quem ainda esperava a vez para abrir desiste */
let turn = 0;
/** o programa anterior terminando de sair */
let leaving: Promise<void> = Promise.resolve();
let exitHookInstalled = false;

function failed(reason: string, problem: Extract<LiveStart, { ok: false; }>["problem"] = "failed"): LiveStart {
    return { ok: false, problem, reason };
}

function spawnFailure(e: NodeJS.ErrnoException): LiveStart {
    return failed(spawnErrorReason(e, WHO, LIVE_HELPER), spawnErrorProblem(e) ?? "failed");
}

/** O programa abriu e desistiu, com a etapa do erro. */
function programFailure({ stage, hr, text }: Extract<LiveEvent, { ev: "error"; }>): LiveStart {
    // a janela fechou ou o monitor saiu entre a escolha e a abertura
    const source = stage === "capture-item" || (stage === "usage" && String(text).endsWith("--source"));
    return failed(`${WHO} falhou ao abrir (${stage} ${hr}: ${text})`.slice(0, 300), source ? "source" : "failed");
}

function installExitHook() {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    // ele tambem sai sozinho quando o Discord morre (stdin fecha, --parent); isto so adianta
    process.once("exit", () => {
        try {
            current?.child.kill();
        } catch { }
    });
}

/** As imagens param aqui, antes de o programa saber que acabou (ou assim que sabemos que ele acabou), e nao voltam. */
function closeImages(p: Program) {
    const { sink } = p;
    p.images = false;
    p.sink = null;
    sink?.onClosing();
}

function finish(p: Program, result: LiveStart) {
    if (p.ended) return;
    p.ended = true;
    closeImages(p);
    clearTimeout(p.timer);
    p.settle(result);
    p.wake?.();
}

/** Parar: `stop`, fecha o stdin e, se ele nao sair em 800 ms, kill. */
function close(p: Program, reason: string) {
    if (p.ended) return;
    finish(p, failed(reason));
    leaving = new Promise(resolve => {
        const timer = setTimeout(resolve, LEAVE_MAX_MS);
        timer.unref?.();
        p.child.once("close", () => {
            clearTimeout(timer);
            resolve();
        });
    });
    writeLine(p, JSON.stringify({ cmd: "stop" }));
    stopChild(p.child);
}

function writeLine(p: Program, line: string): boolean {
    if (!p.child.stdin.writable) return false;
    // se ele ja morreu, o EPIPE cai no ouvinte do stdin
    p.child.stdin.write(line + "\n");
    return true;
}

/** "command" e so uma linha do stdin recusada: ele segue. */
const isFatal = (event: LiveEvent | LiveImageEvent) => event.ev === "error" && event.stage !== "command";

function parseEvent(line: string): LiveEvent | LiveImageEvent | null {
    try {
        const event = JSON.parse(line);
        return EVENTS.has(event?.ev) ? event : null;
    } catch {
        return null;
    }
}

function open(exe: string, args: string[], { server, images }: Pick<Program, "server" | "images">): Promise<LiveStart> {
    let child: ChildProcessWithoutNullStreams;
    try {
        child = spawn(exe, args, { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
        return Promise.resolve(spawnFailure(e as NodeJS.ErrnoException));
    }

    return new Promise(resolve => {
        const p: Program = {
            id: nextId++,
            child,
            server,
            images,
            sink: null,
            queue: [],
            ended: false,
            timer: setTimeout(() => close(p, `${WHO} não ficou pronto a tempo`), READY_TIMEOUT_MS),
            idle: 0,
            wake: null,
            settle: resolve
        };
        current = p;

        // sem estes ouvintes um EPIPE viraria excecao nao tratada no processo main do Discord
        child.on("error", e => finish(p, spawnFailure(e)));
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => { });
        child.stderr.resume();

        let failure: LiveStart | null = null;
        const onEvent = (event: LiveEvent | LiveImageEvent) => {
            if (event.ev === "textures" || event.ev === "image") {
                p.sink?.onEvent(event);
                return;
            }
            p.queue.push(event);
            if (p.queue.length > MAX_EVENTS) p.queue.shift();
            if (event.ev === "error") {
                if (isFatal(event)) failure = programFailure(event);
                else if (String(event.text).startsWith("images")) p.sink?.onEvent(event);
            }
            if (event.ev !== "ready") return;
            clearTimeout(p.timer);
            // conta segundos, nao a hora: o PC suspenso ou o Discord travado nao passam por "parou de ler"
            p.timer = setInterval(() => {
                if (++p.idle > IDLE_STOP_S) close(p, "o Telinha parou de ler a live");
            }, 1000);
            p.timer.unref?.();
            resolve({ ok: true, id: p.id, pid: child.pid! });
        };

        let rest = "";
        let skipping = false; // no meio de uma linha grande demais, que e jogada fora inteira
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (text: string) => {
            if (p.ended) return;
            const lines = (rest + text).split("\n");
            rest = lines.pop()!;
            const events: (LiveEvent | LiveImageEvent)[] = [];
            for (const line of lines) {
                const event = skipping || line.length > MAX_LINE_CHARS ? null : parseEvent(line);
                skipping = false;
                if (event) events.push(event);
            }
            // ele fecha os handles antes de dizer que acabou: as imagens que estao na frente do aviso ja nao servem
            if (events.some(e => e.ev === "end" || isFatal(e))) closeImages(p);
            events.forEach(onEvent);
            if (rest.length > MAX_LINE_CHARS) {
                rest = "";
                skipping = true;
            }
            if (p.queue.length) p.wake?.();
        });

        child.on("exit", () => closeImages(p));
        // "close", e nao "exit": so nele o stdout ja foi lido ate o fim (o ultimo evento diz por que acabou)
        child.on("close", code => finish(p, failure ?? failed(`${WHO} fechou antes de ficar pronto (código ${code ?? "?"})`)));
    });
}

/**
 * Abre o programa para `source` (como ele entende: "window:<HWND>" ou "screen@<x>,<y>"; null = fonte nao encontrada) e
 * responde quando ele fica pronto. Um por vez: o anterior e encerrado, e este so abre depois que ele sai.
 */
export async function startLiveMain(source: string | null, opts: Omit<StartLiveOptions, "source">): Promise<LiveStart> {
    const { maxHeight, fps, kbps } = opts;
    const server = opts.server !== false;
    const images = opts.images === true || !server;
    if (process.platform !== "win32") return failed("a live pelo servidor só funciona no Windows");
    // pelo servidor nao ha outra captura; a live direta tem a do Chromium, que nao desenha a borda
    if (!server && windowsBuild() < NO_BORDER_MIN_BUILD) return failed("neste Windows a tela capturada ficaria com uma borda amarela");
    if (!source) return failed("a tela ou janela escolhida não foi encontrada", "source");
    if (![720, 1080, 1440].includes(maxHeight) || ![30, 60].includes(fps) || (server && !isKbps(kbps))) return failed("qualidade inválida para a live pelo servidor");
    const exe = join(helperDir(), LIVE_HELPER);
    if (!existsSync(exe)) return failed(`${WHO} (${LIVE_HELPER}) não foi instalado junto com o Telinha`, "missing");

    stopLiveMain();
    const mine = turn;
    await leaving;
    if (mine !== turn) return failed("a live foi parada antes de abrir");

    installExitHook();
    return open(exe, [
        "--source", source, "--max-height", String(maxHeight), "--fps", String(fps), ...(server ? ["--kbps", String(kbps)] : []),
        "--stats", "--parent", String(process.pid), ...(server ? ["--server", "--stun", STUN] : []),
        ...(images ? ["--images", String(process.pid)] : [])
    ], { server, images });
}

/**
 * Liga `sink` as imagens do programa `id`. A resposta manda os comandos delas, que o sendLiveMain recusa: eles so podem sair
 * de quem conta as texturas. null = o programa acabou, ou abriu sem `images`.
 */
export function tapImagesMain(id: number, sink: ImageSink): ((cmd: ImageCommand) => void) | null {
    const p = current;
    if (!p || p.id !== id || !p.images) return null;
    p.sink = sink;
    return cmd => void writeLine(p, JSON.stringify(cmd));
}

/**
 * Os eventos que chegaram desde a ultima leitura, ou o proximo (espera ate `maxWaitMs`). `ended`: o programa acabou e nao vem
 * mais nada. Uma leitura por vez: a nova encerra a anterior, vazia.
 */
export function readLiveMain(id: number, maxWaitMs: number): Promise<{ events: LiveEvent[]; ended: boolean; }> {
    const p = current;
    if (!p || p.id !== id) return Promise.resolve({ events: [], ended: true });
    p.idle = 0;
    p.wake?.();
    const take = () => ({ events: p.queue.splice(0), ended: p.ended });
    if (p.queue.length || p.ended) return Promise.resolve(take());

    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer);
            p.wake = null;
            resolve(take());
        };
        const timer = setTimeout(done, clampWait(maxWaitMs));
        p.wake = done;
    });
}

function clampWait(ms: number) {
    return Math.max(0, Math.min(READ_MAX_WAIT_MS, Math.round(ms) || 0));
}

/** So espera (ate 5 s): o setTimeout do plugin atrasa com a janela do Discord escondida atras do jogo, e o daqui nao. */
export function waitLiveMain(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, clampWait(ms)));
}

function isKbps(n: unknown) {
    return Number.isInteger(n) && (n as number) >= 200 && (n as number) <= 100_000;
}

/** A linha do comando, montada aqui so com os campos conferidos; null = invalido. */
function commandLine(c: LiveCommand): string | null {
    switch (c?.cmd) {
        case "connect": {
            const { cmd, sid, up, down, upsalt, downsalt, routes } = c;
            // so as expressoes deixariam passar uma lista de um item, que elas leem como texto
            const valid = [up, down, upsalt, downsalt, routes].every(v => typeof v === "string") &&
                Number.isInteger(sid) && sid >= 0 && sid <= 0xFFFFFF && KEY_RE.test(up) && KEY_RE.test(down) &&
                SALT_RE.test(upsalt) && SALT_RE.test(downsalt) && ROUTES_RE.test(routes);
            return valid ? JSON.stringify({ cmd, sid, up, down, upsalt, downsalt, routes }) : null;
        }
        case "bitrate":
            return isKbps(c.kbps) ? JSON.stringify({ cmd: c.cmd, kbps: c.kbps }) : null;
        case "keyframe":
        case "stop":
            return JSON.stringify({ cmd: c.cmd });
        default:
            return null;
    }
}

/** false = comando invalido, ou o programa ja acabou. */
export function sendLiveMain(id: number, cmd: LiveCommand): boolean {
    const line = commandLine(cmd);
    // sem o servidor nao ha codificador nem conexao: so "stop" vale
    if (!line || current?.id !== id || current.ended || !(current.server || cmd.cmd === "stop")) return false;
    if (cmd.cmd === "stop") closeImages(current); // assim que le o "stop", ele fecha os handles
    return writeLine(current, line);
}

/** Encerra o programa (`id` omitido = qualquer um, mesmo ainda abrindo). Seguro de chamar a qualquer momento. Cumpre quando ele saiu. */
export function stopLiveMain(id?: number): Promise<void> {
    if (id === undefined) turn++;
    if (current && (id === undefined || current.id === id)) close(current, "a live foi parada");
    return leaving;
}

/**
 * Uma mensagem ao servidor da live pelo tunel (POST /mensagem em 127.0.0.1), so no build de teste. Rejeita se nao ha
 * resposta; o erro nunca leva o token nem o endereco.
 */
export async function liveServerCallMain(port: number, token: string, body: string, testBuild = TEST_SERVER): Promise<{ status: number; body: string; }> {
    if (!testBuild) throw new Error("o túnel até o servidor da live só existe no build de teste");
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== "string" || !TOKEN_RE.test(token) || typeof body !== "string" || body.length > MAX_MESSAGE_CHARS)
        throw new Error("pedido inválido ao servidor da live");

    const req = request({
        host: "127.0.0.1", port, path: "/mensagem", method: "POST", agent: false,
        headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" }
    });
    // fica ate o fim: depois da resposta, um erro da conexao ainda pode cair aqui
    req.on("error", () => { });
    const timer = setTimeout(() => req.destroy(new Error("prazo")), SERVER_CALL_TIMEOUT_MS);
    try {
        req.end(body);
        const [res] = await once(req, "response");
        let text = "";
        res.setEncoding("utf8");
        for await (const chunk of res) {
            text += chunk;
            if (text.length > MAX_MESSAGE_CHARS) throw new Error("grande demais");
        }
        return { status: res.statusCode, body: text };
    } catch (e) {
        const { code, message } = e as NodeJS.ErrnoException;
        throw new Error(`o servidor da live não respondeu (${code ?? message})`);
    } finally {
        clearTimeout(timer);
        req.destroy();
    }
}
