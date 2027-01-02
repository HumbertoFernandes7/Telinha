/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// PROCESSO MAIN SOMENTE: importado apenas pelo native.ts.
//
// As imagens do telinha-live.exe (--images) ate a pagina do Discord, sem copia: o programa avisa qual textura ficou pronta, o
// sharedTexture do Electron a abre aqui e entrega a pagina, e quando ninguem mais a usa ela volta ao programa ("free"). Do
// outro lado esta o preload-images.js do carregador. Nada roda no carregamento do modulo.
//
// As tres regras medidas que nao podem cair, porque todas matam o video do Discord inteiro sem nenhum erro visivel:
//   - a textura so e solta depois que a pagina avisa que recebeu (imageGotMain): o sendSharedTexture desiste em 1 s, mas o
//     aviso fica na fila da pagina, e ela abriria uma textura que nao existe mais;
//   - a placa e conferida antes de abrir a primeira;
//   - depois de desligar, parar ou ver o programa fechar, nenhuma textura dele e aberta: o handle ja pode ser outro.

import { app, sharedTexture, type WebContents } from "electron";

import { tapImagesMain } from "./liveMain";
import type { ImageCommand, ImagesReport, ImagesStart, LiveImageEvent } from "./types";

const GPU_INFO_TIMEOUT_MS = 3000;
const ANSWER_TIMEOUT_MS = 5000;
const SLOW_MS = 100;
/** na 1a live da partida a pagina para ~0,5 s ao desenhar a 1a imagem, e as seguintes esperam: o comeco nao conta como atraso */
const WARM_UP_MS = 1000;
/** quanto o que ainda viajava na hora em que a pagina recarregou espera a pagina nova devolver */
const RELOAD_GRACE_MS = 10_000;
const HANDLES_RE = /^[1-9]\d{0,18}(,[1-9]\d{0,18}){0,15}$/;
/** sRGB: as texturas levam os valores da tela, sem conversao (native-capture/src/bgra.hlsl) */
const COLOR = { primaries: "bt709", transfer: "srgb", matrix: "rgb", range: "full" } as const;

type Textures = Extract<LiveImageEvent, { ev: "textures"; }>;
type Image = Extract<LiveImageEvent, { ev: "image"; }>;
interface Gpu { vendor: number; device: number; }
interface ImageSet {
    id: number;
    handles: Buffer[];
    w: number;
    h: number;
    /** performance.now() da 1a imagem dele na pagina */
    openedAt?: number;
}

/** O programa aberto. */
interface Link {
    id: number;
    send: (cmd: ImageCommand) => void;
    /** pediu para ligar e ele ainda nao respondeu: so depois disso se pode desligar, senao as respostas se confundem */
    asking: boolean;
    /** o conjunto que vale; null = mudo */
    set: ImageSet | null;
}

/** Quem quer as imagens agora. */
interface User {
    page: WebContents;
    gpu: Gpu;
    settle: (result: ImagesStart) => void;
}

/** Uma textura aberta aqui, ate a ultima referencia sumir. */
interface Sent {
    tex: Electron.SharedTextureImported;
    page: WebContents;
    set: ImageSet;
    i: number;
    at: number;
    report: ImagesReport;
    /** a referencia deste processo ainda existe */
    held: boolean;
    /** o Electron respondeu, ou desistiu */
    settled: boolean;
    /** a pagina recebeu */
    arrived: boolean;
}

const newReport = (): ImagesReport => ({ on: false, reason: null, received: 0, delivered: 0, late: 0, discarded: 0, worstMs: 0, stalls: 0 });

let link: Link | null = null;
let user: User | null = null;
let report = newReport();
/** muda a cada pedido e a cada parada: o pedido que ainda esperava desiste */
let turn = 0;
let nextKey = 1;
const sent = new Map<number, Sent>();
/** a pagina do ultimo pedido, mesmo enquanto ele ainda confere a placa */
let asker: WebContents | null = null;
/** ate quando a ultima travada ja foi contada */
let stallEnd = 0;
const watched = new WeakSet<WebContents>();
let watchingGpu = false;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

