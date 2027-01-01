/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Assistir pela live do servidor (protocol.ts, passo 12): a conexao que so recebe o video. A oferta vai a quem transmite,
// que a leva ao servidor e devolve a resposta; o som e o resto continuam na conexao direta (core/viewing.ts).
// Caiu: oferta nova em 1, 3 e 8 s; quem ja viu a imagem segue tentando a cada 10 s, ate a live acabar. A conexao que esta
// na tela so fecha quando a nova ja tem imagem, para a ultima imagem ficar parada em vez de sumir.
// Recusa insiste; ninguem responder, nao: quem transmite pode ter nos tirado da lista (entao pedimos para assistir de novo).

import type { PeerEntry } from "@plugins/telinha/core/context";
import { getLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { isIdentityConfigured } from "@plugins/telinha/core/identity/config";
import { errorText, log } from "@plugins/telinha/core/log";
import { ICE_SERVERS, type ServerOfferMessage } from "@plugins/telinha/protocol";

import { SERVER_OFFER_INTERVAL_MS } from "./wire";

/** espera das novas tentativas; a falha seguinte desiste, se a imagem nunca apareceu */
const RETRY_MS = [1000, 3000, 8000];
/** e, se ja apareceu, a espera das outras */
const KEEP_TRYING_MS = 10_000;
/** nao ha endereco avulso depois: a oferta espera por eles ate isto */
const GATHER_MS = 2000;
const ANSWER_MS = 20_000;
/** ofertas seguidas sem resposta nenhuma, de quem ja viu a imagem, ate desistir */
const MAX_UNANSWERED = 3;
/** da resposta ate conectar (o servidor tira a vaga de quem passa disto); numa reconexao, ate a imagem voltar */
const IMAGE_MS = 15_000;
const DISCONNECTED_MS = 5000;
const FRAME_POLL_MS = 150;
/** quem transmite descarta a oferta que chega antes do intervalo dele; a folga cobre a variacao da rede */
const OFFER_GAP_MS = SERVER_OFFER_INTERVAL_MS + 200;
/** mais que isto o servidor recusa a oferta */
const MAX_CANDIDATES = 24;

const NO_ANSWER_TEXT = "O servidor da live não respondeu.";
const GAVE_UP_TEXT = "A conexão com o servidor da live caiu. Clique para tentar de novo.";

/**
 * Ultima oferta mandada em cada conexao (a entrada some quando o peer sai da sala). Fora da ServerView porque quem
 * transmite so aceita um n maior na mesma live, tambem de quem parou de assistir e voltou.
 */
const lastOffers = new WeakMap<PeerEntry, { live: string; n: number; at: number; }>();

export interface ServerViewHooks {
    /** nome de quem transmite, para o log */
    label(): string;
    send(offer: ServerOfferMessage): Promise<unknown> | undefined;
    /** manda de novo o pedido para assistir (quem ainda esta na lista de quem transmite e ignorado) */
    askAgain(): void;
    /** a faixa a mostrar: a 1a assim que chega; numa reconexao, so com o 1o quadro ja decodificado */
    video(track: MediaStreamTrack): void;
    /** true = a imagem da tela parou (e a tentativa nova ja esta a caminho); false = a imagem voltou */
    stalled(on: boolean): void;
    /** desistiu: o texto para quem assiste */
    gaveUp(text: string): void;
}

/** O mesmo certificado da sala; sem ele, o Chromium gera um. */
async function certificates(): Promise<RTCCertificate[]> {
    if (!isIdentityConfigured()) return [];
    try {
        return [(await getLocalCertificate()).certificate];
    } catch {
        return [];
    }
}

/** Os enderecos desta ponta ja chegaram, ou GATHER_MS passou. */
export function gathered(pc: RTCPeerConnection): Promise<void> {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, GATHER_MS);
        const check = () => {
            if (pc.iceGatheringState !== "complete") return;
            clearTimeout(timer);
            resolve();
        };
        pc.onicegatheringstatechange = check;
        check();
    });
}

/** A oferta so com os enderecos que o servidor usa (UDP em IPv4 ou .local), ate `max`, e quantos ficaram de cada tipo. */
export function trimOffer(sdp: string, max = MAX_CANDIDATES): { sdp: string; real: number; local: number; } {
    let real = 0;
    let local = 0;
    const lines = sdp.split("\r\n").filter(line => {
        if (!line.startsWith("a=candidate:")) return true;
        const [, , transport = "", , address = ""] = line.split(" ");
        if (transport.toLowerCase() !== "udp" || address.includes(":") || real + local >= max) return false;
        if (address.endsWith(".local")) local++;
        else real++;
        return true;
    });
    return { sdp: lines.join("\r\n"), real, local };
}

