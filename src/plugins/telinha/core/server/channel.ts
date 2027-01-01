/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O cano ate o servidor da live no endereco publicado: um canal de dados WebRTC, com as mesmas mensagens do tunel (link.ts).
// Para abrir, um pedido cifrado ("ligar": quem somos e a nossa oferta) vai pelos relays, e a volta traz so a resposta. Chave
// de video, lista e comandos so andam dentro do canal: o que passa pelo relay, outra pessoa da call poderia repetir.
//
// O canal abre no primeiro pedido. Caiu: o que esperava resposta falha com "semResposta", e o pedido seguinte abre outro.

import { getServerCredentials } from "@plugins/telinha/core/identity";
import { errorText, log, logThrottled } from "@plugins/telinha/core/log";
import { ICE_SERVERS } from "@plugins/telinha/protocol";

import { type SealedRequest, sealRequest } from "./envelope";
import type { ServerAddress } from "./flags";
import { answerMs } from "./link";
import { ServerError, type ServerLink, type ServerNotice, type ServerReply } from "./types";
import { gathered, trimOffer } from "./watch";

const CHANNEL_NAME = "telinha-live";
const VERSION = 1;
/** a prova (renovar o token sao 5 pedidos ao Discord) e os nossos enderecos */
const PREPARE_MS = 8000;
/** um pedido pelos relays (o do usage.ts tambem) */
export const RELAY_MS = 8000;
/** da resposta ate o "oi" do servidor */
const CONNECT_MS = 5000;
/** mais que isto o servidor recusa o "ligar" */
const MAX_CANDIDATES = 12;

/**
 * Leva o pedido ao servidor e traz a volta. Um estranho pode escrever no topico da volta: so vale a que `request.open` abre.
 * O prazo e de quem chama: `signal` avisa que acabou, ou que ninguem espera mais.
 */
export type Rendezvous = (request: SealedRequest, signal: AbortSignal) => Promise<string>;

let rendezvous: Rendezvous | null = null;

export function setRendezvous(next: Rendezvous | null) {
    rendezvous = next;
}

/** Uma conexao com o servidor, do "ligar" ate cair. Nao volta: quem precisar abre outra. */
class Connection {
    /** o servidor disse "oi"; rejeita com ServerError */
    readonly opened: Promise<void>;
    /** aborta quando a conexao acaba, aberta ou nao */
    private readonly over = new AbortController();
    private readonly ended = Promise.withResolvers<never>();
    private readonly greeted = Promise.withResolvers<void>();
    private open = false;
    private pc: RTCPeerConnection | null = null;
    private channel: RTCDataChannel | null = null;
    /** o prazo do passo da abertura */
    private timer: ReturnType<typeof setTimeout> | undefined;
    private readonly pending = new Map<number, (answer: ServerReply | ServerError) => void>();
    private lastN = 0;

    constructor(private readonly key: Uint8Array<ArrayBuffer>, private readonly meet: Rendezvous, private readonly onNotice: (n: ServerNotice) => void) {
        this.ended.promise.catch(() => { });
        this.opened = this.connect().catch(e => {
            this.close(e);
            logThrottled("live-server:channel", "warn", `Servidor da live: o canal não abriu (${errorText(e)})`);
            throw e instanceof ServerError ? e : new ServerError("semResposta");
        });
        this.opened.catch(() => { });
    }

    get isOver() {
        return this.over.signal.aborted;
    }

