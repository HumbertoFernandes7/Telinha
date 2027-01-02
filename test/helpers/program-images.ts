/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// As imagens do telinha-live.exe de mentira (o preload, os natives e o gerador da pagina), e o PC e os envios em H.265 com que
// elas servem, para os testes dos envios diretos com a imagem dele (core/streaming.serverFull.test.ts e streaming.program.test.ts).

import type { ImagesReport, ImagesStart, PageImages } from "@plugins/telinha/core/server/types";
import { pluginSettings } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, EncoderSim, FakeMediaStreamTrack, type FakeRTCPeerConnection, negotiatedCodecs, rtpCapabilities, type WebRtcEnv } from "@test/fakes/webrtc";
import { videoSenderOf } from "@test/helpers/wpb-streaming";

/** o programa fechou antes de as imagens ligarem. Se ele so morre, esta resposta chega antes de a leitura dizer */
export const CLOSED: ImagesStart = { ok: false, reason: "o programa da live fechou", closed: true };
export const page = globalThis as { TelinhaImages?: PageImages; MediaStreamTrackGenerator?: unknown; };

const H265: RTCRtpCodec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" };
export const H265_OK = { at: new Date(2026, 10, 2).getTime(), env: {}, verdict: "ok", detail: "30 pacotes de 30 quadros", codec: "hvc1.1.6.L123.B0" };
/** o que a presenca de quem decodifica o H.265 pela placa diz */
export const SEES_H265 = { h264HwDecode: true, hwDecode: { v: 1, h265: true } };

/** Um PC em que a captura pelo programa serve: o H.265 da placa, com a sonda ok (createRig → beforeSession, com o H.265 fixado). */
export function h265Pc(rtc: WebRtcEnv) {
    rtpCapabilities.sender = { ...rtpCapabilities.sender, video: [...DEFAULT_VIDEO_CODECS, H265] };
    rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: [...DEFAULT_VIDEO_CODECS, H265] };
    rtc.mediaCapabilities.hwEncode = rtc.mediaCapabilities.hwDecode = ["42001f", "h265", "av1"];
    pluginSettings.set("hwH265Probe", H265_OK);
}

/** O H.265 saindo para este amigo. Com a imagem do programa o Chromium esconde o codificador; `hidden: false` = com o nome. */
export function sendH265(pc: FakeRTCPeerConnection, rates: Partial<EncoderSim["rates"]> = {}): EncoderSim {
    const sender = videoSenderOf(pc)!;
    sender.params.codecs = negotiatedCodecs([H265]);
    const sim = new EncoderSim({
        mimeType: "video/H265", implementation: "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)", powerEfficient: true, hidden: true, ...rates
    });
    sender.stats = () => sim.stats().map(s => (s.type === "candidate-pair" ? { ...s, responsesReceived: Math.floor(performance.now() / 2500) } : s));
    return sim;
}

/** As imagens do programa ate a pagina: o preload, os natives e o gerador. */
export class FakeImages {
    /** o programa de cada pedido para ligar, e quantas vezes pararam */
    readonly starts: number[] = [];
    stops = 0;
    /** liga, e nenhuma imagem chega */
    silent = false;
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
                const answer = this.answer();
                // como o programa: a primeira imagem vem logo que as texturas abrem
                void answer.then(r => r.ok && !this.silent && this.frame(), () => { });
                return answer;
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
