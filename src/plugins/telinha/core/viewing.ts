/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Assistir: pede o stream ao transmissor, recebe no onPeerStream, detecta o primeiro quadro
// decodificado pelas estatisticas do receiver e publica estatisticas basicas a cada 2 s.
// "Colchão contra engasgos" (settings.jitterCushion → applyCushion): o jitter buffer dos receivers de video e de audio do
// stream mira um atraso fixo (jitterBufferTarget), para um soluco da internet ser absorvido em vez de virar engasgo.
// Transmissao com senha (protocol.ts, passo 7): o transmissor responde { op: "password", nonce }; a UI mostra o
// campo de senha (ViewerSession.passwordPrompt) e submitPassword manda so a prova HMAC. A senha aceita fica
// lembrada para ESTA transmissao desse peer (assistir de novo nao pergunta outra vez) e e esquecida quando ela acaba.
// Live pelo servidor (protocol.ts, passo 12): o video vem por outra conexao (core/server/watch.ts) e o som continua nesta;
// os dois ficam no MESMO MediaStream, que nao muda quando a conexao do video e refeita (o <video> da UI fica como esta).

import { type PresenceMessage, type ServerViewerMessage, type ServerWatchReply, STREAM_KIND_AUDIO, STREAM_KIND_SCREEN, type WatchMessage, type WatchReplyMessage } from "@plugins/telinha/protocol";
import { settings } from "@plugins/telinha/settings";
import type { PeerId, ViewDeniedReason } from "@plugins/telinha/types";
import type { JsonValue } from "trystero";

import { computePasswordProof, isValidPassword, normalizePassword } from "./access";
import { getPc, peerLabel, publish, rt, type ViewerEntry } from "./context";
import { discordHwAccelSetting } from "./hwAccel";
import { errorText, log, logThrottled } from "./log";
import { me } from "./presence";
import { ArrivalTrace } from "./sendTrace";
import { receiveServerAddress } from "./server/owner";
import { ServerView } from "./server/watch";
import { setServerHandlers } from "./server/wire";
import { emptyReceiverCounters, guardStatsLog, readAudioInbound, readVideoInbound, ReceiverLog, type ReceiverSample } from "./statsLog";
import { pairOverlay, pairTeredo, selectedPair } from "./teredo";

const RESPONSE_TIMEOUT_MS = 20_000;
/** o transmissor pediu para esperar a aprovacao dele (60 s do lado dele + folga de rede) */
const APPROVAL_WAIT_MS = 75_000;

/** Frase pronta (pt-BR) para cada recusa do transmissor; vai em ViewerSession.error. */
const DENIED_TEXT: Record<ViewDeniedReason, string> = {
    kicked: "O transmissor encerrou a sua visualização.",
    declined: "O transmissor recusou o seu pedido para assistir.",
    timeout: "O transmissor não respondeu ao pedido a tempo. Você pode pedir de novo.",
    duplicate: "Outra conexão na call diz ser você, então o transmissor bloqueou as duas por segurança. Se você acabou de reabrir o Discord, espere alguns segundos e tente de novo.",
    friendsOnly: "Quem transmite escolheu \"Só meus amigos do Discord\": só amigos dessa pessoa no Discord, com a identidade verificada, assistem.",
    notVerified: "Esta transmissão é só para amigos com a identidade do Discord verificada. Autorize o Telinha no Discord (uma vez só) e tente de novo.",
    tooManyAttempts: "Você errou a senha vezes demais. Só dá para tentar de novo quando esta transmissão acabar (ou se o transmissor liberar você).",
    nogpu: "Quem transmite não conseguiu mandar a live para você pela placa de vídeo, e o Telinha não transmite pelo processador.",
    noh265: "Esta live vai em H.265, e a sua placa de vídeo não abre esse formato."
};

/** Senha aceita por transmissor (conexao), so enquanto a transmissao dele durar. */
const rememberedPasswords = new Map<PeerId, string>();

/** A senha enviada deu certo: lembrada so para esta transmissao desse peer. */
function passwordAccepted(v: ViewerEntry) {
    if (v.proofPassword) rememberedPasswords.set(v.peerId, v.proofPassword);
    clearPasswordState(v);
}

/** Esquece a senha lembrada desse transmissor (a transmissao acabou, ele saiu, ou a senha nao vale mais). */
function forgetPassword(peerId: PeerId) {
    rememberedPasswords.delete(peerId);
}

function clearPasswordState(v: ViewerEntry) {
    v.challenge = null;
    v.proofPassword = null;
    v.proofFromMemory = false;
    v.staleRetried = false;
}
const FIRST_FRAME_TIMEOUT_MS = 45_000;
const FIRST_FRAME_POLL_MS = 150;
/** Stream em H.264 (ou sem codec) sem nenhum quadro decodificado ate aqui: pede VP9 ao transmissor, e de novo a cada este tempo (askForVp9). */
export const NO_FRAME_HINT_MS = 10_000;