// #region a placa

/**
 * A placa que o Chromium usa, so quando ha certeza; um texto = por que nao ha. No "basic" o Chromium nao diz qual esta em uso
 * (`active` fica falso em todas) e a primeira da lista e so a primeira do Windows. No "complete" quem responde e o processo da
 * placa: ele marca a que abriu de verdade, e o nome do desenhista (ANGLE) traz o codigo dela, que confere a marca, porque
 * com duas placas da mesma marca ela pode cair na errada. A lista nao diz se ha duas iguais: ela repete a placa uma vez para cada
 * monitor virtual. Isso quem diz e o programa (`twins`, em onTextures).
 */
async function gpuInUse(): Promise<Gpu | string> {
    let info: any;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        info = await Promise.race([app.getGPUInfo("complete"), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("demorou demais")), GPU_INFO_TIMEOUT_MS);
        })]);
    } catch (e) {
        return `o Discord não informou a placa de vídeo (${errorText(e)})`;
    } finally {
        clearTimeout(timer);
    }
    const active: any[] = Array.isArray(info?.gpuDevice) ? info.gpuDevice.filter((d: any) => d?.active === true) : [];
    if (active.length !== 1) return "não há certeza de qual placa de vídeo o Discord usa";
    const { vendorId: vendor, deviceId: device } = active[0];
    const drawnBy = /\(0x([0-9a-f]{1,8})\) Direct3D11\b/i.exec(String(info.auxAttributes?.glRenderer ?? ""));
    if (!drawnBy || parseInt(drawnBy[1], 16) !== device) return "o Discord não confirmou qual placa de vídeo usa";
    return { vendor, device };
}

/** O processo da placa caiu: o proximo pode abrir outra, e as texturas de antes ja se foram. */
function watchGpu() {
    if (watchingGpu) return;
    watchingGpu = true;
    app.on("child-process-gone", (_, details) => {
        if (details?.type === "GPU") cancel("o processo da placa de vídeo do Discord caiu");
    });
}

// #endregion

// #region ligar e desligar

function turnOff(reason: string, closed = false) {
    if (user) {
        report.on = false;
        report.reason = reason;
        user.settle({ ok: false, reason, closed });
        user = null;
    }
    // ligado mas sem resposta ainda: o desligar vai quando ela chegar (onTextures)
    if (!link?.set) return;
    // emudece antes de mandar: assim que le o comando, o programa fecha os handles que ainda estao na fila
    link.set = null;
    link.send({ cmd: "images", on: 0 });
}

/** Desliga, e faz desistir o pedido que ainda confere a placa. */
function cancel(reason: string) {
    turn++;
    turnOff(reason);
}

/** As imagens acompanham o programa: uma ligacao por programa, feita no primeiro pedido. */
function linkTo(id: number): Link | null {
    if (link?.id === id) return link;
    const send = tapImagesMain(id, {
        onEvent(event) {
            if (event.ev === "image") onImage(event);
            else if (event.ev === "textures") onTextures(event);
            else {
                link!.asking = false;
                turnOff(`o programa não ligou as imagens (${event.hr} ${event.text})`);
            }
        },
        onClosing() {
            link = null;
            turnOff("o programa da live fechou", true);
        }
    });
    // nao e ele que esta aberto: o outro, se houver, segue ligado a este modulo e ainda pode mandar imagem
    return send && (link = { id, send, asking: false, set: null });
}

/**
 * Liga as imagens do programa `id` para `page`, que tem de ter dito o que o preload dela achou (`pageProblem`:
 * window.TelinhaImages?.problem; undefined = o preload nao carregou). Ja ligado: comeca de novo. Nunca rejeita.
 */
