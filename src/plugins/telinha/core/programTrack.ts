/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// As imagens que o telinha-live.exe captura (core/server/imagesMain.ts) como mais um EvenTrack (core/evenTrack.ts): entra em
// LocalCapture.even, e os envios nao veem diferenca:
//
//   programa → processo principal → window.TelinhaImages (preload-images.js) → MediaStreamTrackGenerator
//
// Sem Worker: o Electron entrega cada imagem pela linha principal da pagina de qualquer jeito, e a prova deu o mesmo resultado
// com ele e sem ele (02/01/2027).
//
// O tamanho e o do programa (1280x720, 1920x1080 ou 2560x1440) e nao muda ate a faixa acabar: nada e pintado. O multiplo e o da
// regra das telas (levels.screenMultiple); com o geral (frameMultiple), 1280 ÷ 1,5 = 853,3, e lado impar no H.265 da placa
// derruba o Discord de quem transmite (ver o topo de evenTrack.ts). Por isso tambem um quadro de outro tamanho nunca sai daqui.
//
// O quadro segura uma das 6 texturas do programa ate fechar: todo caminho fecha.

import { browserEnv, type CaptureCopyEnv, COPY_LOG_MS } from "./captureCopy";
import type { EvenTrack, EvenTrackStats, FrameSize } from "./evenTrack";
import { errorMessage, log } from "./log";
import { getNative, getNativeOrNull } from "./nativeApi";
import { HIDDEN_ENCODER_TEXT } from "./programCapture";
import { paddedSide, screenMultiple } from "./quality/levels";
import type { ImagesReport, PageImages } from "./server/types";

/** O quadro que esperou mais que isto pela vez dele fecha sem ser usado. */
const STALE_MS = 500;
const TICK_MS = 1000;
/**
 * Voltas do relogio seguidas sem quadro novo no gerador ate desistir (3 s): com a tela parada o programa repete a imagem a cada
 * 1 s. Conta voltas, nao tempo: quando a pagina destrava, o relogio roda antes das imagens que ficaram na fila.
 */
const SILENT_TICKS = 3;

interface Report {
    size: FrameSize | null;
    st: EvenTrackStats;
    /** a ultima leitura da ponte */
    images: ImagesReport | null;
    failed: string | null;
    unavailable: string | null;
}

/** a ultima vez que ligou (ou nao) nesta partida do Discord, para o diagnostico */
let lastReport: Report | null = null;
/** solta a ponte, que e uma so, da faixa que a usa agora */
let release: (() => void) | null = null;

function reportText({ size, st, images, failed, unavailable }: Report): string {
    if (unavailable) return `não ligaram (${unavailable})`;
    if (!size) return "ligando";
    const parts = [`${failed ? `pararam (${failed})` : "ligaram"}, ${size.width}x${size.height}`];
    if (images) {
        parts.push(`ponte: ${images.received} recebidas, ${images.delivered} entregues, ${images.late} atrasadas, ${images.discarded} descartadas`,
            `paradas acima de 100 ms: ${images.stalls} (pior atraso: ${images.worstMs} ms)`);
    }
    parts.push(`envios: ${st.written} aceitas, ${st.dropped + st.failed + st.rejected} descartadas`);
    return parts.join(" · ");
}

/** Para o "Copiar diagnóstico" (core/captureBoost.ts → captureBoostDiagnostics). null = nao usou nesta partida. */
export function programTrackDiagnostics(): string | null {
    return lastReport && `imagens do programa da live: ${reportText(lastReport)}${lastReport.st.out ? ` · ${HIDDEN_ENCODER_TEXT}` : ""}`;
}

/** So para testes. */
export function resetProgramTrackForTests() {
    release?.();
    lastReport = null;
}

/**
 * Liga as imagens do programa `id`, aberto com `images` (native.startLive), e as entrega numa faixa. null = este PC nao serve
 * (ja logou uma linha com o motivo): fica a captura do Chromium. "closed" = o programa fechou antes de elas ligarem. Nunca lanca.
 * A ponte e uma so: a faixa anterior para de receber aqui, sem onFail. Parar a faixa nao fecha o programa.
 */
