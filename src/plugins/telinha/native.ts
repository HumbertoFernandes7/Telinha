/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Processo main do Electron. Cada export e um handler IPC (1o argumento = IpcMainInvokeEvent).
// Este modulo e carregado na inicializacao MESMO com o plugin desligado: o unico efeito de topo
// permitido e liberar os relays no CSP. Todo o resto (handler de display media etc.) e preguicoso.

import { ConnectSrc, CspPolicies } from "@main/csp";
import { app, desktopCapturer, type IpcMainInvokeEvent, screen } from "electron";

import { readScreenAudioMain, screenAudioStatusMain, startScreenAudioMain, stopScreenAudioMain } from "./core/audio/screenAudioMain";
import type { ScreenAudioRead, ScreenAudioStart, ScreenAudioStatus } from "./core/audio/types";
import { type Av1FlagStatus, av1FlagStatusMain, setAv1FlagMain } from "./core/av1FlagMain";
import {
    type GpuCaptureStatus, gpuCaptureStatusMain, type GpuPriorityReport, type GpuRealtimeStatus, gpuRealtimeStatusMain, setGpuCaptureMain, setGpuPriorityMain,
    setGpuRealtimeBlockedMain
} from "./core/captureBoostMain";
import { appendDiagLogMain, clearDiagLogMain, readDiagLogMain } from "./core/diagLogMain";
import { type GpuBoostRecordEntry, readGpuBoostRecordMain, writeGpuBoostRecordMain } from "./core/discordGpuBoostMain";
import { type LiveWeightReport, type LiveWeightStart, readLiveWeightMain, startLiveWeightMain, stopLiveWeightMain } from "./core/liveWeightMain";
import { type ScreenAudioChromiumStatus, screenAudioChromiumStatusMain } from "./core/screenAudioChromiumMain";
import { deviceFitsSource, isValidLoopbackDevice, LOOPBACK_WITHOUT_CHROME } from "./core/screenAudioDevice";
import { type ScreenAudioFlagStatus, screenAudioFlagStatusMain, setScreenAudioFlagMain } from "./core/screenAudioFlagMain";
import { imageGotMain, imagesReportMain, startImagesMain, stopImagesMain } from "./core/server/imagesMain";
import { liveServerCallMain, readLiveMain, sendLiveMain, startLiveMain, stopLiveMain, waitLiveMain } from "./core/server/liveMain";
import type { ImagesReport, ImagesStart, LiveCommand, LiveEvent, LiveStart, StartLiveOptions } from "./core/server/types";
import { getWindowProcessInfo } from "./nativeWindowPid";
import { RELAY_URLS } from "./protocol";

// O CSP do Discord bloqueia wss:// arbitrario no renderer. So passa a valer depois de FECHAR e
// abrir o Discord de novo (o CSP e aplicado no carregamento da pagina principal).
for (const url of RELAY_URLS) {
    CspPolicies[url] = ConnectSrc;
}

export interface NativeSource {
    id: string;
    name: string;
    kind: "screen" | "window";
    thumbnail?: string;
}

export interface NativeSourceList {
    sources: NativeSource[];
    error?: string;
}

/**
 * Decisao de audio do getDisplayMedia: janela = applicationLoopback:<pid>; tela inteira = loopbackWithoutChrome, so com a
 * trava do som da tela pelo Chromium (screenAudioChromiumStatusMain); sem ela, o audio da tela vem do telinha-audio.exe.
 */
export interface AudioDecision {
    device: string | null;
    reason: string;
}

/** O que o handler de display media fez no ultimo pedido. */
export interface CaptureReport {
    handlerCalled: boolean;
    audioRequested: boolean;
    audio: AudioDecision | null;
    error: string | null;
}

