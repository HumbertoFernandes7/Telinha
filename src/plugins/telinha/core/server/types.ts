/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Contratos da live pelo servidor dentro do plugin: o programa (telinha-live.exe), o cano ate o servidor e a live no ar.

import type { ServerOfferMessage } from "@plugins/telinha/protocol";
import type { PeerId } from "@plugins/telinha/types";

/** O programa: vai no `optional` do pacote (addon/PAYLOAD.md, 1), porque o antivirus pode apagar. */
export const LIVE_HELPER = "telinha-live.exe";

export interface StartLiveOptions { source: string; maxHeight: 720 | 1080 | 1440; fps: 30 | 60; kbps: number; }

export type LiveStart =
    | { ok: true; id: number; pid: number; }
    | { ok: false; problem: "missing" | "blocked" | "source" | "failed"; reason: string; };

/** Uma linha do stdout do programa. */
export type LiveEvent =
    | {
        ev: "ready"; gpu: string; encoder: string; encoderRefused: string; srcW: number; srcH: number; w: number; h: number;
        fps: number; kbps: number; monitorHz: number; borderOff: number; throttled: number; gpuClass: string;
    }
    /** ate 6, separadas por virgula */
    | { ev: "routes"; list: string; }
    | { ev: "net"; state: "connected" | "silent" | "back" | "lost" | "bye"; }
    | {
        ev: "stats"; t: number; captured: number; encoded: number; skipped: number; msAvg: number; msP95: number; arriveMsAvg: number;
        encodeMsAvg: number; gapMsMax: number; kbps: number; keys: number; w: number; h: number; loss: number; rtt: number;
        resent: number; viewers: number; cap: number; idleMs: number; gpuClass: string;
        /** Meta 2: 0 ou 1 */
        minimized?: number; black?: number;
    }
    | { ev: "size"; srcW: number; srcH: number; w: number; h: number; }
    | { ev: "bitrate"; kbps: number; }
    | {
        ev: "end";
        reason: "stop" | "source-closed" | "parent-gone" | "stdout-closed" | "out-closed" | "seconds" | "server-gone" | "server-bye";
    }
    | { ev: "error"; stage: string; hr: string; text: string; };

/** Uma linha do stdin do programa. */
export type LiveCommand =
    | { cmd: "connect"; sid: number; up: string; down: string; upsalt: string; downsalt: string; routes: string; }
    | { cmd: "keyframe"; }
    | { cmd: "bitrate"; kbps: number; }
    | { cmd: "stop"; };

/** Resposta do servidor a um pedido; "erro" nao chega aqui (vira ServerError). */
export type ServerReply = { v: 1; n: number; } & (
    /** `quem`: o ID de quem transmite, so se a live nao for deste PC ("" = o servidor nao diz quem) */
    | { op: "estado"; live: string; max: number; tetoKbps: number; quem?: string; }
    | { op: "pronto"; rotas: string[]; sid: number; sobe: string; desce: string; salSobe: string; salDesce: string; tetoKbps: number; maxAmigos: number; }
    | { op: "entrou"; amigo: PeerId; resposta: string; }
    | { op: "ok"; }
    /**
     * `pessoas`: quem usa o Telinha, menos o dono; `visto` e o dia do ultimo uso (AAAA-MM-DD). Vem em partes, na ordem dos IDs:
     * com `mais`, a seguinte se pede com `depois`, o ultimo ID desta. Um servidor antigo nao manda nenhum dos dois
     */
    | { op: "lista"; liberados: { id: string; nome: string; desde: string; }[]; pessoas?: { id: string; nome: string; visto: string; }[]; mais?: boolean; }
    | { op: "endereco"; endereco: string; }
);

export type ServerNotice = { v: 1; op: "aviso"; } & (
    | { que: "mudou"; live: string; }
    | { que: "amigoEntrou"; amigo: PeerId; }
    | { que: "amigoSaiu"; amigo: PeerId; motivo: "caiu" | "trocado" | "tirado" | "naoLiberado" | "internetFraca"; }
    | { que: "encerrada"; motivo: "encerrada" | "semPrograma" | "semCanal" | "assumida" | "semBanda" | "naoLiberado"; }
);

export type ServerMotivo =
    | "ocupado" | "semLive" | "cheio" | "semBanda" | "codec" | "oferta" | "versao" | "muitosPedidos"
    | "semProva" | "provaVencida" | "provaErrada" | "naoLiberado" | "semChaves" | "relogio" | "soDono" | "naoGravou"
    /** o servidor nao respondeu no prazo */
    | "semResposta";

export class ServerError extends Error {
    /** com "ocupado" (Meta 2): o ID de quem transmite */
    constructor(readonly motivo: ServerMotivo, readonly quem?: string) {
        super(`servidor da live: ${motivo}`);
        this.name = "ServerError";
    }
}

/** O cano ate o servidor: tunnelLink na Meta 1, channelLink na Meta 2. */
export interface ServerLink {
    /** lanca ServerError */
    ask(op: string, fields?: object, timeoutMs?: number): Promise<ServerReply>;
    onNotice(cb: (n: ServerNotice) => void): () => void;
    close(): void;
}

/** A oferta de um amigo, ja conferida (core/server/wire.ts). */
export type ServerOffer = ServerOfferMessage;

/** LocalCapture.server (core/context.ts): presente = live pelo servidor. */
export interface ServerLive {
    readonly live: string;
    addViewer(peerId: PeerId): void;
    dropViewer(peerId: PeerId): void;
    onOffer(peerId: PeerId, msg: ServerOffer): void;
    stop(): void;
}
