/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { FormSwitch } from "@components/FormSwitch";
import { Paragraph } from "@components/Paragraph";
import { clearLastError, getScreenAudioStatus, isPipeWireSource, listSources, noGpuSendText, recaptureLock, screenAudioSupported, startStreaming, stopStreaming } from "@plugins/telinha/actions";
import { discordHwAccelSetting } from "@plugins/telinha/core/hwAccel";
import { fullGoesDirect } from "@plugins/telinha/core/programCapture";
import { HINT_2K, qualityOf, splitQuality } from "@plugins/telinha/core/quality/choice";
import { onScreenAudioHelperProblem, refreshScreenAudioChromium, type ScreenAudioChromium, screenAudioFlagState } from "@plugins/telinha/core/screenAudioChromium";
import { askAvailability, openServerLink, type ServerAnswer, serverProblem, serverStartError, type ServerVia } from "@plugins/telinha/core/server/availability";
import { ServerError } from "@plugins/telinha/core/server/types";
import { settings } from "@plugins/telinha/settings";
import { getState, useTelinhaState } from "@plugins/telinha/store";
import type { AccessMode, CaptureSource, FrameRate, Quality, Resolution } from "@plugins/telinha/types";
import { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, Select, showToast, useEffect, useRef, useState } from "@webpack/common";

import { AccessPicker, accessReady } from "./AccessPicker";
import { cl, defaultAccess, defaultQuality, errorText, FPS_OPTIONS, inVoiceChannel, logger, rememberChoices, RESOLUTION_OPTIONS, shareAudioByDefault } from "./common";
import { EnableHwAccelButton } from "./WatchGate";

type Kind = CaptureSource["kind"];

const HWACCEL_OFF_TEXT = "A aceleração de hardware do Discord está desligada: sem ela, o Telinha não transmite. Ligue-a para escolher o que transmitir.";
const WINDOW_AUDIO_NOTE = "Envia junto o som do aplicativo dessa janela.";
const CHROMIUM_AUDIO_NOTE = "Vai todo o som do PC, menos o do Discord (seus amigos não ouvem a própria voz). O som sai pelo próprio Discord.";
const SCREEN_AUDIO_NOTE = "Vai todo o som do PC, menos o do Discord (seus amigos não ouvem a própria voz).";
const PIPEWIRE_AUDIO_NOTE = "Vai todo o som do PC, menos o do Discord (seus amigos não ouvem a própria voz), mesmo escolhendo uma janela.";
const SCREEN_AUDIO_CHECKING = "Verificando se este PC consegue compartilhar o som da tela inteira…";
/** o transitionState do modal na animacao de fechar (4 = outro modal por cima: nao fechou) */
const EXITING = 2;

type ScreenAudioState = Awaited<ReturnType<typeof getScreenAudioStatus>>;

function SourceCard({ source, selected, onSelect, onConfirm }: {
    source: CaptureSource;
    selected: boolean;
    onSelect(): void;
    onConfirm(): void;
}) {
    return (
        <button
            className={cl("source", selected && "source-selected")}
            title={source.name}
            aria-pressed={selected}
            onClick={onSelect}
            onDoubleClick={onConfirm}
        >
            <div className={cl("thumb")}>
                {source.thumbnail
                    ? <img src={source.thumbnail} alt="" draggable={false} />
                    : <span className={cl("thumb-empty")}>Sem prévia</span>}
            </div>
            <span className={cl("source-name")}>{source.name || (source.kind === "screen" ? "Tela" : "Janela sem título")}</span>
        </button>
    );
}

