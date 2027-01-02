/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Vencord toolbox entries (always-available fallback for the voice panel bar), the user context menu item
// (right-click a friend in the voice channel → watch their Telinha stream) and the menu of the settings cog
// (Discord's settings or Telinha's).

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import ErrorBoundary from "@components/ErrorBoundary";
import { openPluginModal } from "@components/settings";
import { findPeerByDiscordId, stopStreaming } from "@plugins/telinha/actions";
import { getState, useTelinhaState } from "@plugins/telinha/store";
import type { Plugin } from "@utils/types";
import type { User } from "@vencord/discord-types";
import { ContextMenuApi, Menu, SelectedChannelStore, useStateFromStores } from "@webpack/common";
import type { MouseEvent } from "react";

import { currentUserId, peerName, runAction, watchersLabel } from "./common";
import { BroadcastIcon } from "./icons";
import { openSourcePicker } from "./SourcePickerModal";
import { openStreamersModal } from "./StreamersModal";
import { kickWithToast, openViewersModal } from "./ViewersModal";
import { openViewer } from "./viewerWindows";

const MenuBroadcastIcon = () => <BroadcastIcon size={18} />;

/** plugin.toolboxActions: called by VencordToolbox while rendering its menu, so hooks are fine here */
export function renderToolboxActions() {
    const state = useTelinhaState();
    const inVoice = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId() != null);
    const streamers = state.peers.filter(p => p.streaming).length;

    const items = state.local
        ? [
            <Menu.MenuItem
                id="vc-telinha-stop"
                key="vc-telinha-stop"
                label={`Parar transmissão (${watchersLabel(state.local.viewers.length)})`}
                action={() => runAction("stopStreaming", () => stopStreaming())}
            />,
            <Menu.MenuItem
                id="vc-telinha-viewers"
                key="vc-telinha-viewers"
                label="Quem está assistindo"
                action={openViewersModal}
            />,
            <Menu.MenuItem
                id="vc-telinha-switch"
                key="vc-telinha-switch"
                label="Trocar tela ou janela"
                action={openSourcePicker}
            />
        ]
        : [
            <Menu.MenuItem
                id="vc-telinha-start"
                key="vc-telinha-start"
                label={inVoice ? "Transmitir com Telinha" : "Transmitir com Telinha (entre numa call)"}
                action={openSourcePicker}
            />
        ];

    items.push(
        <Menu.MenuItem
            id="vc-telinha-streamers"
            key="vc-telinha-streamers"
            label={streamers ? `Quem está transmitindo (${streamers})` : "Quem está transmitindo"}
            action={openStreamersModal}
        />
    );
    return items;
}

export const userContextMenuPatch: NavContextMenuPatchCallback = (children, { user }: { user?: User; }) => {
    if (!user) return;

    const state = getState();
    if (user.id === currentUserId()) {
        if (!state.local) return;
        children.push(
            <Menu.MenuGroup>
                <Menu.MenuItem
                    id="vc-telinha-stop"
                    label="Parar transmissão Telinha"
                    icon={MenuBroadcastIcon}
                    action={() => runAction("stopStreaming", () => stopStreaming())}
                />
            </Menu.MenuGroup>
        );
        return;
    }

    const peer = findPeerByDiscordId(user.id);
    // quem diz ser essa pessoa e esta recebendo a sua transmissao (pode haver mais de uma conexao)
    const watchingMe = state.local ? state.peers.filter(p => p.discordUserId === user.id && state.local!.viewers.includes(p.peerId)) : [];
    if (!peer?.streaming && !watchingMe.length) return;

    children.push(
        <Menu.MenuGroup>
            {peer?.streaming && (
                <Menu.MenuItem
                    id="vc-telinha-watch"
                    label={state.viewing[peer.peerId] ? "Abrir transmissão Telinha" : "Assistir transmissão Telinha"}
                    icon={MenuBroadcastIcon}
                    action={() => openViewer(peer.peerId)}
                />
            )}
            {watchingMe.length > 0 && (
                <Menu.MenuItem
                    id="vc-telinha-kick"
                    label="Expulsar da sua transmissão Telinha"
                    color="danger"
                    action={() => kickWithToast(watchingMe[0].peerId, peerName(watchingMe[0]))}
                />
            )}
        </Menu.MenuGroup>
    );
};

/** O plugin enquanto esta ligado (e a pagina dele que o menu abre); parado, a engrenagem volta a ser so a do Discord */
let runningPlugin: Plugin | null = null;

export function setSettingsMenuPlugin(plugin: Plugin | null) {
    runningPlugin = plugin;
}

/** Clique na engrenagem do painel da conta. `openDiscord` e o clique original: se algo falhar, e ele que roda. */
export function openSettingsMenu(event: MouseEvent<HTMLElement>, openDiscord: () => void) {
    const plugin = runningPlugin;
    if (!plugin) return openDiscord();

    const openTelinha = () => runAction("openPluginModal", () => openPluginModal(plugin), openDiscord);
    const onMenuError = () => {
        ContextMenuApi.closeContextMenu();
        openDiscord();
    };

    runAction("openSettingsMenu", () => {
        // o Discord abre o menu no ponto do evento (o do teclado vem sem ponto): logo acima da engrenagem
        const { left, top } = event.currentTarget.getBoundingClientRect();
        const anchored = Object.assign(event, { pageX: left, pageY: top - 8 });
        // position/align: o Discord usa nos menus dele, faltam nos tipos do Vencord
        const options: object = { position: "top", align: "left" };

        ContextMenuApi.openContextMenu(anchored, () => (
            <ErrorBoundary noop onError={onMenuError}>
                <Menu.Menu navId="vc-telinha-settings" onClose={ContextMenuApi.closeContextMenu} aria-label="Configurações">
                    <Menu.MenuItem id="vc-telinha-settings-discord" label="Configurações do Discord" action={openDiscord} />
                    <Menu.MenuItem id="vc-telinha-settings-telinha" label="Configurações do Telinha" action={openTelinha} />
                </Menu.Menu>
            </ErrorBoundary>
        ), options);
    }, openDiscord);
}
