/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// The Telinha bar in the bottom-left panels, right under Discord's voice connection panel (where its camera /
// screen-share buttons are) and above the account panel. Only shown while in a voice channel or streaming.
//
//   [ Transmitir com Telinha ]             idle
//   ● Ao vivo · 2 assistindo                streaming (click: who is watching → kick / switch source)
//   🔒 Com senha · Mudar  Copiar senha      "Quem pode assistir" of the live stream (click: change it)
//   Qualidade: 1080p · 60 fps  Mudar        quality of the live stream (click: modal with Resolução and FPS; picking one
//                                           captures the same source again; the 2K note and lock reason are in the modal)
//   Ana quer assistir  Permitir  Recusar    request waiting for approval ("Só quem eu aprovar", or unverified)
//   ⚠ Duas conexões dizem ser Ana…          suspicious identity (click: details)
//   720p60 · menor: processador             auto quality (current level; reason when lowered, full text in tooltip)
//   ⚠ <capture warning>                     black image / frozen window (clears itself)
//   [ Parar transmissão ]
//   ◉ Ana está transmitindo · Assistir      someone else streams (1 → opens it, 2+ → list)
//   Humberto liberou você no servidor…  Ligar  Agora não   a server owner allowed you (core/server/owner.ts; until answered)
//   Autorize o Telinha no Discord…  Autorizar ×   Discord identity not authorized (only with a Client ID)
//   ⚠ <last error>  ×                       core reported an error

import ErrorBoundary from "@components/ErrorBoundary";
import { changeStreamQuality, clearLastError, stopStreaming } from "@plugins/telinha/actions";
import { ACCESS_LABEL } from "@plugins/telinha/core/access";
import { qualityLabel } from "@plugins/telinha/core/quality/choice";
import { answerServerInvite, answerServerOffer, pendingServerInvite, pendingServerOffer } from "@plugins/telinha/core/server/owner";
import { settings } from "@plugins/telinha/settings";
import { useTelinhaState } from "@plugins/telinha/store";
import type { AccessMode, Quality, QualityReason } from "@plugins/telinha/types";
import { SelectedChannelStore, showToast, Tooltip, useRef, useState, useStateFromStores } from "@webpack/common";
import type { ReactNode } from "react";

import { copyStreamPassword, openAccessModal } from "./AccessPicker";
import {
    accessBadge, cl, displayName, findPeer, identityAlertBlocksAll, identityAlertText, logger, peerName, runAction, watchersLabel
} from "./common";
import { BroadcastIcon, CloseIcon, EyeIcon, StopIcon, WarningIcon } from "./icons";
import { IdentityBadge, IdentityBanner } from "./IdentityUI";
import { openQualityModal } from "./QualityPicker";
import { openSourcePicker } from "./SourcePickerModal";
import { openStreamersModal } from "./StreamersModal";
import { approveWithToast, declineWithToast, openViewersModal } from "./ViewersModal";
import { openViewer } from "./viewerWindows";

/** "Quem pode assistir" in the narrow bar (the full label is in the tooltip) */
const ACCESS_SHORT: Record<AccessMode, string> = {
    all: "todos da call",
    friends: "👥 só amigos",
    approval: "✋ com aprovação",
    password: "🔒 com senha"
};

const REASON_SHORT: Record<QualityReason, string> = {
    cpu: "processador",
    gpu: "placa de vídeo",
    upload: "seu upload",
    bandwidth: "conexão de quem assiste"
};

/**
 * "Qualidade: 1080p · 60 fps  Mudar" of the live stream: Mudar opens the modal with Resolução and FPS. Picking one captures
 * the same source again at the new quality (changeStreamQuality, like "Trocar" in the source picker): viewers keep
 * watching. A failure shows up as the bar's last error. `lock`: why it can't change right now (an H.264 hardware send
 * still starting, or a stuck one): the row is off, the reason in its tooltip.
 */
function LiveQuality({ quality, sizeNote, lock }: { quality: Quality; sizeNote?: string | null; lock?: string | null; }) {
    const [busy, setBusy] = useState(false);
    // live value: the modal calls the `change` captured when Mudar was clicked, whose `busy` state is already stale
    const running = useRef(false);

    const change = (next: Quality) => {
        if (running.current || lock || next === quality) return;
        running.current = true;
        setBusy(true);
        changeStreamQuality(next)
            .then(
                () => showToast({ text: `Telinha: transmitindo em ${qualityLabel(next)}`, variant: "success" }),
                e => logger.error("changeStreamQuality falhou", e)
            )
            .finally(() => {
                running.current = false;
                setBusy(false);
            });
    };

    return (
        <button
            className={cl("bar-row", "bar-quality-row")}
            title={lock ?? sizeNote ?? "Resolução e FPS da transmissão. Clique para mudar (quem assiste continua assistindo)."}
            disabled={busy || !!lock}
            onClick={() => openQualityModal(change)}
        >
            <span className={cl("bar-row-text")}>
                Qualidade: <strong>{qualityLabel(quality)}</strong>
            </span>
            <span className={cl("bar-row-action")}>Mudar</span>
        </button>
    );
}