// Linux/Wayland (PipeWire): o Electron devolve UMA fonte, ja escolhida no seletor do sistema, como "window:<n>:<n>:s"
const SOURCE_ID_RE = /^(screen|window):-?\d{1,20}:-?\d{1,10}(?::s)?$/;
/** Nome da fonte do PipeWire, que chega sem nome (o PipeWire nao lista nada: a escolha foi no seletor do sistema). */
const PORTAL_SOURCE_NAME = "Escolhida na janela do sistema";
/** Janela invisivel do tamanho da tela (o overlay do app da NVIDIA): escolhida por engano, a live vai vazia. */
const EMPTY_WINDOW_RE = /^NVIDIA GeForce Overlay(?: DT)?$/;
const PENDING_TTL_MS = 15_000;
const AUDIO_WAIT_MS = 6_000;

interface PendingRequest {
    sourceId: string;
    sourceName: string;
    /** Resolvida em paralelo com o getDisplayMedia (a busca do PID pode levar segundos). */
    audio: Promise<AudioDecision> | null;
    createdAt: number;
}

/** id da tela -> display_id, da ultima lista (so a live pelo servidor usa: liveSource) */
const displayIds = new Map<string, string>();

let pending: PendingRequest | null = null;
let lastReport: CaptureReport | null = null;
const sessionsWithHandler = new Set<Electron.Session>();

function errorText(e: unknown) {
    return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

/** Tela inteira com audio pedido: loopbackWithoutChrome so se a trava passar; senao, sem audio no getDisplayMedia (fica o helper). */
function resolveScreenAudio(): AudioDecision {
    const status = screenAudioChromiumStatusMain();
    return status.available
        ? { device: LOOPBACK_WITHOUT_CHROME, reason: "tela inteira pelo Chromium do Discord (sem o Discord): " + status.reason }
        : { device: null, reason: "tela inteira sem o som pelo Chromium: " + status.reason };
}

/** Uma excecao na trava rejeita a promessa: o handler cai no fallback sem dispositivo (withTimeout), nunca no loopback. */
async function resolveAudio(sourceId: string): Promise<AudioDecision> {
    return sourceId.startsWith("screen:") ? resolveScreenAudio() : resolveWindowAudio(sourceId);
}

async function resolveWindowAudio(sourceId: string): Promise<AudioDecision> {
    const info = await getWindowProcessInfo(sourceId);
    if (!info)
        return { device: null, reason: "processo da janela não encontrado; transmitindo sem áudio" };

    if (info.isUwpFrameHost && /^ApplicationFrameHost$/i.test(info.processName))
        return { device: null, reason: "app UWP cujo processo real não foi identificado; transmitindo sem áudio" };

    if (info.pid === process.pid || /discord/i.test(info.processName))
        return { device: null, reason: "janela do próprio Discord: o áudio incluiria as vozes da call; transmitindo sem áudio" };

    const device = `applicationLoopback:${info.pid}`;
    if (!isValidLoopbackDevice(device))
        return { device: null, reason: `PID inválido (${info.pid}); transmitindo sem áudio` };

    return { device, reason: `áudio só do processo ${info.processName}${info.isUwpFrameHost ? " (app UWP)" : ""}` };
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(fallback), ms);
        promise.then(
            value => {
                clearTimeout(timer);
                resolve(value);
            },
            () => {
                clearTimeout(timer);
                resolve(fallback);
            }
        );
    });
}

function installHandler(targetSession: Electron.Session) {
    targetSession.setDisplayMediaRequestHandler(async (request, callback) => {
        const report: CaptureReport = { handlerCalled: true, audioRequested: !!request.audioRequested, audio: null, error: null };
        lastReport = report;

        // callback({}) recusa o pedido mas TAMBEM lanca TypeError sincrono; nunca deixar escapar no main.
        const deny = (reason: string) => {
            report.error = reason;
            try {
                callback({});
            } catch { }
        };

        const req = pending;
        pending = null;
        if (!req) return deny("nenhum pedido preparado pelo Telinha");
        if (Date.now() - req.createdAt > PENDING_TTL_MS) return deny("pedido preparado expirou");

        const streams: Electron.Streams = { video: { id: req.sourceId, name: req.sourceName } };

        if (request.audioRequested && req.audio) {
            let decision = await withTimeout(req.audio, AUDIO_WAIT_MS, { device: null, reason: "busca do processo da janela demorou demais; transmitindo sem áudio" });
            // trava final: um dispositivo que nao combina com a fonte nunca vai para o Chromium
            if (decision.device && !deviceFitsSource(req.sourceId, decision.device))
                decision = { device: null, reason: `dispositivo de áudio recusado (${decision.device.slice(0, 40)}); transmitindo sem áudio` };
            report.audio = decision;
            // Tipado como "loopback" | "loopbackWithMute", mas o Electron repassa qualquer string ao Chromium como id do dispositivo
            if (decision.device) streams.audio = decision.device as "loopback";
        }

        try {
            callback(streams);
        } catch (e) {
            report.error = "callback() lançou: " + errorText(e);
        }
    });
    sessionsWithHandler.add(targetSession);
}

