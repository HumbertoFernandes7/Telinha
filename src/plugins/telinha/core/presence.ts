/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { buildHello, buildHwDecodeCaps, type HelloMessage, type PresenceMessage, PROTOCOL_VERSION, truncateName } from "@plugins/telinha/protocol";
import { settings } from "@plugins/telinha/settings";
import type { PeerId } from "@plugins/telinha/types";
import { UserStore } from "@webpack/common";

import { getLocalCaps } from "./codec";
import { type PeerEntry, rt } from "./context";
import { getLocalIdToken } from "./identity";
import { isIdentityConfigured } from "./identity/config";
import { isAdmitted } from "./identity/policy";
import { errorText, logThrottled } from "./log";
import { canReceiveServerLive } from "./server/wire";

export function me() {
    const user = UserStore.getCurrentUser();
    return { id: user?.id ?? "", username: truncateName(user?.username || "?") };
}

/** O nosso hello: com o id_token so se houver um amarrado ao certificado desta sala (sem Client ID: nunca). */
export function selfHello(): HelloMessage {
    const { id, username } = me();
    let idToken: string | null = null;
    try {
        idToken = getLocalIdToken({ fingerprint: rt.certFingerprint });
    } catch { }
    return buildHello(id, username, idToken);
}

export function selfPresence(): PresenceMessage {
    const { id, username } = me();
    const { local } = rt;
    const caps = getLocalCaps();
    // caps.hwDecode (protocol.ts, passo 11): so com algo a anunciar (sem High, H.265 nem AV1 na placa = a presenca de antes)
    const hwDecode = buildHwDecodeCaps(caps.h264HighHwDecode, caps.h265HwDecode, caps.av1HwDecode);
    return {
        v: PROTOCOL_VERSION,
        discordUserId: id,
        username,
        streaming: !!local,
        // stream.access: quem pode assistir (a v0.1.0 ignora); nunca a senha
        ...(local ? { stream: { ...local.info, access: local.access } } : {}),
        // caps.diag: "Compartilhar diagnóstico" ligado (protocol.ts, passo 9); desligado = a presenca de antes
        // caps.server: sabe receber a live pelo servidor (protocol.ts, passo 12), com ou sem a opcao
        caps: {
            h264HwDecode: caps.h264HwDecode, ...(settings.store.shareDiagnostics === true ? { diag: true } : {}), ...(hwDecode ? { hwDecode } : {}),
            ...(canReceiveServerLive() ? { server: 1 as const } : {})
        }
    };
}

/**
 * Politica de admissao: peer compativel e (no nosso canal de voz OU a opcao "recusar de fora" desligada); com
 * Client ID, nunca quem apresentou prova de identidade falsa nem quem ainda esta sendo conferido (policy.ts).
 */
export function computeAdmitted(entry: PeerEntry) {
    if (entry.incompatible || !entry.hello) return false;
    return isAdmitted({ configured: isIdentityConfigured(), identity: entry.identity, inVoice: entry.inVoice, rejectOutsiders: !!settings.store.rejectOutsiders });
}

/** Envia a presenca para um peer, ou para todos os admitidos. Peers nao admitidos nunca recebem. */
export function sendPresence(target?: PeerId) {
    const action = rt.presenceAction;
    if (!action) return;
    const targets = target
        ? (rt.peers.get(target)?.admitted ? [target] : [])
        : [...rt.peers.values()].filter(p => p.admitted).map(p => p.peerId);
    if (!targets.length) return;
    action.send(selfPresence(), { target: targets }).catch(e => logThrottled("presence-send", "warn", "Falha ao enviar presença: " + errorText(e)));
}
