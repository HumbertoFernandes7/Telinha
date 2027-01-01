/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Página do plugin, logo abaixo de "Endereço do servidor" (settings.ts → liveServerList), com a opção ligada: o que o
// servidor da live diz desta conta. Para o dono, quem pode transmitir por ele: os amigos do Discord, com uma caixa de marcar
// (core/server/owner.ts). Sem endereço, nada aparece.

import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { serverProblem } from "@plugins/telinha/core/server/availability";
import { parseServerAddress } from "@plugins/telinha/core/server/flags";
import { type AllowedPerson, MAX_ALLOWED, openServerList } from "@plugins/telinha/core/server/owner";
import { settings } from "@plugins/telinha/settings";
import { React, RelationshipStore, useEffect, useMemo, UserStore, useState } from "@webpack/common";

import { Avatar } from "./Avatar";
import { cl, displayName } from "./common";

interface Person {
    id: string;
    name: string;
    username: string;
    friend: boolean;
}

/** Os amigos e quem está na lista: primeiro quem está nela, cada parte em ordem alfabética. */
function peopleOf(listed: readonly AllowedPerson[]): Person[] {
    const inList = new Map(listed.map(p => [p.id, p.nome]));
    const friends = new Set(RelationshipStore.getFriendIDs());
    return [...new Set([...inList.keys(), ...friends])]
        .map(id => ({ id, name: displayName(id, inList.get(id)), username: UserStore.getUser(id)?.username ?? "", friend: friends.has(id) }))
        .sort((a, b) => Number(inList.has(b.id)) - Number(inList.has(a.id)) || a.name.localeCompare(b.name));
}

/** Para a busca: "joao" acha "João". */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function ServerList({ address }: { address: string; }) {
    const [list] = useState(() => openServerList(address));
    useEffect(() => () => list.close(), []);
    const { status, listed, marked, notSaved } = React.useSyncExternalStore(list.subscribe, list.getState);
    // a ordem só muda quando o servidor manda a lista: marcar alguém não o tira de baixo do mouse
    const people = useMemo(() => peopleOf(listed), [listed]);
    const [search, setSearch] = useState("");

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
    const shown = people.filter(p => plain(`${p.name} ${p.username}`).includes(wanted));
    const full = marked.size >= MAX_ALLOWED;
    return (
        <>
            <span className={cl("option-label", "server-title")}>Quem pode transmitir pelo seu servidor</span>
            <Paragraph>Marque um amigo e ele já pode transmitir pelo seu servidor. A mudança vale na hora. Para assistir, ninguém precisa estar aqui.</Paragraph>
            <input
                className={cl("input", "server-search")}
                type="search"
                placeholder="Buscar amigo"
                aria-label="Buscar amigo"
                value={search}
                onChange={e => setSearch(e.currentTarget.value)}
            />
            {notSaved && <Paragraph className={cl("server-warning")} role="alert">O servidor não conseguiu gravar. Nada mudou.</Paragraph>}
            {full && <Paragraph className={cl("server-warning")} role="status">A lista chegou a {MAX_ALLOWED} pessoas.</Paragraph>}
            {shown.length
                ? (
                    <div className={cl("server-people")}>
                        {shown.map(({ id, name, username, friend }) => {
                            const on = marked.has(id);
                            return (
                                <label key={id} className={cl("server-person")} title={username && username !== name ? `${name} (${username})` : name}>
                                    <Avatar userId={id} />
                                    <span className={cl("server-person-name")}>{name}</span>
                                    {!friend && <span className={cl("server-person-note")}>(não é mais seu amigo)</span>}
                                    <input type="checkbox" checked={on} disabled={full && !on} onChange={() => list.toggle({ id, nome: name }, !on)} />
                                </label>
                            );
                        })}
                    </div>
                )
                : <Paragraph>Nenhum amigo encontrado.</Paragraph>}
        </>
    );
}

export function LiveServerSection() {
    const address = settings.use(["liveServerAddress"]).liveServerAddress.trim();
    // o do tunel de teste nao tem conta nem lista
    if (parseServerAddress(address)?.kind !== "relay") return null;
    // outro endereço é outro servidor: a tela começa do zero
    return <div className={cl("server")}><ServerList key={address} address={address} /></div>;
}

/** O que settings.ts entrega ao Vencord (OptionType.COMPONENT chama a função direto, sem JSX). */
export function liveServerListElement() {
    return <LiveServerSection />;
}
