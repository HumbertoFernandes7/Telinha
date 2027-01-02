/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./ui/styles.css";

import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { copyToClipboard } from "@utils/clipboard";
import definePlugin, { type Plugin } from "@utils/types";
import { showToast } from "@webpack/common";

import { startSession, stopSession } from "./actions";
import { av1FlagDiagnostics, refreshAv1Flag, startAv1Flag } from "./core/av1Flag";
import { captureBoostDiagnostics, refreshGpuCapture, startCaptureBoost } from "./core/captureBoost";
import { setDiagnosticsSource } from "./core/diagShare";
import { hwAccelDiagnostics } from "./core/hwAccel";
import { localIdentityDiagnostics } from "./core/identity";
import { liveWeightDiagnostics } from "./core/liveWeight";
import { refreshScreenAudioChromium, screenAudioChromiumDiagnostics } from "./core/screenAudioChromium";
import { setServerLinkOpener } from "./core/server/availability";
import { openChannelLink, setRendezvous } from "./core/server/channel";
import { openTunnelLink } from "./core/server/link";
import { serverLiveDiagnostics } from "./core/server/live";
import { meetByRelays } from "./core/server/relays";
import { startUsageReports, stopUsageReports } from "./core/server/usage";
import { peerIdentityDiagnostics } from "./core/session";
import { stuckEncoderDiagnostics } from "./core/stuckEncoder";
import { refreshUpdateLog, refreshUpdateStatus, startUpdateChecks, stopUpdateChecks, updateDiagnostics } from "./core/update";
import { migrateAccessSettings, migrateCodecSettings, migrateGpuCaptureSettings, migrateGpuPrioritySettings, migrateQualitySettings, settings } from "./settings";
import { formatDiagnostics } from "./store";
import { callViewPatches, renderCallTileStream, stopCallView, TrayVolume } from "./ui/callView";
import { runAction } from "./ui/common";
import { DiagShareSection } from "./ui/DiagShareUI";
import { IdentitySection } from "./ui/IdentityUI";
import { panelJsx, settingsCogJsx, voiceUserIconsJsx } from "./ui/jsxShims";
import { renderToolboxActions, setSettingsMenuPlugin, userContextMenuPatch } from "./ui/menus";
import { startNotices, stopNotices } from "./ui/notices";
import { startSounds, stopSounds } from "./ui/sounds";
import { StuckEncoderSection } from "./ui/StuckEncoderSection";
import { startUpdateNotices, stopUpdateNotices } from "./ui/updateNotice";
import { UpdateSection } from "./ui/UpdateSection";
import { closeAllViewers } from "./ui/viewerWindows";
import { formatVoiceTagDiagnostics } from "./ui/VoiceUserTag";

/** Identity state for the diagnostics (configured, authorized, per-peer verdicts and recent failures). Never tokens or IPs. */
function identityDiagnostics(): string {
    try {
        return [localIdentityDiagnostics(), peerIdentityDiagnostics()].filter(Boolean).join("\n");
    } catch (e) {
        return `identidade: diagnóstico indisponível (${e instanceof Error ? e.message : String(e)})`;
    }
}

/**
 * The "Copiar diagnóstico" text, in two steps: refresh (fresh version/update status and the last update lines of
 * main.log, asked from the main process), then format. Also what core/diagShare.ts sends to a friend who asked for it.
 */
const diagnostics = {
    refresh: () => Promise.all([refreshUpdateStatus(), refreshUpdateLog(), refreshGpuCapture(), refreshAv1Flag(), refreshScreenAudioChromium()]).catch(() => null),
    format: () => `${formatDiagnostics()}\n${updateDiagnostics()}\n${identityDiagnostics()}\n${stuckEncoderDiagnostics()}\n${av1FlagDiagnostics()}\n${screenAudioChromiumDiagnostics()}\n${hwAccelDiagnostics()}\n${captureBoostDiagnostics()}`
        + `\n${liveWeightDiagnostics()}${serverLiveDiagnostics()}\n\n${formatVoiceTagDiagnostics()}`
};

function copyDiagnostics() {
    diagnostics.refresh()
        .then(() => copyToClipboard(diagnostics.format()))
        .then(
            () => showToast({ text: "Diagnóstico do Telinha copiado", variant: "success" }),
            () => showToast({ text: "Não consegui copiar o diagnóstico", variant: "critical" })
        );
}

function SettingsAbout() {
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
            <Paragraph>
                Numa call de voz, use "Transmitir com Telinha" logo abaixo do painel da conexão de voz (ou no menu do
                Vencord, na barra de título). Quem transmite pelo Telinha aparece com a etiqueta TELINHA na lista do canal
                de voz: clique nela para assistir aqui dentro do Discord, na tela da call (o botão "Abrir em janela" leva
                para uma janela própria). Todos na call precisam ter o Telinha.
            </Paragraph>
            <Button size="small" variant="secondary" onClick={copyDiagnostics}>
                Copiar diagnóstico
            </Button>
            <StuckEncoderSection />
            <DiagShareSection />
            <IdentitySection />
            <UpdateSection />
        </div>
    );
}

