/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A live direta com a imagem do telinha-live.exe ("Captura pelo programa do Telinha"): ele abre so com as imagens, e elas viram a
// faixa dos envios (programTrack.ts). O resto e o de sempre (streaming.ts). Nao serviu, ou nao veio a tempo: fecha, e a
// captura e a do Chromium, no mesmo clique.
//
// Caiu no ar: abre outro, e a faixa nova entra nos envios que ja existem.

import type { CaptureSource, Quality } from "@plugins/telinha/types";

import { withTimeout } from "./codec";
import { rt } from "./context";
import type { EvenTrack } from "./evenTrack";
import { errorMessage, log } from "./log";
import { getNative } from "./nativeApi";
import { noteOpening, programCaptureProblem, programGpuServes, refuseProgramCapture } from "./programCapture";
import { startProgramTrack } from "./programTrack";
import { RESOLUTION_WIDTH, splitQuality } from "./quality/choice";
import { CrashCount, readProgram } from "./server/program";
import { LIVE_HELPER, type LiveEvent } from "./server/types";
import { optionalMissing } from "./update";

/** do clique ate desistir, com o som: o getDisplayMedia da reserva so vale ate 5 s depois dele */
const OPEN_MS = 3000;
/** quanto a reserva espera o programa sair: aos 800 ms ele leva um kill (server/liveMain.ts) */
export const LEAVE_MS = 1000;
/** quanto pode sobrar de preto em volta da imagem (1366x768 nao e 16:9 exato) */
const MAX_BAR_PX = 2;

const STOPPED_TEXT = "A captura da tela parou. É só transmitir de novo.";

type Ready = Extract<LiveEvent, { ev: "ready"; }>;
/** "pc" = este PC nao serve ate o Discord reiniciar (ja anotado) */
type Fault = "program" | "source" | "pc";

export type SourceSize = Pick<Ready, "srcW" | "srcH">;

export class Fallen extends Error {
    /** `misfit`: a fonte nao enche o 16:9 */
    constructor(why: string, readonly fault: Fault = "program", readonly misfit?: SourceSize) {
        super(why);
    }
}

interface Opening {
    /** performance.now() do clique em Transmitir */
    clickedAt: number;
    /** o tamanho com que esta fonte ja nao encheu o 16:9 nesta live */
    misfit?: SourceSize;
    /** abre o som da live, junto com a imagem (`image` cumpre quando ela vem); ausente = sem som */
    openSound?(image: Promise<unknown>): Promise<MediaStreamTrack | null>;
    /** o da live no ar, que esta vai trocar: so um programa captura por vez */
    before?: DirectProgram;
}

export interface DirectProgramHooks {
    /** a imagem nova, no lugar da que parou */
    images(even: EvenTrack): void;
    /** a live acabou sozinha; `text` null = a janela ou o monitor sumiu */
    ended(reason: string, text: string | null): void;
}

/** Fallen = por que fica a captura do Chromium; nenhum programa ficou aberto, nem o de antes (`reopen` o traz de volta). Nunca rejeita. */
export async function openDirectProgram(source: CaptureSource, quality: Quality, opening: Opening, hooks: DirectProgramHooks): Promise<DirectProgram | Fallen> {
    const program = new DirectProgram(source, quality, hooks);
    try {
        await program.open(opening);
        return program;
    } catch (e) {
        await withTimeout(Promise.all([program.shut(), opening.before?.shut()]), LEAVE_MS);
        return e instanceof Fallen ? e : new Fallen(errorMessage(e));
    }
}

/** A imagem tem de encher o quadro 16:9, e sem ser ampliada: o Chromium manda uma tela ou janela menor no tamanho dela. */
function assertFills({ srcW, srcH, w, h }: Pick<Ready, "srcW" | "srcH" | "w" | "h">) {
    const scale = Math.min(w / srcW, h / srcH);
    const fills = Math.max(w - srcW * scale, h - srcH * scale) <= MAX_BAR_PX && scale <= 1;
    if (!fills) throw new Fallen(`${srcW}x${srcH} não enche ${w}x${h}`, "program", { srcW, srcH });
}

export class DirectProgram {
    ready!: Ready;
    /** a imagem de agora; parada, o programa caiu e outro esta abrindo */
    even!: EvenTrack;
    sound: MediaStreamTrack | null = null;

    private readonly native = getNative();
    /** o programa de agora, desde antes de abrir: um objeto novo a cada um. null = fechado */
    private run: { asked: boolean; } | null = null;
    private id: number | undefined;
    /** faz desistir da abertura em andamento */
    private interrupt: ((e: Fallen) => void) | null = null;
    private onReady: ((e: Ready) => void) | null = null;
    private readonly crashes = new CrashCount();

    constructor(private readonly source: CaptureSource, private readonly quality: Quality, private readonly hooks: DirectProgramHooks) { }