function uninstallHandlers() {
    pending = null;
    for (const s of sessionsWithHandler) {
        try {
            s.setDisplayMediaRequestHandler(null);
        } catch { }
    }
    sessionsWithHandler.clear();
}

export async function listSources(_: IpcMainInvokeEvent, thumbWidth: number, thumbHeight: number): Promise<NativeSourceList> {
    const width = Math.max(16, Math.min(640, Math.round(Number(thumbWidth) || 320)));
    const height = Math.max(9, Math.min(360, Math.round(Number(thumbHeight) || 180)));

    try {
        const raw = await desktopCapturer.getSources({
            types: ["screen", "window"],
            thumbnailSize: { width, height },
            fetchWindowIcons: false
        });

        displayIds.clear();
        for (const src of raw) if (src.display_id) displayIds.set(src.id, src.display_id);

        // sem nome so passa a fonte unica do PipeWire (Linux); no Windows sao janelas invisiveis
        const portal = process.platform === "linux" && raw.length === 1;
        const sources: NativeSource[] = raw
            .filter(src => SOURCE_ID_RE.test(src.id) && (src.name || portal) && !EMPTY_WINDOW_RE.test(src.name))
            .map(src => ({
                id: src.id,
                name: src.name || PORTAL_SOURCE_NAME,
                kind: src.id.startsWith("screen:") ? "screen" : "window",
                thumbnail: src.thumbnail && !src.thumbnail.isEmpty()
                    ? "data:image/jpeg;base64," + src.thumbnail.toJPEG(70).toString("base64")
                    : undefined
            }));

        return { sources };
    } catch (e) {
        return { sources: [], error: errorText(e) };
    }
}

/**
 * Prepara o proximo getDisplayMedia(): guarda fonte + pedido de audio e (re)instala o handler de
 * display media na sessao de quem chamou. Reinstala SEMPRE, porque outro plugin pode ter trocado o
 * handler. A busca do PID da janela comeca aqui e termina dentro do handler, para o renderer chamar
 * getDisplayMedia logo em seguida (sem gastar a ativacao do clique esperando o PowerShell).
 */
export function prepareDisplayMedia(event: IpcMainInvokeEvent, sourceId: string, sourceName: string, wantAudio: boolean) {
    if (typeof sourceId !== "string" || !SOURCE_ID_RE.test(sourceId))
        throw new Error(`Id de fonte inválido: ${String(sourceId)}`);

    const targetSession = event.sender.session;
    installHandler(targetSession);

    pending = {
        sourceId,
        sourceName: typeof sourceName === "string" && sourceName ? sourceName.slice(0, 200) : sourceId,
        // janela: busca do PID; tela inteira: a trava do som da tela pelo Chromium (sem ela, device null e o audio fica com o helper)
        audio: wantAudio === true ? resolveAudio(sourceId) : null,
        createdAt: Date.now()
    };
    lastReport = null;
    return true;
}

/**
 * Chamado logo depois do getDisplayMedia (com sucesso ou nao): descarta o pedido e remove o handler,
 * voltando ao comportamento padrao (o Discord nao instala handler proprio). Devolve o relatorio.
 */
export function finishDisplayMedia(_: IpcMainInvokeEvent): CaptureReport | null {
    const report = lastReport;
    lastReport = null;
    uninstallHandlers();
    return report;
}

/** Limpeza ao parar o plugin. */
export function resetDisplayMedia(_: IpcMainInvokeEvent) {
    lastReport = null;
    uninstallHandlers();
    audioTurn++;
    stopScreenAudioMain();
    stopLiveWeightMain();
    stopLiveMain();
}