/** Uma oferta nossa e a conexao dela. */
class Link {
    pc: RTCPeerConnection | null = null;
    /** numero da oferta; 0 = ainda nao saiu */
    n = 0;
    answered = false;
    /** caiu (a imagem dela, se esta na tela, parou) */
    dead = false;
    closed = false;
    dropTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly timers = new Set<ReturnType<typeof setTimeout>>();

    after(ms: number, fn: () => void) {
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            fn();
        }, ms);
        this.timers.add(timer);
        return timer;
    }

    close() {
        this.closed = true;
        for (const timer of this.timers) clearTimeout(timer);
        this.pc?.close();
    }
}

/** O video de UMA sessao de assistir pelo servidor: comeca sozinha, se recupera sozinha e close() fecha tudo. */
export class ServerView {
    /** a conexao da imagem que esta na tela (parada, se ela caiu) */
    private shown: Link | null = null;
    /** a oferta em andamento */
    private trying: Link | null = null;
    /** a proxima oferta */
    private timer: ReturnType<typeof setTimeout> | undefined;
    private retries = 0;
    /** ofertas seguidas sem resposta */
    private unanswered = 0;
    /** a imagem ja apareceu nesta sessao */
    private seen = false;
    /** ultima oferta mandada por esta sessao; 0 = nenhuma */
    private n = 0;

    constructor(private live: string, private readonly entry: PeerEntry, private readonly hooks: ServerViewHooks) {
        this.schedule(0);
    }

    /** A conexao da imagem que esta na tela (medidores e colchao). */
    get pc(): RTCPeerConnection | null {
        return this.shown?.pc ?? null;
    }

    /** A mensagem responde a nossa ultima oferta (as outras sao velhas). */
    isCurrent(msg: { live: string; n: number; }): boolean {
        return msg.live === this.live && msg.n === this.n;
    }

    /** Quem transmite pediu outra oferta: a live recomecou no servidor. */
    again(live: string) {
        this.live = live;
        // a conexao da imagem de agora e da que acabou: se a oferta falhar, insiste
        if (this.shown) this.shown.dead = true;
        this.unanswered = 0;
        // a que ainda esta sendo montada ja serve
        if (this.trying && !this.trying.n) return;
        this.trying?.close();
        this.trying = null;
        this.retries = 0;
        this.schedule(0);
    }

    async onAnswer(sdp: string) {
        const link = this.trying;
        if (!link?.pc || link.n !== this.n || link.answered) return;
        link.answered = true;
        this.unanswered = 0;
        const { pc } = link;
        link.after(IMAGE_MS, () => {
            if (link === this.trying || pc.connectionState !== "connected") this.failed(link, `sem imagem ${IMAGE_MS / 1000} s depois da resposta`);
        });
        try {
            await pc.setRemoteDescription({ type: "answer", sdp });
        } catch (e) {
            // so o nome: a mensagem do Chromium traz a linha recusada, que pode ter endereco ou chave
            this.failed(link, `resposta recusada (${(e as Error).name})`);
        }
    }

    /** A ultima oferta foi recusada, ou a conexao dela encerrada, por um motivo que passa: tenta de novo. */
    onRefused(reason: string) {
        const link = this.trying ?? this.shown;
        if (link?.n !== this.n) return;
        this.unanswered = 0;
        this.failed(link, `motivo "${reason}"`);
    }

    close() {
        clearTimeout(this.timer);
        this.trying?.close();
        this.shown?.close();
        this.trying = this.shown = null;
    }

    private schedule(wait: number) {
        clearTimeout(this.timer);
        const last = lastOffers.get(this.entry);
        this.timer = setTimeout(() => void this.offer(), Math.max(wait, last ? last.at + OFFER_GAP_MS - performance.now() : 0));
    }