export async function startImagesMain(page: WebContents, id: number, pageProblem: unknown): Promise<ImagesStart> {
    cancel("as imagens foram pedidas de novo");
    const mine = turn;
    asker = page;
    const own = report = newReport();
    stallEnd = 0;
    const no = (reason: string, closed = false): ImagesStart => {
        own.reason = reason;
        return { ok: false, reason, closed };
    };

    if (pageProblem !== null) return no(typeof pageProblem === "string" ? `a página do Discord não recebe imagens (${pageProblem.slice(0, 200)})` : preloadMissing());
    if (typeof sharedTexture?.importSharedTexture !== "function" || typeof sharedTexture.sendSharedTexture !== "function")
        return no("o Electron deste Discord não abre imagens de outro programa");
    watchGpu();
    watchPage(page);
    const gpu = await gpuInUse();
    if (mine !== turn) return no("as imagens foram paradas antes de ligar");
    if (typeof gpu === "string") return no(gpu);
    const to = linkTo(id);
    if (!to) return no("o programa da live não está aberto com as imagens", true);

    return new Promise(resolve => {
        const timer = setTimeout(() => turnOff("o programa não respondeu ao pedido das imagens"), ANSWER_TIMEOUT_MS);
        user = {
            page, gpu,
            settle: result => {
                clearTimeout(timer);
                resolve(result);
            }
        };
        if (to.asking) return; // a resposta de um pedido cancelado ainda vem: ela serve
        to.asking = true;
        to.send({ cmd: "images", on: 1 });
    });
}

export function stopImagesMain() {
    cancel("as imagens foram desligadas");
}

export function imagesReportMain(): ImagesReport {
    return { ...report };
}

/** O carregador do pacote diz por que nao registrou o preload (state.images, addon/loader/main.js); um antigo nao diz nada. */
function preloadMissing() {
    const why = (globalThis as any).__TelinhaAddon?.images?.reason;
    return `a parte do Telinha que recebe as imagens na página não carregou${typeof why === "string" ? ` (${why})` : ""}`;
}

function onTextures({ set, handles, w, h, vendor, device, twins }: Textures) {
    link!.asking = false;
    const next: ImageSet | null = HANDLES_RE.test(String(handles)) ? { id: set, w, h, handles: handles.split(",").map(toHandle) } : null;
    link!.set = next ?? { id: set, w, h, handles: [] }; // vale desde ja: e o que o turnOff precisa para mandar desligar
    if (!user) turnOff("ninguém mais quer as imagens");
    else if (!next) turnOff("o programa mandou texturas que não dá para abrir");
    else if (vendor !== user.gpu.vendor || device !== user.gpu.device) turnOff("o programa captura em outra placa de vídeo, não na do Discord");
    else if (twins !== 0) turnOff(`não há certeza de que o programa e o Discord usam a mesma placa de vídeo (outras iguais: ${twins ?? "?"})`);
    else {
        report.on = true;
        user.settle({ ok: true, w, h });
    }
}

function toHandle(n: string) {
    const ntHandle = Buffer.alloc(8);
    ntHandle.writeBigUInt64LE(BigInt(n));
    return ntHandle;
}

// #endregion

// #region as imagens

function onImage({ set: of, i, n, at }: Image) {
    report.received++;
    const { set } = link!;
    const ntHandle = set?.id === of && set.handles[i];
    if (!user || !set || !ntHandle) {
        report.discarded++; // de um conjunto que ja nao vale: o handle dele pode ter sido fechado
        return;
    }
    const { page } = user;
    let frame: Electron.WebFrameMain;
    try {
        frame = page.mainFrame;
    } catch { // a pagina esta sumindo: nada foi aberto nem mandado, e o aviso dela nunca viria
        report.discarded++;
        giveBack(set, i);
        return;
    }
    const key = nextKey++;
    const size = { width: set.w, height: set.h };
    let tex: Electron.SharedTextureImported;
    try {
        tex = sharedTexture.importSharedTexture({
            textureInfo: { pixelFormat: "bgra", colorSpace: COLOR, codedSize: size, visibleRect: { x: 0, y: 0, ...size }, timestamp: at, handle: { ntHandle } },
            allReferencesReleased: () => onReleased(key)
        });
    } catch (e) {
        report.discarded++;
        turnOff(`o Electron não abriu uma imagem do programa (${errorText(e)})`);
        return;
    }
    const s: Sent = { tex, page, set, i, at: performance.now(), report, held: true, settled: false, arrived: false };
    sent.set(key, s);
    send(frame, tex, key, { n, at }).then(() => onArrived(s), () => { }).then(() => {
        s.settled = true;
        letGo(s);
    });
}

