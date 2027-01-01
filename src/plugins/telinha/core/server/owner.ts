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
import { parseServerAddress, PROJECT_SERVER, serverAddressInUse } from "./flags";
import { ServerError, type ServerMotivo, type ServerReply } from "./types";

/** settings.ts → liveServerInfo */
export interface LiveServerInfo {
    /** a ultima escolha de "Enviar por" */
    via: ServerVia;
    /** quem entregou o endereco que vale, e a conta deste PC que ele liberou; num colado a mao, ninguem */
    dono?: { id: string; nome: string; para: string; };
    /** valendo o servidor do Telinha: o de um amigo, que so toma o lugar dele se a pessoa quiser */
    oferta?: NonNullable<LiveServerInfo["dono"]> & { endereco: string; };
    /** so no PC do dono: a conta dele e os IDs da ultima lista do servidor */
    liberados?: { conta: string; ids: string[]; };
    /** os enderecos a que a pessoa ja respondeu na barra; "" e o do servidor do Telinha, seja ele qual for na versao instalada */
    respondidos?: string[];
}

/** Sem o Proxy do Vencord: um pedaco dele dentro do objeto novo impediria as configuracoes de serem gravadas. */
const savedInfo = (): LiveServerInfo => settings.plain.liveServerInfo ?? { via: "direct" };
/** so o que foi colado ou entregue; "" = vale o do servidor do Telinha */
const savedAddress = () => settings.store.liveServerAddress.trim();
/** o da conexao com o servidor, da lista e da entrega */
const addressInUse = () => serverAddressInUse(settings.store.liveServerAddress);

// #region a lista do dono

/** O servidor recusa a pessoa de numero 101. */
export const MAX_ALLOWED = 100;
/** o servidor nao guarda mais gente do que isto: uma lista que nao acaba nunca para aqui */
const MAX_USERS = 20_000;
/** o servidor aceita 20 mensagens a cada 10 s: depois disso, insiste ate caber */
const BUSY_RETRY_MS = 1000;
const MAX_BUSY_RETRIES = 15;
/** so aquele clique nao valeu; com qualquer outro motivo, nenhum valeria, e a lista sai da tela */
const ONLY_THIS_ONE: readonly ServerMotivo[] = ["naoGravou", "oferta"];

export interface AllowedPerson { id: string; nome: string; }

/** Alguem que usa o Telinha. O `nome` e o nome de usuario que o Telinha dele disse: serve para ler, nunca para decidir. */
export interface TelinhaUser { id: string; nome: string; visto: string; }