// #region ambiente do encoder (core/stuckEncoder.ts)

export interface GpuAdapter {
    vendorId: number;
    deviceId: number;
    /** deviceString do Chromium (nome do Windows) */
    name: string;
    driverVendor: string;
    driverVersion: string;
    active: boolean;
    /** gpuPreference do Chromium: 0 nenhum, 1 padrao, 2 baixo consumo, 3 alto desempenho */
    preference: number;
}

/**
 * Ambiente que decide se o H.264 da placa de video volta a ser tentado depois de travar (core/stuckEncoder.ts): a placa
 * ativa (app.getGPUInfo("basic"): vendorId/deviceId PCI e a versao do driver), o Chromium e o Discord deste processo.
 * null = desconhecido. Nunca lanca.
 */
export interface GpuEnvironment {
    vendorId: number | null;
    deviceId: number | null;
    driverVersion: string | null;
    chrome: string | null;
    discord: string | null;
    /** por que a placa ficou desconhecida (diagnostico) */
    error: string | null;
    /** todas as placas de gpuDevice, na ordem do Chromium (max. 8). Opcional: uma parte nativa antiga nao manda */
    adapters?: GpuAdapter[];
    /** ha tela embutida (notebook/all-in-one)? null = desconhecido. Opcional: parte nativa antiga nao manda */
    internalDisplay?: boolean | null;
}

const MAX_ADAPTERS = 8;

const GPU_INFO_TIMEOUT_MS = 3000;

const pciId = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xFFFF ? n : null);
const shortText = (s: unknown) => (typeof s === "string" && s.trim() ? s.trim().slice(0, 64) : null);

const adapterText = (s: unknown) => (typeof s === "string" ? s.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim().slice(0, 128) : "");

function toAdapter(d: any): GpuAdapter {
    return {
        vendorId: pciId(d?.vendorId) ?? 0,
        deviceId: pciId(d?.deviceId) ?? 0,
        name: adapterText(d?.deviceString),
        driverVendor: adapterText(d?.driverVendor),
        driverVersion: adapterText(d?.driverVersion),
        active: d?.active === true,
        preference: typeof d?.gpuPreference === "number" && Number.isInteger(d.gpuPreference) && d.gpuPreference >= 0 && d.gpuPreference <= 3 ? d.gpuPreference : 0
    };
}

function hasInternalDisplay(): boolean | null {
    try {
        return screen.getAllDisplays().some(d => d.internal === true);
    } catch {
        return null;
    }
}

export async function gpuEnvironment(_: IpcMainInvokeEvent): Promise<GpuEnvironment> {
    const env: GpuEnvironment = { vendorId: null, deviceId: null, driverVersion: null, chrome: shortText(process.versions?.chrome), discord: null, error: null };
    env.internalDisplay = hasInternalDisplay();
    // sempre manda a lista (vazia se o getGPUInfo falhar): o renderer distingue "native novo sem lista" de "native antigo"
    env.adapters = [];
    try {
        env.discord = shortText(app.getVersion());
    } catch { }
    try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">(resolve => {
            timer = setTimeout(() => resolve("timeout"), GPU_INFO_TIMEOUT_MS);
        });
        const info = await Promise.race([app.getGPUInfo("basic"), timeout]).finally(() => clearTimeout(timer));
        if (info === "timeout") {
            env.error = "getGPUInfo demorou demais";
            return env;
        }
        const devices: any[] = Array.isArray((info as any)?.gpuDevice) ? (info as any).gpuDevice : [];
        const gpu = devices.find(d => d?.active === true) ?? devices[0];
        env.adapters = devices.slice(0, MAX_ADAPTERS).map(toAdapter);
        if (!gpu) {
            env.error = "getGPUInfo sem gpuDevice";
            return env;
        }
        env.vendorId = pciId(gpu.vendorId);
        env.deviceId = pciId(gpu.deviceId);
        env.driverVersion = shortText(gpu.driverVersion);
    } catch (e) {
        env.error = errorText(e);
    }
    return env;
}

// #endregion

