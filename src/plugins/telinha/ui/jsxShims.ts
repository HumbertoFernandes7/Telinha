/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// These Discord patches don't rewrite the props or children of the element they decorate: they only swap the jsx
// function (`(0,r.jsx)(X,{...})` → `(0,$self.panelJsx.jsx)(X,{...})`) for one of these shims, which renders the
// original element unchanged plus a sibling (or, for the settings cog, with our click). Keeping the call's arguments
// untouched is what lets other plugins' patches on the same modules (SpotifyControls on the account panel,
// RoleColorEverywhere on voice user names) still match, whichever plugin is patched first.

import { React } from "@webpack/common";
import type { ElementType, Key, MouseEvent, ReactElement } from "react";

import { openSettingsMenu } from "./menus";
import { VoiceBar } from "./VoiceBar";
import { noteVoiceRowRender, VoiceUserTag } from "./VoiceUserTag";

type JsxFn = (type: ElementType, props: Record<string, unknown>, key?: Key) => ReactElement;

interface JsxRuntime {
    jsx: JsxFn;
    jsxs: JsxFn;
}

function withSibling(type: ElementType, props: Record<string, unknown>, key: Key | undefined, sibling: ReactElement, siblingFirst: boolean) {
    const original = React.createElement(type, props);
    return React.createElement(
        React.Fragment,
        key == null ? null : { key },
        ...(siblingFirst ? [sibling, original] : [original, sibling])
    );
}

/** Account panel: renders the Telinha bar right above it (i.e. right under the voice connection panel) */
export const panelJsx: JsxRuntime = {
    jsx: (type, props, key) => withSibling(type, props, key, React.createElement(VoiceBar), true),
    jsxs: (type, props, key) => withSibling(type, props, key, React.createElement(VoiceBar), true)
};

function voiceUserIcons(type: ElementType, props: Record<string, unknown>, key?: Key) {
    // VoiceUserIcons gets the whole row's props: user (Discord User), collapsed (avatars-only list), ...
    const id = (props?.user as { id?: unknown; } | null | undefined)?.id;
    const userId = typeof id === "string" && id ? id : undefined;
    noteVoiceRowRender(userId);
    if (!userId) return React.createElement(type, key == null ? props : { ...props, key });

    const tag = React.createElement(VoiceUserTag, { userId, collapsed: props.collapsed === true });
    return withSibling(type, props, key, tag, true);
}

/** Voice channel user row: renders the Telinha tag right before the row's mute/deafen/"AO VIVO" icons */
export const voiceUserIconsJsx: JsxRuntime = {
    jsx: voiceUserIcons,
    jsxs: voiceUserIcons
};

function settingsCog(type: ElementType, props: Record<string, unknown>, key?: Key) {
    const { onClick } = props;
    const next = typeof onClick === "function"
        ? { ...props, onClick: (event: MouseEvent<HTMLElement>) => openSettingsMenu(event, () => onClick(event)) }
        : props;
    return React.createElement(type, key == null ? next : { ...next, key });
}

/** Settings cog of the account panel: a click (or Enter/Space) asks which settings to open; right-click stays Discord's */
export const settingsCogJsx: JsxRuntime = {
    jsx: settingsCog,
    jsxs: settingsCog
};
