/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Quem pode transmitir pelo servidor da live: a lista, que so o dono ve e muda (ui/LiveServerSection.tsx), e o endereco, que
// o Telinha do dono entrega ao de quem ele liberou (acao "server", protocol.ts, passo 12; o aviso e da ui/VoiceBar.tsx).

import { type PeerEntry, peerLabel, rt } from "@plugins/telinha/core/context";
import { errorText, log, logThrottled } from "@plugins/telinha/core/log";
import { me } from "@plugins/telinha/core/presence";
import { settings } from "@plugins/telinha/settings";
import type { PeerId } from "@plugins/telinha/types";
import { UserStore } from "@webpack/common";

import { openServerLink, serverSendSupported, type ServerVia } from "./availability";
import { parseServerAddress } from "./flags";
import { ServerError, type ServerMotivo } from "./types";

/** settings.ts → liveServerInfo */
export interface LiveServerInfo {
    /** a ultima escolha de "Enviar por" */
    via: ServerVia;
    /** quem entregou o endereco salvo, e a conta deste PC que ele liberou; num colado a mao, ninguem */
    dono?: { id: string; nome: string; para: string; };
    /** so no PC do dono: a conta dele e os IDs da ultima lista do servidor */
    liberados?: { conta: string; ids: string[]; };
    /** o endereco cujo aviso na barra ja teve resposta */
    visto?: string;
}

/** Sem o Proxy do Vencord: um pedaco dele dentro do objeto novo impediria as configuracoes de serem gravadas. */
const savedInfo = (): LiveServerInfo => settings.plain.liveServerInfo ?? { via: "direct" };
const savedAddress = () => settings.store.liveServerAddress.trim();

// #region a lista do dono

/** O servidor recusa a pessoa de numero 101. */
export const MAX_ALLOWED = 100;
/** o servidor aceita 20 mensagens a cada 10 s: depois disso, insiste ate caber */
const BUSY_RETRY_MS = 1000;
const MAX_BUSY_RETRIES = 15;
/** so aquele clique nao valeu; com qualquer outro motivo, nenhum valeria, e a lista sai da tela */
const ONLY_THIS_ONE: readonly ServerMotivo[] = ["naoGravou", "oferta"];

export interface AllowedPerson { id: string; nome: string; }

export interface ServerListState {
    /** "owner" = a lista esta na tela; ServerError = por que nao esta */
    status: "asking" | "owner" | ServerError;
    /** quem estava na lista quando o servidor respondeu: a ordem da tela so muda com ela */
    listed: readonly AllowedPerson[];
    /** quem aparece marcado: o que o servidor gravou, e por cima os cliques que ainda vao */
    marked: ReadonlySet<string>;
    /** um clique nao foi gravado, e a marca voltou */
    notSaved: boolean;
}

export interface ServerList {
    getState(): ServerListState;
    subscribe(fn: () => void): () => void;
    /** pergunta de novo */
    reload(): void;
    toggle(person: AllowedPerson, on: boolean): void;
    close(): void;
}

/** a tela fechou com cliques a caminho: a proxima so pergunta depois deles, senao mostraria a lista de antes */
let leaving: Promise<unknown> = Promise.resolve();

/** A lista do servidor em `address`, num cano so, ate o close(). Pergunta na hora. */
export function openServerList(address: string): ServerList {
    // null = o plugin esta parado: como um servidor que nao responde
    const link = openServerLink(true, address);
    // a conta pode trocar com respostas a caminho: elas sao desta
    const conta = me().id;
    const listeners = new Set<() => void>();
    let state: ServerListState = { status: "asking", listed: [], marked: new Set(), notSaved: false };
    let saved = new Set<string>();
    let queue: (AllowedPerson & { on: boolean; })[] = [];
    /** os cliques indo, um de cada vez e na ordem */
    let sending: Promise<void> | null = null;

    const update = (patch: Partial<ServerListState> = {}) => {
        const marked = new Set(saved);
        for (const { id, on } of queue) {
            if (on) marked.add(id);
            else marked.delete(id);
        }
        state = { ...state, ...patch, marked };
        for (const fn of listeners) fn();
    };

    /** Guarda quem esta na lista, para a entrega do endereco; null = nao somos (mais) o dono. */
    const remember = (ids: string[] | null) => {
        const { liberados, ...info } = savedInfo();
        // endereco que veio de outra pessoa nao vai adiante: o servidor dela, dizendo que somos o dono, usaria o nosso nome
        // para chegar aos nossos amigos
        if (savedAddress() !== address || (info.dono && info.dono.id !== conta)) return;
        // a recusa e desta conta: a lista que outra conta deste PC guardou fica
        if (!ids && liberados?.conta !== conta) return;
        settings.store.liveServerInfo = ids ? { ...info, liberados: { conta, ids } } : info;
        deliverServerAddress();
    };

    const giveUp = (e: unknown) => {
        const status = e instanceof ServerError ? e : new ServerError("semResposta");
        queue = [];
        if (status.motivo === "soDono" || status.motivo === "naoLiberado") remember(null);
        update({ status });
    };

    const reload = async () => {
        update({ status: "asking", notSaved: false });
        try {
            await leaving;
            const reply = await link?.ask("lista");
            if (reply?.op !== "lista") throw new ServerError("semResposta");
            saved = new Set(reply.liberados.map(p => p.id));
            remember([...saved]);
            update({ status: "owner", listed: reply.liberados });
        } catch (e) {
            giveUp(e);
        }
    };

    const send = async ({ id, nome, on }: typeof queue[number]) => {
        let resent = false;
        for (let busy = 0; ;) {
            try {
                return await link!.ask(on ? "liberar" : "remover", on ? { id, nome } : { id });
            } catch (e) {
                const motivo = e instanceof ServerError && e.motivo;
                // o canal caiu no meio: o cano abre outro, e liberar ou remover de novo da no mesmo
                if (motivo === "semResposta" && !resent) resent = true;
                else if (motivo === "muitosPedidos" && busy++ < MAX_BUSY_RETRIES) await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_MS));
                else throw e;
            }
        }
    };

    const sendAll = async () => {
        while (queue.length) {
            const [change] = queue;
            try {
                await send(change);
            } catch (e) {
                if (!(e instanceof ServerError) || !ONLY_THIS_ONE.includes(e.motivo)) {
                    giveUp(e);
                    break;
                }
                queue = queue.slice(1);
                update({ notSaved: true });
                continue;
            }
            if (change.on) saved.add(change.id);
            else saved.delete(change.id);
            queue = queue.slice(1);
            remember([...saved]);
            update();
        }
        sending = null;
    };

    void reload();
    return {
        getState: () => state,
        subscribe(fn) {
            listeners.add(fn);
            return () => void listeners.delete(fn);
        },
        reload: () => void reload(),
        toggle({ id, nome }, on) {
            if (state.status !== "owner") return;
            queue = [...queue, { id, nome, on }];
            update({ notSaved: false });
            sending ??= sendAll();
        },
        close() {
            // a pessoa ja viu a marca: o que foi clicado vai ate o fim
            if (sending) leaving = sending.then(() => link?.close());
            else link?.close();
        }
    };
}