// #region audio da tela inteira (telinha-audio.exe; ver core/audio/)

export function screenAudioStatus(_: IpcMainInvokeEvent): Promise<ScreenAudioStatus> {
    return screenAudioStatusMain();
}

/** muda a cada pedido de inicio ou de parada geral: a busca da janela que ficou velha nao abre o audio */
let audioTurn = 0;

/** So o processo da janela, com as mesmas recusas do audio de janela da live direta. */
async function startWindowAudio(sourceId: string): Promise<ScreenAudioStart> {
    // a anterior para ja, como nos outros pedidos: recusa ou busca demorada nao a deixam aberta
    stopScreenAudioMain();
    const turn = audioTurn;
    const { device, reason } = await resolveWindowAudio(sourceId);
    if (turn !== audioTurn) return { ok: false, reason: "o áudio da janela foi parado antes de abrir" };
    if (!device) return { ok: false, reason: reason.replace("; transmitindo sem áudio", "") };
    return startScreenAudioMain(Number(device.split(":")[1]), true);
}

/**
 * Excludes this process tree: Discord main + renderer (discord_voice) + Chromium audio service.
 * `sourceId` so vem na live pelo servidor: numa janela, o contrario, so o som do processo dela.
 */
export function startScreenAudio(_: IpcMainInvokeEvent, sourceId?: string): Promise<ScreenAudioStart> {
    audioTurn++;
    if (sourceId === undefined || String(sourceId).startsWith("screen:")) return startScreenAudioMain(process.pid);
    return startWindowAudio(String(sourceId));
}

export function readScreenAudio(_: IpcMainInvokeEvent, id: number, maxWaitMs: number): Promise<ScreenAudioRead> {
    return readScreenAudioMain(Number(id), Number(maxWaitMs));
}

export function stopScreenAudio(_: IpcMainInvokeEvent, id?: number): void {
    if (typeof id !== "number") audioTurn++;
    stopScreenAudioMain(typeof id === "number" ? id : undefined);
}

// #endregion

// #region live pelo servidor (telinha-live.exe; core/server/liveMain.ts)

/**
 * A fonte como o telinha-live.exe entende; null = nao da para ter certeza de qual e. Tela: um ponto no meio do monitor, em
 * pixels reais, porque o programa e o Chromium numeram os monitores de jeitos diferentes.
 */
function liveSource(sourceId: string): string | null {
    const window = /^window:([1-9]\d{0,19}):\d{1,10}$/.exec(sourceId);
    if (window) return `window:${window[1]}`;
    try {
        const displayId = displayIds.get(sourceId);
        const display = displayId && screen.getAllDisplays().find(d => String(d.id) === displayId);
        if (!display) return null;
        const { x, y, width, height } = display.bounds;
        const center = screen.dipToScreenPoint({ x: Math.round(x + width / 2), y: Math.round(y + height / 2) });
        return `screen@${Math.round(center.x)},${Math.round(center.y)}`;
    } catch {
        return null;
    }
}

/** Abre o programa e responde quando ele fica pronto (o "ready" sai tambem na primeira leitura). Nunca dois ao mesmo tempo. */
export function startLive(_: IpcMainInvokeEvent, opts: StartLiveOptions): Promise<LiveStart> {
    return startLiveMain(liveSource(opts.source), opts);
}

/** Espera ate chegar algum evento. Sem leitura por 15 s (o Discord foi recarregado), o programa e encerrado. */
export function readLive(_: IpcMainInvokeEvent, id: number, maxWaitMs: number): Promise<{ events: LiveEvent[]; ended: boolean; }> {
    return readLiveMain(id, maxWaitMs);
}

/** A espera entre as tentativas de reconectar: sem programa aberto, nao ha leitura que sirva de relogio. */
export function waitLive(_: IpcMainInvokeEvent, ms: number): Promise<void> {
    return waitLiveMain(ms);
}

export function sendLive(_: IpcMainInvokeEvent, id: number, cmd: LiveCommand): boolean {
    return sendLiveMain(id, cmd);
}