export default definePlugin({
    name: "Telinha",
    description: "Telinha: transmita a tela entre amigos na call, direto de PC para PC por padrão.",
    authors: [{ name: "Telinha", id: 0n }],
    settings,
    settingsAboutComponent: SettingsAbout,

    patches: [
        // Voice panel bar: rendered right above the account panel, i.e. right under the voice connection panel
        // (Voz conectada + camera/screen-share buttons). Same call site SpotifyControls wraps
        // (`\i.jsx)(AccountPanel,{...userTag:\i,occluded:`); we only swap the jsx callee, so its match still works
        // after ours, and ours also accepts the call after SpotifyControls' rewrite.
        {
            find: "#{intl::USER_PROFILE_ACCOUNT_POPOUT_BUTTON_A11Y_LABEL}",
            replacement: {
                match: /\i\.(jsxs?)(?=\)\((?:\i|Vencord\.Plugins\.plugins\["SpotifyControls"\]\.PanelWrapper),{[^}]*?userTag:\i,occluded:)/,
                replace: "$self.panelJsx.$1"
            }
        },
        // "TELINHA" tag in the voice channel member list (left sidebar), right before the mute/deafen/"AO VIVO"
        // icons. The find is Discord's VoiceUser row module (the same one RoleColorEverywhere patches). The row ends
        // with `(0,r.jsx)(VoiceUserIcons,{disabled:…,...rowProps,isHovered:…})`, the only call that gets isHovered;
        // we swap that call's jsx callee for a shim that reads user/collapsed from the props it already receives and
        // renders the tag before the icons. Props and children stay untouched, so RoleColorEverywhere's name patch
        // matches whichever plugin is patched first.
        // (The previous match grabbed the nearest jsx call before GUEST_NAME_SUFFIX, which in real Discord code is
        // the guest suffix <span> itself, rendered only for guest users: the tag never showed for anyone else.)
        {
            find: "#{intl::GUEST_NAME_SUFFIX})]",
            replacement: {
                match: /\i\.(jsxs?)(?=\)\(\i,{[^{}]{0,120}?isHovered:)/,
                replace: "$self.voiceUserIconsJsx.$1"
            }
        },
        // Assistir dentro da tela da call (tiles dos participantes); detalhes em ui/callView/patches.ts
        ...callViewPatches,
        // Engrenagem do painel da conta (mesmo modulo da barra, la em cima): o clique abre o menu com as configuracoes do
        // Discord e as do Telinha (ui/menus.tsx). So muda a funcao jsx: o botao direito e as outras props seguem do Discord.
        // Trecho real (build 700817; cduTBL = USER_SETTINGS, o nome do botao, so aparece nesta chamada):
        //   (0,i.jsx)(rk.A,{ref:_,tooltipText:t,tooltipPositionKey:n,onClick:h,onContextMenu:l,
        //   "aria-label":eq.intl.string(eq.t.cduTBL),icon:(0,i.jsx)(p,{...}),...m.events,plated:null!=c})
        {
            find: "#{intl::USER_PROFILE_ACCOUNT_POPOUT_BUTTON_A11Y_LABEL}",
            replacement: {
                match: /\i\.(jsxs?)(?=\)\(\i(?:\.\i)?,{[^{}]*?onClick:[^{}]*?#{intl::USER_SETTINGS}\))/,
                replace: "$self.settingsCogJsx.$1"
            }
        }
    ],

    contextMenus: {
        "user-context": userContextMenuPatch
    },

    toolboxActions: renderToolboxActions,

    start(this: Plugin) {
        // a engrenagem do painel da conta passa a oferecer as configuracoes do Telinha
        setSettingsMenuPlugin(this);
        // v0.1.0 → v0.2.0: "Aprovar quem vai assistir" vira "Quem pode assistir (padrão)"
        migrateAccessSettings();
        // ate a v0.3.x: "Qualidade padrão" vira "Resolução padrão" + "FPS padrão"
        migrateQualitySettings();
        // "Formato de vídeo": o VP8 saiu da lista (processador, como o VP9); quem o tinha passa a VP9
        migrateCodecSettings();
        // "Prioridade da captura na placa de vídeo": o liga/desliga virou Desligada / Alta / Tempo real (o padrao)
        migrateGpuPrioritySettings();
        // "Captura pela placa de vídeo": ligada por padrao (uma vez); o startCaptureBoost abaixo grava o arquivo do loader
        migrateGpuCaptureSettings();
        // "Compartilhar diagnóstico": a friend who asks gets the same text as "Copiar diagnóstico"
        setDiagnosticsSource(diagnostics);
        // "Enviar por": o seletor de fonte e a live pelo servidor falam com ele por aqui
        setRendezvous(meetByRelays);
        setServerLinkOpener(address => openTunnelLink(address) ?? openChannelLink(address));
        startNotices();
        startSounds();
        startUpdateNotices();
        startUpdateChecks();
        startUsageReports();
        // "Captura pela placa de vídeo": o arquivo que o loader le na proxima partida volta a bater com a opcao
        void startCaptureBoost();
        // AV1 fixado: o core/codec.ts fica sabendo se o WebRtcAV1HWEncode ligou nesta partida, e o arquivo volta a bater
        void startAv1Flag();
        void refreshScreenAudioChromium();
        runAction("startSession", () => startSession(), () => { });
    },

    stop() {
        setSettingsMenuPlugin(null);
        stopUsageReports();
        stopUpdateChecks();
        stopUpdateNotices();
        stopNotices();
        stopSounds();
        closeAllViewers();
        stopCallView();
        runAction("stopSession", () => stopSession(), () => { });
    },

    panelJsx,
    voiceUserIconsJsx,
    settingsCogJsx,
    renderCallTileStream,
    TrayVolume
});