function sendWatch(peerId: PeerId, message: WatchMessage) {
    return rt.watchAction?.send(message, { target: peerId }) ?? Promise.resolve();
}

/** Pede a quem transmite para parar de mandar para nos. */
function stopSending(peerId: PeerId) {
    sendWatch(peerId, { op: "stop" }).catch(() => { });
}

function runCleanup(list: (() => void)[]) {
    for (const fn of list.splice(0)) {
        try {
            fn();
        } catch { }
    }
}

const HWACCEL_OFF_TEXT = "Para assistir lives do Telinha, ligue a aceleração de hardware do Discord. Sem ela o seu PC não abre o vídeo pela placa de vídeo e a live pesa o PC de quem transmite.";

function fail(v: ViewerEntry, message: string, keepStream = false) {
    if (rt.viewing.get(v.peerId) !== v) return;
    runCleanup(v.requestCleanup);
    if (!keepStream) {
        runCleanup(v.streamCleanup);
        v.stream = null;
    }
    v.status = "error";
    v.error = message;
    v.awaitingApproval = false;
    clearPasswordState(v);
    log.warn(`Assistir ${peerLabel(v.peerId)}: ${message}`);
    publish();
}

/** O transmissor encerrou/recusou a nossa visualizacao: para de esperar e mostra o motivo. */
function denied(v: ViewerEntry, reason: ViewDeniedReason) {
    if (rt.viewing.get(v.peerId) !== v) return;
    runCleanup(v.requestCleanup);
    runCleanup(v.streamCleanup);
    v.stream = null;
    v.stats = undefined;
    v.status = "error";
    v.error = DENIED_TEXT[reason];
    v.denied = reason;
    v.awaitingApproval = false;
    if (reason === "tooManyAttempts" || v.proofFromMemory) forgetPassword(v.peerId);
    clearPasswordState(v);
    log.warn(`Assistir ${peerLabel(v.peerId)}: ${DENIED_TEXT[reason]}`);
    publish();
}

/** Espera a resposta a um pedido/prova; sem resposta em RESPONSE_TIMEOUT_MS, desiste com `message`. */
function armResponseTimer(v: ViewerEntry, message: string) {
    runCleanup(v.requestCleanup);
    const timer = setTimeout(() => {
        if (v.status === "connecting") fail(v, message);
    }, RESPONSE_TIMEOUT_MS);
    v.requestCleanup.push(() => clearTimeout(timer));
}

/** Manda a prova da senha para o desafio `nonce` (a senha em si nunca sai daqui). */
function sendProof(v: ViewerEntry, nonce: string, password: string, fromMemory: boolean) {
    const streamerId = rt.peers.get(v.peerId)?.hello?.discordUserId;
    v.challenge = null;
    v.proofPassword = password;
    v.proofFromMemory = fromMemory;
    armResponseTimer(v, "O transmissor não respondeu à senha.");
    publish();
    if (!streamerId) return fail(v, "Esse amigo não está mais na call.");
    computePasswordProof({ password, nonce, streamerId, viewerId: me().id })
        .then(proof => {
            if (rt.viewing.get(v.peerId) !== v || v.status !== "connecting" || v.proofPassword !== password) return;
            return sendWatch(v.peerId, { op: "start", proof });
        })
        .catch(e => fail(v, "Não foi possível enviar a senha: " + errorText(e)));
}

/** { op: "password" }: o transmissor pediu a senha (de novo, se `wrong`). Usa a lembrada; senao mostra o campo. */
function onPasswordChallenge(v: ViewerEntry, reply: Extract<WatchReplyMessage, { op: "password"; }>) {
    if (serverViews.has(v) && v.status !== "connecting") return proveAgain(v, reply);
    if (v.status !== "connecting") return;
    v.awaitingApproval = false;
    runCleanup(v.requestCleanup);
    const { peerId } = v;
    if (reply.wrong) {
        // a senha lembrada nao vale mais (o transmissor trocou a senha): esquece e pergunta
        if (v.proofFromMemory) forgetPassword(peerId);
        log.info(`Assistir ${peerLabel(peerId)}: senha incorreta${reply.attemptsLeft != null ? ` (restam ${reply.attemptsLeft})` : ""}`);
    } else if (v.proofPassword && !v.staleRetried) {
        // desafio novo sem "errada": a prova chegou com o desafio vencido/trocado; manda a mesma senha uma vez
        v.staleRetried = true;
        sendProof(v, reply.nonce, v.proofPassword, !!v.proofFromMemory);
        return;
    } else if (!v.proofPassword) {
        const remembered = rememberedPasswords.get(peerId);
        if (remembered) {
            log.info(`Assistir ${peerLabel(peerId)}: transmissão com senha; usando a senha que já deu certo nela`);
            sendProof(v, reply.nonce, remembered, true);
            return;
        }
        log.info(`Assistir ${peerLabel(peerId)}: a transmissão é com senha`);
    }
    v.proofPassword = null;
    v.proofFromMemory = false;
    v.staleRetried = false;
    v.challenge = { nonce: reply.nonce, attemptsLeft: reply.attemptsLeft ?? null, wrong: !!reply.wrong };
    publish();
}