/**
 * "Humberto liberou você no servidor de live dele  Ligar  Agora não": the address is already saved; Ligar turns the option
 * on (if it already is, there is only "Entendi"). The name is the verified account's, never what the message says.
 * Com o campo do endereço vazio vale o servidor do Telinha, e o de um amigo vira uma pergunta: "Usar o dele" ou "Agora não".
 */
function ServerInvite() {
    const { liveServer } = settings.use(["liveServer", "liveServerAddress", "liveServerInfo"]);
    const offer = pendingServerOffer();
    const owner = offer ?? pendingServerInvite();
    if (!owner) return null;

    const name = displayName(owner.id, owner.nome);
    return (
        <div
            className={cl("bar-request", "bar-invite")}
            role="status"
            title={offer
                ? `Hoje vale o servidor do Telinha. Com o de ${name}, a imagem passa pelo aparelho de ${name}, que consegue ver.`
                : `Aparece "Enviar por" na tela de transmitir. Pelo servidor, a imagem sai uma vez só do seu PC. O aparelho de ${name} repassa e consegue ver a imagem.`}
        >
            <span className={cl("bar-row-text")}>{name} liberou você {offer ? "no servidor dele." : "no servidor de live dele"}</span>
            {offer && <button className={cl("bar-request-btn", "bar-request-allow")} onClick={() => answerServerOffer(offer, true)}>Usar o dele</button>}
            {!offer && !liveServer && <button className={cl("bar-request-btn", "bar-request-allow")} onClick={() => settings.store.liveServer = true}>Ligar</button>}
            <button className={cl("bar-request-btn")} onClick={() => offer ? answerServerOffer(offer, false) : answerServerInvite()}>{offer || !liveServer ? "Agora não" : "Entendi"}</button>
        </div>
    );
}