export interface ServerListState {
    /** "owner" = a lista esta na tela; ServerError = por que nao esta */
    status: "asking" | "owner" | ServerError;
    /** quem estava na lista quando o servidor respondeu: a ordem da tela so muda com ela */
    listed: readonly AllowedPerson[];
    /** quem usa o Telinha */
    users: readonly TelinhaUser[];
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

function asList(reply?: ServerReply) {
    if (reply?.op !== "lista") throw new ServerError("semResposta");
    return reply;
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
    let state: ServerListState = { status: "asking", listed: [], users: [], marked: new Set(), notSaved: false };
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
        // no servidor do Telinha da para confiar: se ele diz que somos o dono, quem disse ter liberado esta conta mentiu
        if (ids && !savedAddress()) delete info.dono;
        // endereco que veio de outra pessoa nao vai adiante: o servidor dela, dizendo que somos o dono, usaria o nosso nome
        // para chegar aos nossos amigos
        if (addressInUse() !== address || (info.dono && info.dono.id !== conta)) return;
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

    /** Um pedido que pode ir duas vezes sem mudar nada. */
    const insist = async (op: string, fields: object) => {
        let resent = false;
        for (let busy = 0; ;) {
            try {
                return await link!.ask(op, fields);
            } catch (e) {
                const motivo = e instanceof ServerError && e.motivo;
                // o canal caiu no meio: o cano abre outro
                if (motivo === "semResposta" && !resent) resent = true;
                else if (motivo === "muitosPedidos" && busy++ < MAX_BUSY_RETRIES) await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_MS));
                else throw e;
            }
        }
    };

    const reload = async () => {
        update({ status: "asking", notSaved: false });
        try {
            await leaving;
            let part = asList(await link?.ask("lista"));
            const { liberados } = part;
            saved = new Set(liberados.map(p => p.id));
            remember([...saved]);
            const users = [...part.pessoas ?? []];
            // a tela espera todas as partes: com a lista crescendo, as linhas andariam debaixo do mouse
            while (part.mais && part.pessoas?.length && users.length < MAX_USERS) {
                part = asList(await insist("lista", { depois: users.at(-1)!.id }));
                users.push(...part.pessoas ?? []);
            }
            update({ status: "owner", listed: liberados, users });
        } catch (e) {
            giveUp(e);
        }
    };

    const sendAll = async () => {
        while (queue.length) {
            const [change] = queue;
            const { id, nome, on } = change;
            try {
                await insist(on ? "liberar" : "remover", on ? { id, nome } : { id });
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
    const address = addressInUse();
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
    const { dono, via, liberados, respondidos } = savedInfo();
    const old = savedAddress();
    // o do servidor do Telinha nao vai para o campo: se ele mudar numa versao nova, todo mundo acompanha
    const next = address === PROJECT_SERVER ? "" : address;
    const sameOwner = dono?.id === id;
    // o de outro dono, o que a pessoa colou e o servidor de que ela e a dona nao saem por causa de uma mensagem: quem controla
    // o servidor ve a tela
    if (sameOwner ? old === next : parseServerAddress(old) || liberados?.conta === me().id || (dono && !next)) return;
    // o nome da conta verificada, e nao o que o outro Telinha diz ter
    const user = UserStore.getUser(id);
    const from = { id, nome: user?.globalName || user?.username || "", para: me().id };

    if (!old && next) {
        // apagou do campo um endereco a que ja tinha respondido, ou nao quis este
        if (respondidos?.includes(next)) return;
        if (PROJECT_SERVER) {
            const offer = pendingServerOffer();
            // fica a primeira: a pergunta nao muda debaixo do mouse
            if (offer && (offer.id !== id || offer.endereco === next)) return;
            settings.store.liveServerInfo = { ...savedInfo(), oferta: { ...from, endereco: next } };
            log.info(`Servidor da live: ${peerLabel(peerId)} ofereceu outro servidor`);
            return;
        }
    }
    settings.store.liveServerAddress = next;
    settings.store.liveServerInfo = {
        // se o campo mudou, aqui ja sairam o dono e a lista do outro
        ...savedInfo(),
        // "Pelo servidor" foi escolhido para o servidor do outro dono
        via: sameOwner || old === next ? via : "direct",
        dono: from,
        // o mesmo dono trocou o endereco: quem ja respondeu ao aviso nao o ve de novo, nem por um endereco que ele volte a usar
        ...(respondidos && { respondidos: respondidos.includes(old) ? [...new Set([...respondidos, next])] : respondidos })
    };
    log.info(`Servidor da live: ${peerLabel(peerId)} entregou o endereço`);
}

/** O endereco mudou: quem o entregou, a oferta de outro e a lista guardada nao valem mais. */
export function onServerAddressChanged() {
    const { via, respondidos } = savedInfo();
    settings.store.liveServerInfo = { via, ...(respondidos && { respondidos }) };
}

/** Quem liberou esta pessoa, enquanto ela nao responde ao aviso; null = nada a avisar. */
export function pendingServerInvite(): LiveServerInfo["dono"] | null {
    const { dono, respondidos } = savedInfo();
    return dono?.para === me().id && serverSendSupported() && !respondidos?.includes(savedAddress()) && parseServerAddress(addressInUse()) ? dono : null;
}

/** "Agora não" ou "Entendi", ou a opcao ligada ou desligada por qualquer caminho: o aviso deste endereco nao volta. */
export function answerServerInvite() {
    // mexer na opcao antes de alguem liberar nao responde ao aviso que ainda vem
    if (!pendingServerInvite()) return;
    const info = savedInfo();
    settings.store.liveServerInfo = { ...info, respondidos: [...info.respondidos ?? [], savedAddress()] };
}

/** O servidor que um amigo ofereceu, enquanto vale o do Telinha e a pessoa nao responde; null = nada a perguntar. */
export function pendingServerOffer(): NonNullable<LiveServerInfo["oferta"]> | null {
    const { oferta } = savedInfo();
    // uma versao nova pode trazer o endereco oferecido como o do Telinha
    return oferta?.para === me().id && serverSendSupported() && oferta.endereco !== PROJECT_SERVER ? oferta : null;
}

/** "Usar o dele", que tambem liga a opcao, ou "Agora não": a pergunta deste endereco nao volta. */
export function answerServerOffer({ endereco, ...dono }: NonNullable<LiveServerInfo["oferta"]>, use: boolean) {
    const { oferta, ...info } = savedInfo();
    const respondidos = [...info.respondidos ?? [], endereco];
    if (!use) {
        settings.store.liveServerInfo = { ...info, respondidos };
        return;
    }
    settings.store.liveServerAddress = endereco;
    settings.store.liveServerInfo = { via: "direct", dono, respondidos };
    settings.store.liveServer = true;
}

// #endregion
