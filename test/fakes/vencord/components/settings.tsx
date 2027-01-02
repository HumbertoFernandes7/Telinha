/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Fake `@components/settings`: openPluginModal (the plugin's page, as in Vencord > Plugins) opens a fake modal titled with
// the plugin's name. Replace pluginModalImpl.open to make it fail.

import { Modal, openModal } from "@webpack/common";

export const pluginModalImpl = {
    open(plugin: { name: string; }) {
        openModal(props => <Modal {...props} title={plugin.name} />);
    }
};

export function openPluginModal(plugin: { name: string; }) {
    pluginModalImpl.open(plugin);
}
