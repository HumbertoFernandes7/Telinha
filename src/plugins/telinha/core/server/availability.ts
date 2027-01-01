/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A live pelo servidor antes de começar: ela existe neste PC? O servidor esta livre? E o que dizer quando nao da
// (ui/SourcePickerModal.tsx e live.ts).

import type { StillMissing } from "@plugins/telinha/core/update";
import { RelationshipStore, SelectedChannelStore, UserStore, VoiceStateStore } from "@webpack/common";

import { parseServerAddress, SERVER_SEND_RELEASED, type ServerAddress, serverAddressInUse, TEST_SERVER } from "./flags";
import { ServerError, type ServerLink } from "./types";

/** quanto o seletor espera a resposta, contado desde que abriu */
export const ANSWER_TIMEOUT_MS = 8000;

export type ServerVia = "direct" | "server";
/** livre, ou o que impede */
export type ServerAnswer = "free" | ServerError;

/** Os erros de comecar pelo servidor, como saem na tela depois de "Não foi possível começar a transmissão: ". */
export const SERVER_START_ERRORS = {
    busy: "O servidor já está com outra live. Clique em Transmitir para mandar direto do seu PC.",
    noReply: "O servidor não respondeu. Clique em Transmitir para mandar direto do seu PC.",
    blocked: "O Windows ou o antivírus bloqueou o programa da live (telinha-live.exe). Clique em Transmitir para mandar direto do seu PC.",
    missing: "O programa da live ainda não foi baixado neste PC. Veja sua internet e tente de novo. Se continuar, o antivírus pode ter apagado o arquivo. Clique em Transmitir para mandar direto do seu PC.",
    outdated: "Há uma versão nova do Telinha. Atualize para transmitir pelo servidor. Clique em Transmitir para mandar direto do seu PC.",
    restart: "Reinicie o Discord para terminar de atualizar o Telinha e transmitir pelo servidor. Clique em Transmitir para mandar direto do seu PC.",
    invalid: "O programa da live está estragado neste PC: o antivírus pode ter mexido no telinha-live.exe. Clique em Transmitir para mandar direto do seu PC.",
    gaveUp: "O programa da live não está neste PC, e baixar de novo não resolveu. Libere o telinha-live.exe no antivírus e tente de novo, ou clique em Transmitir para mandar direto do seu PC.",
    failed: "O programa da live falhou ao abrir. Clique em Transmitir para mandar direto do seu PC."
} as const;

/** Este build e este PC podem transmitir pelo servidor (o programa da live e so do Windows). */
export function serverSendSupported(): boolean {
    return (TEST_SERVER || SERVER_SEND_RELEASED) && navigator.userAgent.includes("Windows");
}

// Quem abre o cano (link.ts e channel.ts), entregue pelo index.tsx. Sem isso, "Enviar por" nao aparece.
let opener: ((address: ServerAddress) => ServerLink | null) | null = null;

export function setServerLinkOpener(open: typeof opener): void {
    opener = open;
}

/** O cano ate o servidor: o do endereco salvo ou, com ele vazio, o do Telinha; null = nao ha "Enviar por" neste PC. Nao espera nada. */
export function openServerLink(enabled: boolean, savedAddress: string): ServerLink | null {
    if (!enabled || !serverSendSupported()) return null;
    const address = parseServerAddress(serverAddressInUse(savedAddress));
    return address && opener ? opener(address) : null;
}

/** Pergunta se o servidor esta livre. Nunca rejeita; responde em ate ANSWER_TIMEOUT_MS. */
export async function askAvailability(link: ServerLink): Promise<ServerAnswer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ServerError("semResposta")), ANSWER_TIMEOUT_MS);
    });
    try {
        const reply = await Promise.race([link.ask("estado", {}, ANSWER_TIMEOUT_MS), late]);
        // sem `quem`, a live que esta la e deste PC (sobrou de antes, ou esta comecando agora): o "iniciar" toma o lugar dela
        if (reply.op === "estado") return reply.quem === undefined ? "free" : new ServerError("ocupado", reply.quem);
    } catch (e) {
        if (e instanceof ServerError) return e;
    } finally {
        clearTimeout(timer);
    }
    return new ServerError("semResposta");
}

/** Quem esta com o servidor, se for alguem que esta pessoa conhece (amigo ou alguem da call); senao, null. */
function occupant(userId = ""): string | null {
    if (userId === UserStore.getCurrentUser()?.id) return "você já transmite por ele em outro PC.";
    const channelId = SelectedChannelStore.getVoiceChannelId();
    const inCall = channelId != null && Object.hasOwn(VoiceStateStore.getVoiceStatesForChannel(channelId) ?? {}, userId);
    const user = inCall || RelationshipStore.isFriend(userId) ? UserStore.getUser(userId) : undefined;
    return user ? `${user.globalName || user.username} está transmitindo.` : null;
}

/** Por que nao da para transmitir pelo servidor agora: a dica de "Enviar por". */
export function serverProblem({ motivo, quem }: ServerError): string {
    switch (motivo) {
        case "ocupado":
            return `Servidor ocupado: ${occupant(quem) ?? "outra pessoa está transmitindo."}`;
        case "naoLiberado":
            return "Você não está liberado neste servidor.";
        case "semProva":
        case "provaVencida":
            return "Autorize o Telinha no Discord para usar o servidor.";
        case "semChaves":
        case "relogio":
        case "muitosPedidos":
        case "provaErrada":
            return "O servidor não conseguiu conferir você agora.";
        case "versao":
            return "Atualize o Telinha para usar o servidor.";
        default:
            return "O servidor não respondeu.";
    }
}

/** O mesmo, como erro de comecar. */
export function serverStartError(e: ServerError): string {
    if (e.motivo === "ocupado" && !occupant(e.quem)) return SERVER_START_ERRORS.busy;
    return `${serverProblem(e)} Clique em Transmitir para mandar direto do seu PC.`;
}

/** O programa da live nao esta como devia, nem depois do conserto. Com uma versao nova a caminho, e ela que o traz. */
export function programProblem({ reason, gaveUp, phase }: StillMissing): string {
    if (reason === "blocked") return SERVER_START_ERRORS.blocked;
    if (phase === "ready") return SERVER_START_ERRORS.restart;
    if (phase === "available" || phase === "downloading") return SERVER_START_ERRORS.outdated;
    return SERVER_START_ERRORS[gaveUp ? "gaveUp" : reason];
}