/** Pedimos para assistir de novo com a live do servidor ja na tela: so a senha lembrada responde, sem mostrar o campo. */
function proveAgain({ peerId }: ViewerEntry, { nonce, wrong }: Extract<WatchReplyMessage, { op: "password"; }>) {
    if (wrong) return forgetPassword(peerId);
    const password = rememberedPasswords.get(peerId);
    const streamerId = rt.peers.get(peerId)?.hello?.discordUserId;
    if (!password || !streamerId) return;
    computePasswordProof({ password, nonce, streamerId, viewerId: me().id })
        .then(proof => rt.viewing.has(peerId) ? sendWatch(peerId, { op: "start", proof }) : undefined)
        .catch(e => log.warn(`Assistir ${peerLabel(peerId)}: não foi possível enviar a senha: ${errorText(e)}`));
}

/**
 * Senha digitada para a transmissao desse peer (responde ao ViewerSession.passwordPrompt). false = nao havia
 * pedido de senha ou a senha e invalida (vazia / longa demais).
 */
export function submitPassword(peerId: PeerId, raw: string): boolean {
    const v = rt.viewing.get(peerId);
    if (!v || v.status !== "connecting" || !v.challenge) return false;
    const password = normalizePassword(raw);
    if (!isValidPassword(password)) return false;
    const { nonce } = v.challenge;
    v.staleRetried = false;
    sendProof(v, nonce, password, false);
    return true;
}

/** Aviso de quem assiste quando a placa de video de quem transmite travou (protocol.ts, passo 10). */
export function stuckText(peerId: PeerId): string {
    const p = rt.peers.get(peerId);
    const name = p?.presence?.username ?? p?.hello?.username ?? "quem transmite";
    return `A placa de vídeo de ${name} travou; ele precisa reiniciar o Discord.`;
}

/**
 * { op: "stuck" } (protocol.ts, passo 10): a placa de video de quem transmite travou no envio para nos e nada vai chegar.
 * Para de esperar e mostra o motivo em vez do aviso generico de 45 s; com o stream ja recebido, ele fica (o audio dele
 * continua) e para de pedir VP9 (quem transmite nao vai trocar o codec). Tambem troca o aviso de 45 s, se ele ja saiu, e
 * vale com a imagem ja na tela: o envio que parou no meio (streaming.ts → checkMuted) deixa so a ultima imagem, parada.
 * Uma vez por sessao de assistir.
 */
function onStuck(v: ViewerEntry) {
    const watching = v.status === "connecting" || v.status === "waiting-first-frame" || v.status === "playing" || (v.status === "error" && !!v.stream && v.firstFrameAt == null);
    if (v.streamerStuck || !watching) return;
    v.streamerStuck = true;
    fail(v, stuckText(v.peerId), !!v.stream);
}

/** Resposta do transmissor a um pedido nosso (protocol.ts, passos 5, 7 e 10). Sem sessao para esse peer: ignorada. */
export function onWatchReply(peerId: PeerId, reply: WatchReplyMessage) {
    const v = rt.viewing.get(peerId);
    if (!v) return;
    if (reply.op === "server") return startServerView(v, reply);
    if (reply.op === "denied") {
        denied(v, reply.reason);
        return;
    }
    if (reply.op === "password") {
        onPasswordChallenge(v, reply);
        return;
    }
    if (reply.op === "stuck") {
        onStuck(v);
        return;
    }
    if (v.status !== "connecting" || v.awaitingApproval) return;
    clearPasswordState(v);
    v.awaitingApproval = true;
    runCleanup(v.requestCleanup);
    const timer = setTimeout(() => {
        if (v.status === "connecting") fail(v, "O transmissor não respondeu ao pedido a tempo.");
    }, APPROVAL_WAIT_MS);
    v.requestCleanup.push(() => clearTimeout(timer));
    log.info(`Assistir ${peerLabel(peerId)}: esperando o transmissor aprovar o pedido`);
    publish();
}

function end(v: ViewerEntry, reason: string) {
    if (rt.viewing.get(v.peerId) !== v || v.status === "ended") return;
    runCleanup(v.requestCleanup);
    runCleanup(v.streamCleanup);
    v.stream = null;
    v.status = "ended";
    v.error = undefined;
    v.stats = undefined;
    log.info(`Assistir ${peerLabel(v.peerId)}: ${reason}`);
    publish();
}