/** Sem `id`: para qualquer um, mesmo ainda abrindo. Cumpre quando ele saiu. */
export function stopLive(_: IpcMainInvokeEvent, id?: number): Promise<void> {
    return stopLiveMain(typeof id === "number" ? id : undefined);
}

/** So no build de teste: uma mensagem ao servidor da live, pelo tunel em 127.0.0.1. */
export function liveServerCall(_: IpcMainInvokeEvent, port: number, token: string, body: string): Promise<{ status: number; body: string; }> {
    return liveServerCallMain(port, token, body);
}

// #endregion

// #region as imagens do telinha-live.exe na pagina (core/server/imagesMain.ts; do outro lado, addon/loader/preload-images.js)

/**
 * Liga as imagens do programa `id` (aberto com `images`) para a pagina que pediu. `pageProblem`: o que ela ve em
 * window.TelinhaImages?.problem (null = pronta; undefined = o preload nao carregou). `ok: false` = este PC nao serve, com o
 * motivo. Depois de ligado, o fim aparece no imagesReport (`on`, `reason`).
 */
export function startImages(event: IpcMainInvokeEvent, id: number, pageProblem?: string | null): Promise<ImagesStart> {
    return startImagesMain(event.sender, id, pageProblem);
}

export function stopImages(_: IpcMainInvokeEvent): void {
    stopImagesMain();
}

export function imagesReport(_: IpcMainInvokeEvent): ImagesReport {
    return imagesReportMain();
}

/** So o preload-images.js chama: recebeu a textura `key`, e o que fez dela. */
export function imageGot(event: IpcMainInvokeEvent, key: number, fate: string): void {
    imageGotMain(event.sender, key, fate);
}

// #endregion

// #region live com jogo pesado (experimental; core/captureBoost.ts → core/captureBoostMain.ts)

/** "Captura pela placa de vídeo": o que vale nesta partida do Discord e o que esta salvo para a proxima. */
export function gpuCaptureStatus(_: IpcMainInvokeEvent): GpuCaptureStatus {
    return gpuCaptureStatusMain();
}

/** Liga/desliga a "Captura pela placa de vídeo" para a proxima partida do Discord (%APPDATA%\Telinha\capture-flags.json). */
export function setGpuCapture(_: IpcMainInvokeEvent, on: boolean): GpuCaptureStatus {
    return setGpuCaptureMain(on === true);
}

/**
 * "Prioridade da captura na placa de vídeo": "high" sobe o processo principal do Discord e o da GPU para HIGH na placa de
 * video (inicio da transmissao), so os que estao abaixo: nunca abaixa um REALTIME que nao e do Telinha (o processo da GPU
 * pode ja estar em REALTIME), e desce para HIGH o que o proprio Telinha pos em REALTIME; "realtime" faz o "high" e, por
 * cima, pede REALTIME (o helper so aceita com --allow-realtime; uma recusa deixa HIGH); qualquer outro valor volta o que o
 * Telinha mudou (fim da transmissao).
 */
export function setGpuPriority(_: IpcMainInvokeEvent, mode: string): Promise<GpuPriorityReport> {
    return setGpuPriorityMain(mode === "high" || mode === "realtime" ? mode : "restore");
}

/** "Tempo real": se da para tentar neste PC (gpu-priority.json) ou por que esta desligado (o encoder parou, a GPU caiu, o Discord morreu em REALTIME). */
export function gpuRealtimeStatus(_: IpcMainInvokeEvent): GpuRealtimeStatus {
    return gpuRealtimeStatusMain();
}

/** Um texto desliga o REALTIME neste PC (fica em HIGH); null liga de novo (o usuario escolheu "Tempo real" outra vez). */
export function setGpuRealtimeBlocked(_: IpcMainInvokeEvent, why: string | null): GpuRealtimeStatus {
    return setGpuRealtimeBlockedMain(why);
}

/**
 * O que o Telinha pediu ao Discord em "Tempo real" (core/discordGpuBoost.ts): fica aqui no main, que sobrevive a uma queda do
 * renderer (o sessionStorage nao), para o inicio do plugin desfazer o que ficou ligado.
 */