// #endregion

// #region o endereco

/** o endereco que cada conexao ja recebeu */
const delivered = new WeakMap<PeerEntry, string>();

/**
 * Manda o endereco a quem esta na call e na lista, com a identidade verificada e um Telinha que o entende: uma vez por
 * conexao. Chamado a cada segundo (session.ts), porque cada uma dessas coisas chega numa hora, e quando a lista muda.
 */
export function deliverServerAddress() {
    const { serverAction } = rt;
    const { liberados } = savedInfo();
    if (!serverAction || !settings.store.liveServer || !serverSendSupported() || liberados?.conta !== me().id) return;
    const address = savedAddress();
    // o do tunel de teste leva o token junto: nunca sai deste PC
    if (parseServerAddress(address)?.kind !== "relay") return;
    for (const p of rt.peers.values()) {
        if (!p.hello || !p.admitted || !p.inVoice || p.identity !== "verified" || p.presence?.caps.server !== 1) continue;
        if (!liberados.ids.includes(p.hello.discordUserId) || delivered.get(p) === address) continue;
        delivered.set(p, address);
        log.info(`Servidor da live: endereço entregue a ${peerLabel(p.peerId)}`);
        serverAction.send({ op: "address", address }, { target: [p.peerId] }).catch(e => {
            delivered.delete(p);
            logThrottled("server-address", "warn", `Servidor da live: o endereço não chegou a ${peerLabel(p.peerId)} (${errorText(e)})`);
        });
    }
}

/** O endereco que um amigo entregou. O wire.ts ja conferiu que a identidade dele e verificada e que ele e amigo no Discord. */
export function receiveServerAddress(peerId: PeerId, address: string) {
    const id = rt.peers.get(peerId)?.hello?.discordUserId;
    if (!id || !serverSendSupported() || !parseServerAddress(address)) return;
    const old = savedAddress();
    const { dono, visto, via } = savedInfo();
    // o de outro dono, ou o que a pessoa colou, nao sai por causa de uma mensagem: quem controla o servidor ve a tela
    if (old === address || (parseServerAddress(old) && dono?.id !== id)) return;
    settings.store.liveServerAddress = address;
    // o nome da conta verificada, e nao o que o outro Telinha diz ter
    const user = UserStore.getUser(id);
    settings.store.liveServerInfo = {
        // "Pelo servidor" foi escolhido para o servidor do outro dono
        via: dono?.id === id ? via : "direct",
        dono: { id, nome: user?.globalName || user?.username || "", para: me().id },
        // o mesmo dono trocou o endereco: quem ja respondeu ao aviso nao o ve de novo
        ...(visto ? { visto: old && visto === old ? address : visto } : {})
    };
    log.info(`Servidor da live: ${peerLabel(peerId)} entregou o endereço`);
}

/** O endereco mudou: quem o entregou e a lista guardada eram do outro. */
export function onServerAddressChanged() {
    const { via, visto } = savedInfo();
    settings.store.liveServerInfo = { via, ...(visto ? { visto } : {}) };
}

/** Quem liberou esta pessoa, enquanto ela nao responde ao aviso; null = nada a avisar. */
export function pendingServerInvite(): LiveServerInfo["dono"] | null {
    const { dono, visto } = savedInfo();
    const address = savedAddress();
    return dono?.para === me().id && serverSendSupported() && visto !== address && parseServerAddress(address) ? dono : null;
}

/** "Agora não" ou "Entendi", ou a opcao ligada ou desligada por qualquer caminho: o aviso deste endereco nao volta. */
export function answerServerInvite() {
    settings.store.liveServerInfo = { ...savedInfo(), visto: savedAddress() };
}

// #endregion