export function watch(peerId: PeerId) {
    const existing = rt.viewing.get(peerId);
    if (existing && (existing.status === "connecting" || existing.status === "waiting-first-frame" || existing.status === "playing")) return;
    if (existing) {
        // pelo servidor, quem transmite ainda conta com a visualizacao anterior e ignoraria o pedido novo
        if (serverViews.has(existing)) stopSending(peerId);
        runCleanup(existing.requestCleanup);
        runCleanup(existing.streamCleanup);
    }

    const v: ViewerEntry = {
        peerId,
        status: "connecting",
        stream: null,
        requestedAt: performance.now(),
        firstFrameAt: null,
        meter: null,
        requestCleanup: [],
        streamCleanup: []
    };
    rt.viewing.set(peerId, v);
    publish();

    const entry = rt.peers.get(peerId);
    if (!rt.room || !rt.watchAction) return fail(v, "Você não está em um canal de voz com o Telinha ativo.");
    if (!entry || entry.incompatible) return fail(v, "Esse amigo não está mais na call.");
    if (entry.identity === "invalid") return fail(v, INVALID_IDENTITY_TEXT);
    if (entry.identity === "pending") return fail(v, "Ainda conferindo a identidade desse amigo no Discord. Tente de novo em instantes.");
    if (!entry.admitted) return fail(v, "Essa pessoa não está no seu canal de voz.");
    if (!entry.presence?.streaming) return fail(v, "Esse amigo não está transmitindo agora.");
    if (discordHwAccelSetting() === false) {
        v.gate = "hwaccel";
        return fail(v, HWACCEL_OFF_TEXT);
    }

    log.info(`Assistir ${peerLabel(peerId)}: pedido enviado`);
    sendWatch(peerId, { op: "start" }).catch(e => fail(v, "Falha ao pedir a transmissão: " + errorText(e)));
    armResponseTimer(v, "O amigo não respondeu ao pedido para assistir.");
}

export function unwatch(peerId: PeerId) {
    const v = rt.viewing.get(peerId);
    if (!v) return;
    runCleanup(v.requestCleanup);
    runCleanup(v.streamCleanup);
    rt.viewing.delete(peerId);
    if (rt.peers.has(peerId)) stopSending(peerId);
    log.info(`Parou de assistir ${peerLabel(peerId)}`);
    publish();
}

// #region live pelo servidor

const STALLED_TEXT = "A imagem parou. Reconectando…";

/** Conexao do video de cada sessao que assiste pelo servidor (sai no streamCleanup dela). */
const serverViews = new WeakMap<ViewerEntry, ServerView>();
/** Som da live do servidor; vem pela conexao direta e pode chegar antes da imagem. */
const serverAudio = new WeakMap<ViewerEntry, MediaStreamTrack>();

/** Texto de cada recusa que nao passa tentando de novo; null = tenta de novo sozinho. */
function serverStopText({ reason, owner, mbps }: Extract<ServerViewerMessage, { op: "error"; }>): string | null {
    switch (reason) {
        case "full": return "O servidor da live está cheio.";
        case "weak": return `Sua internet não acompanha esta live${mbps ? ` (${mbps} Mbps)` : ""}.`;
        case "noProof": return "Para assistir por este servidor, autorize o Telinha no Discord.";
        case "expired": return "Sua autorização do Telinha venceu. Autorize de novo para assistir.";
        case "notAllowed": return `O servidor desta live é de ${owner ?? "outra pessoa"}, e você não está na lista. Peça para ele liberar você.`;
        default: return null;
    }
}

/** { op: "server" }: o video desta live vem pelo servidor. Repetida, e um pedido de oferta nova (a live recomecou nele). */
function startServerView(v: ViewerEntry, { live }: ServerWatchReply) {
    const current = serverViews.get(v);
    if (current) return current.again(live);
    const { peerId } = v;
    const entry = rt.peers.get(peerId);
    if (v.status !== "connecting" || !entry) return;
    runCleanup(v.requestCleanup);
    v.awaitingApproval = false;
    passwordAccepted(v);
    log.info(`Assistir ${peerLabel(peerId)}: o vídeo desta live vem pelo servidor`);
    const view = new ServerView(live, entry, {
        label: () => peerLabel(peerId),
        send: offer => rt.serverAction?.send(offer, { target: peerId }),
        askAgain: () => void sendWatch(peerId, { op: "start" }).catch(() => { }),
        video: track => showServerVideo(v, track),
        stalled(on) {
            if (on ? v.status !== "playing" : v.error !== STALLED_TEXT) return;
            v.error = on ? STALLED_TEXT : undefined;
            publish();
        },
        gaveUp(text) {
            stopSending(peerId);
            fail(v, text);
        }
    });
    serverViews.set(v, view);
    v.streamCleanup.push(() => {
        serverViews.delete(v);
        view.close();
    });
    publish();
}