    private async offer() {
        this.timer = undefined;
        const link = this.trying = new Link();
        link.after(ANSWER_MS, () => {
            if (!link.answered) this.noAnswer(link);
        });
        try {
            const certs = await certificates();
            if (link.closed) return;
            const pc = link.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, certificates: certs });
            const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
            const { receiver } = transceiver;
            transceiver.setCodecPreferences((RTCRtpReceiver.getCapabilities("video")?.codecs ?? []).filter(c => /^video\/(h265|rtx)$/i.test(c.mimeType)));
            pc.onconnectionstatechange = () => this.onState(link, pc.connectionState);
            pc.ontrack = () => {
                if (!this.shown) this.show(link, receiver.track);
                void this.waitFrame(link, receiver);
            };
            await pc.setLocalDescription();
            await gathered(pc);
            if (link.closed) return;
            const { sdp, real, local } = trimOffer(pc.localDescription?.sdp ?? "");
            const last = lastOffers.get(this.entry);
            this.n = link.n = last?.live === this.live ? last.n + 1 : 1;
            lastOffers.set(this.entry, { live: this.live, n: link.n, at: performance.now() });
            log.info(`Assistir ${this.hooks.label()}: oferta ${link.n} para o servidor da live (endereços: ${real} reais, ${local} .local)`);
            await this.hooks.send({ op: "offer", live: this.live, n: link.n, sdp });
        } catch (e) {
            this.failed(link, errorText(e));
        }
    }

    private onState(link: Link, state: RTCPeerConnectionState) {
        clearTimeout(link.dropTimer);
        if (state === "failed") this.failed(link, "a conexão caiu");
        else if (state === "disconnected") link.dropTimer = link.after(DISCONNECTED_MS, () => this.failed(link, `sem contato por ${DISCONNECTED_MS / 1000} s`));
        else if (state === "connected" && link.dead) {
            // voltou sozinha antes de a oferta nova trocar a imagem
            link.dead = false;
            clearTimeout(this.timer);
            this.timer = undefined;
            this.retries = this.unanswered = 0;
            this.hooks.stalled(false);
        }
    }

    private show(link: Link, track: MediaStreamTrack) {
        const before = this.shown;
        this.shown = link;
        this.trying = null;
        this.hooks.video(track);
        if (!before) return;
        before.close();
        log.info(`Assistir ${this.hooks.label()}: imagem de volta pelo servidor da live (oferta ${link.n})`);
    }

    /** O 1o quadro da conexao: numa reconexao, so ele troca a imagem; e as tentativas voltam a contar do zero. */
    private async waitFrame(link: Link, receiver: RTCRtpReceiver) {
        const report = await receiver.getStats().catch(() => null);
        if (link.closed) return;
        let decoded = false;
        report?.forEach((s: any) => {
            if (s.type === "inbound-rtp" && s.framesDecoded > 0) decoded = true;
        });
        if (!decoded) {
            link.after(FRAME_POLL_MS, () => void this.waitFrame(link, receiver));
            return;
        }
        this.retries = this.unanswered = 0;
        this.seen = true;
        if (link !== this.shown) this.show(link, receiver.track);
        this.hooks.stalled(false);
    }

    /** A imagem da tela continua chegando: a oferta que falhou nao faz falta. */
    private stillShowing() {
        return !!this.shown && !this.shown.dead;
    }

    private noAnswer(link: Link) {
        if (this.seen && ++this.unanswered < MAX_UNANSWERED) {
            // o canal de voz pode ter piscado para quem transmite: fora da lista, as ofertas somem caladas
            if (this.unanswered === 1) this.hooks.askAgain();
            return this.failed(link, `sem resposta em ${ANSWER_MS / 1000} s`);
        }
        link.close();
        this.trying = null;
        if (!this.stillShowing()) this.hooks.gaveUp(NO_ANSWER_TEXT);
    }

    private failed(link: Link, why: string) {
        if (link.closed) return;
        link.dead = true;
        if (link === this.trying) {
            this.trying = null;
            link.close();
        }
        if (this.shown?.dead) this.hooks.stalled(true);
        const text = `Assistir ${this.hooks.label()}: servidor da live: ${why}`;
        if (this.trying || this.timer || this.stillShowing()) {
            log.warn(text);
            return;
        }
        const wait = RETRY_MS[this.retries++] ?? (this.seen ? KEEP_TRYING_MS : 0);
        log.warn(`${text}; ${wait ? `oferta nova em ${wait / 1000} s` : "desistindo"}`);
        if (!wait) {
            this.hooks.gaveUp(GAVE_UP_TEXT);
            return;
        }
        this.schedule(wait);
    }
}