function SourcePickerModal({ modalProps, switching, initialQuality }: { modalProps: RenderModalProps; switching: boolean; initialQuality: Quality; }) {
    const [sources, setSources] = useState<CaptureSource[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [tab, setTab] = useState<Kind>("window");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    // Resolução x FPS, como no Discord (trocando de fonte, vem a da transmissao no ar)
    const [resolution, setResolution] = useState<Resolution>(() => splitQuality(initialQuality).resolution);
    const [fps, setFps] = useState<FrameRate>(() => splitQuality(initialQuality).fps);
    const [audio, setAudio] = useState(shareAudioByDefault);
    // "Quem pode assistir": so ao comecar (trocando de fonte, o modo atual continua; muda-se pela barra do Telinha).
    // A senha nunca vem preenchida: digitada ou gerada a cada transmissao, nunca salva.
    const [access, setAccess] = useState<AccessMode>(defaultAccess);
    const [password, setPassword] = useState("");
    const [starting, setStarting] = useState(false);
    const [startError, setStartError] = useState<string | null>(null);
    // null = ainda verificando; so a tela inteira depende disso (janela usa o som do proprio processo)
    const [screenAudio, setScreenAudio] = useState<ScreenAudioState | null>(null);
    // o som da tela pelo proprio Chromium do Discord (core/screenAudioChromium.ts); null = ainda verificando
    const [chromium, setChromium] = useState<ScreenAudioChromium | null>(null);
    // "Enviar por": perguntado ao abrir, sem segurar a tela, e de novo quando o servidor avisa que mudou (e no "Atualizar
    // lista", se nao deu), sempre no mesmo cano; null = o campo nao existe (com a live no ar, ela continua pelo caminho em
    // que comecou)
    const [serverLink] = useState(() => switching ? null : openServerLink(settings.store.liveServer, settings.store.liveServerAddress));
    const [serverAnswer, setServerAnswer] = useState(() => serverLink && askAvailability(serverLink));
    const [availability, setAvailability] = useState<ServerAnswer | "checking">("checking");
    const [via, setVia] = useState<ServerVia>(() => settings.store.liveServerInfo?.via === "server" ? "server" : "direct");
    const closed = useRef(false);
    /** uma live nova esta abrindo pelo servidor */
    const serverStarting = useRef(false);

    // fechar a tela desiste da live nova que ainda esta abrindo pelo servidor; a direta segue, e vai ao ar. O Discord so
    // desmonta depois da animacao de fechar
    const leave = () => {
        closed.current = true;
        if (!serverStarting.current) return;
        serverStarting.current = false;
        stopStreaming();
    };

    const load = async (first = false) => {
        setLoading(true);
        setLoadError(null);
        try {
            // listSources() resolves [] on failure and puts the reason in lastError
            const list = await listSources();
            setSources(list);
            if (!list.length) setLoadError(getState().lastError);
            if (first && !list.some(s => s.kind === "window")) setTab("screen");
            setSelectedId(id => list.some(s => s.id === id) ? id : null);
        } catch (e) {
            logger.error("listSources falhou", e);
            setLoadError(errorText(e));
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => void load(true), []);

    useEffect(() => {
        let old = false;
        void serverAnswer?.then(answer => {
            if (!old) setAvailability(answer);
        });
        return () => {
            old = true;
        };
    }, [serverAnswer]);

    useEffect(() => {
        // o aviso nao diz de quem e a live: pergunta, e a resposta de antes fica na tela ate a nova chegar
        serverLink?.onNotice(n => {
            if (n.que === "mudou") setServerAnswer(askAvailability(serverLink));
        });
        return () => {
            leave();
            serverLink?.close();
        };
    }, []);

    // o Esc fecha sem passar pelo `close`
    const exiting = modalProps.transitionState === EXITING;
    useEffect(() => {
        if (exiting) leave();
    }, [exiting]);

    useEffect(() => {
        let cancelled = false;
        getScreenAudioStatus()
            .catch((e): ScreenAudioState => ({ available: false, reason: errorText(e) }))
            .then(status => {
                if (!cancelled) setScreenAudio(status);
                // a sonda do ajudante falhou por bloqueio/ausencia: liga o pedido do som pelo Chromium (uma vez; avisa)
                if (status.helperProblem) void onScreenAudioHelperProblem(status.helperProblem);
            });
        void refreshScreenAudioChromium().then(status => {
            if (!cancelled) setChromium(status ?? { available: false, reason: "" });
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const screens = sources?.filter(s => s.kind === "screen") ?? [];
    const windows = sources?.filter(s => s.kind === "window") ?? [];
    const visible = tab === "screen" ? screens : windows;
    const selected = sources?.find(s => s.id === selectedId) ?? null;

    // Linux (fonte do PipeWire): o som e o do PC sem o Discord, como na tela inteira, mesmo escolhendo uma janela
    const pipeWire = (selected ? [selected] : sources ?? []).some(s => isPipeWireSource(s.id));
    const audioKind: Kind = pipeWire ? "screen" : selected?.kind ?? tab;
    const chromiumReady = chromium?.available === true;
    const screenAudioReady = screenAudioSupported && (screenAudio?.available === true || chromiumReady);
    const audioUnavailable = audioKind === "screen" && !screenAudioReady;
    let audioDescription = WINDOW_AUDIO_NOTE;
    if (audioKind === "screen") {
        if (screenAudioReady) audioDescription = pipeWire ? PIPEWIRE_AUDIO_NOTE : chromiumReady ? CHROMIUM_AUDIO_NOTE : SCREEN_AUDIO_NOTE;
        else if (!screenAudio || !chromium) audioDescription = SCREEN_AUDIO_CHECKING;
        else {
            // pedido salvo (ou aplicado sem passar na trava): o motivo do Chromium ("reabra o Discord"); senao, o do ajudante
            const flag = screenAudioFlagState();
            const chromiumWanted = !!flag && (flag.saved || flag.requested) && !!chromium.reason;
            const why = chromiumWanted ? chromium.reason : screenAudio.reason || "o ajudante de áudio não está disponível";
            audioDescription = `Sem som na tela inteira: ${why}. A tela vai só com imagem.`;
        }
    }

    const ready = switching || accessReady(access, password);
    // no ar: capturar de novo agora pode desmontar um envio H.264 da placa que ainda nao mandou video (ou, so mudando a
    // qualidade da mesma fonte, um travado); o mesmo bloqueio do startStreaming e da barra
    const live = useTelinhaState().local;
    const lockFor = (source: CaptureSource | null) => switching && live && source ? recaptureLock(live.qualityLock, source.id === live.source.id) : null;
    const lock = lockFor(selected);

    // cheio, mas com a opcao que manda direto deste PC quem nao coube: pode ser escolhido
    const serverFull = fullGoesDirect(availability);
    const serverDown = availability instanceof ServerError && !serverFull;
    const shownVia: ServerVia = serverAnswer && !serverDown ? via : "direct";
    let viaHint: string | null = null;
    if (availability === "checking") viaHint = "Conferindo o servidor…";
    else if (serverDown) viaHint = serverProblem(availability);
    else if (shownVia === "server" && serverFull) viaHint = "Servidor cheio: esta live vai direto do seu PC.";
    else if (shownVia === "server") {
        const owner = settings.store.liveServerInfo?.dono?.nome;
        viaHint = `A imagem sai uma vez do seu PC e passa pelo servidor${owner ? ` de ${owner}` : ""}.`;
    }

    const refresh = () => {
        // o que impedia pode ter passado com a tela aberta
        if (serverLink && (serverDown || serverFull)) {
            setAvailability("checking");
            setServerAnswer(askAvailability(serverLink));
        }
        void load();
    };

    const close = () => {
        leave();
        modalProps.onClose();
    };

    const start = async (source = selected) => {
        const clickedAt = performance.now();
        if (!source || starting) return;
        const blocked = lockFor(source);
        if (blocked) {
            setStartError(blocked);
            return;
        }
        if (!ready) {
            setStartError("Digite ou gere uma senha para esta transmissão.");
            return;
        }
        setStarting(true);
        setStartError(null);
        let byServer = shownVia === "server" && !serverFull;
        try {
            // so o caminho pelo servidor espera: no direto, a captura tem que sair do proprio clique
            if (byServer) {
                const answer = await serverAnswer!;
                if (closed.current) return;
                if (fullGoesDirect(answer)) byServer = false;
                else if (answer !== "free") throw new Error(serverStartError(answer));
            }
            serverStarting.current = byServer && !getState().local;
            const went = await startStreaming({
                source,
                quality: qualityOf(resolution, fps),
                withAudio: audio && ((source.kind !== "screen" && !isPipeWireSource(source.id)) || screenAudioReady),
                ...(switching ? {} : { access, ...(access === "password" ? { password } : {}) }),
                ...(shownVia === "server" ? { via: byServer ? "server" : "full" } : {}),
                clickedAt
            });
            serverStarting.current = false;
            // lembrada so quando da para escolher: com o servidor ocupado ou mudo, o "Direto" nao foi escolha
            if (shownVia === "server" || availability === "free" || serverFull) settings.store.liveServerInfo = { ...settings.plain.liveServerInfo, via: shownVia };
            rememberChoices({ resolution, fps, audio, ...(switching ? {} : { access }) });
            modalProps.onClose();
            const started = byServer && went !== "direct" ? "Telinha: transmissão iniciada pelo servidor" : "Telinha: transmissão iniciada";
            showToast({ text: switching ? "Telinha: transmissão trocada" : started, variant: "success" });
        } catch (e) {
            serverStarting.current = false;
            // desistiu: nao ha erro para mostrar, nem na barra
            if (byServer && closed.current) return clearLastError();
            logger.error("startStreaming falhou", e);
            // nunca cai para o direto sozinha: o campo volta e o proximo clique transmite direto
            if (byServer) setVia("direct");
            setStartError(errorText(e));
            setStarting(false);
        }
    };

    const hwAccelOff = discordHwAccelSetting() === false;
    // sem nenhum encoder pela placa e sem o VP9 escolhido na mao, a live nem comeca (a mesma regra do startStreaming)
    const noGpu = noGpuSendText();
    let body;
    if (hwAccelOff) {
        body = (
            <div className={cl("empty")} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
                <Paragraph>{HWACCEL_OFF_TEXT}</Paragraph>
                <EnableHwAccelButton />
            </div>
        );
    } else if (noGpu) {
        body = <Paragraph className={cl("empty")}>{noGpu}</Paragraph>;
    } else if (!sources && loadError) {
        body = <Paragraph className={cl("empty")}>Não foi possível listar telas e janelas: {loadError}</Paragraph>;
    } else if (!sources) {
        body = <Paragraph className={cl("empty")}>Carregando telas e janelas…</Paragraph>;
    } else if (!visible.length) {
        body = (
            <Paragraph className={cl("empty")}>
                {tab === "screen" ? "Nenhuma tela encontrada." : "Nenhuma janela aberta encontrada."}
                {!sources.length && loadError && <><br />{loadError}</>}
            </Paragraph>
        );
    } else {
        body = (
            <div className={cl("grid")}>
                {visible.map(s => (
                    <SourceCard
                        key={s.id}
                        source={s}
                        selected={s.id === selectedId}
                        onSelect={() => setSelectedId(s.id)}
                        onConfirm={() => {
                            setSelectedId(s.id);
                            void start(s);
                        }}
                    />
                ))}
            </div>
        );
    }

    const tabButton = (kind: Kind, label: string, count: number) => (
        <button
            role="tab"
            aria-selected={tab === kind}
            className={cl("tab", tab === kind && "tab-active")}
            onClick={() => setTab(kind)}
        >
            {label}
            {sources && <span className={cl("tab-count")}>{count}</span>}
        </button>
    );

    return (
        <Modal
            {...modalProps}
            size="lg"
            onClose={close}
            title={switching ? "Trocar o que você transmite" : "Transmitir com Telinha"}
            subtitle={switching
                ? "Quem está assistindo passa a ver a nova tela ou janela."
                : shownVia === "server" && !serverFull
                    ? "Escolha o que seus amigos na call vão ver. A imagem vai uma vez para o servidor, que repassa a eles."
                    : "Escolha o que seus amigos na call vão ver. A imagem vai direto do seu PC para o deles, sem servidor."}
            notice={startError ? { message: `Não foi possível começar a transmissão: ${startError}`, type: "critical" } : undefined}
            actions={[
                { text: starting ? "Iniciando…" : switching ? "Trocar" : "Transmitir", variant: "primary", onClick: () => void start(), disabled: !selected || starting || !ready || !!lock, loading: starting },
                { text: "Cancelar", variant: "secondary", onClick: close }
            ]}
        >
            <div className={cl("picker")}>
                <div className={cl("picker-top")}>
                    <div className={cl("tabs")} role="tablist">
                        {tabButton("screen", "Telas", screens.length)}
                        {tabButton("window", "Janelas", windows.length)}
                    </div>
                    <Button size="small" variant="secondary" disabled={loading} onClick={refresh}>
                        {loading ? "Atualizando…" : "Atualizar lista"}
                    </Button>
                </div>

                {body}

                <div className={cl("options")}>
                    <div className={cl("quality", serverAnswer && "quality-three")}>
                        <div className={cl("quality-field")}>
                            <span className={cl("option-label")}>Resolução</span>
                            <div className={cl("quality-control")}>
                                <Select
                                    options={RESOLUTION_OPTIONS}
                                    isSelected={v => v === resolution}
                                    select={v => setResolution(v)}
                                    serialize={v => String(v)}
                                    closeOnSelect={true}
                                />
                            </div>
                        </div>
                        <div className={cl("quality-field")}>
                            <span className={cl("option-label")}>FPS</span>
                            <div className={cl("quality-control")}>
                                <Select
                                    options={FPS_OPTIONS}
                                    isSelected={v => v === fps}
                                    select={v => setFps(v)}
                                    serialize={v => String(v)}
                                    closeOnSelect={true}
                                />
                            </div>
                        </div>
                        {serverAnswer && (
                            <div className={cl("quality-field")}>
                                <span className={cl("option-label")}>Enviar por</span>
                                <div className={cl("quality-control")}>
                                    <Select
                                        options={[
                                            { value: "direct", label: "Direto do meu PC" },
                                            { value: "server", label: "Pelo servidor", disabled: serverDown }
                                        ]}
                                        isSelected={v => v === shownVia}
                                        select={v => {
                                            setVia(v);
                                            setStartError(null);
                                        }}
                                        serialize={v => String(v)}
                                        closeOnSelect={true}
                                        isDisabled={starting}
                                    />
                                </div>
                            </div>
                        )}
                    </div>
                    {serverAnswer && viaHint && <span className={cl("quality-hint")}>{viaHint}</span>}
                    {resolution === 1440 && <span className={cl("quality-hint")}>{HINT_2K}</span>}
                    {lock && <span className={cl("quality-hint", "quality-lock")}>{lock}</span>}
                    <FormSwitch
                        title="Compartilhar som"
                        description={audioDescription}
                        value={audio && !audioUnavailable}
                        disabled={audioUnavailable}
                        onChange={setAudio}
                        hideBorder
                    />
                    {!switching && (
                        <AccessPicker
                            access={access}
                            onAccess={a => {
                                setAccess(a);
                                setStartError(null);
                            }}
                            password={password}
                            onPassword={p => {
                                setPassword(p);
                                setStartError(null);
                            }}
                        />
                    )}
                </div>
            </div>
        </Modal>
    );
}

/** Opens the source picker. While streaming it switches the source (startStreaming() also does that). */
export function openSourcePicker() {
    const { local } = getState();
    if (!local && !inVoiceChannel()) {
        showToast({ text: "Telinha: entre num canal de voz para transmitir.", variant: "critical" });
        return;
    }

    openModal(props => (
        <ErrorBoundary>
            <SourcePickerModal modalProps={props} switching={!!local} initialQuality={local?.quality ?? defaultQuality()} />
        </ErrorBoundary>
    ));
}