function VoiceBarInner() {
    const inVoice = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId() != null);
    const state = useTelinhaState();

    if (!inVoice && !state.local) return null;

    const streamers = state.peers.filter(p => p.streaming);
    const { local } = state;

    let streamersRow: ReactNode = null;
    if (streamers.length) {
        const single = streamers.length === 1 ? streamers[0] : null;
        const text = single
            ? `${peerName(single)} está transmitindo`
            : `${streamers.length} transmissões ao vivo`;
        streamersRow = (
            <button
                className={cl("bar-row")}
                title={single
                    ? `Assistir pelo Telinha${accessBadge(single.stream?.access) ? ` (${accessBadge(single.stream?.access)})` : ""}`
                    : streamers.map(p => `${peerName(p)}${accessBadge(p.stream?.access) ? ` (${accessBadge(p.stream?.access)})` : ""}`).join(", ")}
                onClick={() => single ? openViewer(single.peerId) : openStreamersModal()}
            >
                <BroadcastIcon size={14} className={cl("bar-row-icon")} />
                <span className={cl("bar-row-text")}>{text}</span>
                <span className={cl("bar-row-action")}>{single ? (state.viewing[single.peerId] ? "Abrir" : "Assistir") : "Ver"}</span>
            </button>
        );
    }

    return (
        <div className={cl("bar")}>
            {local && (
                <Tooltip text={local.viewers.length ? `Assistindo: ${local.viewers.map(id => peerName(findPeer(state, id))).join(", ")}` : "Ninguém abriu a sua transmissão ainda"}>
                    {props => (
                        <button
                            {...props}
                            className={cl("bar-row", "bar-status")}
                            onClick={() => {
                                props.onClick();
                                openViewersModal();
                            }}
                        >
                            <span className={cl("bar-live-dot")} />
                            <span className={cl("bar-row-text")}>Ao vivo · {watchersLabel(local.viewers.length)}</span>
                            <EyeIcon size={14} className={cl("bar-row-icon")} />
                            <span className={cl("bar-row-count")}>{local.viewers.length}</span>
                        </button>
                    )}
                </Tooltip>
            )}

            {local && (
                <div className={cl("bar-access")}>
                    <button
                        className={cl("bar-row", "bar-access-row")}
                        title={`Quem pode assistir: ${ACCESS_LABEL[local.access]}. Clique para mudar (vale para os próximos pedidos; quem já assiste continua).`}
                        onClick={openAccessModal}
                    >
                        <span className={cl("bar-row-text")}>
                            Quem assiste: <strong>{ACCESS_SHORT[local.access]}</strong>
                        </span>
                        <span className={cl("bar-row-action")}>Mudar</span>
                    </button>
                    {local.access === "password" && (
                        <button className={cl("bar-request-btn")} title="Copiar a senha desta transmissão" onClick={copyStreamPassword}>Copiar senha</button>
                    )}
                </div>
            )}

            {local && <LiveQuality quality={local.quality} sizeNote={local.sizeNote} lock={local.qualityLock} />}

            {local?.pendingViewers?.map(p => {
                const name = displayName(p.discordUserId, p.username);
                const unverified = p.identity === "unverified" ? " Não verificado: não provou ser essa conta do Discord." : "";
                return (
                    <div key={p.peerId} className={cl("bar-request")} role="alert" title={`${name} quer assistir sua transmissão (recusado sozinho em 60 s).${unverified}`}>
                        <span className={cl("bar-row-text")}>{name} quer assistir</span>
                        <IdentityBadge identity={p.identity} compact />
                        <button className={cl("bar-request-btn", "bar-request-allow")} onClick={() => approveWithToast(p.peerId, name)}>Permitir</button>
                        <button className={cl("bar-request-btn")} onClick={() => declineWithToast(p.peerId, name)}>Recusar</button>
                    </div>
                );
            })}

            {state.identityAlerts?.map(a => {
                const text = `${identityAlertText(a)}${local && identityAlertBlocksAll(a) ? ". Nenhuma recebe sua transmissão." : ""}`;
                return (
                    <button
                        key={a.discordUserId + (a.self ? ":self" : a.kind ? `:${a.kind}` : "")}
                        className={cl("bar-row", "bar-error", "bar-wrap")}
                        role="alert"
                        title={text}
                        onClick={() => local ? openViewersModal() : openStreamersModal()}
                    >
                        <WarningIcon size={14} className={cl("bar-row-icon")} />
                        <span className={cl("bar-row-text")}>{text}</span>
                    </button>
                );
            })}

            {local?.autoQuality && (local.autoQuality.reason || local.autoQuality.current !== local.quality) && (
                <div
                    className={cl("bar-info", "bar-info-lowered")}
                    title={local.autoQuality.reasonText ?? "Qualidade automática: abaixo do escolhido"}
                >
                    <span className={cl("bar-row-text")}>
                        Agora: {qualityLabel(local.autoQuality.current)}
                        {local.autoQuality.reason && ` · menor: ${REASON_SHORT[local.autoQuality.reason]}`}
                    </span>
                </div>
            )}

            {local?.captureWarning && (
                <div className={cl("bar-error", "bar-wrap")} role="status" title={local.captureWarning}>
                    <WarningIcon size={14} className={cl("bar-row-icon")} />
                    <span className={cl("bar-row-text")}>{local.captureWarning}</span>
                </div>
            )}

            {local
                ? (
                    <button className={cl("bar-main", "bar-main-live")} onClick={() => runAction("stopStreaming", () => stopStreaming())}>
                        <StopIcon size={14} />
                        <span className={cl("bar-label")}>Parar transmissão</span>
                    </button>
                )
                : (
                    <button className={cl("bar-main")} onClick={openSourcePicker}>
                        <BroadcastIcon size={16} />
                        <span className={cl("bar-label")}>Transmitir com Telinha</span>
                    </button>
                )}

            {streamersRow}

            <ServerInvite />

            <IdentityBanner />

            {state.lastError && (
                <div className={cl("bar-error")} title={state.lastError}>
                    <WarningIcon size={14} className={cl("bar-row-icon")} />
                    <span className={cl("bar-row-text")}>{state.lastError}</span>
                    <button className={cl("bar-error-close")} aria-label="Dispensar aviso" title="Dispensar aviso" onClick={() => runAction("clearLastError", () => clearLastError())}>
                        <CloseIcon size={12} />
                    </button>
                </div>
            )}
        </div>
    );
}

export const VoiceBar = ErrorBoundary.wrap(VoiceBarInner, { noop: true, displayName: "TelinhaVoiceBar" });