export async function startProgramTrack(id: number, env: CaptureCopyEnv = browserEnv()): Promise<EvenTrack | "closed" | null> {
    release?.();
    const pageImages = (globalThis as any).TelinhaImages as PageImages | undefined;
    const st: EvenTrackStats = { frames: 0, intact: 0, painted: 0, written: 0, dropped: 0, failed: 0, rejected: 0, paintMs: 0, paintMax: 0, source: null, out: null };
    const report: Report = lastReport = { size: null, st, images: null, failed: null, unavailable: null };

    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined = undefined;
    /** null = ainda ligando: a imagem que ja chegou espera */
    let writer: WritableStreamDefaultWriter<VideoFrame> | null = null;
    // no maximo uma escrita em andamento no gerador e um quadro esperando: o mais novo toma o lugar dele
    let writing: VideoFrame | null = null;
    let waiting: { frame: VideoFrame; since: number; } | null = null;
    let sizeCb: Parameters<EvenTrack["onSize"]>[0] | null = null;
    let failCb: ((reason: string) => void) | null = null;

    const take = (frame: VideoFrame) => {
        if (stopped) return frame.close();
        st.frames++;
        if (waiting) {
            waiting.frame.close();
            st.dropped++;
        }
        waiting = { frame, since: performance.now() };
        next();
    };
    const next = () => {
        if (!writer || writing || !waiting) return;
        const { frame, since } = waiting;
        waiting = null;
        const { width, height } = report.size!;
        const fits = frame.codedWidth === width && frame.codedHeight === height;
        if (!fits || performance.now() - since > STALE_MS) {
            frame.close();
            st[fits ? "dropped" : "failed"]++;
            return;
        }
        st.intact++;
        writing = frame;
        writer.write(frame).then(() => void st.written++, () => void st.rejected++).then(() => {
            frame.close();
            writing = null;
            next();
        });
        if (st.out) return;
        st.source = st.out = { width, height };
        sizeCb?.({ source: st.source, out: st.out });
    };

    const cleanup = () => {
        if (stopped) return;
        stopped = true;
        release = null;
        clearInterval(timer);
        pageImages?.receive(null);
        // a escrita pode nunca terminar, e o quadro dela tambem segura uma textura
        writing?.close();
        waiting?.frame.close();
        waiting = null;
        if (writer) {
            writer.close().catch(() => { });
            log.info(`Imagens do programa da live: ${reportText(report)}`);
        }
        getNativeOrNull()?.stopImages().catch(() => { });
    };
    release = cleanup;

    const unavailable = (why: string) => {
        cleanup();
        report.unavailable = why;
        log.warn(`Imagens do programa da live: não deu para ligar (${why})`);
        return null;
    };
    if (typeof env.MediaStreamTrackGenerator !== "function") return unavailable("sem MediaStreamTrackGenerator");

    let track: MediaStreamTrack & { writable: WritableStream; };
    let multiple: number;
    try {
        // antes do pedido: a primeira imagem pode chegar antes da resposta dele
        pageImages?.receive(take);
        const started = await getNative().startImages(id, pageImages?.problem);
        if (!started.ok) {
            unavailable(started.reason);
            return started.closed ? "closed" : null;
        }
        if (stopped) return unavailable("outra transmissão tomou o lugar");
        const size = report.size = { width: started.w, height: started.h };
        multiple = screenMultiple(size, size);
        if ([size.width, size.height].some(side => paddedSide(side, multiple) !== side)) return unavailable(`tamanho inesperado: ${size.width}x${size.height}`);
        track = new env.MediaStreamTrackGenerator({ kind: "video" });
        writer = track.writable.getWriter();
    } catch (e) {
        return unavailable(errorMessage(e));
    }
    track.contentHint = "motion";
    // sem getDisplayMedia, esta tambem e a faixa "da captura" (context.ts → captureTrackOf): o tamanho, e quantas imagens vieram,
    // que e o que diz aos vigias dos envios se a captura anda. No gerador, os do Chromium nao foram conferidos
    Object.defineProperties(track, {
        getSettings: { value: () => ({ ...report.size }) },
        stats: { get: () => ({ totalFrames: st.frames }) }
    });
    log.info(`Imagens do programa da live: ligaram (${report.size.width}x${report.size.height})`);

    const fail = (reason: string) => {
        if (stopped) return;
        report.failed = reason;
        log.warn(`Imagens do programa da live: pararam (${reason})`);
        cleanup();
        failCb?.(reason);
    };
    /** `written` e `frames` na ultima volta com quadro novo no gerador, e as voltas sem nenhum desde ela */
    let seen = { written: 0, frames: 0 };
    let silent = 0;
    let ticks = 0;
    timer = setInterval(() => {
        silent = st.written > seen.written ? 0 : silent + 1;
        if (!silent) seen = { written: st.written, frames: st.frames };
        if (silent >= SILENT_TICKS) {
            fail(`${SILENT_TICKS} s sem imagem nova para os envios, e ${st.frames - seen.frames} chegaram à página nesse tempo; a culpa não é do codificador`);
            return;
        }
        if (++ticks * TICK_MS % COPY_LOG_MS === 0) log.info(`Imagens do programa da live: ${reportText(report)}`);
        // a ponte nao avisa quando desliga (a placa reiniciou, o programa fechou): so aparece aqui
        getNative().imagesReport().then(images => {
            if (stopped) return;
            report.images = images;
            if (!images.on) fail(images.reason ?? "as imagens foram desligadas");
        }, () => { });
    }, TICK_MS);
    next();

    return {
        track,
        multiple,
        outputSize: () => st.out,
        onSize(cb) {
            sizeCb = cb;
        },
        stats: async () => ({ ...st }),
        onFail(cb) {
            if (report.failed) cb(report.failed);
            else failCb = cb;
        },
        // uma volta sem quadro pode ser so o intervalo da tela parada
        outputFlat: () => !stopped && silent > 1,
        stop() {
            cleanup();
            track.stop();
        }
    };
}
