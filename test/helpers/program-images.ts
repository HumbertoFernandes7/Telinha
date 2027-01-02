/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// As imagens do telinha-live.exe de mentira (o preload, os natives e o gerador da pagina), para os testes dos envios diretos com
// a imagem dele (core/streaming.serverFull.test.ts e streaming.program.test.ts).

import type { ImagesReport, ImagesStart, PageImages } from "@plugins/telinha/core/server/types";
import { FakeMediaStreamTrack } from "@test/fakes/webrtc";

/** o programa fechou antes de as imagens ligarem. Se ele so morre, esta resposta chega antes de a leitura dizer */
export const CLOSED: ImagesStart = { ok: false, reason: "o programa da live fechou", closed: true };
export const page = globalThis as { TelinhaImages?: PageImages; MediaStreamTrackGenerator?: unknown; };

/** As imagens do programa ate a pagina: o preload, os natives e o gerador. */
export class FakeImages {
    /** o programa de cada pedido para ligar, e quantas vezes pararam */
    readonly starts: number[] = [];
    stops = 0;
    readonly tracks: FakeMediaStreamTrack[] = [];
    answer: () => Promise<ImagesStart> = async () => ({ ok: true, w: 1920, h: 1080 });
    report: ImagesReport = { on: true, reason: null, received: 0, delivered: 0, late: 0, discarded: 0, worstMs: 0, stalls: 0 };
    private take: Parameters<PageImages["receive"]>[0] = null;

    install() {
        const { tracks } = this;
        page.TelinhaImages = { problem: null, receive: take => void (this.take = take) };
        page.MediaStreamTrackGenerator = class extends FakeMediaStreamTrack {
            readonly writable = { getWriter: () => ({ write: async () => { }, close: async () => { } }) };
            constructor() {
                super("video");
                tracks.push(this);
            }
        };
    }

    natives() {
        return {
            startImages: (id: number) => {
                this.starts.push(id);
                return this.answer();
            },
            stopImages: async () => void this.stops++,
            imagesReport: async () => this.report
        };
    }

    frame() {
        this.take?.({ codedWidth: 1920, codedHeight: 1080, close() { } } as VideoFrame, { n: 1, at: 1 });
    }

    remove() {
        delete page.TelinhaImages;
        delete page.MediaStreamTrackGenerator;
    }

    /** para sozinha: o proximo relogio ve */
    fall() {
        this.report = { ...this.report, on: false, reason: "a placa de vídeo reiniciou" };
    }

    /** A resposta do pedido de ligar fica esperando `release`. */
    hold() {
        let release!: (result?: ImagesStart) => void;
        const held = new Promise<ImagesStart>(resolve => {
            release = (result = { ok: true, w: 1920, h: 1080 }) => resolve(result);
        });
        this.answer = () => held;
        return release;
    }
}
