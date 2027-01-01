/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Mensagens da live pelo servidor entre os Telinhas (protocol.ts, passo 12): confere o que chega e entrega a quem se
// registrou (quem transmite e quem assiste). Quem chama (core/session.ts) ja descartou peer incompativel ou falso.

import { getLocalCaps } from "@plugins/telinha/core/codec";
import { type PeerEntry, peerLabel, rt } from "@plugins/telinha/core/context";
import { logThrottled } from "@plugins/telinha/core/log";
import { getNativeOrNull } from "@plugins/telinha/core/nativeApi";
import { parseServerMessage, type ServerViewerMessage, type ServerWatchReply } from "@plugins/telinha/protocol";
import type { PeerId } from "@plugins/telinha/types";
import { RelationshipStore } from "@webpack/common";

import type { ServerOffer } from "./types";

/** uma oferta a cada 800 ms por amigo (a primeira nova tentativa dele vem em 1 s) */
export const SERVER_OFFER_INTERVAL_MS = 800;

export interface ServerHandlers {
    /** quem transmite: oferta de um amigo que esta assistindo a esta live */
    host?: (peerId: PeerId, msg: ServerOffer) => void;
    /** quem assiste: "a live vai pelo servidor" (acao "watch"), answer/error/waiting e o endereco */
    viewer?: (peerId: PeerId, msg: ServerViewerMessage | ServerWatchReply) => void;
}

let handlers: ServerHandlers = {};
/** ultima oferta aceita de cada conexao (a entrada some quando ela sai da sala) */
const lastOffer = new WeakMap<PeerEntry, { live: string; n: number; at: number; }>();
/** o endereco que chegou antes de a identidade do dono ser conferida (ou da amizade): ele o manda uma vez so por conexao */
const earlyAddress = new WeakMap<PeerEntry, ServerViewerMessage>();

export function setServerHandlers(next: ServerHandlers) {
    handlers = { ...handlers, ...next };
}

/** Este PC sabe receber a live pelo servidor: Discord de mesa com H.265 na placa, com ou sem a opcao. */
export function canReceiveServerLive(): boolean {
    return getNativeOrNull() !== null && getLocalCaps().h265HwDecode === true;
}

function isFriend(discordUserId: string): boolean {
    try {
        return RelationshipStore?.isFriend?.(discordUserId) === true;
    } catch {
        return false;
    }
}

/** Quem controla o servidor ve a tela de quem transmite por ele: o endereco so vale de amigo com a identidade verificada. */
const canGiveAddress = (entry: PeerEntry) => entry.identity === "verified" && isFriend(entry.hello!.discordUserId);

/** A cada segundo (session.ts): o endereco que chegou cedo vale quando quem o mandou provar quem e. */
export function checkEarlyAddresses() {
    for (const entry of rt.peers.values()) {
        const msg = earlyAddress.get(entry);
        if (!msg || !entry.admitted || !canGiveAddress(entry)) continue;
        earlyAddress.delete(entry);
        handlers.viewer?.(entry.peerId, msg);
    }
}

/** Resposta { op: "server" } da acao "watch": so de quem pedimos para assistir. */
export function receiveServerWatchReply(peerId: PeerId, reply: ServerWatchReply) {
    if (rt.viewing.has(peerId)) handlers.viewer?.(peerId, reply);
}

/** Mensagem da acao "server". */
export function receiveServerMessage(peerId: PeerId, data: unknown) {
    const entry = rt.peers.get(peerId);
    if (!entry?.hello || !entry.admitted) return;
    const msg = parseServerMessage(data);
    if (!msg) {
        logThrottled(`server-bad:${peerId}`, "warn", `Mensagem "server" inválida de ${peerLabel(peerId)}; ignorada`);
        return;
    }
    if (msg.op === "offer") {
        const { local } = rt;
        if (!local?.server || msg.live !== local.server.live || !local.viewers.has(peerId)) return;
        // relogio que nao volta: acertar o do PC nao pode bloquear as ofertas
        const now = performance.now();
        const last = lastOffer.get(entry);
        // so vale o maior n de cada live
        if (last && (now - last.at < SERVER_OFFER_INTERVAL_MS || (last.live === msg.live && msg.n <= last.n))) return;
        lastOffer.set(entry, { live: msg.live, n: msg.n, at: now });
        handlers.host?.(peerId, msg);
        return;
    }
    if (msg.op === "address") {
        if (!canGiveAddress(entry)) return void earlyAddress.set(entry, msg);
        earlyAddress.delete(entry);
    } else if (!rt.viewing.has(peerId)) return;
    handlers.viewer?.(peerId, msg);
}
