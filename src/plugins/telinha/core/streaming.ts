/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Transmitir: captura (handler de display media do native.ts) + envio do stream so para quem pediu.
//
// Quem pode receber: "Quem pode assistir" (core/access.ts → decideWatch), nesta ordem:
//   1. admitido (rejectOutsiders: no seu canal de voz; nunca prova de identidade falsa) — quem esta fora nao
//      recebe nem resposta;
//   2. nao expulso/recusado/bloqueado por errar a senha (rt.blocked, pelo discordUserId anunciado OU pela conexao);
//   3. sem identidade duplicada (outra conexao viva diz ter o mesmo discordUserId; uma conexao com a
//      identidade verificada nunca e a duplicada);
//   4. aprovado nesta transmissao, ou o modo da transmissao deixa: "all" (nao verificado com
//      requireVerifiedIdentity → Permitir/Recusar), "friends" (verificado e amigo no Discord), "approval"
//      (sempre Permitir/Recusar), "password" (prova da senha certa; desafio-resposta em protocol.ts, passo 7).
// Recusas 2-4 respondem { op: "denied" } na acao "watch" (protocol.ts, passos 5 e 7). Mudar o modo com a
// transmissao no ar vale so para pedidos novos: quem ja assiste continua (e fica aprovado).

import { type CodecRequestMessage, isStreamAccess, STREAM_KIND_SCREEN, type WatchDeniedReason, type WatchMessage, type WatchReplyMessage } from "@plugins/telinha/protocol";
import { type CodecSetting, settings } from "@plugins/telinha/settings";
import type { AccessMode, BlockReason, CaptureSource, PeerId, Quality, QualityLevel, StreamInfo, StreamOptions } from "@plugins/telinha/types";
import { RelationshipStore } from "@webpack/common";
import type { Room } from "trystero";

import {
    ACCESS_LABEL, decideWatch, isValidPassword, MAX_PASSWORD_ATTEMPTS, normalizePassword, PASSWORD_MAX_CHARS, PASSWORD_NONCE_TTL_MS, PasswordChallenges,
    type ProofState, verifyPasswordProof, type WatchAccessInput, type WatchDecision
} from "./access";
import { ScreenAudioHelperError, startScreenAudioCapture } from "./audio/screenAudio";
import { captureEndedText, noteCaptureStarted, noteCaptureStopped, textureCaptureActive } from "./captureBoost";
import { copyOnArrival, startCaptureCopy } from "./captureCopy";
import {
    AV1_HW_MIN_HEIGHT, chooseCodec, chooseGpuCodec, type CodecDecision, type EncoderReport, getLocalCaps, type GpuCodecChoice, h264ReserveOf, h264Unavailable, HW_ONLY_LABEL,
    isForeignEncoder, isH264HwProbing, isOffHardwareHwOnly, isSoftwareH264, isTransientSoftwareH264, NO_GPU_SEND_TEXT, noteH264Fallback, pickNegotiatedCodec, softwareFallback,
    whyNoGpuSendHere, whyNoHwOnlyHere, withTimeout
} from "./codec";
import { blockOf, captureTrackOf, getPc, type LocalCapture, type PeerEntry, peerLabel, publish, rt, setLastError } from "./context";
import { type DirectProgram, LEAVE_MS, openDirectProgram } from "./directProgram";
import { type EvenTrack, firstFrameSize, type FrameSize, startEvenTrack } from "./evenTrack";
import { DUAL_GPU_BAR_SUFFIX } from "./gpuAdapters";
import { discordHwAccelSetting } from "./hwAccel";
import { isIdentityConfigured } from "./identity/config";
import { type ApprovalInput, identityRequiresApproval } from "./identity/policy";
import { currentLiveWeight, liveWeightTick, startLiveWeight, stopLiveWeight } from "./liveWeight";
import { errorText, log, logThrottled, notePrivateTitle } from "./log";
import { getNative, type TelinhaNative } from "./nativeApi";
import { containedCount, containPeerConnection, isContained, renegotiate, type SendPlan } from "./peerConnection";
import { me, sendPresence } from "./presence";
import { fullGoesDirect, HIDDEN_ENCODER_TEXT, noteLivePath, programCaptureOn, refuseProgramCapture } from "./programCapture";
import { CaptureMonitor } from "./quality/captureMonitor";
import { isQuality, QUALITIES, RESOLUTION_WIDTH, sourceSizeNote } from "./quality/choice";
import { QualityController } from "./quality/controller";
import { type CaptureSize, encodingFor, LEVELS, levelText, paddedSide, scaledSize, screenMultiple } from "./quality/levels";
import { isHardwareEncoder } from "./quality/stats";
import { onScreenAudioHelperProblem } from "./screenAudioChromium";
import { gpuOnlyList, h264ProfileLevelId, type HwOnlyCodec, isH264High, isHwOnlyCodec, sameH264Profile, type VideoCodecName } from "./sdp";
import { SendTrace } from "./sendTrace";
import { openServerLive } from "./server/live";
import { formatDuration } from "./statsLog";
import {
    dualGpuTipFor, gpuFullNotice, h265StuckRecord, type HwOnlyFailure, mutedNotice, noteHighFailed, noteHwOnlyFailed, noteHwOnlySendFailure, noteStreamStarting, noteStuckEncoder, onStreamStopped,
    shortDate, STUCK_NOTICE, STUCK_NOTICE_AV1, STUCK_NOTICE_HIGH, STUCK_NOTICE_PINNED, stuckInThisSession, stuckNoticeH265, stuckNoticeUnknown
} from "./stuckEncoder";

export interface QualityProfile {
    width: number;
    height: number;
    fps: number;
    /** teto do encoder (RTCRtpSender maxBitrate) e x-google-max-bitrate */
    maxKbps: number;
}

/**
 * Perfis das 6 qualidades escolhiveis: a captura pede ate width x height (16:9) no fps escolhido, e o teto do encoder e o
 * do degrau (quality/levels.ts → LEVELS). Uma captura menor nao e ampliada: o getDisplayMedia so reduz para caber, e a
 * qualidade automatica nunca usa escala abaixo de 1.
 */
export const QUALITY = Object.fromEntries(QUALITIES.map(q => {
    const { height, fps, maxKbps } = LEVELS[q];
    return [q, { width: RESOLUTION_WIDTH[height], height, fps, maxKbps }];
})) as Record<Quality, QualityProfile>;

/**
 * x-google-start-bitrate, o MESMO em toda negociacao com todo peer (sendPlanFor). O libwebrtc so reaplica o inicio quando
 * ele muda, e reaplicar zera a estimativa de banda da conexao: ate a 0.2.9 ele acompanhava o degrau (10000 → 3000 numa
 * renegociacao do log de 30/10) e cada renegociacao derrubava a banda. 4000 kbps: o estimador comeca com folga para o
 * 720p e as sondagens iniciais dele (3x e 6x o inicio = 12 e 24 Mbps, com o teto de 20 Mbps) chegam ao 1080p60 em poucos
 * segundos num caminho bom; num caminho estreito (1,5-2,6 Mbps nos logs) estoura menos que os 10000 de antes.
 */
export const START_KBPS = 4000;

/** Onde o encoder de um envio roda: decide a degradationPreference dele (DEGRADATION_FOR). */
export type EncoderKind = "hardware" | "software";

/**
 * degradationPreference de um envio pelo tipo do encoder, na ordem: a primeira que o sender aceitar; recusadas todas,
 * nenhuma (applySenderParams). Medido no Chromium 156 (Edge sem janela, RTX 3070, 1080p60 de jogo, maxBitrate cortado
 * por 10 s; o valor e aceito e devolvido, um valor inventado da TypeError). fps mediano no corte:
 * - placa de video (NVENC pelo Media Foundation): "maintain-framerate-and-resolution" segura 55 fps em 1080p a 3 Mbps
 *   (QP 44) e ~42 a 2,2 Mbps; com "maintain-framerate" ou "balanced" a imagem ja cai para 540p a 3 Mbps; a 1,5 Mbps
 *   nenhuma das tres salva (~1 fps). Num soluco: so a imagem perde nitidez, nada encolhe;
 * - software (OpenH264, libvpx VP8/VP9): com "maintain-framerate-and-resolution" o fps desaba (OpenH264 22 → 7, VP8 30 →
 *   9) e, sem a adaptacao de CPU do WebRTC, fica abaixo da fonte ate sem corte (OpenH264 28, VP8 42). "balanced" segura
 *   ~55 fps encolhendo um pouco (OpenH264 960x540, VP8 1280x720) e o WebRTC volta a aliviar a CPU sozinho.
 * Recusada (Chromium antigo): "maintain-framerate", a de antes da 0.2.10.
 */
export const DEGRADATION_FOR: Record<EncoderKind, readonly string[]> = {
    hardware: ["maintain-framerate-and-resolution", "maintain-framerate"],
    software: ["balanced", "maintain-framerate"]
};

/** O que cada preferencia faz, para o log do envio. */
const DEGRADATION_TEXT: Record<string, string> = {
    "maintain-framerate-and-resolution": "mantém resolução e fps (num soluço só a imagem perde nitidez)",
    balanced: "encoder por software: equilibra resolução e fps (num soluço os dois cedem um pouco)",
    "maintain-framerate": "prioriza fps (o WebRTC pode reduzir a resolução sozinho)"
};

// o ":s" e o da fonte do PipeWire (Linux/Wayland), como em native.ts
const SOURCE_ID_RE = /^(screen|window):-?\d{1,20}:-?\d{1,10}(?::s)?$/;

/** A fonte unica do PipeWire (Linux/Wayland), ja escolhida no seletor do sistema: o som vem do PipeWire, nunca da janela. */
export const isPipeWireSource = (id: string) => id.endsWith(":s");

/** Pedido de aprovacao (Permitir/Recusar) sem resposta: recusado sozinho depois disto. */
export const APPROVAL_TIMEOUT_MS = 60_000;

interface ViewerSend {
    decision: CodecDecision;
    /** os registros deste envio (so log): a imagem nova depois de cada troca e a caixa-preta de quando ele para */
    trace: SendTrace;
    /** performance.now() de quando este envio comecou (so diagnostico: o contexto da saida do AV1 da placa) */
    startedAt?: number;
    /** codec que o encoder realmente usa (lido das estatisticas), para logar uma vez */
    reportedCodec?: string;
    /** parametros de envio ja aplicados uma vez (as mudancas seguintes sao logadas pela qualidade automatica) */
    applied?: boolean;
    /**
     * a preferencia que este sender aceitou, para o tipo de encoder `kind`: indice em DEGRADATION_FOR[kind] (as anteriores
     * foram recusadas: nao tenta de novo; o tamanho da lista = nenhuma). Ausente, ou de outro tipo: comeca pela primeira.
     */
    degradation?: { kind: EncoderKind; index: number; };
    /** onde o encoder roda, pelo 1o relato das estatisticas (depois de cada troca de codec); ausente = o esperado (encoderKindOf) */
    encoderKind?: EncoderKind;
    /** onde o encoder deveria rodar, decidido quando o envio comecou ou trocou de codec (expectedKindFor) */
    expectedKind?: EncoderKind;
    /** a checagem do encoder ja agiu neste espectador (H.264 por software): nunca de novo */
    fellBack?: boolean;
    /** o H.264 esta no OpenH264 de passagem (o WebRTC reduziu a resolucao para um tamanho que a placa nao aceita) */
    transientSoftware?: boolean;
    /**
     * o H.264 High deste envio caiu para o software e o envio ja foi trocado para o Baseline da placa (fallBack): so ESTE
     * espectador. NAO e fellBack: a checagem do encoder continua, para ver o Baseline cair tambem (ai e a queda de sempre:
     * sem o VP9 escolhido na mao, ele sai da live)
     */
    leftHigh?: boolean;
    /** leftHigh: quando trocou (performance.now()); ate assentar (leftHighPending) o relatorio e do encoder antigo */
    leftHighAt?: number;
    /** leftHigh: a troca assentou (o perfil deixou de ser High, a troca falhou ou o prazo acabou): as checagens voltam */
    leftHighSettled?: boolean;
    /** o video deste envio ja sai do PC (videoLeaving): a checagem do H.264 que nao sai (checkStall) acabou */
    sending?: boolean;
    /** checkStall: desde quando a conexao esta no ar e a captura entrega quadros sem nada do video sair */
    stall?: StallWatch;
    /** o espectador ja pediu outro codec (onCodecRequest): um pedido por envio */
    codecRequested?: boolean;
    /** a captura vista nas estatisticas deste envio (tick → noteCapture): o contador e quando ele andou por ultimo */
    capture?: { frames: number; movedAt: number | null; };
    /**
     * a placa de video travou neste envio (checkStall: nada do video saiu): contido (containStuck). Nada mais mexe no
     * sender, no transceiver nem na conexao dele, e `decision` nunca muda
     */
    stuck?: boolean;
    /**
     * o codec de fato no ar (o da ultima leitura das estatisticas: mimeType e, no H.264, o profile-level-id negociado).
     * E ele que leva a culpa quando o envio trava ou cai (blameOf), nao o que a decisao pediu
     */
    inUse?: { mime: string; profile: string | null; };
    /**
     * desde quando as estatisticas trazem, sem parar, o encoder de OUTRO codec (isForeignEncoder; so com a conexao no ar):
     * passado H264_STALL_MS o relatorio deixa de ser "de passagem" (checkForeign). Limpo quando um relatorio certo chega
     */
    foreignSince?: number;
    /** o que o checkForeign viu sair por ultimo (bytesSent, sem ele framesSent): se anda, o video esta saindo e foreignSince recomeca */
    foreignOut?: number | null;
    /** decisao H.265/AV1: as estatisticas ja mostraram ele no ar (checkHwOnly: sair dele depois = ele falhou) */
    hwOnlySeen?: boolean;
    /** o tamanho codificado (captura ÷ scaleResolutionDownBy) do ultimo setParameters nosso que deu certo (applySenderParams) */
    scaledSize?: string;
    /** o ultimo setParameters nosso que mudou o tamanho codificado: quando (performance.now()) e de qual para qual (resizeSuspect) */
    scaleChange?: { at: number; from: string; to: string; };
    /** o framesEncoded da ultima leitura e quando ele andou por ultimo (performance.now()): o encoder esta soltando quadros */
    encoded?: { frames: number; movedAt: number | null; };
    /** checkMuted: desde quando o envio que ja saia esta sem nada novo codificado nem enviado */
    mute?: MuteWatch;
    /** as respostas dele as checagens do ICE (o par em uso) e quando a ultima chegou (performance.now()): a rede esta viva */
    link?: { responses: number; movedAt: number | null; };
    /** contido porque o video parou no meio (checkMuted), para o aviso citar todos */
    muted?: boolean;
    /** trocando de codec por uma renegociacao (switchByOffer): sem quadro agora nao e o encoder mudo */
    switching?: boolean;
}

/**
 * Uma falha do H.265/AV1 ate este tempo depois de um setParameters nosso que mudou o tamanho (scaleResolutionDownBy) e
 * suspeita de reconfiguracao do encoder (live de 18/11: o H.265 caiu 1 s depois de 720p → 1080p), so registrada no log.
 */
const RESIZE_SUSPECT_MS = 5000;

/** Janela da checagem do H.264 que nao sai (checkStall). Contadores de quadros da captura (capturedFrames). */
interface StallWatch {
    /** performance.now() do inicio da janela */
    since: number;
    /** quadros da captura no inicio da janela e na ultima leitura */
    from: number;
    last: number;
    /** performance.now() da ultima leitura em que a captura tinha entregado quadros novos */
    lastChange: number;
    /** o que ja tinha saido no inicio da janela (bytesSent; sem ele, framesSent; null = nenhum dos dois relatado) */
    sent: number | null;
}

/** Janela do envio mudo (checkMuted): a mesma do checkStall, com o que o encoder ja tinha codificado. */
interface MuteWatch extends StallWatch {
    encoded: number;
}

/** Contadores do outbound-rtp de video que dizem se o video sai do PC (checkStall). null = nao relatado. */
interface SentCounters {
    /** framesSent: o libwebrtc conta junto com o framesEncoded (na hora de codificar), entao sozinho nao prova que saiu */
    frames: number | null;
    /** bytesSent: carga util de video que de fato saiu pela rede (com retransmissoes, sem padding) */
    bytes: number | null;
}

/** Qualidade automatica (core/quality/controller.ts) e monitor de imagem preta/congelada da captura atual. */
interface CaptureExtras {
    local: LocalCapture;
    quality: QualityController;
    monitor: CaptureMonitor | null;
    /** o que vai para os encoders (captureSizeOf) e a captura (sourceSizeOf), vistos na ultima checkCaptureSize */
    size: CaptureSize;
    source: { width: number; height: number; };
    /** performance.now() da ultima mudanca de tamanho vista (checkCaptureSize) */
    resizedAt: number;
    /** o onlyVp9 da captura foi ligado no meio (checkCaptureSize): volta quando o tamanho voltar a par */
    wentOdd?: boolean;
}

/** Depois de a janela capturada mudar de tamanho: OpenH264 nesse meio tempo e a reducao antiga, sendo reaplicada (checkEncoder). */
const RESIZE_GRACE_MS = 5000;

/** H.264 sem nada do video sair por este tempo, com a conexao e a captura no ar: o H.264 nao sai (checkStall). */
export const H264_STALL_MS = 8000;
/**
 * Video (bytesSent) que precisa sair do PC para a checagem do H.264 que nao sai acabar (videoLeaving): um quadro-chave e
 * mais alguns. Abaixo disso a checagem continua, entao um quadro-chave pequeno que sai sozinho e depois nada ainda e pego.
 */
export const SENT_MIN_BYTES = 20_000;
/** A captura sem quadro novo por este tempo parou (janela minimizada, tela parada): a janela do checkStall recomeca. */
const SOURCE_IDLE_MS = 2500;
/** Quadros que a captura precisa entregar na janela do checkStall (1 por segundo em media) para culpar o encoder. */
const STALL_MIN_SOURCE_FRAMES = 8;
/**
 * Um envio que ja saia sem nada novo por este tempo (checkMuted). Bem acima das pausas normais medidas (31/12, Electron 152):
 * o encoder que falha de verdade volta sozinho em 243 a 688 ms, e a maior pausa numa renegociacao foi de 3,2 s.
 */
export const MUTED_MS = 6000;
/**
 * Resposta do outro PC a uma checagem do ICE ate este tempo atras = a rede esta viva (checkMuted). O Chromium checa o par
 * em uso a cada 2,5 s no maximo. Com a internet caida, o controle de banda segura os quadros ANTES do encoder e a conexao
 * ainda leva alguns segundos para sair de "connected": sem isto, uma queda curta pareceria o encoder mudo.
 */
const LINK_ALIVE_MS = 4500;
/** Com um envio mudo (MUTED_MS), nenhum outro codificando ha este tempo = os codificadores da pagina morreram (encodersDead). */
const ENCODERS_DEAD_MS = 2000;
/** Outro envio pela placa com quadro novo ate este tempo atras esta saudavel (checkStall: placa cheia, nao travada). */
const HEALTHY_SEND_MS = 3000;
/** Quanto a troca de codec por renegociacao espera a resposta do outro lado, e de quanto em quanto confere (switchByOffer). */
export const RENEGOTIATE_MS = 8000;
const RENEGOTIATE_POLL_MS = 250;
/** Pedidos de codec (onCodecRequest) de uma mesma conexao: no maximo um a cada este tempo; o resto e ignorado. */
const CODEC_REQUEST_MIN_MS = 5000;
/**
 * Pedido de VP9 (onCodecRequest) so e atendido se a captura entregou algum quadro neste tempo (captureLive). Mais largo
 * que o SOURCE_IDLE_MS do checkStall: uma janela minimizada nao entrega nada o tempo todo, mas um desktop parado entrega
 * so quando muda (ja vimos fonte a 4-6 fps, e menos numa tela de carregamento).
 */
export const CODEC_REQUEST_CAPTURE_MS = 10_000;

const sends = new Map<PeerId, ViewerSend>();
/** performance.now() do ultimo pedido de codec de cada conexao (onCodecRequest) */
const codecRequestAt = new Map<PeerId, number>();
let starting = false;
/** startStreaming trocando a captura no ar: quem pede para assistir ate a troca acabar (sendTo espera; null = nao) */
let deferredJoins: Set<PeerId> | null = null;
/** a live pelo servidor que esta abrindo (startServerLive): sair da sala ou parar desiste dela */
let serverStart: AbortController | null = null;
let extras: CaptureExtras | null = null;
let tickCount = 0;

function qualityOf(local: LocalCapture): QualityController | null {
    return extras?.local === local ? extras.quality : null;
}

/** Tamanho atual da captura (a janela pode mudar de tamanho no meio): o que a tela ou a janela tem, o que se mostra. */
function sourceSizeOf(local: LocalCapture): { width: number; height: number; } {
    const s = captureTrackOf(local)?.getSettings();
    return { width: s?.width ?? local.info.width, height: s?.height ?? local.info.height };
}

const oddSize = (width = 0, height = 0) => width % 2 !== 0 || height % 2 !== 0;

/**
 * Tela com a captura por textura: pode ir direto, sem o acerto do tamanho (core/evenTrack.ts)? `real` = o 1o quadro. Par e
 * dentro do limite da qualidade, a partir de 1080p: sim, como na 0.4.18 (a tela cheia comum e o ultrawide, sem o custo do
 * Worker; nenhuma resolucao comum de jogo sai impar nesses limites). Em 720p, so se cabe com folga: encostada no limite, ela e
 * reduzida, e o jogo que troca a resolucao no meio a deixa impar (1920x1080 chega 1280x720, e 1360x768, 1275x720).
 */
export function screenGoesDirect(real: FrameSize, limit: { width: number; height: number; }): boolean {
    if (oddSize(real.width, real.height)) return false;
    return limit.height >= 1080
        ? real.width <= limit.width && real.height <= limit.height
        : real.width < limit.width && real.height < limit.height;
}

/**
 * O que vai para os encoders antes da nossa reducao: com o acerto do tamanho (local.even), o tamanho que sai dele (antes do
 * 1o quadro, o da captura completado: levels.paddedSide) e o multiplo dele, que decide as escalas; sem ele, o da captura.
 * Esse pode ser impar: com a captura por textura a janela chega no tamanho que tem (lives: 1219x800, 1274x819).
 */
function captureSizeOf(local: LocalCapture): CaptureSize {
    const size = sourceSizeOf(local);
    if (!local.even) return size;
    const { multiple } = local.even;
    return { ...local.even.outputSize() ?? { width: paddedSide(size.width, multiple), height: paddedSide(size.height, multiple) }, multiple };
}

/** A reducao de resolucao (levels.encodingFor) e o resto do encoding no degrau, para uma captura deste tamanho. */
const encodingOf = (level: QualityLevel, { width, height, multiple }: CaptureSize) => encodingFor(level, width, height, multiple);

/**
 * Plano de envio consultado pela RTCPeerConnection na negociacao (peerConnection.ts), para QUALQUER peer: a banda
 * (x-google-start/max-bitrate) vai em toda negociacao, assistindo ou nao, para o inicio nunca mudar (START_KBPS); o codec,
 * so para quem assiste. O x-google-max-bitrate fica no teto da qualidade escolhida (a qualidade automatica pode subir
 * depois sem renegociar); sem transmitir, o maior (20 Mbps).
 *
 * gpuOnly (a lista so com o codec decidido, sdp.ts → gpuOnlyList): pela decisao DESTE envio, nao pela configuracao de agora.
 * O VP9 na mao nunca. O que decide se ela vale na captura (shortListFor) e de onde pode vir um tamanho impar:
 * - da propria CAPTURA: com H.265 sozinho na lista, derruba o Discord. Uma janela com o acerto (local.even) nunca manda um;
 *   sem ele (a captura sem textura, ou ele nao ligou) pode mandar, entao ela fica com a lista inteira, como na 0.4.18;
 * - da nossa REDUCAO, com a captura par: a tela inteira, quando muda de resolucao com a escala de antes ainda valendo
 *   (1920x1080 ÷1,5 → 1366x768 = 911x512). Nao derruba (medido em 31/12, Chromium 152): o encoder recusa, nada sai, e o
 *   H.265 volta sozinho em ~300 ms quando o tamanho volta a par, no proximo tick (checkCaptureSize). Com o VP9 na lista ele
 *   trocaria para o VP9 e nao voltaria mais. Por isso a tela inteira continua com a lista curta.
 */
export function sendPlanFor(peerId: PeerId | null): SendPlan | null {
    if (!peerId) return null;
    const { local } = rt;
    const send = local?.viewers.has(peerId) ? sends.get(peerId) : undefined;
    return {
        codec: send?.decision.codec ?? null,
        h264Profile: send?.decision.h264Profile ?? null,
        ...(send?.decision.h264Backup ? { h264Backup: send.decision.h264Backup } : {}),
        ...(local && send && shortListFor(local) && isGpuDecision(send.decision) ? { gpuOnly: true } : {}),
        bitrate: { startKbps: START_KBPS, maxKbps: QUALITY[local?.quality ?? "1080p60"].maxKbps },
        label: peerLabel(peerId)
    };
}