export function readGpuBoostRecord(_: IpcMainInvokeEvent): GpuBoostRecordEntry[] {
    return readGpuBoostRecordMain();
}

/** Troca o registro inteiro; entradas mal formadas sao descartadas e o que ficou volta. */
export function writeGpuBoostRecord(_: IpcMainInvokeEvent, list: unknown): GpuBoostRecordEntry[] {
    return writeGpuBoostRecordMain(list);
}

// #endregion

// #region AV1 da placa (core/av1Flag.ts → core/av1FlagMain.ts)

/** O WebRtcAV1HWEncode do Chromium: o que vale nesta partida do Discord e o que esta salvo para a proxima. */
export function av1FlagStatus(_: IpcMainInvokeEvent): Av1FlagStatus {
    return av1FlagStatusMain();
}

/** Liga/desliga o WebRtcAV1HWEncode para a proxima partida do Discord (%APPDATA%\Telinha\capture-flags.json). */
export function setAv1Flag(_: IpcMainInvokeEvent, on: boolean): Av1FlagStatus {
    return setAv1FlagMain(on === true);
}

// #endregion

// #region som da tela pelo Chromium (core/screenAudioFlagMain.ts)

/** O disable-features do som da tela pelo Chromium: o que vale nesta partida do Discord e o que esta salvo para a proxima. */
export function screenAudioFlagStatus(_: IpcMainInvokeEvent): ScreenAudioFlagStatus {
    return screenAudioFlagStatusMain();
}

/** Liga/desliga o pedido para a proxima partida do Discord (%APPDATA%\Telinha\capture-flags.json). */
export function setScreenAudioFlag(_: IpcMainInvokeEvent, on: boolean): ScreenAudioFlagStatus {
    return setScreenAudioFlagMain(on === true);
}

/**
 * O renderer pergunta antes de transmitir a tela inteira com audio: o som pelo Chromium (loopbackWithoutChrome) vale agora?
 * Sem ele, o audio da tela vem do telinha-audio.exe. Uma excecao chega ao renderer como rejeicao (= indisponivel).
 */
export function screenAudioChromiumStatus(_: IpcMainInvokeEvent): ScreenAudioChromiumStatus {
    return screenAudioChromiumStatusMain();
}

// #endregion

// #region peso da live (core/liveWeight.ts → core/liveWeightMain.ts; so mede, enquanto transmite)

/**
 * Comeca a medir quanto da placa de video e do processador a live e o jogo usam (typeperf.exe do Windows). `sourceId`: a
 * fonte capturada (numa janela, o dono dela e o jogo). Ja medindo (trocou de fonte): so troca a fonte. Nunca lanca.
 */
export function startLiveWeight(_: IpcMainInvokeEvent, sourceId?: string | null): LiveWeightStart {
    return startLiveWeightMain(sourceId);
}

/** A media desde a leitura anterior (o renderer le a cada ~10 s; sem leitura por 35 s, a medicao para sozinha). */
export function readLiveWeight(_: IpcMainInvokeEvent): Promise<LiveWeightReport> {
    return readLiveWeightMain();
}

/** Para de medir (a transmissao acabou). */
export function stopLiveWeight(_: IpcMainInvokeEvent): void {
    stopLiveWeightMain();
}

// #endregion

// #region registro do Telinha em arquivo (core/diagLog.ts → core/diagLogMain.ts; so com "Compartilhar diagnóstico")

/** Acrescenta um lote de linhas ao %APPDATA%\Telinha\logs\renderer.log (roda para .1 ao passar de 100 KiB). false = nao gravou. */
export function appendDiagLog(_: IpcMainInvokeEvent, text: string): Promise<boolean> {
    return appendDiagLogMain(text);
}

/** As ultimas linhas do registro (renderer.log.1 + renderer.log), mais antiga primeiro. */
export function readDiagLog(_: IpcMainInvokeEvent): Promise<string[]> {
    return readDiagLogMain();
}

/** Apaga o registro (renderer.log e .1): "Compartilhar diagnóstico" foi desligado. false = nao apagou. */
export function clearDiagLog(_: IpcMainInvokeEvent): Promise<boolean> {
    return clearDiagLogMain();
}

// #endregion