/** O video do servidor: o 1o abre o stream da UI; o de uma reconexao entra no lugar do anterior, no mesmo stream. */
function showServerVideo(v: ViewerEntry, track: MediaStreamTrack) {
    const { stream } = v;
    if (!stream) {
        const audio = serverAudio.get(v);
        // o que esta la e o que fecha a conexao deste video: continua valendo com o stream no ar
        const close = v.streamCleanup.splice(0);
        attachStream(v, new MediaStream(audio ? [track, audio] : [track]));
        v.streamCleanup.push(...close);
        return;
    }
    const old = stream.getVideoTracks();
    // a nova antes de tirar a antiga: o <video> nunca fica sem imagem
    stream.addTrack(track);
    for (const t of old) stream.removeTrack(t);
    applyCushion(v);
}

/** Som da live do servidor (STREAM_KIND_AUDIO): entra no stream dela, antes ou depois da imagem. */
function onServerAudio(v: ViewerEntry, incoming: MediaStream) {
    const [track] = incoming.getAudioTracks();
    if (!track) return;
    serverAudio.set(v, track);
    const { stream } = v;
    if (!stream || !serverViews.has(v)) return;
    const old = stream.getAudioTracks().filter(t => t !== track);
    stream.addTrack(track);
    for (const t of old) stream.removeTrack(t);
    applyCushion(v);
    publish();
}

/** Resposta do servidor a nossa ultima oferta (acao "server"); a de uma oferta anterior nao vale mais. */
function onServerReply(peerId: PeerId, msg: ServerViewerMessage) {
    const v = rt.viewing.get(peerId);
    const view = v && serverViews.get(v);
    if (!view || (msg.op !== "answer" && msg.op !== "error") || !view.isCurrent(msg)) return;
    if (msg.op === "answer") {
        void view.onAnswer(msg.sdp);
        return;
    }
    const text = serverStopText(msg);
    if (msg.reason !== "codec" && !text) return view.onRefused(msg.reason);
    stopSending(peerId);
    if (text) fail(v, text);
    else denied(v, "noh265");
}

setServerHandlers({
    viewer(peerId, msg) {
        if (msg.op === "server") onWatchReply(peerId, msg);
        // vem do dono do servidor, assistindo ou nao
        else if (msg.op === "address") receiveServerAddress(peerId, msg.address);
        else onServerReply(peerId, msg);
    }
});

// #endregion

/** Sai da sala / plugin parado: descarta tudo sem avisar ninguem. */
export function clearAll() {
    for (const v of rt.viewing.values()) {
        runCleanup(v.requestCleanup);
        runCleanup(v.streamCleanup);
    }
    rt.viewing.clear();
    rememberedPasswords.clear();
    publish();
}

// #region recepcao

// #region colchao contra engasgos

/** Padrao do "Colchão contra engasgos" (ms) e o maior que o Chromium aceita no jitterBufferTarget. */
export const DEFAULT_CUSHION_MS = 200;
const MAX_CUSHION_MS = 4000;

/** O colchao escolhido (ms); null = "Desligado" (o Chromium decide o atraso, como antes da 0.2.10). */
export function cushionMs(): number | null {
    const v = Number(settings.store.jitterCushion);
    // nunca salvo ou estragado: o padrao
    if (!Number.isFinite(v)) return DEFAULT_CUSHION_MS;
    return v > 0 ? Math.min(v, MAX_CUSHION_MS) : null;
}

/** Ultimo colchao logado por stream (uma linha quando aplica ou muda). */
const cushionLogged = new WeakMap<MediaStream, number | null>();

/** Receivers das faixas do stream assistido: os da conexao direta e, na live pelo servidor, tambem o do video dela. */
function streamReceivers(v: ViewerEntry): RTCRtpReceiver[] {
    const tracks = v.stream?.getTracks() ?? [];
    const receivers = [serverViews.get(v)?.pc, getPc(v.peerId)].flatMap(pc => pc?.getReceivers() ?? []);
    return receivers.filter(r => tracks.includes(r.track));
}

/**
 * Aplica o colchao nos receivers de video E de audio do stream assistido (jitterBufferTarget em ms; o mesmo nos dois para
 * a imagem e o som continuarem juntos). Chamado quando o stream chega, a cada leitura de sampleStats (depois de uma
 * renegociacao o receiver pode ser outro, sem o valor) e quando a opcao muda. Receiver sem jitterBufferTarget (Chromium
 * antigo) ou que recusa o valor: fica como esta, com uma linha no log.
 */
