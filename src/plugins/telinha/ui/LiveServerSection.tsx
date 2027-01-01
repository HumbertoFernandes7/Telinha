/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Página do plugin, logo abaixo de "Endereço do servidor" (settings.ts → liveServerList), com a opção ligada: o que o
// servidor da live diz desta conta. Para o dono, quem usa o Telinha (core/server/usage.ts), com uma caixa de marcar para quem
// pode transmitir por ele (core/server/owner.ts). Sem endereço, nem o do servidor do Telinha, nada aparece.

import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { serverProblem } from "@plugins/telinha/core/server/availability";
import { parseServerAddress, serverAddressInUse } from "@plugins/telinha/core/server/flags";
import { type AllowedPerson, MAX_ALLOWED, openServerList, type TelinhaUser } from "@plugins/telinha/core/server/owner";
import { settings } from "@plugins/telinha/settings";
import { React, RelationshipStore, useEffect, useMemo, UserStore, useState } from "@webpack/common";

import { Avatar } from "./Avatar";
import { cl, displayName } from "./common";

/** Linhas de quem não está liberado: o resto só pela busca, para a página continuar leve com milhares de pessoas. */
const MAX_OTHERS = 200;

interface Person {
    id: string;
    name: string;
    username: string;
    /** estava na lista quando o servidor respondeu */
    listed: boolean;
    friend: boolean;
    /** o dia do último uso; quem está na lista pode nunca ter usado */
    day?: string;
    /** onde a busca procura */
    text: string;
}

/** Para a busca: "joao" acha "João". */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const byName = new Intl.Collator().compare;

/** "usou hoje", "usou ontem" ou "usou há N dias". O dia é o do servidor, que pode já ter virado. */
function lastUse(day: string): string {
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(`${day}T00:00`).getTime()) / 86_400_000);
    return days > 1 ? `usou há ${days} dias` : days === 1 ? "usou ontem" : "usou hoje";
}

/** Quem está na lista e quem usa o Telinha: primeiro quem está nela, depois os amigos; cada parte em ordem alfabética. */
function peopleOf(listed: readonly AllowedPerson[], users: readonly TelinhaUser[]): Person[] {
    const inList = new Map(listed.map(p => [p.id, p.nome]));
    const using = new Map(users.map(p => [p.id, p]));
    const rank = ({ listed, friend }: Person) => listed ? 0 : friend ? 1 : 2;
    return [...new Set([...inList.keys(), ...using.keys()])]
        .map(id => {
            const use = using.get(id);
            const name = displayName(id, inList.get(id) ?? use?.nome);
            const username = UserStore.getUser(id)?.username ?? use?.nome ?? "";
            return { id, name, username, listed: inList.has(id), friend: RelationshipStore.isFriend(id), day: use?.visto, text: plain(`${name} ${username}`) };
        })
        .sort((a, b) => rank(a) - rank(b) || byName(a.name, b.name));
}

/** A dica do mouse. */
const hint = ({ name, username, day }: Person) =>
    (username && username !== name ? `${name} (${username})` : name) + (day ? `, ${lastUse(day)}` : "");

function ServerList({ address }: { address: string; }) {
    const [list] = useState(() => openServerList(address));
    useEffect(() => () => list.close(), []);
    const { status, listed, users, marked, notSaved } = React.useSyncExternalStore(list.subscribe, list.getState);
    // a ordem só muda quando o servidor manda a lista: marcar alguém não o tira de baixo do mouse
    const people = useMemo(() => peopleOf(listed, users), [listed, users]);
    const [search, setSearch] = useState("");
    /** quem foi marcado ou desmarcado continua na tela, mesmo achado só pela busca */
    const [clicked] = useState(() => new Set<string>());

    if (status === "asking") return <Paragraph>Conectando ao servidor…</Paragraph>;
    if (status !== "owner") {
        if (status.motivo === "soDono") {
            const { dono } = settings.store.liveServerInfo;
            return <Paragraph>Você pode transmitir por este servidor.{dono && ` O dono é ${displayName(dono.id, dono.nome)}.`}</Paragraph>;
        }
        if (status.motivo === "naoLiberado") return <Paragraph>Você não está na lista deste servidor. Peça para o dono liberar você.</Paragraph>;
        return (
            <>
                <Paragraph>{serverProblem(status)}</Paragraph>
                <Button size="small" variant="secondary" onClick={list.reload}>Tentar de novo</Button>
            </>
        );
    }

    const wanted = plain(search.trim());
    let others = 0;
    const shown = people.filter(p => p.text.includes(wanted) && (p.listed || clicked.has(p.id) || others++ < MAX_OTHERS));
    const full = marked.size >= MAX_ALLOWED;
    return (
        <>
            <span className={cl("option-label", "server-title")}>Quem pode transmitir pelo seu servidor</span>
            <Paragraph>Aqui aparece quem usa o Telinha. Marque quem pode transmitir pelo seu servidor. A mudança vale na hora. Para assistir, ninguém precisa estar aqui.</Paragraph>
            {people.length > 0 && (
                <input
                    className={cl("input", "server-search")}
                    type="search"
                    placeholder="Buscar pessoa"
                    aria-label="Buscar pessoa"
                    value={search}
                    onChange={e => setSearch(e.currentTarget.value)}
                />
            )}
            {notSaved && <Paragraph className={cl("server-warning")} role="alert">O servidor não conseguiu gravar. Nada mudou.</Paragraph>}
            {full && <Paragraph className={cl("server-warning")} role="status">A lista chegou a {MAX_ALLOWED} pessoas.</Paragraph>}
            {others > MAX_OTHERS && <Paragraph>Mostrando {MAX_OTHERS} de {others}. Busque pelo nome.</Paragraph>}
            {shown.length
                ? (
                    <div className={cl("server-people")}>
                        {shown.map(p => {
                            const { id, name, friend } = p;
                            const on = marked.has(id);
                            const toggle = () => {
                                clicked.add(id);
                                list.toggle({ id, nome: name }, !on);
                            };
                            return (
                                <label key={id} className={cl("server-person")} title={hint(p)}>
                                    <Avatar userId={id} />
                                    <span className={cl("server-person-name")}>{name}</span>
                                    {!friend && <span className={cl("server-person-note")}>(não é seu amigo)</span>}
                                    <input type="checkbox" checked={on} disabled={full && !on} onChange={toggle} />
                                </label>
                            );
                        })}
                    </div>
                )
                : <Paragraph>{people.length ? "Ninguém encontrado." : "Ninguém apareceu ainda. Cada pessoa aparece depois de abrir o Discord com a versão nova do Telinha e autorizar."}</Paragraph>}
        </>
    );
}

export function LiveServerSection() {
    const { liveServerAddress: saved, liveServerInfo } = settings.use(["liveServerAddress", "liveServerInfo"]);
    const address = serverAddressInUse(saved);
    // o do tunel de teste nao tem conta nem lista
    if (parseServerAddress(address)?.kind !== "relay") return null;
    // trocou o endereço salvo: a tela começa do zero, mesmo valendo o mesmo de antes, porque a lista guardada para a entrega
    // (owner.ts) foi apagada. E quando o dono libera esta pessoa no servidor do Telinha, que não passa pelo campo
    return <div className={cl("server")}><ServerList key={`${saved} ${liveServerInfo.dono?.id}`} address={address} /></div>;
}

/** O que settings.ts entrega ao Vencord (OptionType.COMPONENT chama a função direto, sem JSX). */
export function liveServerListElement() {
    return <LiveServerSection />;
}