/** A lista curta (e o que depende dela) vale nesta captura? So nao numa janela sem o acerto do tamanho (sendPlanFor). */
const shortListFor = (local: LocalCapture) => gpuOnlyList() && (local.source.kind !== "window" || !!local.even);

/** A imagem dos envios e a do programa da live: sem uma captura do Chromium aberta, ele esconde o nome do encoder (HIDDEN_ENCODER_TEXT). */
const programFeed = (local: LocalCapture) => !!local.even && !local.captureTrack;

/** Uma decisao que tem que sair da placa: tudo menos o VP9/VP8 (que so vem do VP9 escolhido na mao). */
const isGpuDecision = ({ codec }: CodecDecision) => HW_SEND_MIME.test(`video/${codec}`);

/**
 * O outro lado nao oferece o codec decidido (peerConnection.ts → PcHooks.codecMissing), antes de a descricao valer: o envio
 * sai agora. Senao o WebRTC mandaria o que ele oferece, em geral o VP8, ate a proxima leitura das estatisticas.
 */
export function onCodecMissing(peerId: PeerId | null) {
    const send = peerId ? sends.get(peerId) : undefined;
    if (!peerId || !send || !rt.local?.viewers.has(peerId)) return;
    dropNoGpu(peerId, `ele não negociou ${CODEC_LABEL[send.decision.codec]}`);
}

function captureErrorMessage(e: any, handlerCalled: boolean | null): string {
    const name = e?.name ?? "";
    const msg = String(e?.message ?? e ?? "");
    if (/activation|gesture/i.test(msg)) return "O Discord só permite iniciar a captura logo após um clique. Tente de novo.";
    if (handlerCalled === false) return "O pedido de captura não chegou ao Telinha (outro plugin pode estar interceptando a captura de tela).";
    if (name === "NotAllowedError") return "A captura foi recusada. Se a janela foi fechada, escolha outra.";
    if (name === "NotFoundError" || name === "NotReadableError" || name === "AbortError") return "Não foi possível capturar essa fonte (a janela foi fechada ou está protegida).";
    return "Falha ao capturar: " + errorText(e);
}

interface AccessChoice {
    access: AccessMode;
    password: string | null;
}

/** Valida "Quem pode assistir" (e a senha, no modo "password"). Lanca com a frase pronta em pt-BR. */
function validateAccess(mode: unknown, rawPassword: unknown): AccessChoice {
    if (!isStreamAccess(mode)) throw new Error("Opção de \"Quem pode assistir\" inválida.");
    if (mode === "friends" && !isIdentityConfigured()) throw new Error("\"Só meus amigos do Discord\" precisa da prova de identidade do Discord, que esta versão do Telinha não tem.");
    if (mode !== "password") return { access: mode, password: null };
    const password = normalizePassword(typeof rawPassword === "string" ? rawPassword : "");
    if (!password) throw new Error("Digite ou gere uma senha para esta transmissão.");
    if (!isValidPassword(password)) throw new Error(`A senha pode ter no máximo ${PASSWORD_MAX_CHARS} caracteres.`);
    return { access: mode, password };
}

function validateOptions(opts: StreamOptions) {
    const source = opts?.source as CaptureSource | undefined;
    if (!source || typeof source.id !== "string" || !SOURCE_ID_RE.test(source.id)) throw new Error("Fonte de captura inválida.");
    if (!isQuality(opts.quality)) throw new Error("Qualidade inválida.");
    // sem escolha: trocando de fonte, continua o modo atual; transmissao nova, "Todos da call"
    const access = opts.access === undefined ? null : validateAccess(opts.access, opts.password);
    return { source, profile: QUALITY[opts.quality], access };
}

/** O som da tela pelo Chromium do Discord (native.ts → screenAudioChromiumStatus) vale agora? Native antigo ou erro = nao. */
async function chromiumScreenAudio(native: TelinhaNative): Promise<{ available: boolean; reason: string; }> {
    const ask = (native as Partial<TelinhaNative>).screenAudioChromiumStatus;
    if (typeof ask !== "function") return { available: false, reason: "a parte nativa desta partida não sabe o som da tela pelo Chromium" };
    try {
        const status = await ask();
        return { available: status?.available === true, reason: typeof status?.reason === "string" ? status.reason : "sem resposta da parte nativa" };
    } catch (e) {
        return { available: false, reason: "não consegui conferir o som da tela pelo Chromium: " + errorText(e) };
    }
}

/** O acerto do tamanho dos quadros morreu no meio da live (core/evenTrack.ts → onFail). */
const EVEN_FAILED_TEXT = "A transmissão parou por um problema na captura. É só transmitir de novo.";
/** O acerto do tamanho nao ligou numa tela impar, e sem ele um quadro impar chegaria a placa: a transmissao nem comeca. */
export const EVEN_MISSING_TEXT = "Não deu para preparar a captura. Tente transmitir de novo. Se continuar, escolha VP9 em \"Formato de vídeo\".";

/** A captura terminou sozinha, sem a captura pela placa (com ela, o texto e o do captureEndedText). */
const CAPTURE_ENDED_TEXT = "A transmissão parou: a janela foi fechada ou a captura foi interrompida.";

const CHROMIUM_AUDIO_CUT_TEXT = "O som da tela foi desligado por segurança: o Discord não isolou o próprio som. Reabra o Discord.";
/** A segunda checagem do som pelo Chromium, depois da captura comecar (o servico de audio pode subir num Utility so no getDisplayMedia). */
const CHROMIUM_AUDIO_RECHECK_MS = 3000;

/** Para e tira do stream as faixas de audio (a transmissao segue so com video). */
function dropAudioTracks(stream: MediaStream) {
    for (const t of stream.getAudioTracks()) {
        t.stop();
        stream.removeTrack(t);
    }
}

/** A trava do som pelo Chromium passou de novo? Se nao, corta o audio do stream e avisa. Devolve true se cortou. */
async function recheckChromiumAudio(native: TelinhaNative, stream: MediaStream, isCurrent: () => boolean, when: string): Promise<boolean> {
    if (!stream.getAudioTracks().length || !isCurrent()) return false;
    const again = await chromiumScreenAudio(native);
    if (again.available || !stream.getAudioTracks().length || !isCurrent()) return false;
    log.warn(`Som da tela pelo Chromium: a trava reprovou ${when} (${again.reason}); removendo a faixa de áudio e transmitindo só o vídeo`);
    dropAudioTracks(stream);
    return true;
}

/** O programa da live troca a imagem dos envios, ou acabou com a live (server/live.ts, directProgram.ts). */
const programHooks = (kind: "screen" | "window") => ({
    images: (even: EvenTrack | null) => useProgramImages(rt.local!, even),
    ended(reason: string, text: string | null) {
        stopStreaming(reason);
        setLastError(text ?? captureEndedText(kind)?.message ?? CAPTURE_ENDED_TEXT);
    }
});

/** A captura do Chromium (getDisplayMedia), com o som que vem junto com ela. */
async function captureWithChromium(native: TelinhaNative, source: CaptureSource, quality: Quality, wantAudio: boolean, wantScreenAudio: boolean, helperName: string) {
    const profile = QUALITY[quality];
    // Nada de await longo entre o clique e o getDisplayMedia: a busca do PID para o audio roda no
    // main em paralelo e o handler espera por ela (ver native.ts). Tela inteira com audio: a pergunta do som pelo
    // Chromium vai junto com o preparo (um so vai-e-volta de IPC); o main refaz a mesma trava no preparo e so entrega
    // o loopbackWithoutChrome se ela passar, e o handler so da audio se o getDisplayMedia pedir (so pedimos se passou)
    const [chromium] = await Promise.all([
        wantScreenAudio && !isPipeWireSource(source.id) ? chromiumScreenAudio(native) : null,
        native.prepareDisplayMedia(source.id, source.name, wantAudio || wantScreenAudio)
    ]);
    // tela inteira: o audio pelo Chromium do Discord (loopbackWithoutChrome) ou, sem ele, pelo telinha-audio.exe
    const screenViaChromium = wantScreenAudio && chromium?.available === true;
    const audioPath = !(wantAudio || wantScreenAudio) ? " sem áudio"
        : wantAudio ? " com áudio" : screenViaChromium ? " com áudio pelo Chromium do Discord" : ` com áudio ${helperName}`;
    log.info(`Iniciando transmissão: ${source.id.startsWith("screen:") ? "tela" : "janela"} "${source.name}" em ${quality}${audioPath}`);
    if (wantScreenAudio && chromium && !screenViaChromium) log.info(`Som da tela pelo Chromium indisponível: ${chromium.reason}`);

    let stream: MediaStream;
    let handlerCalled: boolean | null = null;
    try {
        stream = await navigator.mediaDevices.getDisplayMedia({
            video: {
                width: { ideal: profile.width, max: profile.width },
                height: { ideal: profile.height, max: profile.height },
                frameRate: { ideal: profile.fps, max: profile.fps }
            },
            audio: wantAudio || screenViaChromium ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false
        });
    } catch (e) {
        const report = await native.finishDisplayMedia().catch(() => null);
        handlerCalled = report ? report.handlerCalled : false;
        if (report?.error) log.warn("Handler de captura: " + report.error);
        throw new Error(captureErrorMessage(e, handlerCalled));
    }

    const report = await native.finishDisplayMedia().catch(() => null);
    const [video] = stream.getVideoTracks();
    if (!video) {
        stream.getTracks().forEach(t => t.stop());
        throw new Error("A captura veio sem vídeo.");
    }
    return { stream, video, report, screenViaChromium };
}

const HWACCEL_OFF_TEXT = "A aceleração de hardware do Discord está desligada: sem ela, o Telinha não transmite. Ligue em Configurações > Avançado > Aceleração de hardware (o Discord reinicia).";

/** Devolve por onde ela foi: com o servidor cheio, nem sempre pelo que foi pedido. */
export async function startStreaming(opts: StreamOptions): Promise<"server" | "direct"> {
    const clickedAt = opts?.clickedAt ?? performance.now();
    if (starting) {
        // vai para lastError como as outras recusas (a barra e o seletor de fonte mostram o motivo); a partida em curso o limpa ao terminar
        const msg = "A transmissão já está sendo iniciada.";
        setLastError(msg);
        throw new Error(msg);
    }
    if (!rt.room) {
        const msg = "Entre em um canal de voz para transmitir.";
        setLastError(msg);
        throw new Error(msg);
    }

    if (discordHwAccelSetting() === false) {
        setLastError(HWACCEL_OFF_TEXT);
        throw new Error(HWACCEL_OFF_TEXT);
    }
    // sem nenhum encoder pela placa neste PC, a live nem comeca (a nao ser com o VP9 escolhido na mao); vale tambem na troca de
    // qualidade. Com uma live no ar e o H.264 da placa travado (h264HwStuck) sem outro caminho pela placa, a troca e recusada e a
    // live fica como esta (noGpuSendText → RECAPTURE_STUCK_TEXT); o resto segue as regras dela (recaptureLock)
    const noGpu = noGpuSendText();
    if (noGpu) {
        setLastError(noGpu);
        throw new Error(noGpu);
    }

    const { source, profile, access: chosenAccess } = validateOptions(opts);
    // a sala e a transmissao no ar agora: se mudarem ate a captura nova ficar pronta, ela e descartada (ver `gone`)
    const { room, local: onAir } = rt;
    // com a transmissao no ar, capturar de novo desmonta o envio de cada espectador (stopCapture): recaptureLock
    const early = onAir && recaptureLock(qualityLockOf(onAir), onAir.source.id === source.id);
    if (early) throw new Error(early);
    const kind = source.id.startsWith("screen:") ? "screen" : "window";
    // Linux (fonte do PipeWire, ":s"): o seletor do sistema nao diz de qual processo e a janela; vai o PC sem o Discord
    const pipeWire = isPipeWireSource(source.id);
    // janela: audio so do processo da janela (getDisplayMedia); tela inteira: audio do PC sem o Discord (telinha-audio.exe)
    const wantAudio = !!opts.withAudio && kind === "window" && !pipeWire;
    const wantScreenAudio = !!opts.withAudio && (kind === "screen" || pipeWire);
    starting = true;
    // a sonda WebCodecs do H.264 da placa (stuckEncoder.ts) nao comeca no meio de uma partida
    noteStreamStarting(true);
    /** o acerto do tamanho dos quadros desta captura (core/evenTrack.ts); ate o rt.local ser dela, um erro para ele no catch */
    let even: EvenTrack | null = null;
    /** a captura desta live e a do programa; null = a do Chromium */
    let program: DirectProgram | null = null;
    let misfit = onAir?.source.id === source.id ? onAir.misfit : undefined;

    try {
        const native = getNative();
        // o nome fica no log local; no diagnostico compartilhado sai como "[janela]" (log.ts → maskPrivate). Tela inteira
        // ("Tela 1"): so a linha abaixo, que a regra da linha da captura ja cobre
        if (kind === "window") notePrivateTitle(source.name);
        // no ar o caminho nao muda: trocar a fonte de uma live pelo servidor ja parou no qualityLockOf
        if (!onAir && opts.via === "server" && await startServerLive(source, kind, opts, chosenAccess)) return "server";

        /**
         * Trocando: o que impede a troca agora. De novo, antes do audio da tela (que toma o lugar do audio no ar: screenAudio.ts →
         * superseded): um espectador pode ter entrado durante a captura (o envio H.264 dele ainda nao mandou nada), ou a placa travou
         * nesse meio tempo (noGpuSendText: a captura nova recusaria todo mundo). Desiste sem mexer na captura no ar: so a nova
         * para. Daqui ate a troca, quem pede para assistir espera (deferredJoins) e recebe a captura nova: nada novo comeca no envio
         * que o stopCapture vai desmontar
         */
        const swapBlock = () => {
            if (!onAir) return null;
            const late = recaptureLock(qualityLockOf(onAir), onAir.source.id === source.id) ?? noGpuSendText();
            if (!late) deferredJoins ??= new Set();
            return late;
        };
        let late: string | null | undefined;
        let audioCutText: string | null = null;
        const openScreenAudio = async (sourceId?: string) => (await startScreenAudioCapture({
            sourceId,
            onEnded: reason => {
                // ainda antes de ir ao ar: o aviso e repetido depois que o rt.lastError e limpo, como o do corte
                audioCutText = `A transmissão continua, mas sem áudio: ${reason}.`;
                setLastError(audioCutText);
            }
        })).track;

        // desligada, nem uma espera a mais entre o clique e o getDisplayMedia
        if (programCaptureOn() || onAir?.program) {
            const opened = await openDirectProgram(source, opts.quality, {
                clickedAt, misfit,
                openSound: opts.withAudio ? async image => {
                    // trocando, ele cala o som que esta no ar: so com a imagem pronta
                    if (onAir) await image;
                    late = swapBlock();
                    return late ? null : openScreenAudio(source.id);
                } : undefined,
                before: onAir?.program
            }, programHooks(kind));
            const full = !onAir && (opts.via ?? "direct") !== "direct" ? ", porque o servidor está cheio" : "";
            if (opened instanceof Error) {
                late = undefined;
                audioCutText = null;
                misfit = opened.misfit ?? misfit;
                noteLivePath(`direta${full}, com a captura do Chromium (${opened.message})`);
            } else {
                program = opened;
                log.info(`Iniciando transmissão: ${kind === "screen" ? "tela" : "janela"} "${source.name}" em ${opts.quality} ${opts.withAudio ? "com" : "sem"} áudio, pelo programa do Telinha`);
                noteLivePath(`direta${full}, com a imagem do programa (${program.describe()})`);
            }
        }

        const helperName = pipeWire ? "pelo PipeWire" : "pelo ajudante telinha-audio.exe";
        const captured = program ? null : await captureWithChromium(native, source, opts.quality, wantAudio, wantScreenAudio, helperName);
        const stream = captured?.stream ?? new MediaStream(program!.sound ? [program!.sound] : []);
        const video = captured?.video ?? program!.even.track;
        const screenViaChromium = captured?.screenViaChromium === true;
        if (late === undefined) late = swapBlock();
        if (late) {
            stream.getTracks().forEach(t => t.stop());
            throw new Error(late);
        }
        // o som pelo Chromium: a trava de novo agora que a captura abriu (se o servico de audio subiu num Utility so agora, a
        // voz da call vazaria na live); reprovou = tira a faixa e segue so com video
        if (screenViaChromium && await recheckChromiumAudio(native, stream, () => true, "logo depois da captura abrir")) audioCutText = CHROMIUM_AUDIO_CUT_TEXT;
        if (captured && wantScreenAudio && !screenViaChromium) {
            try {
                stream.addTrack(await openScreenAudio());
            } catch (e) {
                log.warn(`${e instanceof Error ? e.message : String(e)} Transmitindo a tela sem áudio.`);
                // o exe foi barrado (Smart App Control/antivirus) ou nao existe: fica registrado em screenAudioHelperBlock()
                // (audio/screenAudio.ts), a deixa para ligar o som da tela pelo Chromium (setScreenAudioFlag) na proxima partida
                if (e instanceof ScreenAudioHelperError) {
                    log.info(`Ajudante de áudio ${e.helperProblem === "blocked" ? "bloqueado" : "ausente"}: o som da tela pelo Chromium do Discord dispensaria o telinha-audio.exe`);
                    await onScreenAudioHelperProblem(e.helperProblem);
                }
            }
        }
        // captura pela placa de video: a copia na hora (cada quadro copiado na chegada para uma textura nossa antes dos
        // envios, o "mini rollback", core/captureCopy.ts) esta desligada de fabrica desde a 0.3.8 (COPY_ON_ARRIVAL):
        // os envios usam a captura direto. Ligada (so em teste) e indisponivel: null, tambem direto
        const texture = !program && textureCaptureActive();
        // com a textura, a janela chega no tamanho exato dela, e o encoder H.265 da placa nao aceita impar: os envios usam a
        // faixa completada com preto (core/evenTrack.ts), seja qual for o codec (quem entra depois pode ir em outro). Tela: so
        // quando e impar ou pode ficar (screenGoesDirect). null (nao ligou, ja logou; com o PC carregado o Worker pode passar
        // do prazo): a janela vai na faixa original com a lista inteira (shortListFor), como na 0.4.18, e a tela par vai
        // direto; numa tela impar a lista so tem o codec da placa (sendPlanFor), entao so transmite com o VP9 escolhido na mao
        // (onlyVp9)
        let onlyVp9 = false;
        // tela: o limite da qualidade pode deixa-la impar (1360x768 em 720p = 1275x720), e o getSettings() agora ainda diz o
        // tamanho pedido (1280x720). Vale o do 1o quadro; sem ele, na duvida o acerto liga (o quadro que ja serve passa intacto)
        const real = texture && kind === "screen" ? await firstFrameSize(video) : null;
        // mudar a qualidade sem parar: o Chromium reaproveita a captura aberta, e o limite dela continua valendo (720p → 1080p
        // segue em 1280x720, e ainda pode ficar impar). Conta o menor dos dois
        const before = onAir?.source.id === source.id ? onAir.limit : undefined;
        const limit = before && before.height < profile.height ? before : { width: profile.width, height: profile.height };
        even = program?.even ?? null;
        if (texture) {
            const { width = 0, height = 0 } = real ?? video.getSettings();
            const odd = oddSize(width, height);
            if (kind === "window" || !real || !screenGoesDirect(real, limit)) {
                even = await startEvenTrack(video, undefined, kind === "screen" ? screenMultiple({ width, height }, limit) : undefined);
                onlyVp9 = !even && odd && gpuOnlyList() && kind === "screen";
            }
        }
        const copy = texture && !even && copyOnArrival() ? await startCaptureCopy(video) : null;
        if (texture && !copyOnArrival()) log.info("Captura pela placa: cópia na hora desligada (padrão desde a 0.3.8)");
        // o que mudou durante as esperas: a captura nova nao serve mais e so ela para. Com a transmissao que estava no ar
        // parada, seguir a traria de volta sozinha, e sem a senha dela; e a captura que ja acabou nao avisa mais ("ended")
        const gone = rt.room !== room ? "Você saiu do canal de voz enquanto a transmissão começava."
            : rt.local !== onAir ? "A transmissão parou enquanto a captura nova começava. É só transmitir de novo."
                : video.readyState === "ended" ? captureEndedText(kind)?.message ?? CAPTURE_ENDED_TEXT
                    : onlyVp9 && !vp9ByHand() ? EVEN_MISSING_TEXT : null;
        if (gone) {
            copy?.stop();
            stream.getTracks().forEach(t => t.stop());
            throw new Error(gone);
        }
        const [audio] = stream.getAudioTracks();

        // o encoder le o contentHint da faixa que o envio usa (a de tamanho acertado ou a copia, quando ligadas)
        const made = even?.track ?? copy?.track;
        video.contentHint = "motion";
        if (made) made.contentHint = "motion";
        if (audio) audio.contentHint = "music";
        if (captured && wantAudio) log.info(`Áudio: ${audio ? "capturando" : "sem faixa de áudio"} — ${captured.report?.audio?.reason ?? "sem decisão do handler"}`);
        else if (screenViaChromium) {
            log.info(audio
                ? "Áudio da tela: pelo Chromium do Discord (sem o Discord)"
                : `Áudio da tela: o Chromium do Discord não entregou faixa de áudio; transmitindo a tela sem áudio — ${captured!.report?.audio?.reason ?? "sem decisão do handler"}`);
        } else if (wantScreenAudio) log.info(`Áudio da tela: ${audio ? `${helperName} (o PC sem o Discord)` : "sem faixa de áudio"}`);

        // numa tela o getSettings() ainda pode dizer o tamanho pedido: aparece o do 1o quadro
        const s = { ...video.getSettings(), ...real };
        const info: StreamInfo = {
            kind,
            title: source.name.slice(0, 200),
            hasAudio: !!audio && !audioCutText,
            width: Math.round(s.width ?? profile.width),
            height: Math.round(s.height ?? profile.height),
            fps: Math.round(s.frameRate ?? profile.fps)
        };

        // trocar de fonte com a transmissao no ar: os espectadores atuais recebem a nova (e o modo continua, se nao veio outro)
        const previous = rt.local;
        const keepViewers = previous ? [...previous.viewers] : [];
        const access: AccessChoice = chosenAccess ?? (previous ? { access: previous.access, password: previous.password } : { access: "all", password: null });
        // escolha nova de "Quem pode assistir" ao trocar de fonte: vale como setStreamAccess (antes de stopCapture apagar a senha)
        const accessChanged = !!previous && (access.access !== previous.access || access.password !== previous.password);
        const carried = carryCodecs(keepViewers);
        if (previous) stopCapture(previous, "trocando de fonte");

        const local: LocalCapture = {
            stream: made ? new MediaStream([made, ...stream.getAudioTracks()]) : stream, ...(program ? { program } : { captureTrack: video, limit, ...(misfit && { misfit }) }), copy, even, onlyVp9,
            source: { ...source }, quality: opts.quality, info, startedAt: Date.now(), viewers: new Set(),
            access: access.access, password: access.password
        };
        rt.local = local;
        copy?.onFail(() => {
            if (rt.local === local) dropCopy(local);
        });
        rt.lastError = null;
        if (audioCutText) setLastError(audioCutText);
        else if (screenViaChromium && audio) {
            // a segunda checagem, uma vez, uns segundos depois
            setTimeout(() => {
                void recheckChromiumAudio(native, local.stream, () => rt.local === local, "3 s depois da captura abrir").then(cut => {
                    if (!cut || rt.local !== local) return;
                    local.info = { ...local.info, hasAudio: false };
                    setLastError(CHROMIUM_AUDIO_CUT_TEXT);
                    sendPresence();
                    publish();
                }).catch(() => { });
            }, CHROMIUM_AUDIO_RECHECK_MS);
        }
        warnPinnedAv1();
        startExtras(local, video);
        // sem esperar o tick: a escala certa para o tamanho novo (a antiga so erra a qualidade, levels.scaleFamily)
        even?.onSize(() => {
            if (extras?.local === local) checkCaptureSize(extras);
        });

        // o fim da captura pelo programa quem diz e ele (programHooks)
        captured?.video.addEventListener("ended", () => {
            if (rt.local !== local) return;
            // com a "Captura pela placa de vídeo" valendo, a placa de video que reinicia tambem encerra a captura (core/captureBoost.ts)
            const gpu = captureEndedText(kind);
            log.warn(gpu?.log ?? "A captura terminou sozinha (janela fechada ou captura interrompida pelo sistema)");
            stopStreaming("a captura terminou");
            setLastError(gpu?.message ?? CAPTURE_ENDED_TEXT);
        });

        log.info(`Transmitindo ${info.width}x${info.height} @ ${info.fps} fps${info.hasAudio ? " com áudio" : ""} · quem pode assistir: ${ACCESS_LABEL[local.access]}`);
        // 2K numa tela/janela de 1080p ou menos: vai no tamanho dela (sem ampliar), uma linha so
        const sizeNote = sourceSizeNote(local.quality, kind, info.height, info.width);
        if (sizeNote) log.info(sizeNote);
        // o modo da captura (live com jogo pesado, core/captureBoost.ts): para comparar com e sem pelo "fonte N" do envio
        noteCaptureStarted(!!program);
        // o peso da live (placa de video e processador do Discord e do jogo, core/liveWeight.ts): so mede
        void startLiveWeight(local.source.id);
        sendPresence();
        const waiting = deferredJoins ?? [];
        deferredJoins = null;
        for (const peerId of [...keepViewers, ...waiting]) sendTo(peerId, carried.get(peerId));
        if (accessChanged) resetAccessGuards();
        publish();
        // o acerto morreu no meio: NUNCA de volta para a faixa original (um quadro impar para o H.265 e derruba o Discord). Por
        // ultimo porque, se ele ja morreu, a chamada vem na hora
        if (!program) even?.onFail(() => {
            if (rt.local !== local) return;
            stopStreaming("o acerto do tamanho dos quadros parou");
            setLastError(EVEN_FAILED_TEXT);
        });
        return "direct";
    } catch (e) {
        // o rt.local ainda nao e desta captura: o stopCapture nunca vai parar o acerto dela
        if (even && rt.local?.even !== even) even.stop();
        if (program && rt.local?.program !== program) void program.shut();
        // a live que ficou no ar: o programa dela tinha fechado para dar lugar a captura nova
        if (onAir && rt.local === onAir) void onAir.program?.reopen();
        const msg = e instanceof Error ? e.message : String(e);
        log.error("Não foi possível transmitir: " + msg);
        setLastError(msg);
        throw e instanceof Error ? e : new Error(msg);
    } finally {
        starting = false;
        noteStreamStarting(false);
        // a troca falhou: quem pediu enquanto isso vai para a captura que ficou no ar
        const waiting = deferredJoins;
        deferredJoins = null;
        for (const peerId of waiting ?? []) sendTo(peerId);
    }
}