function applyCushion(v: ViewerEntry) {
    const { stream } = v;
    if (!stream) return;
    const target = cushionMs();
    let applied = false;
    for (const r of streamReceivers(v)) {
        if (!("jitterBufferTarget" in r)) {
            logThrottled(`cushion-missing:${v.peerId}`, "info", `Assistir ${peerLabel(v.peerId)}: este Discord não tem o colchão contra engasgos (jitterBufferTarget)`, 10 * 60_000);
            return;
        }
        if ((r.jitterBufferTarget ?? null) === target) {
            applied = true;
            continue;
        }
        try {
            r.jitterBufferTarget = target;
            applied = true;
        } catch (e) {
            logThrottled(`cushion-refused:${v.peerId}`, "warn", `Assistir ${peerLabel(v.peerId)}: o colchão contra engasgos não foi aplicado no ${r.track.kind === "audio" ? "áudio" : "vídeo"} (${errorText(e)})`, 10 * 60_000);
        }
    }
    if (!applied || cushionLogged.get(stream) === target) return;
    cushionLogged.set(stream, target);
    log.info(`Assistir ${peerLabel(v.peerId)}: colchão contra engasgos ${target ? `de ${(target / 1000).toFixed(1).replace(".", ",")} s no vídeo e no áudio` : "desligado"}`);
}

/** A opcao "Colchão contra engasgos" mudou (settings.ts): vale ja para o que esta sendo assistido. */
export function onJitterCushionChanged() {
    for (const v of rt.viewing.values()) applyCushion(v);
}

// #endregion

function videoReceiver(v: ViewerEntry) {
    const track = v.stream?.getVideoTracks()[0];
    if (!track) return null;
    return streamReceivers(v).find(r => r.track === track) ?? null;
}

/** Uma leitura do receiver (statsLog.ts → ReceiverSample, com os contadores do log) e o fps relatado. */
interface InboundSample extends ReceiverSample {
    fps: number | null;
}

async function sample(v: ViewerEntry): Promise<InboundSample | null> {
    const receivers = streamReceivers(v);
    const video = videoReceiver(v);
    if (!video) return null;

    const out: InboundSample = {
        at: 0, framesDecoded: 0, width: 0, height: 0, fps: null, bytes: 0, codec: null, decoder: null, powerEfficient: null, log: emptyReceiverCounters(),
        cushionMs: video.jitterBufferTarget ?? null
    };
    for (const r of receivers) {
        const report = await r.getStats();
        if (r === video) {
            const pair = selectedPair(report);
            out.teredo = pairTeredo(report, pair);
            out.overlay = pairOverlay(report, pair);
        }
        report.forEach((s: any) => {
            if (s.type !== "inbound-rtp") return;
            out.bytes += s.bytesReceived ?? 0;
            if (s.kind === "audio") guardStatsLog(() => readAudioInbound(out.log, s));
            if (r !== video || s.kind !== "video") return;
            out.framesDecoded = s.framesDecoded ?? 0;
            out.width = s.frameWidth ?? 0;
            out.height = s.frameHeight ?? 0;
            out.fps = typeof s.framesPerSecond === "number" ? s.framesPerSecond : null;
            out.decoder = s.decoderImplementation ?? null;
            out.powerEfficient = typeof s.powerEfficientDecoder === "boolean" ? s.powerEfficientDecoder : null;
            if (s.codecId) out.codec = (report.get(s.codecId) as any)?.mimeType ?? null;
            guardStatsLog(() => readVideoInbound(out.log, s));
        });
    }
    out.at = performance.now();
    return out;
}

function onFirstFrame(v: ViewerEntry, s: InboundSample) {
    v.firstFrameAt = performance.now();
    runCleanup(v.requestCleanup);
    v.status = "playing";
    v.error = undefined;
    const ms = Math.round(v.firstFrameAt - v.requestedAt);
    const dec = s.decoder ? `, decodificador ${s.decoder}${s.powerEfficient ? " (hardware)" : ""}` : "";
    log.info(`Assistir ${peerLabel(v.peerId)}: primeiro quadro em ${ms} ms (${s.codec ?? "codec ?"}, ${s.width}x${s.height}${dec})`);
    publish();
}

/**
 * O stream chegou ha NO_FRAME_HINT_MS e nenhum quadro foi decodificado, com o video em H.264 (codec do inbound-rtp) ou
 * sem codec conhecido (nenhum pacote de video chegou): pede ao transmissor para mandar VP9 so para nos (acao "codec",
 * protocol.ts passo 8). Visto em 31/10, nos dois casos com o H.264 de um PC com placa AMD: o video chegava e nunca virou
 * imagem; e, as 02:54, nenhum pacote de video chegou (so o audio), com o encoder dele no ar. Em VP9 o 1o quadro chegou
 * em menos de 1 s. Video em outro codec (ex.: VP9), nao pede.
 *
 * Repete a cada NO_FRAME_HINT_MS enquanto nenhum quadro chega (ate o aviso de 45 s, que encerra a espera: no maximo 4
 * pedidos), porque o transmissor pode ignorar um pedido (a captura dele parada naquela hora, um envio que acabou de
 * comecar) e so ele sabe. O 1o vai em warn com os detalhes; os seguintes, numa linha curta em info. O estado e por stream
 * (v.codecAskSlot, zerado em attachStream): quando o transmissor troca de janela, o envio novo volta para H.264 e pode
 * precisar de outro pedido. Quem decide e o transmissor (so troca um envio em H.264, com o codec dele no automatico e a
 * captura no ar, uma vez por envio); versoes sem a acao a ignoram. O aviso de 45 s e a espera continuam como estao. O
 * transmissor tambem confere sozinho se o H.264 sai (streaming.ts → checkStall). H.265 e AV1 (depois da v0.3.3) tambem
 * pedem: o transmissor troca para a reserva H.264 dele (o decodificador da placa daqui pode ter falhado).
 */
