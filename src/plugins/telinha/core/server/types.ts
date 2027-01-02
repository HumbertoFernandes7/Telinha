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

export interface StartLiveOptions {
    source: string;
    maxHeight: 720 | 1080 | 1440;
    fps: 30 | 60;
    /** so para o servidor: obrigatorio com ele */
    kbps?: number;
    /** false = sem o servidor, so as imagens da live direta: nao ha "routes", "connect" nem taxa */
    server?: boolean;
    /** pode mandar as imagens da live direta (core/server/imagesMain.ts), que comecam desligadas */
    images?: boolean;
}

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
        /** com `images`: mandadas no segundo, descartadas por falta de textura livre, e fora agora */
        img?: number; imgDrop?: number; imgOut?: number;
    }
    | { ev: "size"; srcW: number; srcH: number; w: number; h: number; }
    | { ev: "bitrate"; kbps: number; }
    | {
        ev: "end";
        reason: "stop" | "source-closed" | "parent-gone" | "stdout-closed" | "out-closed" | "seconds" | "server-gone" | "server-bye";
    }
    | { ev: "error"; stage: string; hr: string; text: string; };

/** As imagens da live direta. So o processo principal ve: nunca entram na fila que o plugin le (core/server/imagesMain.ts). */
export type LiveImageEvent =
    /** antes da primeira imagem do conjunto; `handles`: "n,n,…", ja validos neste processo */
    | {
        ev: "textures"; set: number; handles: string; w: number; h: number; vendor: number; device: number;
        /** quantas outras placas de verdade deste PC tem o mesmo codigo */
        twins: number;
    }
    /** a textura `i` esta pronta; `at`: quando o Windows montou a imagem, em µs do QPC */
    | { ev: "image"; set: number; i: number; n: number; at: number; };

export type ImageCommand = { cmd: "images"; on: 0 | 1; } | { cmd: "free"; set: number; i: number; };

/**
 * `w` e `h`: o tamanho das imagens. `reason`: por que este PC nao serve (fica a captura do Chromium). `closed`: foi so o programa
 * que fechou, o que nao diz nada do PC; a leitura (readLive) pode so dizer isso depois.
 */
export type ImagesStart = { ok: true; w: number; h: number; } | { ok: false; reason: string; closed?: boolean; };

/** As imagens desde o ultimo startImages. `late` + `discarded` nunca chegaram a quem usa. */
export interface ImagesReport {
    on: boolean;
    /** por que desligou, ou nao ligou */
    reason: string | null;
    received: number;
    delivered: number;
    /** a pagina recebeu depois do prazo e devolveu sem usar */
    late: number;
    discarded: number;
    /** do aviso do programa ate a pagina receber. A pagina travada para a imagem pelo mesmo tempo, e isso nao tem conserto */
    worstMs: number;
    /** quantas vezes passou de 100 ms; as imagens presas na mesma travada contam uma vez */
    stalls: number;
}

/** window.TelinhaImages, do preload-images.js do carregador. Ausente = ele nao carregou. */
export interface PageImages {
    /** por que a pagina nao recebe imagens; null = recebe */
    problem: string | null;
    /** quem recebe fecha o quadro (`VideoFrame.close()`), que so entao volta ao programa; null = ninguem */
    receive(take: ((frame: VideoFrame, image: { n: number; at: number; }) => void) | null): void;
}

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
    /** so o som: o que vai pela conexao direta para quem recebe a imagem do servidor */
    readonly sound: MediaStream;
    addViewer(peerId: PeerId): void;
    dropViewer(peerId: PeerId): void;
    onOffer(peerId: PeerId, msg: ServerOffer): void;
    /** ninguem mais comeca a receber direto deste PC (streaming.ts → closeEncoders): quem nao couber ouve o "cheio" */
    closeDirect(): void;
    stop(): void;
}