    private async connect() {
        const since = performance.now();
        this.limit(PREPARE_MS, "a preparação");
        const credentials = await this.orEnd(getServerCredentials());
        if (!credentials) throw new ServerError("semProva");
        // fecharam neste instante: a conexao nasceria sem ninguem para fechar
        this.over.signal.throwIfAborted();
        const pc = this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, certificates: [credentials.certificate] });
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === "failed") this.lost("a conexão caiu");
        };
        // ordenado e confiavel: o padrao
        const channel = this.channel = pc.createDataChannel(CHANNEL_NAME);
        channel.onmessage = e => this.onMessage(e.data);
        channel.onclose = () => this.lost("o servidor fechou");
        await this.orEnd(pc.setLocalDescription());
        await this.orEnd(gathered(pc));
        const { sdp, real, local } = trimOffer(pc.localDescription?.sdp ?? "", MAX_CANDIDATES);
        const request = await this.orEnd(sealRequest(this.key, { v: VERSION, op: "ligar", prova: credentials.idToken, oferta: sdp }));

        this.limit(RELAY_MS, "o pedido pelos relays");
        const reply = await this.orEnd(this.meet(request, this.over.signal).then(request.open));
        if (reply?.op === "erro") throw new ServerError(reply.motivo, reply.quem);
        if (reply?.v !== VERSION || reply.op !== "ligou") throw new Error("volta inválida");

        this.limit(CONNECT_MS, "a conexão");
        // so o nome do erro: a mensagem do Chromium traz a linha recusada, que pode ter endereco ou chave
        await this.orEnd(pc.setRemoteDescription({ type: "answer", sdp: reply.resposta }).catch(e => {
            throw new Error(`resposta recusada, ${e.name}`);
        }));
        await this.orEnd(this.greeted.promise);
        clearTimeout(this.timer);
        this.open = true;
        log.info(`Servidor da live: canal aberto em ${Math.round(performance.now() - since)} ms (endereços: ${real} reais, ${local} .local)`);
    }

    /** Troca o prazo: o passo anterior acabou. */
    private limit(ms: number, what: string) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.close(new Error(`${what} passou de ${ms / 1000} s`)), ms);
    }

    private orEnd<T>(work: Promise<T>): Promise<T> {
        return Promise.race([this.ended.promise, work]);
    }

    private onMessage(data: unknown) {
        let msg: any;
        try {
            msg = JSON.parse(data as string);
        } catch {
            return;
        }
        if (msg?.op === "oi") {
            if (msg.v === VERSION && msg.versao === VERSION) this.greeted.resolve();
            else this.close(new ServerError("versao"));
        } else if (msg?.v === VERSION) {
            if (msg.op === "aviso") this.onNotice(msg);
            else if (typeof msg.op === "string") this.pending.get(msg.n)?.(msg.op === "erro" ? new ServerError(msg.motivo, msg.quem) : msg);
        }
    }

    ask(op: string, fields: object, timeoutMs: number): Promise<ServerReply> {
        return new Promise((resolve, reject) => {
            const n = ++this.lastN;
            const settle = (answer: ServerReply | ServerError) => {
                clearTimeout(timer);
                this.pending.delete(n);
                if (answer instanceof ServerError) reject(answer);
                else resolve(answer);
            };
            const timer = setTimeout(() => {
                // um servidor que reiniciou nao fecha o canal, e o Chromium leva uns 20 s para dar a conexao por perdida
                if (this.pc!.connectionState !== "connected") this.lost("sem resposta e sem contato");
                settle(new ServerError("semResposta"));
            }, timeoutMs);
            this.pending.set(n, settle);
            try {
                this.channel!.send(JSON.stringify({ ...fields, v: VERSION, n, op }));
            } catch {
                // o canal fechou neste instante
                settle(new ServerError("semResposta"));
            }
        });
    }

    private lost(why: string) {
        if (this.open && !this.isOver) log.warn(`Servidor da live: o canal caiu (${why})`);
        this.close(new Error(why));
    }

    close(why: Error) {
        if (this.isOver) return;
        this.over.abort();
        clearTimeout(this.timer);
        this.ended.reject(why);
        this.pc?.close();
        for (const settle of this.pending.values()) settle(new ServerError("semResposta"));
    }
}

/** null = o endereco nao e o publicado, ou ainda nao ha quem leve o pedido (setRendezvous). */
export function openChannelLink(address: ServerAddress): ServerLink | null {
    const meet = rendezvous;
    if (address.kind !== "relay" || !meet) return null;
    const listeners = new Set<(n: ServerNotice) => void>();
    let connection: Connection | null = null;
    let everOpen = false;
    let closed = false;

    return {
        /** O prazo conta do canal aberto; abrir tem os dele. */
        async ask(op, fields = {}, timeoutMs = answerMs(op)) {
            if (closed) throw new ServerError("semResposta");
            if (!connection || connection.isOver) connection = new Connection(address.key, meet, n => listeners.forEach(cb => cb(n)));
            const current = connection;
            try {
                await current.opened;
            } catch (e) {
                // com a live no ar, um motivo diria que o servidor leu o pedido (e um "tirar" perdido deixaria o expulso la)
                throw everOpen ? new ServerError("semResposta") : e;
            }
            everOpen = true;
            return current.ask(op, fields, timeoutMs);
        },
        onNotice(cb) {
            listeners.add(cb);
            return () => void listeners.delete(cb);
        },
        close() {
            closed = true;
            listeners.clear();
            connection?.close(new Error("fechado por aqui"));
        }
    };
}