function askForVp9(v: ViewerEntry, s: InboundSample, streamAt: number) {
    const elapsed = performance.now() - streamAt;
    // 1 aos 10 s, 2 aos 20 s...: uma leitura atrasada nunca manda dois pedidos seguidos
    const slot = Math.floor(elapsed / NO_FRAME_HINT_MS);
    const last = v.codecAskSlot ?? 0;
    // a live do servidor e so em H.265
    if (serverViews.has(v) || v.streamerStuck || slot <= last || (s.codec && !/^video\/(h26[45]|av1)$/i.test(s.codec))) return;
    const action = rt.codecAction;
    if (!action) return;
    v.codecAskSlot = slot;
    const secs = Math.round(elapsed / 1000);
    if (last > 0) {
        log.info(`Assistir ${peerLabel(v.peerId)}: ainda nenhum quadro em ${secs} s; pedindo VP9 de novo ao transmissor`);
    } else {
        const received = s.log.framesReceived != null ? `${s.log.framesReceived} quadros recebidos` : `${Math.round(s.bytes / 1000)} kB recebidos`;
        const detail = `${received}${s.decoder ? `, decodificador ${s.decoder}` : ""}`;
        const what = s.codec
            ? `nenhum quadro do vídeo em ${/h265/i.test(s.codec) ? "H.265" : /av1/i.test(s.codec) ? "AV1" : "H.264"} decodificado em ${secs} s (${detail})`
            : `nenhum quadro de vídeo decodificado em ${secs} s e nenhum pacote de vídeo identificado (codec desconhecido, ${detail})`;
        log.warn(`Assistir ${peerLabel(v.peerId)}: ${what}; pedindo ao transmissor para mandar VP9`);
    }
    action.send({ codec: "vp9" }, { target: v.peerId })
        .catch(e => logThrottled(`codec-send:${v.peerId}`, "warn", `Falha ao pedir VP9 a ${peerLabel(v.peerId)}: ${errorText(e)}`));
}

function attachStream(v: ViewerEntry, stream: MediaStream) {
    runCleanup(v.streamCleanup);
    v.stream = stream;
    v.status = "waiting-first-frame";
    v.error = undefined;
    v.denied = undefined;
    v.awaitingApproval = false;
    passwordAccepted(v);
    v.stats = undefined;
    v.firstFrameAt = null;
    v.meter = null;
    // pedido de VP9 por stream: um stream novo (ex.: ele trocou de janela) volta a H.264 e pode precisar de outro
    v.codecAskSlot = 0;
    log.info(`Assistir ${peerLabel(v.peerId)}: stream recebido em ${Math.round(performance.now() - v.requestedAt)} ms (${stream.getVideoTracks().length} vídeo, ${stream.getAudioTracks().length} áudio)`);
    applyCushion(v);

    // log de estatisticas deste stream: as linhas saem em sampleStats; o resumo, quando o stream sai (fim, parar, recusa...)
    const statsLog = new ReceiverLog(performance.now());
    v.statsLog = statsLog;
    v.arrival = new ArrivalTrace(() => peerLabel(v.peerId));
    v.streamCleanup.push(() => guardStatsLog(() => {
        const line = statsLog.summary(peerLabel(v.peerId), performance.now());
        if (line) log.info(line);
    }));

    const onRemoveTrack = () => {
        if (v.stream === stream && !stream.getVideoTracks().some(t => t.readyState === "live")) end(v, "a transmissão foi encerrada");
    };
    stream.addEventListener("removetrack", onRemoveTrack);
    v.streamCleanup.push(() => stream.removeEventListener("removetrack", onRemoveTrack));

    const [videoTrack] = stream.getVideoTracks();
    // a do servidor tambem acaba quando a conexao dela e trocada; o fim daquela live vem pela presenca
    if (videoTrack && !serverViews.has(v)) {
        const onEnded = () => {
            if (v.stream === stream) end(v, "a transmissão foi encerrada");
        };
        videoTrack.addEventListener("ended", onEnded);
        v.streamCleanup.push(() => videoTrack.removeEventListener("ended", onEnded));
    }

    // primeiro quadro: consulta rapida as estatisticas do receiver ate framesDecoded > 0
    const startedAt = performance.now();
    let busy = false;
    const poll = setInterval(async () => {
        if (busy || v.stream !== stream || v.firstFrameAt != null) return;
        if (performance.now() - startedAt > FIRST_FRAME_TIMEOUT_MS) {
            clearInterval(poll);
            // a placa de quem transmite travou: o aviso certo ja esta na tela (onStuck)
            if (!v.streamerStuck) fail(v, "Nenhum quadro de vídeo chegou em 45 s (rede ou decodificador travado). Continua tentando.", true);
            return;
        }
        busy = true;
        try {
            const s = await sample(v);
            if (!s || v.stream !== stream || v.firstFrameAt != null) return;
            if (s.framesDecoded > 0) {
                clearInterval(poll);
                onFirstFrame(v, s);
                return;
            }
            askForVp9(v, s, startedAt);
        } catch { } finally {
            busy = false;
        }
    }, FIRST_FRAME_POLL_MS);
    v.streamCleanup.push(() => clearInterval(poll));
    publish();
}