/**
 * Live nova pelo servidor (core/server/live.ts): a captura e a imagem sao do programa dela, entao nada da captura daqui roda.
 * false = ele esta cheio, e a live vai direto deste PC.
 */
async function startServerLive(source: CaptureSource, kind: "screen" | "window", { quality, withAudio }: StreamOptions, chosenAccess: AccessChoice | null): Promise<boolean> {
    log.info(`Iniciando transmissão: ${kind === "screen" ? "tela" : "janela"} "${source.name}" em ${quality} ${withAudio ? "com" : "sem"} áudio, pelo servidor`);
    serverStart = new AbortController();
    try {
        await openServerLive({ source, kind, quality, withAudio: !!withAudio, signal: serverStart.signal }, {
            started(started, notice) {
                const local: LocalCapture = { ...started, qualityLock: QUALITY_LOCK_SERVER, ...(chosenAccess ?? { access: "all", password: null }) };
                rt.local = local;
                setLastError(notice);
                noteLivePath("pelo servidor");
                const { info } = local;
                log.info(`Transmitindo ${info.width}x${info.height} @ ${info.fps} fps${info.hasAudio ? " com áudio" : ""} pelo servidor · quem pode assistir: ${ACCESS_LABEL[local.access]}`);
                sendPresence();
                publish();
            },
            reply,
            remove: removeFrom,
            direct: sendDirectFromServer,
            ...programHooks(kind)
        });
        return true;
    } catch (e) {
        if (!fullGoesDirect((e as Error).cause)) throw e;
        // o programa dela sai antes de outra captura comecar
        await withTimeout(getNative().stopLive().catch(() => { }), LEAVE_MS);
        return false;
    } finally {
        serverStart = null;
    }
}

/**
 * Inicio da transmissao com o AV1 fixado que este PC nao pode mandar agora (codec.ts → whyNoHwOnlyHere: a placa nao
 * codifica AV1, o WebRtcAV1HWEncode nao ligou nesta partida, a sonda nao passou...): cada espectador vai no automatico
 * (nunca o AV1 por software), e a barra do Telinha diz por que. Com este PC pronto, nada (cada espectador ainda passa
 * por chooseCodec, que confere o lado dele).
 */
function warnPinnedAv1() {
    if (settings.store.codec !== "av1") return;
    const why = whyNoHwOnlyHere("av1", getLocalCaps());
    if (!why) return;
    log.warn(`O formato de vídeo está fixado em AV1, mas ${why}: esta transmissão vai no automático (o AV1 nunca vai por software)`);
    rt.lastError = `O formato de vídeo está fixado em AV1, mas ${why}. A transmissão vai no Automático.`;
}

/** Qualidade automatica + monitor de imagem preta/congelada para a captura que acabou de comecar. */
function startExtras(local: LocalCapture, video: MediaStreamTrack) {
    const quality = new QualityController({
        ceiling: local.quality,
        enabled: () => settings.store.autoQuality !== false,
        sender: peerId => videoSender(peerId, local),
        apply: (peerId, level) => applySenderParams(peerId, local, level),
        label: peerLabel,
        captureSize: () => captureSizeOf(local),
        motion: () => (extras?.local === local ? extras.monitor?.motion() ?? null : null),
        hiddenOnGpu: peerId => (programFeed(local) ? encoderKindOf(sends.get(peerId)) === "hardware" : null),
        sourceFrames: (key, frames) => {
            if (extras?.local === local) extras.monitor?.noteSourceFrames(key, frames);
        },
        // a "Captura pela placa de vídeo" vale nesta partida do Discord: o captureEndedText so tem texto nesse caso
        // (core/captureBoost.ts, a mesma condicao do "Modo da captura: pela placa de vídeo")
        gpuCapture: () => captureEndedText(local.info.kind) != null,
        liveWeight: currentLiveWeight,
        changed: () => {
            if (rt.local !== local || local.server) return;
            local.autoQuality = quality.state;
            publish();
        }
    });
    // pelo servidor, a barra fala da live inteira, e isto e so de quem recebe direto
    if (!local.server) {
        local.autoQuality = quality.state;
        local.captureWarning = null;
    }
    extras = { local, quality, monitor: monitorCapture(local, video), size: captureSizeOf(local), source: sourceSizeOf(local), resizedAt: -Infinity };
}

function monitorCapture(local: LocalCapture, track: MediaStreamTrack): CaptureMonitor | null {
    const monitor = new CaptureMonitor({
        track,
        kind: local.info.kind,
        onWarning: message => {
            // pelo servidor, o aviso da barra e o do programa (server/live.ts → warn)
            if (rt.local !== local || local.server) return;
            local.captureWarning = message;
            publish();
        }
    });
    return monitor.start() ? monitor : null;
}

/** A janela capturada mudou de tamanho ha pouco (ou mudou e o tick ainda nao viu): a reducao ainda esta sendo reaplicada. */
function resizing(local: LocalCapture): boolean {
    if (extras?.local !== local) return false;
    const now = captureSizeOf(local);
    return now.width !== extras.size.width || now.height !== extras.size.height || performance.now() - extras.resizedAt < RESIZE_GRACE_MS;
}

/**
 * A queda do H.265/AV1 deste envio foi pelo TAMANHO da captura, nao um defeito da placa: o motivo, sem ponto; null = nao.
 * O encoder da placa so aceita tamanho par (captura ou tamanho codificado impar: o WebRTC troca sozinho para o VP9). Logo
 * depois de a janela mudar de tamanho (resizing) tambem: arrastando a borda ela passa por tamanhos impares entre duas
 * checagens e pode parar num par. Com o acerto do tamanho (local.even) a captura nunca chega impar ao encoder.
 */
function sizeCause(local: LocalCapture, enc: EncoderReport): string | null {
    const what = local.source.kind === "screen" ? "a tela" : "a janela";
    const capture = captureSizeOf(local);
    const onlyEven = "e a placa de vídeo só aceita tamanho par";
    if (oddSize(capture.width, capture.height)) return `${what} está em ${capture.width}x${capture.height}, ${onlyEven}`;
    if (oddSize(enc.width, enc.height)) return `o vídeo está sendo codificado em ${enc.width}x${enc.height}, ${onlyEven}`;
    if (resizing(local)) {
        const now = sourceSizeOf(local);
        return `${what} acabou de mudar de tamanho (agora ${now.width}x${now.height})`;
    }
    return null;
}

/**
 * A captura mudou de tamanho (janela redimensionada no meio): a reducao de resolucao de cada espectador e relativa ao
 * tamanho (levels.encodingFor) e a antiga pode dar tamanho impar no novo (medido: 1904x1040 com a escala de 1798x1080
 * = 1268x693, OpenH264). Se a escala de algum espectador muda, a qualidade automatica reaplica o degrau de todos. A cada
 * segundo (tick) e, com o acerto do tamanho (local.even), na hora em que o tamanho que sai muda; ali a antiga continua par
 * (levels.scaleFamily), e so o tamanho do degrau que estaria errado.
 */
function checkCaptureSize(ex: CaptureExtras) {
    const { local, quality } = ex;
    // o aviso "2K escolhido, a janela tem 1080p" da barra so e refeito ao publicar: se o tamanho novo muda o texto, publica
    const shown = ex.source;
    const source = ex.source = sourceSizeOf(local);
    if ((source.width !== shown.width || source.height !== shown.height)
        && sourceSizeNote(local.quality, local.info.kind, shown.height, shown.width) !== sourceSizeNote(local.quality, local.info.kind, source.height, source.width)) publish();
    const before = ex.size;
    const now = captureSizeOf(local);
    if (now.width === before.width && now.height === before.height) return;
    ex.size = now;
    ex.resizedAt = performance.now();
    // uma tela sem o acerto ficou impar no meio. Raro: ela foi direto por caber no limite da qualidade (screenGoesDirect) e
    // passou dele, ou o 1o quadro nao veio, ou o acerto nao ligou. A lista so com H.265 (ou AV1) nao aguenta. So com gente em
    // H.264, segue (ele vai pelo OpenH264 de passagem, como na 0.4.18). De volta a par, a placa serve de novo para quem entra
    // (o onlyVp9 do startStreaming fica). Janela sem o acerto: nada
    const odd = oddSize(now.width, now.height);
    if (ex.wentOdd && !odd) local.onlyVp9 = ex.wentOdd = false;
    if (shortListFor(local) && !local.even && !local.onlyVp9 && odd && textureCaptureActive()) {
        local.onlyVp9 = ex.wentOdd = true;
        if ([...local.viewers].some(peerId => isHwOnlyCodec(sends.get(peerId)?.decision.codec ?? "vp9"))) {
            log.warn(`A captura passou para ${now.width}x${now.height} (ímpar) e a placa de vídeo só aceita tamanho par`);
            stopStreaming("a captura ficou com tamanho ímpar");
            setLastError(EVEN_FAILED_TEXT);
            return;
        }
    }
    const changed = [...local.viewers].some(peerId => {
        const level = quality.levelFor(peerId);
        return encodingOf(level, before).scaleResolutionDownBy !== encodingOf(level, now).scaleResolutionDownBy;
    });
    if (!changed) return;
    logThrottled("capture-resized", "info", `A captura mudou de ${before.width}x${before.height} para ${now.width}x${now.height}: recalculando a redução de resolução `
        + "dos espectadores (em tamanho par, para a placa de vídeo continuar codificando H.264)", 10_000);
    quality.captureResized();
}

/**
 * A copia na hora parou no meio (core/captureCopy.ts → onFail, ou o checkStall vendo a copia parada): cada envio volta
 * para a faixa original da captura (replaceTrack, sem renegociar) com a janela do checkStall do zero, e quem pedir
 * depois recebe a original. Envio travado (contained) fica como esta.
 */
function dropCopy(local: LocalCapture) {
    const { copy } = local;
    const source = local.captureTrack;
    if (!copy || !source) return;
    swapVideo(local, copy.track, source, "cópia na hora", "captura direta");
    local.copy = null;
    copy.stop();
    publish();
}

/** Troca a faixa de video em cada envio, sem renegociar. */
function swapVideo(local: LocalCapture, from: MediaStreamTrack, to: MediaStreamTrack, was: string, now: string) {
    for (const peerId of local.viewers) {
        if (contained(peerId)) continue;
        // o encoder passa a receber outra faixa: a janela do checkStall recomeca (sem quadro ate aqui nao era culpa dele)
        const send = sends.get(peerId);
        if (send) send.stall = undefined;
        send?.trace.changed(`faixa: ${was} → ${now}`);
        videoSender(peerId, local)?.replaceTrack(to).catch(e => log.warn(`Falha ao voltar ${peerLabel(peerId)} para a ${now}: ${errorText(e)}`));
    }
    local.stream.removeTrack(from);
    local.stream.addTrack(to);
}

/**
 * Live pelo servidor com gente que nao coube nele (server/live.ts → goDirect): a imagem do programa vira a captura dos envios
 * diretos, com a qualidade automatica e os vigias de sempre. Outra faixa no meio (tambem na live direta: directProgram.ts) = a
 * anterior parou, e ela entra nos mesmos envios. null = ninguem mais recebe direto.
 */
function useProgramImages(local: LocalCapture, even: EvenTrack | null) {
    const before = local.even;
    local.even = even;
    if (!even) {
        stopExtras(local);
        local.stream = local.server!.sound;
    } else if (before) {
        swapVideo(local, before.track, even.track, "imagem do programa", "imagem nova do programa");
        if (extras?.local !== local) return;
        extras.monitor?.stop();
        extras.monitor = monitorCapture(local, even.track);
        // o aviso era da imagem que parou; pelo servidor, o da barra nao e daqui
        if (local.server) return;
        local.captureWarning = null;
        publish();
    } else {
        local.stream = new MediaStream([even.track, ...local.stream.getAudioTracks()]);
        startExtras(local, even.track);
    }
}

function stopExtras(local: LocalCapture) {
    if (extras?.local !== local) return;
    extras.quality.dispose();
    extras.monitor?.stop();
    extras = null;
}

/** A configuracao autoQuality mudou (settings.ts). */
export function onAutoQualitySettingChanged() {
    if (rt.local) qualityOf(rt.local)?.settingChanged();
}

/**
 * Remove o stream de todos os espectadores e para a captura (sem mexer na presenca).
 *
 * Envio travado na placa de video (containStuck): fica de fora do removeStream (o removeTrack dele termina numa
 * renegociacao que destroi o envio e trava o Discord). As faixas da captura param do mesmo jeito (track.stop()), tambem
 * a de video que alimenta o encoder travado. Por que isso nao chega na desmontagem do encoder:
 * - no libwebrtc, o VideoRtpSender so reage a faixa quando muda o contentHint (VideoRtpSender::OnChanged); a faixa que
 *   termina so muda o estado dela para "ended" e para de entregar quadros. Nada chama SetSend, SetCodec nem
 *   RecreateWebRtcStream, e o encoder so e liberado quando o envio e destruido;
 * - nos logs de 31/10 (01:43 e 01:55), o removeTrack sincrono ja tinha soltado a faixa do encoder (SetVideoSend com
 *   fonte nula) e o Discord seguiu vivo: a presenca enviada depois chegou. O que travou veio depois, na renegociacao que
 *   destroi o envio. Parar a faixa e o mesmo efeito para o encoder (para de chegar quadro), sem renegociar;
 * - sem quadros, o encoder travado tambem nao recebe mais Encode(), entao o fallback para software do WebRTC (que
 *   liberaria o encoder da placa) nunca e disparado por um erro de Encode.
 * track.enabled = false NAO e usado: a faixa desligada manda quadros pretos, que podem vir em outro tamanho e
 * reconfigurar o encoder (InitEncode → Flush num encoder que nao solta nada). Deixar a captura rodando ate o Discord
 * reiniciar tambem seria seguro, mas a janela continuaria sendo capturada e alimentando o encoder travado.
 */
function stopCapture(local: LocalCapture, reason: string) {
    stopExtras(local);
    local.server?.stop();
    const viewers = [...local.viewers];
    local.viewers.clear();
    const streams = new Map(viewers.map(v => [v, streamFor(v, local)]));
    for (const v of viewers) sends.delete(v);
    const healthy = viewers.filter(v => !contained(v));
    for (const stream of new Set(healthy.map(v => streams.get(v)!))) {
        if (!rt.room || !hasTracks(stream)) continue;
        try {
            rt.room.removeStream(stream, { target: healthy.filter(v => streams.get(v) === stream) });
        } catch (e) {
            log.warn("Falha ao remover o stream dos espectadores: " + errorText(e));
        }
    }
    if (healthy.length < viewers.length) {
        log.warn(`Envio travado pela placa de vídeo deixado como está para ${viewers.filter(v => !healthy.includes(v)).map(peerLabel).join(", ")} `
            + "(desmontar travaria o Discord): só a captura para");
    }
    local.stream.getTracks().forEach(t => t.stop());
    local.copy?.stop();
    local.even?.stop();
    void local.program?.shut();
    local.captureTrack?.stop();
    // a senha vale so para esta captura (trocando de fonte, a nova ja recebeu uma copia)
    local.password = null;
    if (rt.local === local) rt.local = null;
    log.info(`Transmissão encerrada (${reason})`);
}

export function stopStreaming(reason = "parada pelo usuário") {
    const { local } = rt;
    if (!local) {
        serverStart?.abort("A transmissão foi parada antes de começar.");
        return;
    }
    stopCapture(local, reason);
    // quem esperava a sonda da placa para assistir (waitForProbe) nao espera mais
    for (const peerId of [...probeWaits.keys()]) endProbeWait(peerId);
    // "Prioridade da captura na placa de vídeo": o Discord volta para a classe que tinha (core/captureBoost.ts)
    noteCaptureStopped();
    stopLiveWeight();
    endOfStreamGuards();
    sendPresence();
    publish();
    // H.265 ou AV1 fixado com a transmissao no ar: a sonda dele, que esperava, roda agora (stuckEncoder.ts; as mesmas regras)
    void onStreamStopped();
}

// #region quem pode receber

type Refusal = "outsider" | BlockReason | "duplicate";

const REFUSAL_TEXT: Record<Exclude<Refusal, "outsider">, string> = {
    kicked: "foi expulso por você",
    declined: "foi recusado por você nesta transmissão",
    tooManyAttempts: `errou a senha ${MAX_PASSWORD_ATTEMPTS} vezes nesta transmissão`,
    duplicate: "outra conexão diz ser a mesma pessoa (identidade duplicada)"
};

/** Por que um pedido foi recusado (log do transmissor). */
const DENY_TEXT: Record<WatchDeniedReason, string> = {
    ...REFUSAL_TEXT,
    timeout: "o pedido de aprovação expirou",
    friendsOnly: "a transmissão é só para amigos e essa pessoa não é sua amiga no Discord",
    notVerified: "a transmissão é só para amigos e essa pessoa não provou a identidade do Discord (não verificado)",
    nogpu: "sem formato pela placa de vídeo",
    noh265: "a placa de vídeo de lá não abre H.265"
};

const BLOCK_TEXT: Record<BlockReason, { why: string; until: string; rank: number; }> = {
    declined: { why: "recusado por você", until: "até esta transmissão acabar", rank: 1 },
    tooManyAttempts: { why: `bloqueado por errar a senha ${MAX_PASSWORD_ATTEMPTS} vezes`, until: "até esta transmissão acabar", rank: 2 },
    kicked: { why: "expulso por você", until: "até você sair da call", rank: 3 }
};

/** Desafios de senha pendentes (um por conexao, uso unico, ~2 min) e erros de senha por discordUserId, nesta transmissao. */
const challenges = new PasswordChallenges();
const wrongAttempts = new Map<string, number>();
/** muda a cada troca do modo/senha: uma prova conferida durante a troca nao vale (vira um desafio novo) */
let accessGeneration = 0;

/** Por que esta conexao nao pode receber a transmissao agora; null = pode. A admissao (rejectOutsiders) vem primeiro. */
function refusalFor(peerId: PeerId): Refusal | null {
    const entry = rt.peers.get(peerId);
    if (!entry?.hello || entry.incompatible || !entry.admitted) return "outsider";
    const block = blockOf(peerId, entry.hello.discordUserId);
    if (block) return block.reason;
    if (entry.duplicate) return "duplicate";
    return null;
}

/** Resposta ao espectador na acao "watch" (so para peers admitidos: quem esta fora nao recebe nada). */
function reply(peerId: PeerId, message: WatchReplyMessage) {
    if (!rt.peers.get(peerId)?.admitted) return;
    rt.watchAction?.send(message, { target: peerId })
        .catch(e => logThrottled(`watch-reply:${peerId}`, "warn", `Falha ao responder ${peerLabel(peerId)}: ${errorText(e)}`));
}

function deny(peerId: PeerId, reason: WatchDeniedReason) {
    reply(peerId, { op: "denied", reason });
}

function nameOf(peerId: PeerId) {
    const p = rt.peers.get(peerId);
    return p?.presence?.username ?? p?.hello?.username ?? "?";
}

function cancelPending(peerId: PeerId, denyWith: WatchDeniedReason | null) {
    const p = rt.pending.get(peerId);
    if (!p) return false;
    clearTimeout(p.timer);
    rt.pending.delete(peerId);
    if (denyWith) deny(peerId, denyWith);
    publish();
    return true;
}

function approvalInput(peerId: PeerId): ApprovalInput {
    return {
        configured: isIdentityConfigured(),
        identity: rt.peers.get(peerId)?.identity ?? "unverified",
        requireVerified: settings.store.requireVerifiedIdentity !== false
    };
}

/** Amigo no Discord de quem transmite. RelationshipStore so e lido aqui, na hora do pedido (nunca no carregamento). */
function isFriend(discordUserId: string): boolean {
    try {
        return RelationshipStore?.isFriend?.(discordUserId) === true;
    } catch {
        return false;
    }
}

/**
 * Decide o pedido desta conexao com o modo atual (core/access.ts). `proof` "wrong" ja conta mais um erro de senha
 * para o discordUserId anunciado. null = sem transmissao ou peer sumiu.
 */
function decideFor(peerId: PeerId, proof: ProofState): WatchDecision | null {
    const entry = rt.peers.get(peerId);
    const { local } = rt;
    if (!local || !entry?.hello) return null;
    const id = entry.hello.discordUserId;
    let attempts = wrongAttempts.get(id) ?? 0;
    if (proof === "wrong") wrongAttempts.set(id, ++attempts);
    const input: WatchAccessInput = {
        configured: isIdentityConfigured(),
        mode: local.access,
        identity: entry.identity,
        admitted: entry.admitted && !entry.incompatible,
        blocked: blockOf(peerId, id)?.reason ?? null,
        duplicate: entry.duplicate,
        approved: rt.approved.has(peerId),
        requireVerified: settings.store.requireVerifiedIdentity !== false,
        friend: local.access === "friends" && isFriend(id),
        proof,
        wrongAttempts: attempts
    };
    return decideWatch(input);
}

/** Aplica a decisao: manda o stream, abre o pedido de aprovacao, pede a senha ou recusa. */
function applyDecision(peerId: PeerId, d: WatchDecision, proof: ProofState) {
    switch (d.kind) {
        case "ignore":
            logThrottled(`watch-refused:${peerId}`, "warn", `${peerLabel(peerId)} pediu para assistir, mas não está admitido: ignorado`);
            return;
        case "send":
            if (proof === "ok") log.info(`${peerLabel(peerId)} acertou a senha`);
            sendTo(peerId);
            return;
        case "approval":
            requestApproval(peerId);
            return;
        case "password":
            askPassword(peerId, d.wrong, d.attemptsLeft);
            return;
        case "deny":
            if (d.block) {
                block(peerId, "tooManyAttempts");
                return;
            }
            logThrottled(`watch-denied:${peerId}:${d.reason}`, "warn", `${peerLabel(peerId)} pediu para assistir, mas ${DENY_TEXT[d.reason]}: recusado`);
            deny(peerId, d.reason);
    }
}

/** Pede a senha: desafio novo (nonce de uso unico, ~2 min). A senha nunca trafega, so a prova (protocol.ts, passo 7). */
function askPassword(peerId: PeerId, wrong: boolean, attemptsLeft: number) {
    const { nonce } = challenges.issue(peerId);
    const left = attemptsLeft === 1 ? "resta 1 tentativa" : `restam ${attemptsLeft} tentativas`;
    if (wrong) log.warn(`${peerLabel(peerId)} errou a senha (${left})`);
    else logThrottled(`watch-password:${peerId}`, "info", `${peerLabel(peerId)} pediu para assistir: a transmissão é com senha, pedindo a senha (${left}). `
        + "Se ele usa uma versão antiga do Telinha (v0.1.0), ela não entende o pedido de senha: o pedido dele expira sem resposta.", 60_000);
    reply(peerId, { op: "password", nonce, attemptsLeft, ...(wrong ? { wrong: true } : {}) });
}

/**
 * Prova de senha recebida: consome o desafio pendente (uso unico) e confere em tempo constante. Sem desafio valido
 * (vencido, ja usado, senha trocada no meio) a prova nao conta como erro: vai um desafio novo. Nunca lanca.
 */