/** async: se o Electron lancar na hora, e so mais uma que nao chegou. */
async function send(frame: Electron.WebFrameMain, tex: Electron.SharedTextureImported, key: number, image: { n: number; at: number; }) {
    await sharedTexture.sendSharedTexture({ frame, importedSharedTexture: tex }, key, Date.now(), image);
}

/**
 * O preload recebeu a textura `key`. "used": a pagina ficou com o quadro; "late": passou do prazo e ele devolveu sem usar;
 * outro valor: nao havia quem usasse.
 */
export function imageGotMain(page: WebContents, key: number, fate: string) {
    const s = sent.get(key);
    if (!s || s.page !== page) return;
    s.report[fate === "used" ? "delivered" : fate === "late" ? "late" : "discarded"]++;
    onArrived(s);
    letGo(s);
}

/** Conta o atraso. As imagens que esperavam a mesma travada sairam antes de ela acabar: so a primeira conta como mais uma vez. */
function onArrived(s: Sent) {
    if (s.arrived) return;
    s.arrived = true;
    const now = performance.now();
    s.set.openedAt ??= now;
    if (s.at < s.set.openedAt + WARM_UP_MS) return;
    const ms = Math.round(now - s.at);
    s.report.worstMs = Math.max(s.report.worstMs, ms);
    if (ms <= SLOW_MS) return;
    if (s.at >= stallEnd) s.report.stalls++;
    stallEnd = now;
}

/** Solta a referencia daqui: so quando o Electron terminou com ela e a pagina ja a recebeu. */
function letGo(s: Sent) {
    if (!s.held || !s.settled || !s.arrived) return;
    s.held = false;
    s.tex.release();
}

function onReleased(key: number) {
    const s = sent.get(key);
    if (!s) return;
    sent.delete(key);
    giveBack(s.set, s.i);
}

/** So para o conjunto que vale: outro programa usa os mesmos numeros, e a textura seria de outra imagem. */
function giveBack(set: ImageSet, i: number) {
    if (link?.set === set) link.send({ cmd: "free", set: set.id, i });
}

// #endregion

// #region a pagina

function watchPage(page: WebContents) {
    if (watched.has(page)) return;
    watched.add(page);
    // "did-navigate": a pagina nova ja tomou o lugar. Antes disso a velha ainda pode abrir o que esta na fila dela
    page.on("did-navigate", () => onPageGone(page, false));
    page.on("render-process-gone", () => onPageGone(page, true));
    page.on("destroyed", () => onPageGone(page, true));
}

/**
 * A pagina levou com ela os avisos e as referencias que tinha, e o Electron nao solta nada por ela numa recarga. O que ela ja
 * tinha recebido sai agora; o que ainda viajava pode cair na fila da pagina nova, cujo preload o devolve, e por isso espera.
 */
function onPageGone(page: WebContents, dead: boolean) {
    if (page === asker) cancel("a página do Discord recarregou ou fechou");
    const hers = [...sent].filter(([, s]) => s.page === page);
    for (const [key, s] of hers) if (dead || s.arrived) drop(key, s);
    if (!dead && hers.length) setTimeout(() => hers.forEach(([key, s]) => drop(key, s)), RELOAD_GRACE_MS).unref?.();
}

/** Solta tudo de uma textura: a referencia daqui e a que foi com a pagina, que so o `subtle` alcanca. */
function drop(key: number, s: Sent) {
    if (!sent.has(key)) return;
    if (!s.arrived) s.report.discarded++;
    try {
        if (s.held) s.tex.release();
        if (sent.has(key)) s.tex.subtle.release();
    } catch { } // ja solta
    s.held = false;
    sent.delete(key);
}

// #endregion