    async open(opening: Opening) {
        const { resolution } = splitQuality(this.quality);
        if (opening.misfit) assertFills({ ...opening.misfit, w: RESOLUTION_WIDTH[resolution], h: resolution });
        const left = opening.clickedAt + OPEN_MS - performance.now();
        if (left <= 0) throw new Fallen(`já passaram ${OPEN_MS / 1000} s do clique`);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                if (this.run) noteOpening(false);
                reject(new Fallen(`não abriu em ${OPEN_MS / 1000} s`));
            }, left);
        });
        let sound: Promise<MediaStreamTrack | null> | undefined;
        try {
            const problem = await Promise.race([late, programCaptureProblem()]);
            if (problem) throw new Fallen(problem);
            const image = this.launch(opening);
            sound = opening.openSound?.(image);
            [, this.sound = null] = await Promise.race([late, Promise.all([image, sound])]);
            if (!this.run) throw new Fallen("o programa fechou logo depois de abrir");
            noteOpening(true);
        } catch (e) {
            // o que ainda vier nao fica aberto
            sound?.then(track => track?.stop(), () => { });
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    describe() {
        const { srcW, srcH, w, h, fps, gpu } = this.ready;
        return `${srcW}x${srcH} → ${w}x${h} @ ${fps} fps, em ${gpu}`;
    }

    /** Abre o programa e liga as imagens dele. `opening`: a live ainda nao foi ao ar, e a captura pode ser a do Chromium. */
    private async launch(opening?: Opening) {
        const run = this.run = { asked: false };
        const failed = new Promise<never>((_, reject) => {
            this.interrupt = reject;
        });
        try {
            await Promise.race([failed, this.start(run, opening)]);
        } finally {
            if (this.run === run) this.interrupt = null;
        }
    }

    private async start(run: { asked: boolean; }, opening?: Opening) {
        const { source } = this;
        const { resolution, fps } = splitQuality(this.quality);
        /** fechado durante a espera: quem fechou ja cuidou dele */
        const assertOpen = () => {
            if (this.run !== run) throw new Fallen("fechado enquanto abria");
        };
        const missing = await optionalMissing(LIVE_HELPER);
        if (missing) throw new Fallen(`${LIVE_HELPER} fora do lugar: ${missing.reason}`);
        assertOpen();

        void opening?.before?.shut();
        run.asked = true;
        const started = await this.native.startLive({ source: source.id, maxHeight: resolution, fps, server: false, images: true });
        assertOpen();
        if (!started.ok) throw new Fallen(started.reason, started.problem === "source" ? "source" : "program");
        const id = this.id = started.id;
        const ready = this.ready = await new Promise<Ready>(resolve => {
            this.onReady = resolve;
            void readProgram(id, { current: () => this.id === id, event: e => this.onEvent(e), end: reason => this.fell(reason) });
        });
        if (!programGpuServes(ready.gpu)) throw new Fallen(`o programa abriu em ${ready.gpu}`, "pc");
        if (opening) assertFills(ready);

        const even = await startProgramTrack(id);
        if (even === "closed") throw new Fallen("o programa fechou enquanto abria");
        if (!even) {
            refuseProgramCapture("as imagens do programa não ligaram");
            throw new Fallen("as imagens do programa não ligaram", "pc");
        }
        if (this.run !== run) even.stop();
        assertOpen();
        this.even = even;
        if (opening) {
            // as texturas abriram, mas so uma imagem aceita prova que elas passam neste PC; sem ela, a captura do Chromium ainda entra
            await new Promise<void>(resolve => {
                even.onSize(() => resolve());
                even.onFail(reason => {
                    if (this.run !== run || !this.interrupt) return;
                    refuseProgramCapture("as imagens do programa não chegaram");
                    this.fell(reason, "pc");
                });
                if (even.outputSize()) resolve();
            });
            assertOpen();
        }
        // daqui em diante uma queda e do programa aberto
        this.interrupt = null;
        if (!opening) this.hooks.images(even);
        // por ultimo: se ele ja parou, a chamada vem na hora
        even.onFail(reason => this.fell(reason));
    }

    private onEvent(e: LiveEvent) {
        if (e.ev === "ready") this.onReady?.(e);
        else if (e.ev === "end") this.fell(`o programa encerrou: ${e.reason}`, e.reason === "source-closed" ? "source" : "program");
        // "command": uma linha nossa recusada, e ele segue
        else if (e.ev === "error" && e.stage !== "command") this.fell(`erro do programa em ${e.stage} (${e.hr}): ${e.text}`);
    }

    /** O programa, ou a imagem dele, parou. */
    private fell(why: string, fault: Fault = "program") {
        if (this.interrupt) return this.interrupt(new Fallen(why, fault));
        void this.shut();
        // aberto, e a live ainda nao foi ao ar: quem abriu ve a faixa parada
        if (rt.local?.program !== this) return;
        if (fault === "source") return this.hooks.ended(why, null);
        if (fault === "program") {
            if (!this.crashes.add()) {
                log.warn(`Captura pelo programa: ${why}; abrindo outro`);
                void this.reopen();
                return;
            }
            refuseProgramCapture("o programa parou várias vezes em 1 minuto");
        }
        this.hooks.ended(why, STOPPED_TEXT);
    }

    /** Caiu, ou a captura que ia tomar o lugar nao veio. */
    async reopen() {
        const opening = this.launch();
        const { run } = this;
        try {
            await opening;
        } catch (e) {
            // outro `run` = fechado de proposito enquanto abria
            if (this.run === run) this.fell(errorMessage(e), e instanceof Fallen ? e.fault : "program");
        }
    }

    /** Fecha o programa: a live parou, ou outra captura vai tomar o lugar. Cumpre quando ele saiu. */
    async shut() {
        const { run, id } = this;
        if (!run) return;
        this.run = null;
        this.id = undefined;
        this.interrupt?.(new Fallen("fechado enquanto abria"));
        this.interrupt = null;
        this.even?.stop();
        // sem id ele ainda esta abrindo: para o que houver. Nem foi pedido: o que houver e o da live no ar
        if (run.asked) await this.native.stopLive(id).catch(() => { });
    }
}