export function onPeerStream(peerId: PeerId, stream: MediaStream, metadata: JsonValue | undefined) {
    const kind = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata.kind : undefined;
    if (kind !== undefined && kind !== STREAM_KIND_SCREEN && kind !== STREAM_KIND_AUDIO) {
        logThrottled(`stream-kind:${peerId}`, "warn", `Stream de ${peerLabel(peerId)} com tipo desconhecido (${String(kind)}); ignorado`);
        return;
    }
    const v = rt.viewing.get(peerId);
    if (!v) {
        // chegou sem pedido (ou depois de parar de assistir): pede para o transmissor parar
        logThrottled(`stream-unsolicited:${peerId}`, "warn", `Stream de ${peerLabel(peerId)} sem pedido; pedindo para parar`);
        stopSending(peerId);
        return;
    }
    if (kind === STREAM_KIND_AUDIO) return onServerAudio(v, stream);
    if (v.stream === stream) return;
    attachStream(v, stream);
}

export function onPresence(peerId: PeerId, presence: PresenceMessage) {
    // a transmissao acabou: a senha dela nao serve para a proxima
    if (!presence.streaming) forgetPassword(peerId);
    const v = rt.viewing.get(peerId);
    if (v && !presence.streaming && v.status !== "ended") end(v, "o amigo parou de transmitir");
}

export function onPeerGone(peerId: PeerId) {
    forgetPassword(peerId);
    const v = rt.viewing.get(peerId);
    if (!v) return;
    // a placa dele travou ({ op: "stuck" }) e depois a conexao caiu (o lado dele recusa renegociar a conexao travada, e o
    // Trystero tira a conexao): o motivo certo continua na tela, nao "saiu da call"
    if (v.streamerStuck && v.status === "error") fail(v, stuckText(peerId));
    else end(v, "o amigo saiu da call");
}

const INVALID_IDENTITY_TEXT = "Essa conexão apresentou uma prova de identidade falsa (pode ser alguém se passando pelo seu amigo). A transmissão dela foi bloqueada.";

/** A conexao apresentou prova de identidade falsa (session.ts): para de assistir, sem avisar o outro lado. */
export function onIdentityInvalid(peerId: PeerId) {
    const v = rt.viewing.get(peerId);
    if (v) fail(v, INVALID_IDENTITY_TEXT);
}

/**
 * A cada 2 s: largura, altura, fps e kbps de cada stream assistido; tambem recupera de um timeout de 1o quadro. A mesma
 * leitura alimenta o log de estatisticas (uma linha a cada STATS_LOG_MS por stream, core/statsLog.ts).
 */
export function sampleStats() {
    for (const v of rt.viewing.values()) {
        if (!v.stream || (v.status !== "playing" && v.status !== "waiting-first-frame" && v.status !== "error")) continue;
        const { stream } = v;
        applyCushion(v);
        sample(v).then(s => {
            if (!s || v.stream !== stream || rt.viewing.get(v.peerId) !== v) return;
            const now = performance.now();
            const prev = v.meter;
            v.meter = { bytes: s.bytes, frames: s.framesDecoded, at: now };
            if (s.framesDecoded > 0 && v.firstFrameAt == null) onFirstFrame(v, s);
            guardStatsLog(() => {
                const line = v.statsLog?.add(s, peerLabel(v.peerId));
                if (line) log.info(line);
            });
            v.arrival?.read(s);
            if (!prev || now <= prev.at) return;
            const dt = (now - prev.at) / 1000;
            const fps = s.fps ?? Math.max(0, (s.framesDecoded - prev.frames) / dt);
            v.stats = {
                width: s.width,
                height: s.height,
                fps: Math.round(fps),
                kbps: Math.max(0, Math.round((s.bytes - prev.bytes) * 8 / 1000 / dt))
            };
            publish();
        }).catch(() => { });
    }
}

// #endregion