async function checkPasswordProof(peerId: PeerId, proof: string) {
    const { local } = rt;
    const entry = rt.peers.get(peerId);
    const nonce = challenges.take(peerId);
    const gen = accessGeneration;
    const password = local?.password;
    if (!local || !entry?.hello || !nonce || !password) {
        handleStart(peerId, "stale");
        return;
    }
    let ok = false;
    try {
        ok = await verifyPasswordProof({ password, nonce, streamerId: me().id, viewerId: entry.hello.discordUserId, proof });
    } catch {
        ok = false;
    }
    if (rt.local !== local || accessGeneration !== gen || rt.peers.get(peerId) !== entry) {
        // a transmissao, a regra ou a conexao mudou durante a conta: decide de novo do zero
        if (rt.local && rt.peers.get(peerId)) handleStart(peerId, "stale");
        return;
    }
    handleStart(peerId, ok ? "ok" : "wrong");
}

/** Pedido "start" (com a prova ja conferida, se veio uma). */
function handleStart(peerId: PeerId, proof: ProofState) {
    if (!rt.local || rt.local.viewers.has(peerId)) return;
    const d = decideFor(peerId, proof);
    if (d) applyDecision(peerId, d, proof);
}

/** Pedido que precisa de aprovacao: fica pendente ate Permitir/Recusar ou 60 s. */
function requestApproval(peerId: PeerId) {
    const entry = rt.peers.get(peerId);
    if (!entry?.hello) return;
    if (rt.pending.has(peerId)) {
        reply(peerId, { op: "pending" });
        return;
    }
    const timer = setTimeout(() => {
        if (!rt.pending.has(peerId)) return;
        log.warn(`Pedido de ${peerLabel(peerId)} para assistir não foi respondido em ${APPROVAL_TIMEOUT_MS / 1000} s: recusado (pode pedir de novo)`);
        cancelPending(peerId, "timeout");
    }, APPROVAL_TIMEOUT_MS);
    rt.pending.set(peerId, {
        peerId,
        discordUserId: entry.hello.discordUserId,
        username: nameOf(peerId),
        expiresAt: Date.now() + APPROVAL_TIMEOUT_MS,
        timer
    });
    const unverified = rt.local?.access === "all" && identityRequiresApproval(approvalInput(peerId));
    log.info(`${peerLabel(peerId)} (discord ${entry.hello.discordUserId}) pediu para assistir${unverified ? " sem identidade verificada" : ""}: esperando a sua aprovação`);
    reply(peerId, { op: "pending" });
    publish();
}

/**
 * Fim da transmissao: aprovacoes, pedidos pendentes, desafios/erros de senha, recusas e bloqueios por senha valem so
 * para ela (expulsoes continuam).
 */
function endOfStreamGuards() {
    for (const p of rt.pending.values()) clearTimeout(p.timer);
    rt.pending.clear();
    rt.approved.clear();
    challenges.clear();
    wrongAttempts.clear();
    for (const [id, b] of rt.blocked) if (b.reason === "declined" || b.reason === "tooManyAttempts") rt.blocked.delete(id);
}

/**
 * Expulsa (ate sair da call), recusa ou bloqueia por errar a senha (ate a transmissao acabar) a conexao e o
 * discordUserId que ela anuncia. O motivo mais forte vence (expulso > senha > recusado).
 */
function block(peerId: PeerId, reason: BlockReason): boolean {
    const entry = rt.peers.get(peerId);
    const id = entry?.hello?.discordUserId;
    if (!entry || !id) return false;

    const b = rt.blocked.get(id) ?? { discordUserId: id, username: nameOf(peerId), peerIds: new Set<PeerId>(), reason };
    b.peerIds.add(peerId);
    if (BLOCK_TEXT[reason].rank > BLOCK_TEXT[b.reason].rank) b.reason = reason;
    rt.blocked.set(id, b);

    const { why, until } = BLOCK_TEXT[reason];
    let told = false;
    for (const p of rt.peers.values()) {
        if (p.peerId !== peerId && p.hello?.discordUserId !== id) continue;
        rt.approved.delete(p.peerId);
        challenges.delete(p.peerId);
        if (cancelPending(p.peerId, reason)) {
            told ||= p.peerId === peerId;
            continue;
        }
        if (rt.local?.viewers.has(p.peerId)) {
            deny(p.peerId, reason);
            told ||= p.peerId === peerId;
            removeFrom(p.peerId, why);
        }
    }
    // errou a senha: quem errou nao esta pendente nem assistindo, mas precisa saber por que nao vai assistir
    if (reason === "tooManyAttempts" && !told) deny(peerId, reason);
    log.warn(`${peerLabel(peerId)} (discord ${id}) foi ${why}: não recebe a sua transmissão ${until}`);
    publish();
    return true;
}

/** "Expulsar": para de mandar agora e ignora novos pedidos dessa conexao e desse discordUserId ate sair da call. */
export function kickViewer(peerId: PeerId): boolean {
    return block(peerId, "kicked");
}

/** "Permitir" num pedido pendente: vale ate a transmissao acabar. */
export function approveViewer(peerId: PeerId): boolean {
    if (!rt.pending.has(peerId)) return false;
    cancelPending(peerId, null);
    rt.approved.add(peerId);
    log.info(`Você permitiu ${peerLabel(peerId)} assistir`);
    if (rt.local) sendTo(peerId);
    publish();
    return true;
}

/** "Recusar" num pedido pendente: igual a expulsar, mas so ate esta transmissao acabar. */
export function declineViewer(peerId: PeerId): boolean {
    if (!rt.pending.has(peerId)) return false;
    return block(peerId, "declined");
}

/** Libera de novo quem foi expulso/recusado (a pessoa precisa pedir para assistir outra vez). */
export function unblockViewer(discordUserId: string): boolean {
    const b = rt.blocked.get(discordUserId);
    if (!b) return false;
    rt.blocked.delete(discordUserId);
    // liberado depois de errar a senha: ganha as tentativas de novo
    wrongAttempts.delete(discordUserId);
    log.info(`Você liberou de novo ${b.username} (discord ${discordUserId}) para pedir para assistir`);
    publish();
    return true;
}

/**
 * Pedidos pendentes decididos de novo com a regra atual (a pessoa provou a identidade, a opcao mudou, o modo
 * mudou): os que nao precisam mais de Permitir sao atendidos, recusados ou recebem o pedido de senha.
 */
export function reviewPendingApprovals() {
    for (const peerId of [...rt.pending.keys()]) {
        const d = decideFor(peerId, "none");
        if (!d || d.kind === "approval") continue;
        cancelPending(peerId, null);
        applyDecision(peerId, d, "none");
    }
}

/**
 * A opcao requireVerifiedIdentity (ou o modo da transmissao) mudou: quem ja assiste fica aprovado (nao cai da
 * transmissao por causa da mudanca) e os pedidos pendentes sao decididos de novo.
 */
export function onApprovalPolicyChanged() {
    for (const peerId of rt.local?.viewers ?? []) rt.approved.add(peerId);
    reviewPendingApprovals();
}

/** Quem pode assistir agora (null = nao esta transmitindo). */
export function getStreamAccess(): AccessMode | null {
    return rt.local?.access ?? null;
}

/** A senha desta transmissao (so com o modo "password"; nunca vai para o estado da UI nem para o diagnostico). */
export function getStreamPassword(): string | null {
    return rt.local?.access === "password" ? rt.local.password : null;
}

/**
 * Troca "Quem pode assistir" com a transmissao no ar. Vale para pedidos novos: quem ja assiste continua (fica
 * aprovado), os pedidos pendentes sao decididos de novo, desafios de senha em andamento deixam de valer e os erros
 * de senha zeram (quem ja foi bloqueado continua bloqueado). Lanca com a frase pronta em pt-BR.
 */
export function setStreamAccess(mode: AccessMode, rawPassword?: string) {
    const { local } = rt;
    if (!local) throw new Error("Você não está transmitindo.");
    const { access, password } = validateAccess(mode, rawPassword);
    if (access === local.access && password === local.password) return;
    const passwordOnly = access === local.access;
    local.access = access;
    local.password = password;
    log.info(passwordOnly
        ? "Senha da transmissão trocada (vale para novos pedidos; quem já assiste continua)"
        : `Quem pode assistir agora: ${ACCESS_LABEL[access]} (vale para novos pedidos; quem já assiste continua)`);
    resetAccessGuards();
    sendPresence();
    publish();
}

/**
 * O modo ou a senha mudaram com a transmissao no ar (setStreamAccess, ou trocando de fonte com uma escolha nova):
 * desafios de senha em andamento deixam de valer (uma prova feita para eles vira um desafio novo, sem contar erro), os
 * erros de senha zeram, quem ja assiste fica aprovado e os pedidos pendentes sao decididos de novo com a regra nova.
 */
function resetAccessGuards() {
    accessGeneration++;
    challenges.clear();
    wrongAttempts.clear();
    onApprovalPolicyChanged();
}

/** Conexoes que passaram a ter identidade duplicada (session.ts): param de receber agora, sem voltar sozinhas. */
export function onIdentityConflict(peerIds: PeerId[]) {
    for (const peerId of peerIds) {
        rt.approved.delete(peerId);
        if (cancelPending(peerId, "duplicate")) continue;
        if (rt.local?.viewers.has(peerId)) {
            deny(peerId, "duplicate");
            removeFrom(peerId, "identidade duplicada: outra conexão diz ser a mesma pessoa");
        }
    }
}

/** Tipo da conexao com o peer (para a lista de quem assiste), sem IPs. null = sem conexao. */
export async function connectionInfo(peerId: PeerId): Promise<string | null> {
    const pc = getPc(peerId);
    if (!pc) return null;
    const report = await pc.getStats();
    let pair: any = null;
    report.forEach((s: any) => {
        if (s.type === "transport" && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId) ?? pair;
    });
    if (!pair) report.forEach((s: any) => {
        if (!pair && s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
    if (!pair) return "Conectando…";
    const types = [report.get(pair.localCandidateId)?.candidateType, report.get(pair.remoteCandidateId)?.candidateType];
    const kind = types.includes("relay") ? "por servidor intermediário (TURN)"
        : types.every(t => t === "host") ? "direta, na mesma rede"
            : "direta pela internet (P2P)";
    const rtt = typeof pair.currentRoundTripTime === "number" ? ` · ${Math.round(pair.currentRoundTripTime * 1000)} ms` : "";
    return `Conexão ${kind}${rtt}`;
}

// #endregion

/**
 * A conexao com esse peer tem um envio travado na placa de video (containStuck → peerConnection.ts): nada nela pode ser
 * desmontado (removeStream, setParameters, troca de codec) nem receber faixa nova (addStream renegocia).
 */
function contained(peerId: PeerId): boolean {
    return isContained(getPc(peerId));
}

/**
 * Para de mandar o AUDIO de um envio travado sem desmontar nada (o espectador saiu, foi expulso ou recusado): so
 * replaceTrack(null) nos senders de audio dessa conexao, que e assincrono e so mexe no envio de audio. O de video fica
 * como esta (ele ja nao manda nada).
 */
function silenceStuck(peerId: PeerId, local: LocalCapture) {
    const audio = local.stream.getAudioTracks();
    if (!audio.length) return;
    for (const s of getPc(peerId)?.getSenders() ?? []) {
        if (s.track && audio.includes(s.track)) s.replaceTrack(null).catch(e => log.warn(`Falha ao cortar o áudio para ${peerLabel(peerId)}: ${errorText(e)}`));
    }
}

/** Tira o stream de um peer cujo addStream terminou depois de ele ter deixado de ser espectador. */
function retract(room: Room, stream: MediaStream, peerId: PeerId) {
    if (contained(peerId)) return;
    takeStream(room, stream, peerId);
    log.info(`Envio para ${peerLabel(peerId)} desfeito (ele deixou de ser espectador enquanto a mídia era preparada)`);
}

/**
 * O VP9 escolhido na mao em "Formato de vídeo" (o "vp8" de versoes antigas vale como VP9): a unica forma de quem transmite
 * codificar pelo processador (regra do dono, 19/12; codec.ts → chooseGpuCodec).
 */
function vp9ByHand(): boolean {
    const { codec } = settings.store;
    return codec === "vp9" || codec === "vp8";
}

/** Os mimeTypes do VP8/VP9 (o libvpx, por software). */
const SOFTWARE_MIME = /^video\/vp[89]$/i;

/**
 * O AV1 por software (libaom) soltando quadros, de qualquer tamanho. So para um envio cuja decisao NAO e o AV1 (o WebRTC pulou
 * para o codec do outro lado): ai ele e o processador, como o VP8/VP9. No AV1 decidido vale o isOffHardwareAv1 (270p).
 */
const isSoftwareAv1 = (enc: EncoderReport) => isOffHardwareHwOnly("av1", { ...enc, height: undefined });

/** O nome de cada codec nos textos da barra ("H.264", nao "H264"). */
const CODEC_LABEL: Record<VideoCodecName, string> = { h264: "H.264", ...HW_ONLY_LABEL, vp9: "VP9", vp8: "VP8" };

/**
 * Uma decisao pela placa (H.264, H.265, AV1) com o VP8/VP9 (`mime`) no ar, sem o VP9 escolhido na mao: so o libvpx soltando
 * quadros tira o espectador (o VP9 pela placa, ou sem quadros ainda, espera a proxima rodada), entao o tick continua lendo
 * as estatisticas mesmo com o VP8/VP9 no 1o relato.
 */
function gpuDecisionOnVpx(send: ViewerSend, mime: string): boolean {
    return HW_SEND_MIME.test(`video/${send.decision.codec}`) && SOFTWARE_MIME.test(mime) && !vp9ByHand();
}

/**
 * Regra do dono (19/12): no meio da live, um envio que sai da placa de video sem outro formato pela placa para o espectador
 * (e sem o VP9 escolhido na mao: vp9ByHand) nunca passa sozinho para o processador. O espectador SAI da live como quem e
 * expulso: o envio e desmontado (removeFrom), ele recebe { op: "denied", reason: "nogpu" } (viewing.ts fecha o video e
 * mostra o motivo) e quem transmite ve o nome e o motivo na barra (noteLeftOut), com a dica do VP9 na mao. So para um encoder
 * saudavel (o de software no ar: OpenH264, libvpx, libaom; ou um envio cujo video ja sai): um envio contido (containStuck) nunca
 * e desmontado (o removeStream travaria o Discord), entao ai so loga. `why`: o motivo curto, sem ponto.
 */
function dropNoGpu(peerId: PeerId, why: string) {
    const label = peerLabel(peerId);
    if (contained(peerId) || sends.get(peerId)?.stuck) {
        log.warn(`${label} ficaria de fora da live (${why}), mas o envio para ele está contido (a placa de vídeo travou nele): fica como está até o Discord reiniciar`);
        return;
    }
    log.warn(`${label} saiu da live: ${why}. Não há outro formato pela placa de vídeo para ele, e o Telinha só codifica pelo processador com o VP9 `
        + "escolhido na mão em \"Formato de vídeo\"");
    sends.get(peerId)?.trace.stop("saiu da live");
    deny(peerId, "nogpu");
    removeFrom(peerId, "sem formato pela placa de vídeo");
    noteLeftOut(`${nameOf(peerId)} saiu da live: ${why}. Para ele assistir pelo processador, escolha VP9 em "Formato de vídeo".`);
}

/**
 * O aviso de quem ficou de fora ou saiu da live (dropNoGpu, sendTo) na barra (setLastError, um espaco so), menos com a placa
 * travada nesta sessao (stuckEncoder.ts → stuckInThisSession, ou um envio contido sem culpado: containStuck sem `blame`): ai
 * o aviso do travamento ("reinicie o Discord") fica na barra e este vai so para o log, onde quem chama ja o escreveu.
 */
function noteLeftOut(text: string) {
    if (stuckInThisSession() || [...sends.values()].some(s => s.stuck)) return;
    setLastError(text);
}

/** O codec de um envio que ja saiu do H.264 (queda do encoder ou pedido de quem assiste): carryCodecs → sendTo. */
type CarriedCodec = Pick<ViewerSend, "decision" | "fellBack" | "codecRequested">;

/**
 * Antes de capturar de novo com os mesmos espectadores (trocar de fonte ou de qualidade): o codec de quem ja saiu do
 * H.264 (fallBack, onCodecRequest), para o envio novo comecar nele. Sem isso, quem foi para o VP9 porque nao decodifica o
 * H.264 recebia o H.264 de novo e ficava na tela preta ate o proximo pedido dele (~10 s ou mais). Quem continua em H.264
 * (inclusive o fixado, depois de uma queda) recomeca do zero, com a checagem do envio novo (checkEncoder, checkStall).
 * Codec por software (VP9/VP8) so e levado se o VP9 foi escolhido na mao; senao o sendTo decide de novo pela placa (e
 * recusa, se nao houver).
 */
function carryCodecs(viewers: readonly PeerId[]): Map<PeerId, CarriedCodec> {
    const carried = new Map<PeerId, CarriedCodec>();
    const manualSoftware = vp9ByHand();
    for (const peerId of viewers) {
        const send = sends.get(peerId);
        if (!send || send.stuck || send.decision.codec === "h264" || isHwOnlyCodec(send.decision.codec) || !(send.fellBack || send.codecRequested)) continue;
        // o que sobra aqui e codec por software (VP9/VP8): so vai se o VP9 foi escolhido na mao
        if (!manualSoftware) continue;
        carried.set(peerId, { decision: send.decision, fellBack: send.fellBack, codecRequested: send.codecRequested });
    }
    return carried;
}

/** quality lock: um envio H.264 da placa de video ainda no comeco (o video ainda nao saiu: checkStall → sending) */
export const QUALITY_LOCK_STARTING = "A qualidade pode mudar assim que o vídeo começar a sair para todos (alguns segundos)";
/** quality lock: um envio contido (containStuck: a placa travou, esta cheia, ou o video parou no meio) */
export const QUALITY_LOCK_STUCK = "Um envio ficou parado na placa de vídeo: a qualidade só pode mudar depois de reiniciar o Discord";
/** quality lock: a live pelo servidor nao troca de fonte nem de qualidade no ar */
const QUALITY_LOCK_SERVER = "Para mudar, pare e transmita de novo.";

/**
 * Por que a resolucao e o fps nao podem mudar agora; null = podem. Mudar captura de novo e desmonta o envio de cada
 * espectador (stopCapture → removeStream). Num envio H.264 da placa de video cujo video ainda nao saiu (o mesmo sinal do
 * checkStall: send.sending), o encoder pode estar travado sem o checkStall ter visto ainda (H264_STALL_MS), e desmontar um
 * envio travado trava o Discord na placa AMD dos logs de 31/10 (containStuck). Com um envio travado (contido), espera o
 * Discord reiniciar. O envio comecando vem primeiro: ele tambem segura o "Trocar" para outra fonte (recaptureLock).
 *
 * Codec fixado em H.264 com o h264HwEncode desligado (a sonda do High ou a marca de encoder travado, stuckEncoder.ts): o
 * envio nasce "software" (expectedKindFor), mas o Chromium pode ainda usar a placa. Ate as estatisticas dizerem o encoder
 * (no log da AMD de 31/10 elas nunca disseram), ele conta como da placa.
 */
function qualityLockOf(local: LocalCapture): string | null {
    if (local.server) return QUALITY_LOCK_SERVER;
    let stuck = false;
    for (const peerId of local.viewers) {
        const send = sends.get(peerId);
        if (send?.stuck || contained(peerId)) {
            stuck = true;
            continue;
        }
        if (!send || send.sending || send.fellBack || !HW_SEND_MIME.test(send.reportedCodec ?? `video/${send.decision.codec}`)) continue;
        const pinnedUnknown = !send.encoderKind && settings.store.codec === "h264";
        if (pinnedUnknown || encoderKindOf(send) === "hardware") return QUALITY_LOCK_STARTING;
    }
    return stuck ? QUALITY_LOCK_STUCK : null;
}

/**
 * O bloqueio de capturar de novo com a transmissao no ar (startStreaming com uma captura no ar; o seletor de fonte).
 * A mesma fonte (so a qualidade muda): todo o qualityLockOf. Outra fonte ("Trocar"): so o envio H.264 da placa
 * comecando; o travado ja esta contido e o stopCapture o deixa de fora do removeStream.
 */
export function recaptureLock(lock: string | null | undefined, sameSource: boolean): string | null {
    return !lock || (lock === QUALITY_LOCK_STUCK && !sameSource) ? null : lock;
}

/** A barra (store) acompanha o qualityLockOf: publica quando ele muda. */
function syncQualityLock(local: LocalCapture) {
    const lock = qualityLockOf(local);
    if ((local.qualityLock ?? null) === lock) return;
    local.qualityLock = lock;
    publish();
}

/** Por que a qualidade da transmissao no ar nao pode mudar agora (actions.ts → changeStreamQuality); null = pode. */
export function qualityChangeBlocked(): string | null {
    return rt.local ? qualityLockOf(rt.local) : null;
}

/** A troca de fonte ou de qualidade recusada com a placa travada nesta sessao (noGpuSendText): a live no ar fica como esta. */
export const RECAPTURE_STUCK_TEXT = "A placa de vídeo travou nesta sessão: para trocar a fonte ou a qualidade, reinicie o Discord. Quem está assistindo continua como está.";

/**
 * Por que este PC nao comeca a transmitir agora (o texto da barra; null = pode): sem nenhum encoder pela placa (whyNoGpuSendHere),
 * a nao ser com o VP9 escolhido na mao. startStreaming e o seletor de fonte (actions.ts → noGpuSendText).
 * - Com uma live no ar (trocar a fonte ou a qualidade), o H.264 da placa travado (h264HwStuck) nao entra no motivo de
 *   sempre, mas se a captura nova nao teria caminho pela placa por causa dele (o sendTo recusaria cada espectador saudavel,
 *   e o aviso nem iria para a barra: noteLeftOut), a troca e recusada (RECAPTURE_STUCK_TEXT). A live no ar nao e mexida.
 * - Live nova num Discord sem H.264 (h264Unavailable) com o "travou" do H.265 salvo (h265StuckRecord): o H.265 e o unico
 *   formato pela placa e esta desligado; a live nem comeca, com o botao que testa ele de novo (que a pagina mostra). Uma sonda
 *   segurando a placa (h264HwProbing, ex.: esse teste rodando) nao bloqueia: so por enquanto, como no whyNoGpuSendHere.
 */
export function noGpuSendText(): string | null {
    if (vp9ByHand()) return null;
    const caps = getLocalCaps();
    const setting = settings.store.codec as CodecSetting;
    const why = whyNoGpuSendHere(rt.local ? { ...caps, h264HwStuck: false } : caps, setting);
    if (why) return NO_GPU_SEND_TEXT(why);
    if (rt.local) return whyNoGpuSendHere(caps, setting) ? RECAPTURE_STUCK_TEXT : null;
    const h265 = h264Unavailable(caps) && !caps.h264HwProbing ? h265StuckRecord() : null;
    return h265 ? NO_GPU_SEND_TEXT(`o H.265 da placa travou neste PC em ${shortDate(h265.at)}, e este Discord não oferece H.264. Dá para testar a placa de novo `
        + "pelo botão \"Tentar a placa de vídeo de novo\" nas configurações do Telinha") : null;
}

/** Pedido para assistir com a sonda WebCodecs segurando a placa (waitForProbe): de quanto em quanto o sendTo tenta de novo, e ate quando. */
export const PROBE_WAIT_RETRY_MS = 2000;
// abaixo dos 20 s que quem assiste espera a resposta (viewing.ts → RESPONSE_TIMEOUT_MS): ele recebe a recusa, nao o "nao respondeu"
export const PROBE_WAIT_MAX_MS = 18_000;
/** quem pediu para assistir enquanto a sonda roda (waitForProbe): desde quando (performance.now()) e o timer da proxima tentativa */
const probeWaits = new Map<PeerId, { since: number; timer: ReturnType<typeof setTimeout>; }>();

/** Acaba a espera deste peer pela sonda (o timer junto); devolve desde quando ele esperava (undefined = nao esperava). */
function endProbeWait(peerId: PeerId): number | undefined {
    const wait = probeWaits.get(peerId);
    if (!wait) return undefined;
    clearTimeout(wait.timer);
    probeWaits.delete(peerId);
    return wait.since;
}

/**
 * A recusa do sendTo vem da sonda WebCodecs segurando a placa (isH264HwProbing: o H.264 dela volta quando a sonda acaba, de
 * ~3 s a ~35 s no inicio do Discord): o pedido espera, sem resposta, e o sendTo tenta de novo a cada PROBE_WAIT_RETRY_MS (um
 * timer por vez; endProbeWait o limpa: no proximo sendTo, ao parar de transmitir, se o peer sair ou deixar de pedir).
 * Passado PROBE_WAIT_MAX_MS desde o 1o pedido (`since`), false: o sendTo recusa com o motivo. Loga uma vez, no comeco.
 * Quem espera ja passou por "Quem pode assistir" (como quem ja assiste, uma troca do modo no meio nao o tira); expulso,
 * recusado, duplicado ou fora da call valem de novo a cada tentativa (sendTo → refusalFor).
 */
function waitForProbe(peerId: PeerId, since: number | undefined): boolean {
    const now = performance.now();
    if (since !== undefined && now - since >= PROBE_WAIT_MAX_MS) return false;
    if (since === undefined) {
        log.info(`${peerLabel(peerId)} pediu para assistir enquanto a placa de vídeo é testada (sonda WebCodecs): o pedido espera a sonda acabar `
            + `(até ${PROBE_WAIT_MAX_MS / 1000} s)`);
    }
    probeWaits.set(peerId, { since: since ?? now, timer: setTimeout(() => sendTo(peerId), PROBE_WAIT_RETRY_MS) });
    return true;
}

/**
 * Comeca a mandar a captura atual para um espectador. `carried`: o codec dele na captura anterior (carryCodecs), quando
 * ele ja tinha saido do H.264.
 */
function sendTo(peerId: PeerId, carried?: CarriedCodec) {
    // a espera pela sonda (waitForProbe) acaba aqui; se a recusa ainda for so a sonda, ela volta com o mesmo comeco
    const waitedSince = endProbeWait(peerId);
    const { local, room } = rt;
    const entry = rt.peers.get(peerId);
    if (!local || !room || !entry) return;
    const refusal = refusalFor(peerId);
    if (refusal === "outsider") {
        logThrottled(`watch-refused:${peerId}`, "warn", `${peerLabel(peerId)} pediu para assistir, mas não está no seu canal de voz: recusado`);
        return;
    }
    if (refusal) {
        logThrottled(`watch-blocked:${peerId}`, "warn", `${peerLabel(peerId)} pediu para assistir, mas ${REFUSAL_TEXT[refusal]}: recusado`);
        deny(peerId, refusal);
        return;
    }
    if (local.viewers.has(peerId)) return;
    if (deferredJoins) {
        // capturando de novo: um envio novo aqui seria desmontado ainda sem mandar video (qualityLockOf); vai para a nova
        deferredJoins.add(peerId);
        return;
    }
    if (contained(peerId)) {
        // a faixa nova renegociaria a conexao do envio travado (e com o plano congelado dela, em H.264 de novo)
        logThrottled(`watch-stuck:${peerId}`, "warn", `${peerLabel(peerId)} pediu para assistir, mas a placa de vídeo travou no envio para ele nesta sessão: `
            + "nada vai para ele até um de vocês reiniciar o Discord", 60_000);
        reply(peerId, { op: "stuck" });
        return;
    }
    if (local.server) {
        local.server.addViewer(peerId);
        return;
    }
    sendDirect(peerId, local, room, entry, carried, waitedSince);
}

/** O envio de sendTo, direto deste PC: quem chama ja conferiu se ele pode assistir. `waitedSince`: desde quando espera a sonda. */
function sendDirect(peerId: PeerId, local: LocalCapture, room: Room, entry: PeerEntry, carried?: CarriedCodec, waitedSince?: number) {
    let decision = carried?.decision;
    if (!decision) {
        // o AV1 escolhido com a live no ar: ele cai para o processador sem trocar de codec, e com o nome escondido ninguem veria
        const setting = programFeed(local) && settings.store.codec === "av1" ? "auto" : settings.store.codec as CodecSetting;
        const choice: GpuCodecChoice = local.encodersClosed
            ? { refused: "o vídeo desta live parou na placa de vídeo, e ela não começa outro (transmita de novo)" }
            : local.onlyVp9 && !vp9ByHand()
                ? { refused: "esta captura só serve para o VP9 (transmita de novo para voltar à placa de vídeo)" }
                : chooseGpuCodec(entry.presence?.caps, setting, getLocalCaps());
        if (choice.refused !== undefined) {
            // a sonda WebCodecs segura a placa so por enquanto: espera, em vez de recusar com um motivo que logo deixa de valer
            const probing = isH264HwProbing();
            if (probing && waitForProbe(peerId, waitedSince)) return;
            logThrottled(`watch-nogpu:${peerId}`, "warn", `${peerLabel(peerId)} pediu para assistir, mas não há formato pela placa de vídeo para ele (${choice.refused}): recusado`);
            // a espera pela sonda passou do limite: e temporario, entao o aviso pede para ele tentar de novo (nao o VP9 na mao)
            noteLeftOut(probing
                ? `${nameOf(peerId)} ficou de fora: a placa de vídeo estava sendo testada. Peça para ele tentar assistir de novo em alguns segundos.`
                // com os codificadores fechados, nem o VP9 comeca nesta live
                : `${nameOf(peerId)} ficou de fora da live: ${choice.refused}.${local.encodersClosed ? "" : " Para ele assistir pelo processador, escolha VP9 em \"Formato de vídeo\"."}`);
            deny(peerId, "nogpu");
            return;
        }
        decision = choice.decision;
    }
    const trace = new SendTrace(() => peerLabel(peerId), () => traceAround(peerId, local));
    const send: ViewerSend = { ...carried, decision, trace, expectedKind: expectedKindFor(decision), startedAt: performance.now() };
    sends.set(peerId, send);
    local.viewers.add(peerId);
    syncQualityLock(local);
    // H.264 com este PC codificando por hardware: mais um encoder na placa de video (a qualidade automatica preve o tempo dela)
    qualityOf(local)?.addViewer(peerId, send.expectedKind === "hardware");
    log.info(`Enviando para ${peerLabel(peerId)}: codec ${decision.codec.toUpperCase()} (${carried ? `o mesmo da captura anterior: ${decision.reason}` : decision.reason})`);
    if (decision.codec === "h264" && entry.presence?.caps.h264HwDecode !== true) {
        if (send.expectedKind !== "hardware") log.warn(`${peerLabel(peerId)} não decodifica H.264 por hardware: o início pode travar por 15+ s`);
        else log.info(`${peerLabel(peerId)} decodifica H.264 por software: vai o H.264 da placa; se não abrir em 10 s, ele pede VP9; sem VP9 escolhido na mão em "Formato de vídeo", ele sai da live`);
    }
    publish();

    // o addStream e assincrono: se o peer for expulso/parar no meio, o removeStream de removeFrom chega antes
    // das faixas; ao terminar, confere de novo e tira o que chegou atrasado
    const { stream } = local;
    // ou saiu e voltou, e agora recebe do servidor
    const gone = () => rt.local !== local || !local.viewers.has(peerId) || streamFor(peerId, local) !== stream;
    Promise.all(room.addStream(stream, { target: peerId, metadata: { kind: STREAM_KIND_SCREEN } }))
        .then(() => {
            if (gone()) {
                retract(room, stream, peerId);
                return;
            }
            if (sends.get(peerId) !== send) return;
            // copia na hora numa tela parada: a captura so entrega quadro quando muda, e o encoder novo precisa de um
            local.copy?.refresh();
            const quality = qualityOf(local);
            if (quality) quality.markReady(peerId);
            else void applySenderParams(peerId, local, local.quality);
        })
        .catch(e => {
            log.error(`Falha ao enviar o stream para ${peerLabel(peerId)}: ${errorText(e)}`);
            if (gone()) {
                retract(room, stream, peerId);
                return;
            }
            if (sends.get(peerId) === send && local.viewers.delete(peerId)) {
                sends.delete(peerId);
                qualityOf(local)?.removeViewer(peerId);
                local.server?.dropViewer(peerId);
                publish();
            }
        });
}

/** O servidor da live nao coube mais este espectador (server/live.ts → goDirect): o mesmo envio de uma live direta. */
function sendDirectFromServer(peerId: PeerId) {
    const { local, room } = rt;
    const entry = rt.peers.get(peerId);
    if (!local?.server || !room || !entry) return;
    // o som avulso sai antes: a mesma faixa nao entra duas vezes na conexao
    if (hasTracks(local.server.sound)) takeStream(room, local.server.sound, peerId);
    sendDirect(peerId, local, room, entry);
    // recusado (ja respondido), ou esperando a sonda da placa: o pedido volta do comeco (waitForProbe → sendTo)
    if (!sends.has(peerId)) removeFrom(peerId, "não dá para mandar direto deste PC agora");
}

/** O que vai pela conexao direta para este espectador: imagem e som, ou so o som para quem recebe a imagem do servidor. */
function streamFor(peerId: PeerId, local: LocalCapture): MediaStream {
    return local.server && !sends.has(peerId) ? local.server.sound : local.stream;
}

/** Falso so na live pelo servidor sem som: nada dela vai pela conexao direta. */
function hasTracks(stream: MediaStream) {
    return stream.getTracks().length > 0;
}

function takeStream(room: Room, stream: MediaStream, peerId: PeerId) {
    try {
        room.removeStream(stream, { target: peerId });
    } catch (e) {
        log.warn("Falha ao remover o stream: " + errorText(e));
    }
}

function removeFrom(peerId: PeerId, reason: string) {
    const { local, room } = rt;
    // antes do dropViewer: o ultimo que recebia direto desliga as imagens, e com elas o local.stream
    const stream = local && streamFor(peerId, local);
    sends.delete(peerId);
    if (!local?.viewers.delete(peerId)) return;
    qualityOf(local)?.removeViewer(peerId);
    local.server?.dropViewer(peerId);
    if (contained(peerId)) {
        // envio travado: o removeStream travaria o Discord; so o audio para
        silenceStuck(peerId, local);
    } else if (room && hasTracks(stream!)) takeStream(room, stream!, peerId);
    log.info(`${peerLabel(peerId)} deixou de receber a transmissão (${reason})`);
    publish();
}

function videoSender(peerId: PeerId, local: LocalCapture): RTCRtpSender | null {
    const tracks = local.stream.getVideoTracks();
    return getPc(peerId)?.getSenders().find(s => s.track && tracks.includes(s.track)) ?? null;
}

/**
 * Onde o encoder deste envio roda: o relatado nas estatisticas; antes disso, o esperado (H.264 com este PC codificando na
 * placa de video = placa; o resto = software).
 */
function encoderKindOf(send: ViewerSend | undefined): EncoderKind {
    return send?.encoderKind ?? send?.expectedKind ?? expectedKindFor(send?.decision);
}

/**
 * O tipo de encoder que uma decisao cria AGORA (H.264 com este PC codificando na placa = placa; H.265 = sempre a placa, o
 * Chromium nao tem H.265 por software; AV1 = a placa, a decisao so sai com ela confirmada; o resto = software).
 * Guardado no envio (expectedKind) quando ele comeca ou troca de codec: o h264HwEncode mudando depois (a sonda do High
 * segurando o H.264, uma queda de outro envio) nao muda o encoder que ja esta no ar.
 */
function expectedKindFor(decision: CodecDecision | undefined): EncoderKind {
    if (isHwOnlyCodec(decision?.codec)) return "hardware";
    return decision?.codec === "h264" && getLocalCaps().h264HwEncode ? "hardware" : "software";
}

/**
 * Parametros do sender de video para um espectador no degrau `level` (qualidade automatica; sem ela,
 * a qualidade escolhida): resolucao (scaleResolutionDownBy), fps e bitrate maximos, prioridade alta e a
 * degradationPreference do tipo do encoder (DEGRADATION_FOR: a primeira que o sender aceitar). Sem renegociar.
 * Devolve false se nao aplicou (a qualidade automatica tenta de novo na proxima avaliacao).
 *
 * H.265/AV1: so a recusa do VALOR (TypeError) passa para a preferencia seguinte. Um erro passageiro (InvalidState,
 * InvalidModification, Operation) ficaria com a pior ate o fim do envio, e com ela o WebRTC reduz a resolucao sozinho, para
 * um tamanho fora da nossa conta, que pode ser impar. Nos outros codecs qualquer erro passa, como sempre: ali um tamanho
 * impar nao derruba nada, e um Chromium que recuse a preferencia com outro erro nao pode deixar o envio sem parametros.
 */
async function applySenderParams(peerId: PeerId, local: LocalCapture, level: QualityLevel): Promise<boolean> {
    // envio travado: um setParameters pode reconfigurar o encoder travado (e o getParameters bloqueia se ele ja travou tudo)
    if (sends.get(peerId)?.stuck || contained(peerId)) return false;
    const sender = videoSender(peerId, local);
    if (!sender) {
        logThrottled(`no-sender:${peerId}`, "warn", `Sem RTCRtpSender de vídeo para ${peerLabel(peerId)}; parâmetros de envio não aplicados`);
        return false;
    }

    const send = sends.get(peerId);
    const capture = captureSizeOf(local);
    const target = encodingOf(level, capture);
    const build = (preference: string | undefined) => {
        const params = sender.getParameters();
        if (!params.encodings?.length) params.encodings = [{}];
        Object.assign(params.encodings[0], { ...target, priority: "high", networkPriority: "high" });
        if (preference) (params as any).degradationPreference = preference;
        return params;
    };
    const scaled = scaledSize(capture.width, capture.height, target.scaleResolutionDownBy);
    const desc = `${levelText(level)}, até ${Math.round(target.maxBitrate / 1000)} kbps`
        + (target.scaleResolutionDownBy > 1 ? ` (captura ${capture.width}x${capture.height} ÷${+target.scaleResolutionDownBy.toFixed(6)} = ${scaled.width}x${scaled.height})` : "");

    // a 1a vez (ou com o encoder de outro tipo): da primeira preferencia em diante, e a ultima tentativa vai sem nenhuma;
    // depois, so a que o sender aceitou (uma falha dela e de outra coisa: a proxima avaliacao tenta de novo, sem trocar)
    const label = peerLabel(peerId);
    const kind = encoderKindOf(send);
    const list = DEGRADATION_FOR[kind];
    const accepted = send?.degradation?.kind === kind ? send.degradation.index : undefined;
    const switched = !!send?.applied && accepted === undefined;
    const hwOnly = isHwOnlyCodec(send?.decision.codec) ? send!.decision.codec : null;
    const traced = send?.trace.params({
        text: desc, level: levelText(level), why: qualityOf(local)?.levelInfo(peerId).why ?? null, size: `${scaled.width}x${scaled.height}`,
        capture: `${capture.width}x${capture.height}`, fps: target.maxFramerate, scale: target.scaleResolutionDownBy
    });
    let error = "";
    for (let i = accepted ?? 0; i <= (accepted ?? list.length); i++) {
        const preference = list[i];
        try {
            await sender.setParameters(build(preference));
        } catch (e) {
            error = errorText(e);
            if (hwOnly && (e as Error)?.name !== "TypeError") break;
            continue;
        }
        traced?.(true);
        if (send) {
            send.degradation = { kind, index: i };
            // so o tamanho codificado importa aqui (resizeSuspect): a 1a aplicacao nao e uma troca
            const size = `${scaled.width}x${scaled.height}`;
            if (send.scaledSize && send.scaledSize !== size) {
                send.scaleChange = { at: performance.now(), from: send.scaledSize, to: size };
                log.info(`Envio para ${label}: tamanho codificado ${send.scaledSize} → ${size} aplicado (${desc})`);
            }
            send.scaledSize = size;
        }
        if (!send?.applied || switched) {
            // i > 0 so quando a lista foi percorrida agora: as anteriores foram recusadas
            const what = preference ? DEGRADATION_TEXT[preference] : "sem preferência (o WebRTC escolhe)";
            if (i > 0) {
                const odd = hwOnly && local.even ? `. Em ${CODEC_LABEL[hwOnly]}, uma redução feita pelo WebRTC pode dar tamanho ímpar, que a placa de vídeo não aceita` : "";
                log.warn(`Envio para ${label}: degradationPreference recusado (${error}); ${desc} aplicado, ${preference ? `com "${preference}": ${what}` : what}${odd}`);
            } else log.info(`Envio para ${label}: ${desc}, ${what}`);
        }
        if (send) send.applied = true;
        return true;
    }
    traced?.(false);
    logThrottled(`set-params:${peerId}`, "warn", `setParameters falhou para ${label}: ${error}`);
    return false;
}

/**
 * Checagem do encoder no ar (tick) de um envio H.264.
 *
 * O que tira o H.264 da placa de video no meio. Medido em 29/10/2026 no Electron 44.9.3 (Chromium 152), RTX 3070 com
 * driver 617.42, loopback com 42001f, quadros de 1080p60, getStats a cada 500 ms:
 * - o RTCVideoEncoder do Chromium so usa a placa para H.264 com largura E altura pares e altura >= 360
 *   (codec.ts → h264HwAcceptsSize); fora disso o WebRTC usa o OpenH264. Ex.: 480x270, 320x180, 853x480 e 1136x639 no
 *   OpenH264; 640x360, 800x450, 768x432 e 714x500 na placa. Volta para a placa sozinho na proxima reconfiguracao com um
 *   tamanho valido;
 * - com a banda baixa (~0,5 Mbps) o proprio WebRTC reduz a resolucao (degradationPreference "maintain-framerate",
 *   qualityLimitationReason "bandwidth"), um degrau a cada ~5 s: de 1920x1080 vai a 1280x720, 960x540, 640x360 (placa)
 *   e 480x270 (OpenH264). Em cima do nosso degrau 720p (scaleResolutionDownBy 1,5 = 1280x720) vai a 853x480 (largura
 *   impar: OpenH264), 640x360 (placa de novo), 427x240 e 320x180 (OpenH264). Foi o que aconteceu no log de 29/10
 *   (banda ~0,5 Mbps + degrau 720p, OpenH264 18 s depois). Isso e de passagem e o espectador nao trava (no loopback:
 *   decodifica a 55+ fps, sem congelar nem pedir PLI). Por isso nao conta como queda (isTransientSoftwareH264): so loga.
 *   Vale tambem depois que o qualityLimitationReason volta para "none": o WebRTC so sobe a resolucao de novo depois de
 *   varios segundos sem limitacao, e nesse meio tempo o 853x480 continua no ar (log de 31/10: contava como queda 20-30 s
 *   depois, e a 2a desligava o H.264 da sessao inteira). Desde a 0.2.10 (degradationPreference
 *   "maintain-framerate-and-resolution" no H.264 da placa, DEGRADATION_FOR) o WebRTC nao reduz mais a resolucao sozinho, entao esses
 *   tamanhos impares nao aparecem; o caso fica para um Chromium que recusar a preferencia (cai para "maintain-framerate");
 * - nao tiram da placa: o nosso scaleResolutionDownBy 1,5 sozinho (1080p→720p, com ou sem 12 Mbps), reconectar 3 vezes
 *   com 1,5 s de intervalo, 3 envios H.264 ao mesmo tempo;
 * - sem a captura por textura, a captura nao chega com tamanho impar (medido no mesmo dia com uma janela nossa capturada
 *   como o Telinha captura, getDisplayMedia + id "window:..."; com a captura por textura chega: lives com 1219x800 e
 *   1274x819): o capturador do Chromium alinha a saida em 2x2 e redimensiona a janela para caber, ex.: 1001x701 → 1000x700, 1201x801 → 1200x800, 2001x1201 → 1798x1080, 641x361 → 640x360, tambem com a janela
 *   mudando de tamanho no meio, sempre na placa. Por isso nao ha recorte de 1 px: um MediaStreamTrackProcessor/Generator
 *   com visibleRect (num worker, +0,1 ms) passou 993 quadros sem recortar nenhum, e applyConstraints com um tamanho par
 *   fixo reescala e nao acompanha a janela (1200x800 virou 952x634);
 * - o tamanho impar vinha da NOSSA reducao: o degrau 720p com a escala altura/720 dava largura impar em metade das janelas,
 *   ex.: 1798x1080 ÷1,5 = 1199x720 no OpenH264, com qualityLimitationReason "none". Agora levels.evenScale escolhe uma
 *   escala que da largura e altura pares (÷1,501 = 1198x720, na placa) e checkCaptureSize reaplica quando a janela muda de
 *   tamanho (a escala antiga no tamanho novo: 1904x1040 → 1268x693, OpenH264; a reaplicada, 1318x720, volta para a
 *   placa). Um tamanho impar tambem nao e a placa falhando: so loga. Ate RESIZE_GRACE_MS depois da mudanca, OpenH264
 *   num tamanho que a placa aceita e a reducao antiga sendo reaplicada: so loga.
 *
 * Queda de verdade (OpenH264 num tamanho que a placa aceita, fora do tempo de reaplicar): sem outro formato pela placa, so
 * ESTE espectador sai da live (fallBack → dropNoGpu; com o VP9 escolhido na mao, ele passa para o VP9), tambem com o codec
 * fixado em H.264; os proximos sempre tentam a placa (noteH264Fallback so conta, para o log). Uma vez por espectador
 * (send.fellBack): nunca volta e repete.
 *
 * Excecao, 1a queda num envio em High (blameOf "high"): a culpa e do High (noteHighFailed), nao do H.264 da placa, e o
 * Baseline da placa (ja negociado, a reserva) esta disponivel: so ESTE espectador troca para ele (send.leftHigh, sem
 * fellBack, sem noteH264Fallback). Se o Baseline tambem cair, vale a regra acima (fellBack). Logo depois da troca
 * o relatorio ainda e do encoder antigo: ignorado ate a troca assentar (leftHighPending).
 */
function checkEncoder(peerId: PeerId, local: LocalCapture, send: ViewerSend, enc: EncoderReport) {
    if (send.fellBack) return;
    // High → Baseline da placa acabou de trocar: o relatorio ainda e do encoder antigo (OpenH264 em High) ou do primeiro
    // instante do novo; nao e a queda do Baseline
    if (leftHighPending(send)) return;
    const label = peerLabel(peerId);
    const size = enc.width && enc.height ? `${enc.width}x${enc.height}` : "tamanho desconhecido";
    if (isTransientSoftwareH264(enc)) {
        send.transientSoftware = true;
        // o WebRTC ainda limitando: diz o motivo; ja sem limitacao ("none"), o tamanho reduzido continua no ar ate ele subir
        const limiting = enc.limitation && enc.limitation !== "none";
        const why = limiting
            ? `o WebRTC reduziu a resolução por conta própria (${enc.limitation === "cpu" ? "CPU" : enc.limitation === "bandwidth" ? "banda" : enc.limitation}) `
            + "e a placa de vídeo só codifica H.264 em tamanho par a partir de 360p"
            : "um tamanho que a placa de vídeo não codifica (só H.264 em tamanho par a partir de 360p), em geral uma redução do WebRTC que ainda não voltou a subir";
        logThrottled(`h264-transient:${peerId}`, "info", `O H.264 para ${label} passou para o OpenH264 (software) em ${size}: ${why}. `
            + "Volta para a placa sozinho quando a resolução subir; não é queda.", 60_000);
        return;
    }
    if (isSoftwareH264(enc) && resizing(local)) {
        send.transientSoftware = true;
        logThrottled(`h264-resize:${peerId}`, "info", `O H.264 para ${label} passou para o OpenH264 (software) em ${size} logo depois de a janela capturada `
            + "mudar de tamanho: a redução de resolução está sendo recalculada em tamanho par e ele volta para a placa de vídeo. Não é queda.", 60_000);
        return;
    }
    if (send.transientSoftware && enc.powerEfficient === true) {
        send.transientSoftware = false;
        logThrottled(`h264-back:${peerId}`, "info", `O H.264 para ${label} voltou para a placa de vídeo (${size})`, 60_000);
    }

    const next = softwareFallback(enc, false, rt.peers.get(peerId)?.presence?.caps, settings.store.codec as CodecSetting, getLocalCaps());
    if (!next) return;
    fallBack(peerId, local, send, next,
        `O H.264 para ${label} está sendo codificado por software (${enc.implementation || "sem aceleração"}, ${size}), não pela placa de vídeo, e a imagem pode travar`);
}

/** Tempo minimo (com o perfil ja fora do High) e maximo (a troca falhou) ate a troca High → Baseline assentar. */
const LEFT_HIGH_MIN_MS = 2500;
const LEFT_HIGH_MAX_MS = 8000;

/**
 * A troca High → Baseline da placa (send.leftHigh) ainda nao assentou: o relatorio e do encoder antigo. Assenta com o perfil
 * em uso fora do High e LEFT_HIGH_MIN_MS passados, ou com LEFT_HIGH_MAX_MS passados (a troca falhou: o OpenH264 segue a
 * checagem normal, fallBack). Enquanto pendente, nem checkEncoder nem checkStall agem.
 */
function leftHighPending(send: ViewerSend): boolean {
    if (!send.leftHigh || send.leftHighSettled) return false;
    const age = performance.now() - (send.leftHighAt ?? 0);
    if (age >= LEFT_HIGH_MAX_MS || (age >= LEFT_HIGH_MIN_MS && !isH264High(send.inUse?.profile))) {
        send.leftHighSettled = true;
        return false;
    }
    return true;
}

/**
 * O H.264 deste envio caiu para software de verdade (checkEncoder: OpenH264 num tamanho que a placa aceita; o encoder
 * que esta no ar e o OpenH264, saudavel, entao trocar o codec e seguro).
 * - 1a queda num envio em High: registra a culpa do High (noteHighFailed; o H.264 da placa nao conta em noteH264Fallback)
 *   e passa so ESTE espectador para o Baseline da placa (mesmo codec, outro perfil), sem fellBack: a checagem continua.
 * - Senao (Baseline caindo, ou o High que ja saiu do High): conta a queda na sessao do Discord (noteH264Fallback, so para o
 *   log: os proximos sempre tentam a placa). `next` (o que chooseCodec escolhe sem a placa) e o VP9/VP8 por software: so
 *   com o VP9 escolhido na mao ESTE espectador passa para ele, sem reconectar; senao ele sai da live (dropNoGpu), tambem com
 *   o codec fixado em H.264 (regra do dono, 19/12: o OpenH264 seria o processador). Uma vez por espectador (send.fellBack).
 *   `why`: a frase do problema, sem ponto.
 */
function fallBack(peerId: PeerId, local: LocalCapture, send: ViewerSend, next: CodecDecision, why: string) {
    const label = peerLabel(peerId);
    send.trace.stop("o H.264 saiu da placa de vídeo");
    // envio em High: a placa nao segurou o High; ele fica desligado neste PC (o Baseline nao leva a culpa)
    const blame = blameOf(send);
    const high = blame.kind === "high" ? blame.profile : null;
    if (high) {
        noteHighFailed(high, `caiu para o software numa transmissão em High (${label})`);
        log.warn(`O H.264 High (perfil ${high}) para ${label} caiu para o software: o High fica desligado neste PC até o driver, o Chromium ou a placa mudarem`);
        // o Baseline da placa (a reserva negociada com ele): so este espectador, e a checagem continua (sem fellBack)
        const baseline = getLocalCaps().h264HwProfile;
        // (com o H.264 da placa desligado na sessao, h264HwEncode, nao ha Baseline da placa: o caminho de sempre, abaixo)
        if (!send.leftHigh && baseline && !isH264High(baseline) && getLocalCaps().h264HwEncode && send.decision.codec === "h264") {
            send.leftHigh = true;
            send.leftHighAt = performance.now();
            // o envio novo recomeca as checagens do H.264 (como checkHwOnly ao passar para a reserva)
            send.reportedCodec = undefined;
            send.encoderKind = undefined;
            send.transientSoftware = false;
            send.sending = false;
            send.stall = undefined;
            syncQualityLock(local);
            log.warn(`O H.264 High para ${label} caiu para o software: trocando para o H.264 Baseline da placa (perfil ${baseline}) só para ${label}.`);
            // troca recusada: assenta na hora (a checagem normal volta e o OpenH264 segue o caminho de sempre, abaixo)
            void switchSendCodec(peerId, local, send, {
                codec: "h264", h264Profile: baseline,
                reason: `H.264 Baseline da placa (perfil ${baseline}): o High caiu para o software neste envio`
            }).then(ok => {
                if (!ok) send.leftHighSettled = true;
            });
            return;
        }
    }
    send.fellBack = true;
    // so conta (para o log): uma queda nunca desliga o H.264 da placa na sessao
    const count = noteH264Fallback();
    // `next` aqui e o VP9/VP8 por software (chooseCodec sem o H.264 da placa), ou o H.264 de novo com ele fixado: o processador
    // nos dois casos (o OpenH264 continuaria no ar), que so vale com o VP9 escolhido na mao. Sem ele, ESTE espectador sai
    if (!vp9ByHand()) {
        const others = getLocalCaps().h264HwEncode
            ? ` Os próximos espectadores ainda tentam a placa de vídeo${count > 1 ? ` (foi a ${count}ª queda nesta sessão)` : ""}.` : "";
        log.warn(`${why}.${others}`);
        dropNoGpu(peerId, "o H.264 para ele saiu da placa de vídeo e foi para o processador");
        return;
    }
    log.warn(`${why}: trocando para ${next.codec.toUpperCase()} só para ${label} (VP9 escolhido na mão em "Formato de vídeo").`);
    void switchSendCodec(peerId, local, send, next);
}

/**
 * Quadros que a captura ja entregou: MediaStreamTrack.stats.totalFrames (Chromium recente; conta o que o capturador
 * entrega, sem depender do encoder) ou, sem ele, o `frames` do media-source deste envio. null = nenhum dos dois.
 */
function capturedFrames(local: LocalCapture, source: any): number | null {
    let total: unknown;
    try {
        total = (captureTrackOf(local) as any)?.stats?.totalFrames;
    } catch { }
    if (typeof total === "number" && Number.isFinite(total)) return total;
    const frames = source?.frames;
    return typeof frames === "number" && Number.isFinite(frames) ? frames : null;
}

/** Guarda o contador de quadros da captura (capturedFrames) visto neste envio e quando ele andou por ultimo. */
function noteCapture(send: ViewerSend, frames: number | null) {
    const prev = send.capture;
    send.capture = frames == null ? undefined : { frames, movedAt: prev && frames > prev.frames ? performance.now() : prev?.movedAt ?? null };
}

/** A captura entregou algum quadro novo nos ultimos CODEC_REQUEST_CAPTURE_MS (onCodecRequest). Sem contador, nao. */
function captureLive(send: ViewerSend) {
    const movedAt = send.capture?.movedAt;
    return movedAt != null && performance.now() - movedAt < CODEC_REQUEST_CAPTURE_MS;
}

/** Guarda os quadros que o encoder deste envio ja soltou e quando andaram por ultimo (otherSendHealthy). */
function noteEncoded(send: ViewerSend, frames: number | null) {
    const prev = send.encoded;
    send.encoded = frames == null ? undefined : { frames, movedAt: prev && frames > prev.frames ? performance.now() : prev?.movedAt ?? null };
}

/** Guarda as respostas do ICE (responsesReceived do par em uso) e quando mudaram por ultimo (checkMuted). */
function noteLink(send: ViewerSend, responses: number | null) {
    const prev = send.link;
    send.link = responses == null ? undefined : { responses, movedAt: prev && responses !== prev.responses ? performance.now() : prev?.movedAt ?? null };
}

/**
 * Outro envio em H.265/AV1 pela placa soltando quadros agora: um que nao comeca ao lado dele e a placa cheia, nao travada
 * (medido em 31/12, RTX 3070: 12 encoders andam, o 13o fica mudo com 0 quadros e os outros seguem normais).
 */
function otherSendHealthy(peerId: PeerId, local: LocalCapture): boolean {
    return [...local.viewers].some(id => {
        const s = sends.get(id);
        return id !== peerId && !!s && !s.stuck && !!hwOnlyOfMime(s.inUse?.mime ?? "") && encoderKindOf(s) === "hardware"
            && s.encoded?.movedAt != null && performance.now() - s.encoded.movedAt < HEALTHY_SEND_MS;
    });
}

/**
 * Anda uma janela (checkStall, checkMuted) com os quadros que a captura ja entregou. false = a captura esta parada ou acabou
 * de voltar (ai a janela recomeca): o encoder sem quadro nao diz nada.
 */
function captureMoving(w: StallWatch, frames: number, now: number): boolean {
    const idle = now - w.lastChange >= SOURCE_IDLE_MS;
    if (frames === w.last) return !idle;
    if (idle) Object.assign(w, { since: now, from: w.last });
    w.last = frames;
    w.lastChange = now;
    return !idle;
}

/** Um contador das estatisticas, ou null se nao veio (ou nao e numero). */
const counter = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * O video deste envio ja sai do PC: algum quadro codificado e, do que o Chromium relatar, algum quadro enviado e
 * SENT_MIN_BYTES de video enviados. Sem framesSent nem bytesSent, basta o 1o quadro codificado (como antes).
 */
function videoLeaving(encoded: number, sent: SentCounters) {
    return encoded > 0 && sent.frames !== 0 && (sent.bytes == null || sent.bytes >= SENT_MIN_BYTES);
}

/**
 * H.264 que nao sai (tick, a cada segundo, ate o video sair de fato: videoLeaving). Dois casos vistos em 31/10, os dois
 * numa placa AMD com o H.264 automatico, enquanto o H.264 da NVIDIA do outro lado chegava na mesma conexao:
 * - Telinha 0.2.6: "Codificando para ...: video/H264" sem encoderImplementation e o espectador sem nenhum quadro em 45 s,
 *   quatro vezes seguidas (tambem depois de reiniciar o PC); com o codec fixado em VP9, o 1o quadro chegou em 493 ms;
 * - 02:54: o encoder subiu ("MediaFoundationVideoEncodeAccelerator (AMDh264Encoder), hardware"), mas nenhum pacote de
 *   video chegou ao espectador (so o audio, 1 kbps) e a banda estimada ficou em 288 kbps (provavelmente porque nada
 *   saia). Com o framesEncoded passando de 0, a checagem antiga ja tinha parado.
 *
 * Com a conexao no ar ("connected": antes disso o WebRTC segura os quadros antes do encoder, com banda zero) e a captura
 * entregando quadros (capturedFrames subindo; parada por SOURCE_IDLE_MS, a janela recomeca: janela minimizada nao e o
 * encoder), H264_STALL_MS com pelo menos STALL_MIN_SOURCE_FRAMES quadros da captura sem nada do video sair = a placa de
 * video travou: containStuck (desde a v0.2.9 NUNCA troca o codec de um encoder da placa, ou nao informado; ver la). Com o
 * OpenH264 no ar (software), vale a queda so desse espectador (fallBack: sem outro formato pela placa, ele sai da live),
 * que e segura. "Nada sair" = framesEncoded
 * ainda 0, ou o bytesSent (sem ele, o framesSent) parado a janela toda: qualquer quadro que sai, ate o de uma tela preta
 * parada, faz o bytesSent andar, e cada vez que ele anda a janela recomeca. O framesSent sozinho nao basta porque o
 * libwebrtc o conta na hora de codificar. Um encoder lento que solta o 1o quadro antes de 8 s, ou uma tela parada com
 * quadros pequenos, nunca e culpado; a checagem acaba quando o video sai de fato (send.sending). Um quadro-chave que sai
 * sozinho e depois nada e pego se ficou abaixo de SENT_MIN_BYTES; acima disso, nao: esta checagem e so da partida do envio.
 * Sem contador de quadros da captura, nao age (nao da para separar do caso sem captura). Se os quadros saem e quem nao
 * decodifica e o espectador, ele pede VP9 (viewing.ts → askForVp9; aqui, onCodecRequest).
 */
function checkStall(peerId: PeerId, local: LocalCapture, send: ViewerSend, enc: EncoderReport, frames: number | null, sent: SentCounters, foreign = false) {
    if (send.stuck || send.fellBack || send.sending || leftHighPending(send) || !HW_SEND_MIME.test(enc.mimeType)) return;
    const encoded = enc.framesEncoded ?? 0;
    // encoder de outro codec no relatorio (foreign, checkForeign): os contadores sao do encoder de antes, nao dizem se ESTE
    // video sai (sending nao se decide por eles); a janela segue andando
    if (!foreign && videoLeaving(encoded, sent)) {
        send.sending = true;
        send.stall = undefined;
        syncQualityLock(local);
        return;
    }
    const now = performance.now();
    if (frames == null || getPc(peerId)?.connectionState !== "connected") {
        send.stall = undefined;
        return;
    }
    const out = sent.bytes ?? sent.frames;
    const w = send.stall;
    if (!w || frames < w.last || out !== w.sent) {
        // comeco, contador da captura que voltou (outra faixa) ou um pouco de video que saiu (ex.: so o quadro-chave):
        // conta a partir de agora
        send.stall = { since: now, from: frames, last: frames, lastChange: now, sent: out };
        return;
    }
    if (!captureMoving(w, frames, now)) return;
    const delivered = w.last - w.from;
    if (now - w.since < H264_STALL_MS || delivered < STALL_MIN_SOURCE_FRAMES) return;

    const label = peerLabel(peerId);
    const secs = Math.round((now - w.since) / 1000);
    // a copia na hora (core/captureCopy.ts) nao entrega quadros ao gerador com a captura andando: o encoder esta sem
    // quadro, nao travado. Os envios voltam para a captura direta (dropCopy, via onFail) e a janela recomeca
    if (local.copy?.outputFlat()) {
        send.stall = undefined;
        local.copy.abandon(`os quadros não saem da cópia (o envio para ${label} ficou ${secs} s sem vídeo com a captura entregando quadros)`);
        return;
    }
    // o acerto do tamanho (core/evenTrack.ts) parado: o encoder tambem esta so sem quadro. O vigia dele para a transmissao
    // (onFail) ou ve os quadros voltarem; ate la, a janela recomeca
    if (local.even?.outputFlat()) {
        send.stall = undefined;
        return;
    }
    const hwOnly = hwOnlyOfMime(enc.mimeType);
    const name = hwOnly ? HW_ONLY_LABEL[hwOnly] : "H.264";
    const what = encoded === 0
        ? `O encoder ${name} para ${label} não codificou nenhum quadro em ${secs} s`
        : `O ${name} para ${label} codificou quadros, mas nenhum saiu deste PC em ${secs} s`;
    const counts = [`${delivered} quadros da captura`, `${encoded} codificados`];
    if (sent.frames != null) counts.push(`${sent.frames} enviados`);
    if (sent.bytes != null) counts.push(`${(sent.bytes / 1000).toFixed(1).replace(".", ",")} kB enviados`);
    counts.push(encoderText(local, enc));
    counts.push(enc.width && enc.height ? `${enc.width}x${enc.height}` : "tamanho desconhecido");
    const why = `${what}, com a conexão no ar e a captura entregando quadros (${counts.join(", ")})`;
    // o relatorio e do encoder de OUTRO codec (checkForeign): o encoder certo nem apareceu, nada diz qual codec ou perfil
    // falhou. Sem fallBack, sem noteHighFailed/noteHwOnlySendFailure e sem marcar nada: so contem (a troca de codec de um encoder
    // da placa que nao subiu travaria o Discord) e avisa
    if (foreign) {
        containStuck(peerId, local, send, `${why}, e as estatísticas só traziam o encoder de outro codec`, "unknown");
        return;
    }
    // o encoder no ar e o OpenH264 (software): nao e a placa, e trocar o codec de um encoder de software e seguro (como a
    // queda do checkEncoder). So o da placa, ou um encoder que o Chromium nao informa, fica contido e marca a placa.
    if (hwOnly && (enc.powerEfficient === false || (hwOnly === "av1" && /libaom|svt|rav1e/i.test(enc.implementation ?? "")))) {
        // AV1 abaixo de 270p (AV1_HW_MIN_HEIGHT): o libaom e de proposito (o mesmo corte do isOffHardwareAv1), nao e a placa travada:
        // nada fica marcado (sem noteHwOnlySendFailure). Mas o libaom parado deixa o espectador no preto, e um encoder de software e
        // seguro de trocar: so este espectador passa para a reserva H.264 (sem nada pela placa, ele sai da live: moveOffHwOnly)
        if (hwOnly === "av1" && enc.height && enc.height < AV1_HW_MIN_HEIGHT) {
            if (send.fellBack) return;
            send.fellBack = true;
            moveOffHwOnly("av1", peerId, local, send, "a reserva do AV1, que parou por software abaixo de 270p",
                `${what} (${enc.height}p, abaixo de ${AV1_HW_MIN_HEIGHT}p o AV1 por software é de propósito): não é a placa de vídeo, nada fica marcado`, "info",
                `o AV1 para ele parou no processador (abaixo de ${AV1_HW_MIN_HEIGHT}p)`);
            return;
        }
        // H.265/AV1 fora da placa (o H.265 nao tem software; o AV1 sim, o libaom): um encoder que nao e o da placa e seguro de trocar.
        // So o AV1 tem software no Chromium: parou por software (o Chromium trocou a placa), entao "offHw" (o botao da placa limpa)
        // (envio parado, tela preta: grava "travou" na hora, sem a contagem leve)
        leaveHwOnly(hwOnly, peerId, local, send, `${why}, fora da placa de vídeo`, true, undefined, true);
        return;
    }
    if (name === "H.264" && (enc.powerEfficient === false || /openh264/i.test(enc.implementation ?? ""))) {
        fallBack(peerId, local, send, chooseCodec(rt.peers.get(peerId)?.presence?.caps, settings.store.codec as CodecSetting, { ...getLocalCaps(), h264HwEncode: false, h264HwOff: true }), why);
        return;
    }
    // ja estava abrindo quando a live fechou os codificadores: a placa e o formato nao ficam marcados por isso
    if (local.encodersClosed) {
        containStuck(peerId, local, send, `${why}; ${local.encodersClosed}`, "unknown");
        return;
    }
    const short = shortListFor(local);
    if (short && otherSendHealthy(peerId, local)) {
        containStuck(peerId, local, send, why, "full");
        return;
    }
    // com o nome escondido nao da para separar "nao abriu" de "travou": contem, e nada conta contra a placa nem o formato
    if (programFeed(local) && encoded === 0 && !enc.implementation) {
        closeEncoders(local, "um vídeo não começou, e com o nome do codificador escondido não dá para saber se ele não abriu ou travou");
        containStuck(peerId, local, send, why, "unknown");
        return;
    }
    if (short) {
        // o encoder H.265/AV1 nem abriu: sem nenhum quadro E sem nome (medido em 31/12: os 39 envios recusados pela placa cheia
        // vieram sem encoderImplementation; os 1122 que abriram, com ele). Pode ser so a placa ocupada por outro programa: conta
        // uma falha, como a troca sozinha para o VP9 contava (a 2a desliga e grava so este codec: noteHwOnlySendFailure), e a
        // placa nao fica marcada: os proximos ainda vao em H.264. Com nome, a placa abriu o encoder e ele parou: travou
        if (hwOnly && encoded === 0 && !enc.implementation) {
            containStuck(peerId, local, send, `${why}; ${hwOnlyFailureText(name, noteHwOnlySendFailure(hwOnly, what), null)}`, "unopened");
            return;
        }
    }
    containStuck(peerId, local, send, why);
}

const encoderText = (local: LocalCapture, { implementation }: EncoderReport) => (implementation ? `encoder ${implementation}`
    : programFeed(local) ? HIDDEN_ENCODER_TEXT : "encoder não informado pelo Chromium");

/**
 * Nesta live ninguem mais abre codificador com a imagem do programa, e as proximas vao pelo Chromium, onde o nome aparece e a
 * protecao de hoje decide (por isso a marca e so desta live).
 */
function closeEncoders(local: LocalCapture, why: string) {
    if (local.encodersClosed) return;
    local.encodersClosed = why;
    local.server?.closeDirect();
    refuseProgramCapture(why);
}

/**
 * Um envio pela placa que JA saia e ficou mudo (tick, a cada segundo): com a lista curta (sdp.ts → gpuOnlyList) o WebRTC nao
 * tem para onde trocar quando o encoder falha, e um que nao volta sozinho deixaria o espectador na imagem parada sem
 * ninguem saber. MUTED_MS com a captura entregando quadros e nada codificado nem enviado: so esta conexao e contida
 * (containStuck: trocar o codec ou fechar poderia travar o Discord), com 1 falha contada e sem marcar a placa como travada.
 * A janela recomeca com qualquer quadro codificado ou byte enviado, e nao conta com a captura parada, a conexao fora do ar ou
 * negociando, a rede sem responder (LINK_ALIVE_MS; sem o contador do Chromium, nunca age), uma troca de codec no meio
 * (switchByOffer), o WebRTC segurando o envio (`paused`: sem banda ou desativado) ou o acerto do tamanho parado (o vigia dele
 * cuida disso).
 */
function checkMuted(peerId: PeerId, local: LocalCapture, send: ViewerSend, enc: EncoderReport, frames: number | null, sent: SentCounters, paused: boolean) {
    if (!shortListFor(local) || send.stuck || !(send.sending || send.fellBack) || leftHighPending(send) || !HW_SEND_MIME.test(enc.mimeType)) return;
    const pc = getPc(peerId);
    const now = performance.now();
    const answeredAt = send.link?.movedAt;
    if (frames == null || paused || send.switching || pc?.connectionState !== "connected" || pc.signalingState !== "stable"
        || answeredAt == null || now - answeredAt > LINK_ALIVE_MS || local.copy?.outputFlat() || local.even?.outputFlat()) {
        send.mute = undefined;
        return;
    }
    const encoded = enc.framesEncoded ?? 0;
    const out = sent.bytes ?? sent.frames;
    const w = send.mute;
    if (!w || frames < w.last || encoded !== w.encoded || out !== w.sent) {
        send.mute = { since: now, from: frames, last: frames, lastChange: now, sent: out, encoded };
        return;
    }
    if (!captureMoving(w, frames, now)) return;
    const delivered = w.last - w.from;
    if (now - w.since < MUTED_MS || delivered < STALL_MIN_SOURCE_FRAMES) return;

    const hwOnly = hwOnlyOfMime(enc.mimeType);
    const name = hwOnly ? HW_ONLY_LABEL[hwOnly] : "H.264";
    const what = `O ${name} para ${peerLabel(peerId)} parou no meio: nada novo saiu em ${Math.round((now - w.since) / 1000)} s`;
    const dead = encodersDead(local, now);
    if (dead) closeEncoders(local, ENCODERS_DEAD_TEXT);
    // varios que param juntos (a placa reiniciou) contam como uma falha so (stuckEncoder.ts → SAME_FAILURE_MS)
    const failure = dead ? `${ENCODERS_DEAD_TEXT}, e a placa não leva a culpa` : hwOnly ? hwOnlyFailureText(name, noteHwOnlySendFailure(hwOnly, what), null) : `${noteH264Fallback()}ª falha do H.264 da placa nesta sessão`;
    containStuck(peerId, local, send, `${what}, com a conexão no ar e a captura entregando quadros (${delivered} quadros da captura, ${encoded} codificados, `
        + `${encoderText(local, enc)}; ${failure})`, "muted");
}

const ENCODERS_DEAD_TEXT = "os codificadores de vídeo do Discord pararam todos juntos";

/**
 * Nenhum envio codifica, com a imagem do programa chegando a pagina: uma imagem solta cedo demais corta o canal dela com a
 * placa de video, e os codificadores so voltam com o Discord reiniciado (prova de 02/01/2027). Nem a placa nem o formato tem culpa.
 */
function encodersDead(local: LocalCapture, now: number): boolean {
    return programFeed(local) && [...local.viewers].every(id => {
        const movedAt = sends.get(id)?.encoded?.movedAt;
        return movedAt == null || now - movedAt >= ENCODERS_DEAD_MS;
    });
}

/**
 * O relatorio das estatisticas traz o encoder de OUTRO codec (isForeignEncoder; tick). De passagem, e so o getStats lendo o
 * codec e o encoder em momentos diferentes (libaom do AV1 de antes da troca): nada e conferido, ninguem leva a culpa. Mas um
 * encoder da placa que trava ao subir (a AMD dos logs de 31/10) pode nunca publicar o nome dele, e o libaom ficaria em todo
 * relatorio: sem limite, o travamento nunca seria contido (um "Parar transmissão" depois congela o Discord) e o envio nunca
 * sairia de "comecando" (send.sending: a barra trava a qualidade para sempre). Por isso:
 * - a janela do checkStall segue andando (foreign: o veredito dela vai direto para containStuck, nunca fallBack nem culpa);
 * - passados H264_STALL_MS de relatorios de outro codec seguidos (send.foreignSince, so com a conexao no ar, como a janela
 *   do checkStall: antes disso o WebRTC segura os quadros), o envio e tratado como travado: containStuck, sem culpar o
 *   H.264, o High nem o codec (o encoder certo nunca apareceu: nada diz qual falhou).
 * Um envio que ja sai (send.sending) nunca e contido por isto. O send.inUse (o codec do codecId) ja foi atualizado antes.
 */
function checkForeign(peerId: PeerId, local: LocalCapture, send: ViewerSend, enc: EncoderReport, frames: number | null, sent: SentCounters) {
    if (send.stuck || send.fellBack || send.sending || !HW_SEND_MIME.test(enc.mimeType)) return;
    const now = performance.now();
    const sentNow = sent.bytes ?? sent.frames;
    if (getPc(peerId)?.connectionState !== "connected" || local.even?.outputFlat()) {
        // (o acerto do tamanho parado: nada sai porque o encoder esta sem quadro, como no checkStall)
        send.foreignSince = undefined;
        send.foreignOut = undefined;
    } else if (send.foreignSince == null || sentNow !== send.foreignOut) {
        // o mesmo sinal de "video saindo" do checkStall (o bytesSent/framesSent anda): com o video fluindo o nome de outro codec
        // e so o getStats atrasado, nunca contem; so conta o tempo em que NADA sai
        send.foreignSince = now;
        send.foreignOut = sentNow;
    }
    checkStall(peerId, local, send, enc, frames, sent, true);
    if (send.stuck || send.foreignSince == null || now - send.foreignSince < H264_STALL_MS) return;
    const secs = Math.round((now - send.foreignSince) / 1000);
    const hwOnly = hwOnlyOfMime(enc.mimeType);
    const name = hwOnly ? HW_ONLY_LABEL[hwOnly] : "H.264";
    containStuck(peerId, local, send, `As estatísticas do envio para ${peerLabel(peerId)} trouxeram só o encoder de outro codec (${enc.implementation}) por ${secs} s, `
        + `sem o encoder do ${name} aparecer`, "unknown");
}

/**
 * Por que um envio foi contido (containStuck): "stuck" = a placa travou com o codec dele (fica marcado neste PC); nos outros
 * nada do codec fica marcado: "unknown" = o encoder nunca foi identificado (checkForeign, checkStall com foreign); "full" =
 * nao comecou com outro pela placa andando (otherSendHealthy); "unopened" = nao abriu (checkStall, que conta a falha do
 * codec: a 2a desliga so ele); "muted" = parou no meio (checkMuted).
 */
type ContainReason = "stuck" | "unknown" | "full" | "unopened" | "muted";

/** O fim da linha do log dos que nao marcam nada. */
const NOT_MARKED: Record<Exclude<ContainReason, "stuck">, string> = {
    unknown: "O encoder nunca foi identificado: nada fica marcado neste PC (o H.264 e o High não levam a culpa).",
    full: "A placa não fica marcada como travada, e os próximos espectadores ainda tentam.",
    unopened: "A placa não fica marcada como travada.",
    muted: "A placa não fica marcada como travada."
};

/**
 * A placa de video travou neste envio (checkStall: o video nunca saiu do PC). Ate a v0.2.8 o envio trocava para VP9 aqui
 * (setParameters com o codec): o Chromium destroi o envio para trocar o codec e espera o encoder travado para sempre na
 * thread WebRTC_W_and_N, que todas as conexoes do Discord usam (as conexoes caem ~10 s depois e a proxima chamada
 * sincrona, como o removeTrack do "Parar transmissão", congela o Discord). Parado, o envio travado nao atrapalha (log das
 * 02:54: 1,5 min com o audio normal). Por isso, para este envio, ate o Discord reiniciar:
 * - nada troca o codec (send.decision fica como esta: sendPlanFor e as renegociacoes continuam em H.264), nem
 *   setParameters/getParameters (a qualidade automatica deixa de cuidar dele), nem removeStream (parar de transmitir,
 *   parar de assistir, expulsar, recusar, sair do canal, trocar de fonte, a sala fechar, o plugin parar);
 * - a conexao fica contida (peerConnection.ts → containPeerConnection): close/removeTrack do Trystero viram nada e uma
 *   renegociacao pedida pelo outro lado usa o plano congelado;
 * - o H.264 automatico desliga agora para o resto da sessao e o PC lembra (stuckEncoder.ts → noteStuckEncoder);
 * - quem transmite ve o aviso na barra (STUCK_NOTICE) e quem assiste recebe { op: "stuck" } (protocol.ts, passo 10).
 * Codec fixado em H.264: tambem (o perigo e o mesmo), so o aviso muda. `why`: a frase do problema, sem ponto. `reason`: fora
 * o "stuck", contem e avisa, mas nada do codec fica marcado (ContainReason).
 */
function containStuck(peerId: PeerId, local: LocalCapture, send: ViewerSend, why: string, reason: ContainReason = "stuck") {
    const label = peerLabel(peerId);
    const blame = reason === "stuck";
    send.stuck = true;
    send.muted = reason === "muted";
    send.stall = undefined;
    const pc = getPc(peerId);
    if (pc) containPeerConnection(pc, [send, videoSender(peerId, local), local.stream]);
    syncQualityLock(local);
    qualityOf(local)?.removeViewer(peerId);
    const pinned = settings.store.codec === "h264";
    // a culpa e do codec de fato no ar (blameOf). High: o Baseline passou na sonda dele; depois de reiniciar, vai o
    // Baseline. H.265/AV1: nada do H.264 fica marcado; depois de reiniciar, vai o H.264
    const culprit = blame ? blameOf(send) : null;
    const high = culprit?.kind === "high" ? culprit.profile : null;
    const hwOnly = culprit?.kind === "h265" || culprit?.kind === "av1" ? culprit.kind : null;
    if (blame) noteStuckEncoder(high, hwOnly);
    const what = blame ? (hwOnly ? HW_ONLY_LABEL[hwOnly] : `H.264${high ? ` High (perfil ${high})` : ""}`) : codecLabelOf(send);
    const verdict = reason === "full" ? "a placa de vídeo está cheia, não travou (outro vídeo por ela continua saindo)"
        : reason === "unopened" ? "o encoder não abriu (a placa de vídeo pode só estar ocupada)"
        : reason === "muted" ? "só este envio fica parado" : `a placa de vídeo travou com ${what}`;
    log.warn(`${why}: ${verdict}. O envio para ${label} fica como está até o Discord reiniciar (trocar o codec, `
        + "parar ou fechar a conexão travaria o Discord inteiro). "
        + (reason !== "stuck" ? NOT_MARKED[reason]
            : hwOnly ? `O ${what} fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa); nesta sessão, os próximos espectadores ficam de fora (a não ser com VP9 escolhido na mão em "Formato de vídeo").`
            : high ? "O High fica desligado neste PC até o driver, o Chromium ou a placa mudarem; nesta sessão, os próximos espectadores ficam de fora (a não ser com VP9 escolhido na mão em \"Formato de vídeo\")."
                : "O H.264 automático fica desligado neste PC até o driver, o Chromium ou a placa mudarem."));
    send.trace.stop("contido");
    // so o aviso do H.264 Baseline leva a dica das duas placas (High, H.265 e AV1 nunca)
    const baseline = blame && !hwOnly && !high;
    const names = () => new Intl.ListFormat("pt-BR").format([...sends].filter(([, s]) => s.muted).map(([id]) => nameOf(id)));
    const notice = reason === "muted" ? mutedNotice(names()) : reason === "full" ? gpuFullNotice(nameOf(peerId))
        : !blame ? stuckNoticeUnknown(label) : hwOnly === "h265" ? stuckNoticeH265() : hwOnly === "av1" ? STUCK_NOTICE_AV1 : high ? STUCK_NOTICE_HIGH : pinned ? STUCK_NOTICE_PINNED : STUCK_NOTICE;
    setLastError(baseline && dualGpuTipFor(true) ? notice + DUAL_GPU_BAR_SUFFIX : notice);
    reply(peerId, { op: "stuck" });
}

/** Envios citados na linha da parada (o resto so conta): a linha tem que caber no registro em arquivo. */
const MAX_OTHERS = 8;

/** O que esta em volta de um envio na hora em que ele para (sendTrace.ts): de onde vem a imagem dele e os outros envios. So leitura. */
function traceAround(peerId: PeerId, local: LocalCapture): string {
    const { width, height } = captureSizeOf(local);
    const feed = programFeed(local) ? "imagem do programa" : local.even ? "faixa corrigida" : local.copy ? "cópia na hora" : "captura direta";
    const active = [...local.viewers].flatMap(id => {
        const s = sends.get(id);
        return s ? [{ id, s }] : [];
    });
    const others = active.filter(({ id }) => id !== peerId).map(({ id, s }) => `${peerLabel(id)} ${s.stuck ? "contido" : s.trace.flow()}`);
    return `${feed} (${local.source.kind === "window" ? "janela" : "tela"} ${width}x${height})`
        + ` · envios no ar: ${active.length} (${active.filter(({ s }) => encoderKindOf(s) === "hardware").length} pela placa), conexões contidas nesta sessão: ${containedCount()}`
        + ` · outros envios: ${others.slice(0, MAX_OTHERS).join(", ") || "nenhum"}${others.length > MAX_OTHERS ? ` (+${others.length - MAX_OTHERS})` : ""}`;
}

/** O nome do codec de fato no ar neste envio (send.inUse, do codecId; sem leitura ainda, o que a decisao pediu). */
function codecLabelOf(send: ViewerSend) {
    const mime = (send.inUse?.mime ?? `video/${send.decision.codec}`).toLowerCase();
    const hwOnly = hwOnlyOfMime(mime);
    if (hwOnly) return HW_ONLY_LABEL[hwOnly];
    return mime === "video/h264" ? "H.264" : mime.replace(/^video\//, "").toUpperCase();
}

/**
 * Quem leva a culpa quando este envio trava ou cai: o codec DE FATO no ar (send.inUse, das estatisticas), nao o que a
 * decisao pediu. Uma decisao H.265/AV1 negociada em H.264 (o outro lado sem ele, ou o WebRTC trocou sozinho) que trava
 * culpa o H.264; uma decisao High negociada em Baseline culpa o Baseline. Sem leitura ainda, vale a decisao.
 * - "h265" / "av1": ele (nunca o registro do H.264);
 * - "high": o High (6400xx), so quando a placa tem outro perfil por hardware para separar (h264HwProfile nao High);
 * - "h264": o H.264 da placa, como sempre.
 */
function blameOf(send: ViewerSend): { kind: HwOnlyCodec; } | { kind: "high"; profile: string; } | { kind: "h264"; } {
    const mime = send.inUse?.mime.toLowerCase() ?? `video/${send.decision.codec}`;
    const hwOnly = hwOnlyOfMime(mime);
    if (hwOnly) return { kind: hwOnly };
    if (mime !== "video/h264") return { kind: "h264" };
    // perfil negociado (fmtp do codec em uso); sem ele, o que a decisao H.264 pediu (uma H.265 nao pede perfil para isso)
    const profile = send.inUse?.profile ?? (send.decision.codec === "h264" ? send.decision.h264Profile : null);
    if (!isH264High(profile) || isH264High(getLocalCaps().h264HwProfile)) return { kind: "h264" };
    return { kind: "high", profile: profile! };
}

/** Os mimeTypes dos encoders da placa que o tick continua conferindo (H.264, H.265, AV1). */
const HW_SEND_MIME = /^video\/(h26[45]|av1)$/i;

/** "h265"/"av1" para o mimeType de um deles; null para o resto. */
function hwOnlyOfMime(mime: string): HwOnlyCodec | null {
    const m = /^video\/(h265|av1)$/i.exec(mime)?.[1]?.toLowerCase();
    return m === "h265" || m === "av1" ? m : null;
}

/**
 * Uma decisao H.265 ou AV1 no ar (tick, antes de logar o codec): confere o codec de fato em uso.
 * - Ele no ar, na placa: anota (send.hwOnlySeen). Fora da placa (powerEfficientEncoder false; no AV1, tambem o libaom
 *   por software: isOffHardwareAv1): ele falhou (leaveHwOnly). Nunca um AV1 por software no envio.
 * - Outro codec no ar depois de ele ter estado no ar, ou com ele na lista negociada (sender.getParameters().codecs, lido so
 *   com o encoder em uso ja soltando quadros: um encoder saudavel; a PRESENCA, nunca a posicao: o libwebrtc poe o codec de
 *   envio ATUAL na frente, entao depois da troca o 1o ja e o H.264), = o WebRTC trocou sozinho (o encoder da placa falhou
 *   ao subir, antes do 1o quadro, ou no meio): culpa dele (noteHwOnlySendFailure: a 1a falha da sessao so tira este
 *   espectador, a 2a desliga o codec de vez neste PC; ate RESIZE_SUSPECT_MS depois de uma troca de tamanho nossa, o log
 *   diz que ele falhou ao trocar de resolucao), sem marcar o H.264, e o envio passa a ser tratado como o codec que esta no
 *   ar (a reserva H.264, com as checagens dele do zero).
 * - Queda pelo tamanho da captura (sizeCause), nos dois casos acima: o envio muda do mesmo jeito, mas nao e culpa do codec
 *   (nada contado nem salvo).
 * - Outro codec no ar sem ele negociado (o outro lado nao aceitou): nada fica marcado; so o envio passa a ser tratado como
 *   o codec que esta no ar.
 * Nos dois, com o VP8/VP9 (o libvpx) ou o AV1 por software (isSoftwareAv1) no ar e sem o VP9 escolhido na mao, ele sai da live
 * (dropNoGpu): o encoder no ar ja e o de software e solta quadros, entao tirar o envio e seguro. So com o libvpx de fato
 * (powerEfficientEncoder nao true, com quadros): o VP9 pela placa (Intel) nao e o processador; ai nada muda e a proxima
 * rodada confere de novo (o tick continua lendo: gpuDecisionOnVpx).
 */
function checkHwOnly(peerId: PeerId, local: LocalCapture, send: ViewerSend, enc: EncoderReport) {
    const { codec } = send.decision;
    if (!isHwOnlyCodec(codec) || send.stuck) return;
    const label = peerLabel(peerId);
    const name = HW_ONLY_LABEL[codec];
    if (hwOnlyOfMime(enc.mimeType) === codec) {
        if ((enc.framesEncoded ?? 0) > 0) send.hwOnlySeen = true;
        // o Chromium trocou a placa pelo software (AV1: libaom): nao e travada, o botao da placa de video limpa (offHw)
        if (isOffHardwareHwOnly(codec, enc)) {
            const impl = enc.implementation || "sem aceleração";
            // so diagnostico: o contexto da troca (tamanho, nivel, tempo no ar); nada aqui muda a decisao
            const context = !send.fellBack ? offHardwareContext(peerId, local, send, enc) : "";
            // no detalhe salvo o contexto so entra no AV1
            leaveHwOnly(codec, peerId, local, send, `O ${name} para ${label} não está sendo codificado pela placa de vídeo (${impl})`, true,
                context ? { text: context, ...(codec === "av1" ? { saved: `${name} saiu da placa (${impl}) p/ ${label}: ${context}` } : {}) } : undefined,
                false, sizeCause(local, enc));
        }
        return;
    }
    if ((enc.framesEncoded ?? 0) <= 0) return;
    // o VP8/VP9 pela placa (Intel: powerEfficientEncoder true) nao e o processador: espera a proxima rodada, sem mexer
    if (SOFTWARE_MIME.test(enc.mimeType) && !vp9ByHand() && enc.powerEfficient === true) return;
    // com a lista curta o WebRTC nao tem para onde trocar sozinho: outro codec no ar com o decidido fora da lista de AGORA e
    // uma negociacao nova (ele deixou de oferecer), nao a placa, mesmo que ele ja tenha ido ao ar antes
    let negotiated = send.hwOnlySeen === true && !sendPlanFor(peerId)?.gpuOnly;
    if (!negotiated) {
        try {
            negotiated = (videoSender(peerId, local)?.getParameters().codecs ?? []).some(c => hwOnlyOfMime(c.mimeType) === codec);
        } catch { }
    }
    const inUse = enc.mimeType.replace(/^video\//i, "").toUpperCase();
    const reserve = /^video\/h264$/i.test(enc.mimeType)
        ? h264ReserveOf(send.decision, `a reserva do ${name} (${send.decision.reason})`) ?? { codec: "h264" as const, h264Profile: getLocalCaps().h264HwProfile, reason: `a reserva do ${name}` }
        : null;
    // VP8/VP9 ou AV1 por software no ar: o processador, que so vale com o VP9 escolhido na mao. Num envio que ja trocou de
    // codec (fellBack) o libaom pode ser so o AV1 de antes, ate a troca assentar: nao tira ninguem
    const leave = (SOFTWARE_MIME.test(enc.mimeType) || (!send.fellBack && isSoftwareAv1(enc))) && !vp9ByHand();
    const cause = negotiated ? sizeCause(local, enc) : null;
    if (negotiated) {
        const context = offHardwareContext(peerId, local, send, enc);
        const moment = context ? ` No momento: ${context}.` : "";
        const switched = `O ${name} para ${label} saiu do ar: o WebRTC trocou sozinho para ${inUse}`;
        if (cause) {
            log.warn(`${switched} porque ${cause}; não é defeito da placa de vídeo, o ${name} continua ligado.${moment}`);
        } else {
            const resize = resizeSuspect(send);
            const outcome = noteHwOnlySendFailure(codec, `o WebRTC trocou o ${name} por ${inUse} numa transmissão (${label})${resize ? `, ${resize.slice(0, 80)}` : ""}`);
            log.warn(`${switched} (o encoder ${name} da placa de vídeo falhou). ${capitalize(hwOnlyFailureText(name, outcome, resize))}.${moment}`);
        }
        send.trace.stop(`o WebRTC trocou o ${name} por ${inUse}`);
    } else if (!leave) {
        log.info(`${label} não negociou ${name}: o vídeo para ele vai em ${inUse}${reserve ? " (a reserva)" : ""}; nada fica marcado neste PC`);
    }
    if (leave) {
        dropNoGpu(peerId, cause ? `${cause}, e o WebRTC passou o envio para ${inUse}, pelo processador` : negotiated
            ? `o ${name} para ele saiu da placa de vídeo e o WebRTC passou o envio para ${inUse}, pelo processador`
            : `ele não negociou ${name} e o envio para ele ficou em ${inUse}, pelo processador`);
        return;
    }
    // o envio passa a ser o que esta no ar: as checagens do H.264 (checkEncoder, checkStall) recomecam para esse encoder
    send.decision = reserve ?? { codec: inUse.toLowerCase() as CodecDecision["codec"], reason: `no ar no lugar do ${name} (${send.decision.reason})` };
    send.expectedKind = reserve ? expectedKindFor(reserve) : "software";
    send.reportedCodec = undefined;
    send.encoderKind = undefined;
    send.sending = false;
    send.stall = undefined;
    syncQualityLock(local);
}

/** O que se sabe do momento em que o AV1 saiu da placa (offHardwareContext); cada peca ausente (null/undefined) some. */
export interface OffHardwareFacts {
    /** tamanho codificado (EncoderReport) */
    width?: number;
    height?: number;
    /** tamanho e tipo da captura */
    sourceWidth?: number;
    sourceHeight?: number;
    sourceKind?: "screen" | "window";
    /** o que sai do acerto do tamanho dos quadros, so quando for diferente da captura */
    sentWidth?: number;
    sentHeight?: number;
    /** degrau do envio (ex.: "1080p60") e ha quantos ms ele trocou (null = nunca trocou) */
    level?: string;
    levelChangedAgoMs?: number | null;
    /** ha quantos ms o envio comecou */
    upMs?: number | null;
    framesEncoded?: number;
    limitation?: string;
}

/** Texto curto do contexto da troca da placa para o libaom, ex.: "1917x1079 (ímpar), captura janela 1917x1079, nível 1080p60 (trocou há 3 s), 2 min 10 s no ar, 7800 quadros". */
export function formatOffHardwareContext(f: OffHardwareFacts): string {
    const parts: string[] = [];
    if (f.width && f.height) parts.push(`${f.width}x${f.height}${f.width % 2 || f.height % 2 ? " (ímpar)" : ""}`);
    if (f.sourceWidth && f.sourceHeight)
        parts.push(`captura ${f.sourceKind === "window" ? "janela " : f.sourceKind === "screen" ? "tela " : ""}${f.sourceWidth}x${f.sourceHeight}`
            + (f.sentWidth && f.sentHeight ? ` (sai ${f.sentWidth}x${f.sentHeight})` : ""));
    if (f.level) parts.push(`nível ${f.level}${f.levelChangedAgoMs != null ? ` (trocou há ${formatDuration(f.levelChangedAgoMs)})` : ""}`);
    if (f.upMs != null) parts.push(`${formatDuration(f.upMs)} no ar`);
    if (f.framesEncoded != null) parts.push(`${f.framesEncoded} quadros`);
    if (f.limitation && f.limitation !== "none") parts.push(`limitação ${f.limitation}`);
    return parts.join(", ");
}

/** Os fatos de agora deste envio (so leitura: nada aqui muda decisao nem estado) e o texto deles. */
function offHardwareContext(peerId: PeerId, local: LocalCapture, send: ViewerSend, enc: EncoderReport): string {
    try {
        const now = performance.now();
        const track = captureTrackOf(local)?.getSettings();
        const out = captureSizeOf(local);
        const padded = !!local.even && (out.width !== track?.width || out.height !== track?.height);
        const info = qualityOf(local)?.levelInfo(peerId);
        return formatOffHardwareContext({
            width: enc.width, height: enc.height,
            sourceWidth: track?.width, sourceHeight: track?.height, sourceKind: local.source.kind,
            ...(padded ? { sentWidth: out.width, sentHeight: out.height } : {}),
            level: info?.level, levelChangedAgoMs: info?.changedAt != null ? now - info.changedAt : null,
            upMs: send.startedAt != null ? now - send.startedAt : null,
            framesEncoded: enc.framesEncoded, limitation: enc.limitation
        });
    } catch {
        return "";
    }
}

/**
 * O H.265/AV1 deste envio saiu da placa de video no ar (checkHwOnly, checkStall): culpa dele (noteHwOnlySendFailure: a 1a
 * falha da sessao fica so nesta sessao, a 2a desliga de vez neste PC; nunca o registro do H.264 nem a contagem de quedas
 * dele) e so ESTE espectador passa para a reserva H.264 da decisao, sem reconectar; sem ela e sem outro formato pela
 * placa, ele sai da live (moveOffHwOnly). O encoder no ar nao e o da placa (no AV1, o libaom), entao
 * trocar e seguro. Uma vez por espectador (send.fellBack). `why`: a frase do problema, sem ponto. `offHardware`: o Chromium
 * trocou a placa pelo software (checkHwOnly; so o AV1 tem software): conta como "offHw" (salvo na confirmacao, o botao da
 * placa limpa), nao "broken". `cause` (sizeCause; nunca com o envio parado): foi o tamanho da captura, entao o espectador
 * sai do codec do mesmo jeito, mas nada e contado nem salvo.
 */
function leaveHwOnly(codec: HwOnlyCodec, peerId: PeerId, local: LocalCapture, send: ViewerSend, why: string, offHardware = false, context?: { text: string; saved?: string; },
    stalled = false, cause: string | null = null) {
    if (send.fellBack) return;
    send.fellBack = true;
    const label = peerLabel(peerId);
    const name = HW_ONLY_LABEL[codec];
    send.trace.stop(`o ${name} saiu da placa de vídeo`);
    const resize = resizeSuspect(send);
    // so o AV1 tem software no Chromium: la o "offHw" (sai da placa, o botao limpa); o resto (travou, H.265) fica "broken".
    // `context`: o que se sabe do momento da troca (offHardwareContext): vai no log e no detalhe salvo (que cabe ate 300 caracteres).
    // A 1a falha da sessao so tira este espectador (noteHwOnlySendFailure); a 2a desliga o codec de vez neste PC
    const detail = context?.saved ?? `${why.slice(0, 120)} (${label})`;
    const verdict = offHardware && codec === "av1" ? "offHw" : "broken";
    // `stalled` (checkStall: o encoder sem soltar quadro, o espectador no preto): grava na hora, como sempre; a contagem leve e so
    // para o WebRTC trocar de codec e o AV1 cair no libaom sem envio parado
    let outcome: HwOnlyFailure | "stalled" = "stalled";
    if (stalled) noteHwOnlyFailed(codec, detail, verdict);
    else if (!cause) outcome = noteHwOnlySendFailure(codec, detail, verdict);
    const result = cause ? `${cause}; não é defeito da placa de vídeo, o ${name} continua ligado` : hwOnlyFailureText(name, outcome, resize);
    moveOffHwOnly(codec, peerId, local, send, cause ? `a reserva do ${name}, por causa do tamanho da captura` : `a reserva do ${name}, que saiu da placa de vídeo`,
        `${why}${context ? ` — no momento: ${context.text}` : ""}: ${result}`, "warn",
        cause ?? `o ${name} para ele saiu da placa de vídeo`);
}

/**
 * Tira um envio do H.265/AV1 (o encoder no ar e de software, seguro de trocar), sem reconectar: vai a reserva H.264 da placa
 * da decisao (h264ReserveOf, `reserveReason`; so com o H.264 da placa liberado agora) ou, sem ela, o que a decisao so pela placa escolhe sem ele (chooseWithout; com
 * o VP9 escolhido na mao, o VP9). Sem nada pela placa, so este espectador sai da live (dropNoGpu, `dropWhy`). `head`: o
 * comeco da linha do log (o problema e o que fica marcado), sem ponto; `level`: warn (o codec falhou) ou info (de proposito).
 */
function moveOffHwOnly(codec: HwOnlyCodec, peerId: PeerId, local: LocalCapture, send: ViewerSend, reserveReason: string, head: string, level: "warn" | "info", dropWhy: string) {
    // a reserva H.264 da negociacao so vale com o H.264 da placa liberado agora: travado (ou com a sonda rodando) nenhum
    // encoder H.264 da placa e criado (setH264HwStuck), e a decisao sem ele (chooseWithout) ja sabe disso
    const reserve = getLocalCaps().h264HwEncode ? h264ReserveOf(send.decision, reserveReason) : null;
    const next = reserve ?? chooseWithout(codec, peerId).decision;
    if (!next) {
        log[level](`${head}.`);
        dropNoGpu(peerId, dropWhy);
        return;
    }
    log[level](`${head}; trocando para ${next.codec.toUpperCase()} só para ${peerLabel(peerId)}.`);
    // o encoder no ar e o de software (libaom; o H.265 fora da placa): se a troca nao der, ele nao fica no processador. O
    // texto vai para a barra: o rotulo com ponto (H.264, H.265)
    void switchSendCodec(peerId, local, send, next, `${dropWhy}, e a troca para ${CODEC_LABEL[next.codec]} não deu certo`);
}

/**
 * A troca de tamanho nossa logo antes de uma falha do H.265/AV1 (RESIZE_SUSPECT_MS depois de um setParameters que mudou o
 * tamanho codificado, pelo scaleResolutionDownBy): "1280x720 → 1920x1080 há 1 s"; null = nenhuma. So diagnostico.
 */
function resizeSuspect(send: ViewerSend): string | null {
    const change = send.scaleChange;
    if (!change) return null;
    const ago = performance.now() - change.at;
    return ago <= RESIZE_SUSPECT_MS ? `${change.from} → ${change.to} há ${formatDuration(ago)}` : null;
}

/** A frase com a 1a letra maiuscula (o fim da linha do log comecando uma frase nova). */
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * O fim da linha do log de uma falha do H.265/AV1 no envio (checkHwOnly, leaveHwOnly), sem ponto: so este espectador sai
 * (a 1a da sessao; com a troca de tamanho logo antes, a suspeita de reconfiguracao) ou o codec desligado de vez (a 2a).
 */
function hwOnlyFailureText(name: string, outcome: HwOnlyFailure | "stalled", resize: string | null): string {
    if (outcome === "stalled") return `o envio parou (sem vídeo para o espectador): o ${name} fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa)`;
    if (outcome === "confirmed") return `é a 2ª falha do ${name} nesta sessão: o ${name} fica desligado neste PC até o driver, o Chromium ou a placa mudarem (o H.264 não leva a culpa)`;
    if (resize) return `o encoder ${name} falhou ao trocar de resolução (${resize}); só este espectador sai do ${name}; desliga de vez só se falhar de novo`;
    return `só este espectador sai do ${name} (1ª falha nesta sessão: os próximos continuam recebendo ${name}); desliga de vez só se falhar de novo`;
}

/**
 * O que a decisao so pela placa (chooseGpuCodec) escolhe para este espectador sem o H.265/AV1 (fixado nele = o automatico; a
 * sonda dele como nao passou): o H.264 da placa, o VP9 escolhido na mao, ou a recusa (nada pela placa).
 */
function chooseWithout(codec: HwOnlyCodec, peerId: PeerId): GpuCodecChoice {
    const setting = settings.store.codec as CodecSetting;
    const local = { ...getLocalCaps(), ...(codec === "av1" ? { av1ProbeOk: false } : { h265ProbeOk: false }) };
    return chooseGpuCodec(rt.peers.get(peerId)?.presence?.caps, setting === codec ? "auto" : setting, local);
}

/**
 * Com a lista curta (sdp.ts → gpuOnlyList) o codec novo nao esta entre os negociados: renegocia com o plano novo
 * (peerConnection.ts → renegotiate) e espera ele entrar na lista. A faixa e a conexao sao as mesmas, e ele vira o 1o da lista,
 * entao o Chromium ja passa a usa-lo sozinho (medido em 31/12: 190 a 317 ms). false = nao entrou em RENEGOTIATE_MS, ou o
 * envio acabou.
 */
async function switchByOffer(peerId: PeerId, local: LocalCapture, send: ViewerSend, next: CodecDecision): Promise<boolean> {
    const pc = getPc(peerId);
    if (!pc) return false;
    send.switching = true;
    try {
        renegotiate(pc);
        for (let waited = 0; waited < RENEGOTIATE_MS; waited += RENEGOTIATE_POLL_MS) {
            await new Promise(resolve => setTimeout(resolve, RENEGOTIATE_POLL_MS));
            if (sends.get(peerId) !== send || send.stuck) return false;
            if (pc.signalingState === "stable" && pickNegotiatedCodec(videoSender(peerId, local)?.getParameters().codecs ?? [], next)) return true;
        }
        return false;
    } finally {
        send.switching = false;
    }
}

/**
 * Troca o codec de um envio no ar sem reconectar o espectador. Com o codec novo fora da lista negociada (a lista curta), por
 * uma renegociacao (switchByOffer); se ela nao der certo, ele sai da live (dropNoGpu), fora com o VP9 escolhido na mao.
 * Com ele na lista, sem renegociar: setParameters com encodings[0].codec, escolhido entre os ja negociados. Conferido num
 * loopback no Chromium 152: H.264 → VP9 na hora, o receiver continua decodificando a mesma faixa e o codec fica nos
 * setParameters seguintes (qualidade automatica). Se o Chromium recusar (ex.: colidiu com um setParameters da
 * qualidade automatica), tenta mais uma vez (2 tentativas, 500 ms entre elas; o codec nao negociado com ele, 1 so); falhando
 * de novo, so avisa. `softwareInAir` (o motivo curto, sem ponto): o encoder no ar e o de software (libaom, OpenH264, libvpx) e
 * ficaria la; sem o VP9 escolhido na mao, o espectador sai da live (dropNoGpu). So para um encoder saudavel (o video ja sai,
 * ou o de software): nunca num envio travado (containStuck). Devolve true se trocou, false se nao deu.
 */
async function switchSendCodec(peerId: PeerId, local: LocalCapture, send: ViewerSend, next: CodecDecision, softwareInAir?: string): Promise<boolean> {
    if (send.stuck || contained(peerId)) return false;
    const label = peerLabel(peerId);
    const name = next.codec.toUpperCase();
    const from = codecLabelOf(send);
    // renegociacoes futuras (sendPlanFor) ja vao com o codec novo
    send.decision = next;
    send.expectedKind = expectedKindFor(next);
    let error = "";
    let offerFailed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 500));
        const sender = videoSender(peerId, local);
        if (sends.get(peerId) !== send || !sender) {
            if (sends.get(peerId) === send) log.warn(`Não deu para trocar ${label} para ${name}: o envio de vídeo para ele sumiu`);
            return false;
        }
        if (send.stuck) return false;
        try {
            let params = sender.getParameters();
            let codec = pickNegotiatedCodec(params.codecs ?? [], next);
            const byOffer = !codec && shortListFor(local);
            if (byOffer) {
                offerFailed = !await switchByOffer(peerId, local, send, next);
                params = sender.getParameters();
                codec = offerFailed ? null : pickNegotiatedCodec(params.codecs ?? [], next);
            }
            if (!codec || !params.encodings?.length) {
                error = `${name} não foi negociado com ele`;
                break;
            }
            const encoding = params.encodings[0] as RTCRtpEncodingParameters & { codec?: RTCRtpCodec; };
            // renegociado, ele ja e o 1o da lista: so precisa do setParameters se uma troca de antes fixou outro
            if (!byOffer || encoding.codec) {
                encoding.codec = codec;
                await sender.setParameters(params);
            }
            log.info(`${label} agora recebe ${name} (${byOffer ? "renegociado" : "trocado"} sem reconectar)`);
            send.trace.changed(`codec ${from} → ${CODEC_LABEL[next.codec]}; ${next.reason}`, `video/${next.codec}`, !byOffer || !!encoding.codec);
            // o tick loga o encoder novo (depois de o Chromium trocar de fato)
            setTimeout(() => {
                if (sends.get(peerId) === send) send.reportedCodec = undefined;
            }, 2000);
            return true;
        } catch (e) {
            error = errorText(e);
        }
    }
    // a 2a tentativa esperou o setParameters: nesse meio tempo a qualidade ou a fonte mudou (stopCapture + sendTo: um envio
    // novo e saudavel para ele) ou a transmissao parou. Este envio ja nao existe: nada de tirar o espectador do envio novo
    if (sends.get(peerId) !== send || rt.local !== local || send.stuck) return false;
    if ((softwareInAir || offerFailed) && !vp9ByHand()) {
        log.warn(`Não deu para trocar ${label} para ${name} (${error})${softwareInAir ? ", e o encoder no ar é o do processador" : ""}.`);
        dropNoGpu(peerId, softwareInAir ?? `não deu para trocar o vídeo dele para ${CODEC_LABEL[next.codec]}`);
        return false;
    }
    log.warn(`Não deu para trocar ${label} para ${name} (${error}). Peça para ele parar de assistir e assistir de novo: vai receber ${name}.`);
    return false;
}

// #region eventos vindos da sessao

/**
 * Acao "codec" (protocol.ts, passo 8): quem assiste recebeu o stream e nao decodificou nenhum quadro, com o video em H.264
 * ou sem nenhum pacote de video (viewing.ts → askForVp9). Atendido para quem esta recebendo a transmissao em H.264 (ou
 * H.265/AV1), com a captura entregando quadros (captureLive), uma vez por envio: troca so o envio para ele (switchSendCodec,
 * como uma queda) para a reserva H.264 da placa (H.265/AV1) ou, com o VP9 escolhido na mao, para o VP9; sem nada disso, ele
 * sai da live (dropNoGpu: o resto seria o processador). NAO conta como queda do H.264 deste PC (noteH264Fallback): os
 * quadros podem estar saindo e o problema ser o decodificador dele. Captura sem quadro novo em CODEC_REQUEST_CAPTURE_MS, ou sem contador:
 * ignorado com uma linha no log (no maximo uma por minuto) e sem marcar, para o proximo pedido dele valer. Codec
 * fixado em H.264: so loga. Um pedido a cada CODEC_REQUEST_MIN_MS por conexao; quem nao esta recebendo a transmissao e
 * ignorado.
 *
 * Desde a v0.2.9, so troca um envio cujo video ja sai do PC (send.sending: o encoder e saudavel e quem nao decodifica e
 * ele; trocar um encoder que funciona nunca travou nada nos logs). Envio travado (containStuck) ou cujo video ainda nao
 * saiu: ignorado com uma linha no log (no maximo uma por minuto), sem marcar. Um encoder que nao soltou nada pode ser o
 * da placa travada, e trocar o codec dele trava o Discord; se o video nao sair, o checkStall pega e contem.
 */
export function onCodecRequest(peerId: PeerId, request: CodecRequestMessage) {
    const now = performance.now();
    const last = codecRequestAt.get(peerId);
    if (last !== undefined && now - last < CODEC_REQUEST_MIN_MS) return;
    codecRequestAt.set(peerId, now);
    const label = peerLabel(peerId);
    const wanted = request.codec.toUpperCase();
    const { local } = rt;
    const send = sends.get(peerId);
    if (!local || !send || !local.viewers.has(peerId)) {
        logThrottled(`codec-request-idle:${peerId}`, "info", `${label} pediu ${wanted} (nenhum quadro em H.264 do lado dele), mas não está recebendo a sua transmissão: ignorado`, 60_000);
        return;
    }
    // ja atendido, ou o envio ja nao e H.264/H.265/AV1 (ex.: trocou para VP9 por uma queda do encoder)
    if (send.codecRequested || (send.decision.codec !== "h264" && !isHwOnlyCodec(send.decision.codec))) return;
    if (send.stuck) {
        logThrottled(`codec-request-stuck:${peerId}`, "info", `Pedido de ${wanted} de ${label} ignorado: a placa de vídeo travou no envio para ele `
            + "e trocar o codec agora travaria o Discord", 60_000);
        reply(peerId, { op: "stuck" });
        return;
    }
    if (!send.sending) {
        logThrottled(`codec-request-unsent:${peerId}`, "info", `Pedido de ${wanted} de ${label} ignorado: o vídeo para ele ainda não saiu deste PC, `
            + "e trocar o codec de um encoder que não soltou nada pode travar o Discord (se o vídeo não sair, o Telinha avisa)", 60_000);
        return;
    }
    // captura parada (ex.: janela minimizada desde o comeco) ou sem contador: quem assiste fica sem quadro por causa dela,
    // nao do H.264, e o VP9 so pesaria a CPU. Nao marca codecRequested: quem assiste repete o pedido a cada ~10 s sem
    // quadro (viewing.ts → askForVp9) e o proximo, com a captura no ar, e atendido. Se o H.264 nao sair quando a captura
    // voltar, o checkStall tambem pega.
    if (!captureLive(send)) {
        logThrottled(`codec-request-capture:${peerId}`, "info", `Pedido de ${wanted} de ${label} ignorado: a captura não está entregando quadros (janela minimizada?)`, 60_000);
        return;
    }
    send.codecRequested = true;
    const hwOnly = isHwOnlyCodec(send.decision.codec) ? send.decision.codec : null;
    const name = hwOnly ? HW_ONLY_LABEL[hwOnly] : "H.264";
    const why = `${label} não decodificou nenhum quadro do vídeo em ${name} e pediu ${wanted}`;
    // H.265/AV1: o decodificador dele pode nao ser o da placa; vai o que a decisao so pela placa escolhe sem ele (a reserva
    // H.264; undefined = nada pela placa). H.264: sem a placa sobra o VP9/VP8 por software, que so vale com o VP9 escolhido na
    // mao (fixado em H.264, fica). Nada fica marcado neste PC; sem nada pela placa, ele sai da live (dropNoGpu)
    const next = hwOnly
        ? chooseWithout(hwOnly, peerId).decision
        : chooseCodec(rt.peers.get(peerId)?.presence?.caps, settings.store.codec as CodecSetting, { ...getLocalCaps(), h264HwEncode: false, h264HwOff: true });
    if (next?.codec === send.decision.codec) {
        log.warn(`${why}: continua em H.264 porque o codec está fixado nas configurações`);
        return;
    }
    if (!next || (!hwOnly && !vp9ByHand())) {
        log.warn(`${why}. Não conta como queda do ${name} deste PC (pode ser o decodificador dele).`);
        dropNoGpu(peerId, `ele não conseguiu abrir o vídeo em ${name}`);
        return;
    }
    send.fellBack = true;
    log.warn(`${why}: trocando para ${next.codec.toUpperCase()} só para ${label}. Não conta como queda do ${name} deste PC (pode ser o decodificador dele).`);
    void switchSendCodec(peerId, local, send, next);
}

export function onWatchRequest(peerId: PeerId, request: WatchMessage) {
    if (request.op === "stop") {
        challenges.delete(peerId);
        endProbeWait(peerId);
        if (cancelPending(peerId, null)) log.info(`${peerLabel(peerId)} desistiu do pedido para assistir`);
        removeFrom(peerId, "parou de assistir");
        return;
    }
    // admissao primeiro: quem esta fora do canal de voz (ou com prova de identidade falsa) nao recebe nem resposta
    const entry = rt.peers.get(peerId);
    if (!entry?.admitted) {
        if (entry?.identity === "pending") logThrottled(`watch-pending-id:${peerId}`, "info", `${peerLabel(peerId)} pediu para assistir enquanto a identidade ainda é conferida: ignorado`);
        else if (entry?.identity !== "invalid") logThrottled(`watch-refused:${peerId}`, "warn", `${peerLabel(peerId)} pediu para assistir, mas não está no seu canal de voz: recusado`);
        return;
    }
    if (!rt.local) {
        logThrottled(`watch-idle:${peerId}`, "info", `${peerLabel(peerId)} pediu para assistir, mas você não está transmitindo`);
        sendPresence(peerId);
        return;
    }
    if (rt.local.viewers.has(peerId)) return;
    // prova da senha so conta no modo "password" (num modo que mudou no meio, vale como um pedido comum)
    if (request.proof && rt.local.access === "password") {
        void checkPasswordProof(peerId, request.proof).catch(e => log.warn("Senha: erro ao conferir a prova: " + errorText(e)));
        return;
    }
    handleStart(peerId, "none");
}

export function onPeerGone(peerId: PeerId) {
    endProbeWait(peerId);
    sends.delete(peerId);
    codecRequestAt.delete(peerId);
    rt.approved.delete(peerId);
    challenges.delete(peerId);
    cancelPending(peerId, null);
    const { local } = rt;
    if (!local?.viewers.delete(peerId)) return;
    qualityOf(local)?.removeViewer(peerId);
    local.server?.dropViewer(peerId);
    publish();
}

/** O peer deixou de ser admitido (saiu do canal de voz): para de mandar a transmissao para ele. */
export function onAdmissionLost(peerId: PeerId) {
    cancelPending(peerId, null);
    removeFrom(peerId, "saiu do seu canal de voz");
}

/** A sala vai ser fechada: encerra a transmissao antes (a captura nao sobrevive a troca de canal) e esquece as expulsoes. */
export function onRoomClosing(reason: string) {
    serverStart?.abort("Você saiu do canal de voz enquanto a transmissão começava.");
    if (rt.local) stopStreaming(reason);
    endOfStreamGuards();
    rt.blocked.clear();
    codecRequestAt.clear();
}

/**
 * Uma vez por segundo: confere que todo espectador ainda pode receber (defesa extra: expulso, recusado,
 * identidade duplicada ou fora da call nunca fica recebendo), loga o codec que o encoder realmente usa
 * por espectador (uma vez), confere se um envio H.264 caiu no encoder por software (checkEncoder) ou nao sai do PC
 * (checkStall) ou parou de sair (checkMuted), se a captura mudou de tamanho (checkCaptureSize) e, a cada 2 s, roda a
 * qualidade automatica.
 */
export function tick() {
    const { local } = rt;
    if (!local) return;
    for (const peerId of challenges.sweep()) {
        if (!rt.peers.has(peerId)) continue;
        log.warn(`${peerLabel(peerId)} não respondeu ao pedido de senha em ${PASSWORD_NONCE_TTL_MS / 60_000} min: desistiu, ou usa uma versão antiga do Telinha (v0.1.0), `
            + "que não entende transmissão com senha (do lado dele o pedido expira sem resposta)");
    }
    for (const peerId of [...local.viewers]) {
        const refusal = refusalFor(peerId);
        if (!refusal) continue;
        if (refusal !== "outsider") deny(peerId, refusal);
        removeFrom(peerId, refusal === "outsider" ? "não está mais admitido" : REFUSAL_TEXT[refusal]);
    }
    // quem saiu, trocou de codec ou ja manda video: a barra libera a qualidade (as mudancas sem chamada propria)
    syncQualityLock(local);
    if (extras?.local === local) checkCaptureSize(extras);
    if (++tickCount % 2 === 0) void qualityOf(local)?.evaluate();
    liveWeightTick();
    for (const peerId of local.viewers) {
        const send = sends.get(peerId);
        // depois de logar o codec real, so o envio que esta de fato em H.264 continua sendo conferido (o Chromium pode
        // trocar o encoder da placa de video pelo OpenH264 no meio, ex.: quando o WebRTC reduz a resolucao; ver checkEncoder)
        // envio travado (containStuck): nao e mais lido nem conferido. Uma decisao pela placa com o VP8/VP9 no ar, sem o VP9 na
        // mao, continua sendo lida ate dar para saber se e o libvpx (gpuDecisionOnVpx). Um que ja trocou de codec (fellBack) e
        // segue na placa so continua sendo lido por causa do envio mudo (checkMuted)
        if (!send || send.stuck || (send.reportedCodec
            && ((send.fellBack && !(shortListFor(local) && HW_SEND_MIME.test(send.reportedCodec)))
                || (!HW_SEND_MIME.test(send.reportedCodec) && !gpuDecisionOnVpx(send, send.reportedCodec))))) continue;
        const sender = videoSender(peerId, local);
        if (!sender) continue;
        send.trace.ask();
        sender.getStats().then(report => {
            let out: any;
            let source: any;
            let transport: any;
            report.forEach((s: any) => {
                if (s.type === "outbound-rtp" && s.kind === "video") out = s;
                else if (s.type === "media-source" && s.kind === "video") source = s;
                else if (s.type === "transport") transport = s;
            });
            if (sends.get(peerId) !== send) return;
            const frames = capturedFrames(local, source);
            noteCapture(send, frames);
            noteEncoded(send, counter(out?.framesEncoded));
            const pair: any = report.get(transport?.selectedCandidatePairId);
            noteLink(send, counter(pair?.responsesReceived));
            const codecStat: any = out?.codecId ? report.get(out.codecId) : undefined;
            const codec = codecStat?.mimeType;
            send.trace.read(out ? { captured: frames, out, pair, mime: codec, state: getPc(peerId)?.connectionState } : null);
            if (!codec) return;
            const enc: EncoderReport = {
                mimeType: codec, implementation: out.encoderImplementation, powerEfficient: out.powerEfficientEncoder, framesEncoded: out.framesEncoded,
                width: out.frameWidth, height: out.frameHeight, limitation: out.qualityLimitationReason
            };
            const fmtp = String(codecStat?.sdpFmtpLine ?? "");
            // H.264: o perfil negociado de fato (o fmtp do codec em uso), para conferir o High no ar e culpar o certo (blameOf).
            // O codec (e o fmtp) vem do codecId, que e confiavel mesmo quando o encoder do relatorio nao e (abaixo): atualiza sempre
            const profile = /^video\/h264$/i.test(codec) ? h264ProfileLevelId(fmtp) : null;
            send.inUse = { mime: codec, profile };
            // o codec (codecId) e o encoder sao lidos em momentos diferentes: logo depois da troca de preferencia o relatorio
            // pode trazer o H.264 com o encoder do codec de antes (libaom do AV1, sem tamanho). Nao diz nada do codec no ar:
            // sem veredito, sem log, sem culpa; tenta de novo nas proximas estatisticas (isForeignEncoder). Mas so por um tempo
            // (checkForeign): um encoder da placa que trava ao subir pode nunca publicar o nome dele
            if (isForeignEncoder(enc)) {
                checkForeign(peerId, local, send, enc, frames, { frames: counter(out.framesSent), bytes: counter(out.bytesSent) });
                return;
            }
            send.foreignSince = undefined;
            send.foreignOut = undefined;
            // decisao H.265/AV1: o codec de fato no ar (o outro lado sem ele, o WebRTC trocou sozinho, o libaom) vem antes do log
            checkHwOnly(peerId, local, send, enc);
            // ele saiu da live (dropNoGpu)
            if (sends.get(peerId) !== send) return;
            if (send.fellBack && !isHwOnlyCodec(send.decision.codec) && hwOnlyOfMime(codec)) return;
            if (!send.reportedCodec) {
                send.reportedCodec = codec;
                const expected = `video/${send.decision.codec}`.toLowerCase();
                const wantedProfile = send.decision.codec === "h264" ? send.decision.h264Profile : null;
                // H.265/AV1: o nivel e o perfil negociados (sem os x-google-*)
                const hwOnlyFmtp = hwOnlyOfMime(codec) ? fmtp.split(";").filter(p => /^(level-id|profile-id|tier-flag|tx-mode|level-idx|profile|tier)=/.test(p)).join(";") : "";
                const msg = `Codificando para ${peerLabel(peerId)}: ${codec}${profile ? ` perfil ${profile}` : ""}${hwOnlyFmtp ? ` (${hwOnlyFmtp})` : ""}`
                    + (enc.implementation ? ` (${enc.implementation}${enc.powerEfficient ? ", hardware" : ""})`
                        : !programFeed(local) ? ""
                            : ` (${HIDDEN_ENCODER_TEXT}${/h264$/i.test(codec) ? ": não dá para confirmar que é o da placa, vale o que já se sabe dela" : ""})`);
                if (codec.toLowerCase() !== expected) log.warn(`${msg} — esperado ${send.decision.codec.toUpperCase()}`);
                else if (profile && wantedProfile && !sameH264Profile(profile, wantedProfile)) log.warn(`${msg} — esperado o perfil ${wantedProfile}`);
                else log.info(msg);
                // onde o encoder roda decide a degradationPreference (DEGRADATION_FOR); vale o 1o relato (um OpenH264 de
                // passagem nao troca nada)
                if (enc.implementation || typeof enc.powerEfficient === "boolean")
                    send.encoderKind = isHardwareEncoder(enc.powerEfficient, enc.implementation) ? "hardware" : "software";
            }
            // decisao H.264 (pela placa) com o VP8/VP9 no ar sem ninguem pedir (a negociacao caiu nele, ex.: o outro lado sem
            // H.264), ou o AV1 por software (isSoftwareAv1): o processador, que so vale com o VP9 escolhido na mao. Ele sai
            // da live sem culpar a placa (nao e queda). O libvpx e o libaom no ar sao de software: tirar o envio e seguro. So
            // com eles de fato soltando quadros: o VP9 pela placa (Intel, powerEfficientEncoder true) fica, e sem quadros ainda
            // a proxima rodada confere de novo
            const libvpx = SOFTWARE_MIME.test(codec) && enc.powerEfficient !== true && (enc.framesEncoded ?? 0) > 0;
            if (send.decision.codec === "h264" && (libvpx || isSoftwareAv1(enc)) && !vp9ByHand()) {
                dropNoGpu(peerId, `o vídeo para ele ficou em ${codec.replace(/^video\//i, "").toUpperCase()}, pelo processador, em vez do H.264 da placa de vídeo`);
                return;
            }
            // decisao pela placa com o VP8/VP9 no ar que ainda nao deu para julgar (sem quadros) ou que e o da placa: espera a
            // proxima rodada, sem mexer no envio (como antes, nada do H.264 vale para ele)
            if (gpuDecisionOnVpx(send, codec)) return;
            // aplicada para outro tipo de encoder: reaplica. No H.264 so com o video ja saindo (checkStall → sending): um
            // setParameters num encoder da placa que ainda nao soltou nada pode ser no travado (core/stuckEncoder.ts)
            if (send.degradation && send.degradation.kind !== encoderKindOf(send) && (!HW_SEND_MIME.test(codec) || send.sending))
                qualityOf(local)?.reapply(peerId);
            checkEncoder(peerId, local, send, enc);
            const sent = { frames: counter(out.framesSent), bytes: counter(out.bytesSent) };
            checkStall(peerId, local, send, enc, frames, sent);
            checkMuted(peerId, local, send, enc, frames, sent, out.active === false || out.targetBitrate === 0);
        }).catch(() => { });
    }
}

// #endregion
