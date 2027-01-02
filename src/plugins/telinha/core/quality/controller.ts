/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Qualidade automatica de UMA transmissao. A cada ~2 s le as estatisticas do sender de video de
// cada espectador e escolhe o degrau de cada um (levels.ts), aplicado por setParameters.
//
// Malha P2P: o streamer codifica e sobe uma copia POR espectador. Por isso:
// - CPU e upload sao recursos COMPARTILHADOS: limitam um degrau global (vale para todos);
// - a banda de um espectador so limita o degrau DELE.
// Nivel efetivo do espectador = o mais restritivo entre o global e o dele (levels.meet).
//
// Adaptacao propria do WebRTC: desde a 0.2.10 os envios usam degradationPreference "maintain-framerate-and-resolution"
// (streaming.ts → applySenderParams): num soluco da internet o WebRTC nao muda mais a resolucao nem o fps sozinho, so a
// imagem fica mais borrada por um momento. Quem muda o degrau e so este controller, e para a rede so com problema que
// dura (trackNet: perda, RTT, fila do pacer ou banda estimada curta por mais que um soluco). Num Chromium que recusa essa
// preferencia, vale a antiga ("maintain-framerate"): ao sentir CPU ele mesmo reduz a resolucao, e so desfaz depois de
// >=10 s sem sobrecarga. Logo, "qualityLimitationReason = cpu" continua aparecendo depois que nos ja descemos; so conta
// como sinal se a resolucao real estiver abaixo do nosso degrau E ja passou esse tempo.
//
// Placa de video (encoder por hardware, ex.: NVENC): tambem e COMPARTILHADA, uma unidade de codificacao para os
// encoders de todos os espectadores. O tempo de codificacao por quadro de um encoder por hardware e quase todo espera
// por ela, entao e o sinal por PC: uma placa mais fraca chega no limite com menos espectadores, uma mais forte depois,
// sem ninguem configurar nada. Medido em 29/10/2026 numa RTX 3070 (um NVENC; H.264 42001f na placa; um encoder por
// espectador; fonte sintetica 1080p60 com muito movimento), mediana do tempo por quadro / uso do encoder da placa:
//   1 espectador: 4,3 ms / 11%     5: 8,9 ms / 52%     8: 12,4 ms / 84%     9: 14-15 ms / 95%
//   10: 188 ms, saturada: os quadros enfileiram, o WebRTC poe 8 dos 10 em 720p (qualityLimitationReason "cpu", que
//   ate 9 era "none") e os espectadores congelam.
// 720p60 custa ~4,9% do encoder por espectador (10 x 720p60 = 49%, tranquilo). Ate 8 o tempo e quase linear:
// ~3,1 ms fixos + ~1,16 ms por espectador 1080p60 (GPU_FIXED_RATE). Para encoders por hardware este sinal substitui os
// de CPU (o tempo deles nao e processador); encoders por software seguem so a logica de CPU, como antes. Com a captura
// pela placa de video (deps.gpuCapture), o tempo inclui esperar o quadro atras do jogo: o limite medido so desce o degrau
// com os encoders ficando para tras (GPU_KEEP_UP).

import type { LiveWeight } from "@plugins/telinha/core/liveWeight";
import { log, logThrottled } from "@plugins/telinha/core/log";
import { guardStatsLog, type SenderLevels, SenderLog } from "@plugins/telinha/core/statsLog";
import type { AutoQualityState, AutoQualityViewer, PeerId, Quality, QualityLevel, QualityReason } from "@plugins/telinha/types";

import { type CaptureSize, encodingFor, fitToSource, inBandwidthGrace, isAtMost, LEVELS, levelText, meet, pixelRate, rank, stepDown, stepUp } from "./levels";
import { diffSamples, readSenderSample, type SenderSample, type WindowMetrics } from "./stats";

/** Motivos que descem o degrau global (de todos): recursos compartilhados do PC de quem transmite. */
type GlobalReason = "cpu" | "gpu" | "upload";

export interface QualityDeps {
    /**
     * qualidade escolhida pelo usuario: teto de todos os degraus. 2K numa captura de 1080p ou menos vale como o 1080p no
     * mesmo fps (levels.fitToSource), e volta a ser 2K se a captura crescer (syncTop)
     */
    ceiling: Quality;
    /** configuracao autoQuality (lida a cada uso) */
    enabled(): boolean;
    sender(peerId: PeerId): RTCRtpSender | null;
    /** aplica o degrau no sender do espectador (setParameters); true = aplicado */
    apply(peerId: PeerId, level: QualityLevel): Promise<boolean>;
    label(peerId: PeerId): string;
    /** tamanho real da captura (com o acerto do tamanho, o que sai dele e o multiplo) */
    captureSize(): CaptureSize;
    /** movimento na imagem (0..1, do monitor da captura); null = desconhecido */
    motion(): number | null;
    /** o Chromium esconde o encoder deste espectador (a imagem e a do programa da live): ele e o da placa? Ausente / null = nao esconde */
    hiddenOnGpu?(peerId: PeerId): boolean | null;
    /** contador de quadros da fonte visto por um sender (alimenta o detector de imagem congelada) */
    sourceFrames(key: string, frames: number): void;
    /**
     * A "Captura pela placa de vídeo" (WebRtcAllowWgcUsingTexture, core/captureBoost.ts) vale nesta partida do Discord:
     * o tempo por quadro dos encoders da placa inclui a espera pelo quadro capturado (GPU_KEEP_UP). Ausente = nao vale.
     */
    gpuCapture?(): boolean;
    /**
     * O peso da live (core/liveWeight.ts): a placa de video e o processador usados pelo Discord e pelo jogo, da ultima
     * leitura (~10 s). SO MEDICAO: nenhuma decisao usa ainda (para provar otimizacoes com numeros). Ausente / null = sem.
     */
    liveWeight?(): LiveWeight | null;
    /** o snapshot publicado (state) mudou */
    changed(): void;
}

// tempos em ms
const WARMUP_MS = 6000; // espectador novo: encoder e estimador de banda ainda subindo
const SETTLE_MS = 4000; // depois de mudar o degrau
const DOWN_COOLDOWN_MS = 6000; // entre dois degraus para baixo
const ADAPTATION_MEMORY_MS = 15_000; // o WebRTC demora >=10 s para desfazer a reducao propria
const BASE_HOLD_MS = 10_000; // estavel por isto antes de subir
const MAX_HOLD_MS = 120_000;
const FAILED_UP_MS = 30_000; // desceu de novo ate 30 s depois de subir: dobra a espera
const HOLD_RESET_MS = 120_000;
const UPLINK_TTL_MS = 60_000;

// janelas de ~2 s seguidas
const FPS_STREAK = 2;
const CPU_STREAK = 2;

// Rede de UM espectador (o degrau dele) e o upload (o de todos). Uma janela de ~2 s mostra a rede no limite quando ha:
// - congestionamento: perda >= NET_LOSS_ALONE_PCT; ou perda >= NET_LOSS_PCT com outro sinal (RTT subindo, recuo do
//   estimador ou banda estimada abaixo do degrau): no Wi-Fi rapido 2-3% de perda cronica e corrigida pelo NACK/RTX e pelo
//   colchao de quem assiste, sem nada na tela; RTT NET_RTT_RISE_MS acima da base (o P15 dos RTTs medidos nos ultimos
//   RTT_BASE_MS: uma leitura baixa solta nao vira base) = a fila do caminho cresceu; pacotes esperando mais de
//   NET_PACER_MS no pacer deste PC;
// - banda curta: a banda estimada abaixo do que o degrau pede (LEVELS.minKbps), com o envio usando >= NET_FULL_RATIO
//   dela (o caminho esta cheio; com menos, e o encoder que pede pouco, ex.: tela parada); ou a banda estimada bem
//   abaixo do que o degrau pede (< NET_FAR_BELOW_RATIO dele) com o encoder de fato sem banda (encoderStarved); nao conta
//   (stuckOnFloor) quem ja teve banda para o degrau e agora tem o alvo < TARGET_OF_EST_RATIO da estimativa (GCC no piso),
//   a nao ser o H.265 faminto (encoderHungry: descartando quadros com o qp no teto dele).
// So desce com o problema seguido por mais que um soluco (log de 31/10: dois soluços de ~10 s, e o WebRTC encolhia a
// imagem de 1080p a 320x180 e levava ~60 s para voltar):
const NET_LOSS_ALONE_PCT = 5;
const NET_LOSS_PCT = 2;
const NET_RTT_RISE_MS = 60;
const NET_PACER_MS = 100;
const NET_FULL_RATIO = 0.85;
/**
 * Banda estimada abaixo disto x o que o degrau pede: banda curta mesmo sem o caminho cheio. Num caminho estreito o alvo
 * do encoder fica em ~70-80% da banda estimada e o envio com ele: no log de 02/11 um espectador ficou 1 min em 1080p60
 * (4500 pedidos) com 1,6-3,2 Mbps estimados, enviando 58-94% deles (qp 38-47, imagem borrada), e o NET_FULL_RATIO
 * quebrava a sequencia a cada janela abaixo dos 85%. So com o encoder de fato sem banda (encoderStarved): numa tela
 * parada a estimativa fica baixa porque o encoder nao pede nada (log de 02/11: fonte 1 fps, alvo 30, enviado 0, 169 kbps
 * estimados), e a imagem nao sofre. Perto do que o degrau pede, o NET_FULL_RATIO continua valendo.
 */
const NET_FAR_BELOW_RATIO = 0.7;
/** encoderStarved: o envio em pelo menos isto do alvo do encoder (targetBitrate) = ele usa toda a banda que tem */
const TARGET_FULL_RATIO = 0.85;
/**
 * encoderStarved: o alvo em pelo menos isto da banda estimada, para o envio contra ele valer. Sem banda de verdade, o alvo
 * fica em 0,65-0,77 da estimativa (log de 02/11); muito abaixo disso o encoder pede pouco (tela parada: 30 de 169, 0,18),
 * e ate um jogo pausado mandando quadros repetidos enche um alvo minusculo sem a imagem sofrer.
 */
const TARGET_OF_EST_RATIO = 0.5;
/**
 * encoderStarved, so no H.264 e no H.265 (a escala do qp muda com o codec; VP9 e AV1 vao so pelo alvo): qp medio a partir
 * disto = imagem ja borrada. No log de 02/11, 38-48 no espectador preso em 1080p60 com ~2 Mbps; ~23-30 no de 20 Mbps.
 * H.265 usa a mesma escala 0-51 do H.264 (o passo de quantizacao dobra a cada 6 nos dois) e o mesmo limite: medido no
 * Chrome 156 (RTX 3070, NVENC, 1080p60, a mesma cena nos dois) o qp medio quase igual na mesma banda (39,8 contra 40,5 a
 * 12 Mbps; 35,4 contra 35,6 a 20 Mbps), e o controle de taxa do H.265 do Chromium para no qp 42: sem banda ele fica
 * preso em 42 e passa a descartar quadros (13 fps a 3 Mbps, onde o H.264 ia a 46 fps no qp 51), entao >= 35 continua
 * querendo dizer "sem banda" e e o sinal que tira o H.265 desse buraco reduzindo a resolucao.
 */
const STARVED_QP_H264 = 35;
/** a base sem fila: este percentil dos RTTs medidos nestes ultimos ms */
const RTT_BASE_MS = 120_000;
const RTT_BASE_PERCENTILE = 0.15;
/**
 * Congestionamento seguido por isto: desce. Um soluco de 10 s cai em no maximo 6 janelas de 2 s (12 s, contando as das
 * pontas), entao nunca chega aqui.
 */
const CONGESTED_MS = 14_000;
/**
 * So a banda curta, num degrau em que a estimativa ja deu o que ele pede: desce depois disto. Depois de um soluco o
 * estimador do WebRTC (GCC) sobe devagar: no log de 31/10 levou ~20-25 s para voltar acima dos 4,5 Mbps do 1080p60. Num
 * degrau em que a estimativa nunca deu o que ele pede (caminho estreito), vale o CONGESTED_MS.
 */
const SHORT_MS = 30_000;
/** recuo do estimador: a banda estimada caiu para isto da janela anterior, ou menos (o GCC recua para 0,85 do entregue) */
const BACKOFF_RATIO = 0.85;
/**
 * Recuo de quem sondou o caminho (trackNet): a banda estimada nova ficou em pelo menos isto do que enviamos na janela
 * anterior. Ao passar do que o caminho leva, o GCC recua para ~0,85 do que foi entregue (~ o que enviamos; ~0,8 quando a
 * janela anterior passou do caminho); cair bem abaixo disso e congestionamento.
 */
const PROBE_LANDING = 0.75;
/**
 * Upload (o degrau de todos): algum espectador ja com problema que dura (vai descer) e a maioria com algum problema ha
 * pelo menos isto. Os periodos de cada um comecam em janelas diferentes, entao exigir que todos completem o deles junto
 * quase nunca acontecia (e cada um descia sozinho, por "banda").
 */
const UPLOAD_TROUBLE_MS = 10_000;
/**
 * Subir (a banda de um espectador, ou o degrau de todos depois de descer pelo upload): estavel por BW_UP_STABLE_MS, sem
 * problema, sem recuo (fora o de sondar o caminho: PROBE_LANDING) e com a banda estimada >= UP_HEADROOM x o piso
 * do degrau de cima em pelo menos CALM_SHARE do tempo (uma janela ruim solta, como um soluco do Wi-Fi, nao zera a conta),
 * e na ultima janela. Desceu de novo ate BW_UNDONE_MS depois de subir: a espera dobra, ate BW_MAX_HOLD_MS; volta para
 * BW_UP_STABLE_MS depois de BW_HOLD_RESET_MS sem descer.
 */
const CALM_SHARE = 0.9;
const BW_UP_STABLE_MS = 30_000;
const BW_UNDONE_MS = 60_000;
const BW_MAX_HOLD_MS = 600_000;
const BW_HOLD_RESET_MS = 900_000;

const FPS_SHORT_RATIO = 0.8;
const MIN_SOURCE_FPS = 20;
const LIMITED_FRACTION = 0.5;
const ANY_LIMIT_FRACTION = 0.1;
const BINDING_RATIO = 0.85;
const BUSY_FOR_CPU = 0.5;
const NET_SATURATED = 0.85;
const UP_MAX_BUSY = 0.75; // o detector de sobrecarga do WebRTC dispara por volta de 0,85
const UP_AVAILABLE_RATIO = 0.9;
const UP_HEADROOM = 1.5; // subir para um degrau exige banda estimada >= piso dele x isto (histerese com o minKbps da descida)
const STATIC_SOURCE_FPS = 15;
const MOTION_THRESHOLD = 0.35;
/** abaixo disto a janela tem poucos quadros para medir custo de codificacao */
const MIN_ENCODED_FPS = 5;

// placa de video (encoders por hardware), em fracao do intervalo entre quadros (16,7 ms a 60 fps)
/**
 * Mediana do tempo por quadro acima disto: a placa nao da conta. Na RTX 3070: 8 espectadores 1080p60 = 12,4 ms (0,74)
 * ficam; o 9o, previsto em 13,6 ms (0,81; medido 14-15 ms), desce o degrau antes de comecar. Placa 2x mais lenta
 * (todos os tempos x2): 3 espectadores = 13,2 ms ficam, o 4o (15,5 ms previstos) desce.
 */
const GPU_LIMIT = 0.8;
/** subir de degrau so com o tempo previsto no degrau de cima ate isto (folga para nao oscilar com o GPU_LIMIT) */
const GPU_UP_LIMIT = 0.6;
const GPU_STREAK = 2;
/**
 * Parte fixa do tempo por quadro (copia, sincronizacao, a propria codificacao do quadro), como taxa de pixels
 * equivalente: medido ~3,1 ms fixos + ~1,16 ms por espectador 1080p60 = o tempo de 2,7 espectadores 1080p60. A previsao
 * escala o tempo medido pela taxa de pixels total depois/antes com esta parte somada nos dois lados (so proporcional,
 * 1 espectador → 2 dobraria os 4,3 ms, e a placa x2 desceria ja no 2o espectador).
 */
const GPU_FIXED_RATE = 2.7 * 1920 * 1080 * 60;
/**
 * Com a captura pela placa de video (deps.gpuCapture) o quadro capturado e uma textura na placa, e o tempo por quadro do
 * encoder inclui esperar a placa terminar o quadro atras do jogo: e atraso, nao o encoder no limite, e descer o degrau
 * nem diminui o custo da captura. No log de 02/11 (God of War, 2 espectadores em 1080p30) a mediana chegou a 29,8 ms
 * (limite 27,4 ms) com os dois encoders codificando os ~29 fps da fonte inteiros, e os dois desceram para 720p30 a toa.
 * Entao, com ela, o limite da placa so desce o degrau com os encoders ficando para tras na mesma janela: a mediana de
 * quadros codificados / esperados (o fps da fonte, ou o do degrau se a fonte entrega mais) abaixo disto.
 */
const GPU_KEEP_UP = 0.9;
/** com a captura pela placa de video, o tempo acima do limite sem os encoders ficarem para tras: uma linha no log a cada */
const GPU_LATENCY_LOG_MS = 300_000;

/** Quanto esperar estavel antes de subir e como a espera cresce quando a subida e desfeita. */
interface HoldRules {
    baseMs: number;
    maxMs: number;
    /** desceu de novo ate isto depois de subir: a subida foi desfeita e a espera dobra */
    undoneMs: number;
    /** sem descer por isto: a espera volta para baseMs */
    resetMs: number;
}

/** O degrau global (CPU, placa de video, upload): como sempre foi. */
const GLOBAL_HOLD: HoldRules = { baseMs: BASE_HOLD_MS, maxMs: MAX_HOLD_MS, undoneMs: FAILED_UP_MS, resetMs: HOLD_RESET_MS };
/**
 * O degrau global depois de descer pela placa de video com a captura pela placa de video (os encoders ficaram para tras de
 * verdade, GPU_KEEP_UP). Com ela, o tempo por quadro nao preve se o degrau de cima cabe (tryGlobalUp → gpuLatency): so
 * tentando se sabe, e cada tentativa que nao cabe deixa os espectadores travando por ~8 s (acomodacao + 2 janelas) ate
 * descer de novo. Com a espera de sempre (10 s, dobrando ate 2 min e voltando a 10 s depois de 2 min sem descer) foram
 * 15 tentativas em 16 min na simulacao (controller.test.ts); aqui a 1a espera e de 1 min e dobra ate 10 min a cada subida
 * desfeita (descer de novo ate 1 min depois de subir), e volta a 1 min depois de 15 min sem descer: 4 tentativas. Fora
 * isso (CPU, upload, a placa sem a captura pela placa), GLOBAL_HOLD como sempre.
 */
const GPU_TEXTURE_HOLD: HoldRules = { baseMs: 60_000, maxMs: 600_000, undoneMs: 60_000, resetMs: 900_000 };
/** A banda de um espectador. */
const BW_HOLD: HoldRules = { baseMs: BW_UP_STABLE_MS, maxMs: BW_MAX_HOLD_MS, undoneMs: BW_UNDONE_MS, resetMs: BW_HOLD_RESET_MS };

interface Hold {
    rules: HoldRules;
    holdMs: number;
    lastDownAt: number;
    lastUpAt: number;
    /** sem sinal de problema desde */
    calmSince: number;
}

const newHold = (now: number, rules: HoldRules): Hold => ({ rules, holdMs: rules.baseMs, lastDownAt: -Infinity, lastUpAt: -Infinity, calmSince: now });

/** Troca as regras de espera de `h`: a espera atual fica entre a base e o maximo das novas. */
function useRules(h: Hold, rules: HoldRules) {
    if (h.rules === rules) return;
    h.rules = rules;
    h.holdMs = Math.min(Math.max(h.holdMs, rules.baseMs), rules.maxMs);
}

function noteDown(h: Hold, now: number) {
    if (now - h.lastUpAt < h.rules.undoneMs) h.holdMs = Math.min(h.holdMs * 2, h.rules.maxMs);
    h.lastDownAt = h.calmSince = now;
}

function noteUp(h: Hold, now: number) {
    h.lastUpAt = h.calmSince = now;
}

function relax(h: Hold, now: number) {
    if (h.holdMs > h.rules.baseMs && now - h.lastDownAt >= h.rules.resetMs) h.holdMs = h.rules.baseMs;
}

/** A rede de UM espectador ao longo das janelas (trackNet). */
interface NetState {
    /** degrau a que os periodos abaixo se referem (mudou: recomecam) */
    level: QualityLevel | null;
    /** inicio das janelas seguidas com congestionamento (perda, RTT, fila); null = a ultima nao tinha */
    congestedSince: number | null;
    /** inicio das janelas seguidas com algum problema (congestionamento ou banda curta) */
    troubleSince: number | null;
    /** degrau em que a banda estimada ja deu o que ele pede */
    enoughFor: QualityLevel | null;
    /** a ultima janela: algum problema / o estimador recuou */
    trouble: boolean;
    /** a ultima janela: preso no piso do estimador (stuckOnFloor), isento da banda curta e fora da conta da placa */
    stuckOnFloor: boolean;
    /** a ultima janela: H.265 faminto com a banda estimada abaixo do degrau (descarte por banda): fora da conta da placa (gpuKeepUp) */
    hungryBelow: boolean;
    backoff: boolean;
    /** banda estimada, envio (kbps) e se o estimador recuou, da janela anterior (envio e recuo: so no degrau atual) */
    lastEst: number | null;
    lastSent: number | null;
    lastBackoff: boolean;
    /** RTTs medidos nas janelas recentes (a base sem fila e o P15 deles) */
    rtts: { at: number; ms: number; }[];
    /** as janelas recentes, para a subida (calmShare) */
    windows: NetWindow[];
}

/** Uma janela de ~2 s da rede de um espectador, para a subida. */
interface NetWindow {
    /** fim da janela e duracao (ms) */
    at: number;
    ms: number;
    /** sem problema, sem recuo do estimador (a nao ser sondando o caminho: PROBE_LANDING) e sem limitacao do WebRTC */
    quiet: boolean;
    est: number | null;
}

const newNet = (): NetState => ({
    level: null, congestedSince: null, troubleSince: null, enoughFor: null, trouble: false, stuckOnFloor: false, hungryBelow: false, backoff: false, lastEst: null, lastSent: null,
    lastBackoff: false, rtts: [], windows: []
});

/** O valor no percentil `p` (0..1) de `values`; null sem valores. */
function percentile(values: number[], p: number): number | null {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(p * (sorted.length - 1))];
}

/**
 * Fracao do tempo dos ultimos `ms` em que as janelas de `n` estavam calmas (`calm`); null se elas ainda nao cobrem esse
 * tempo inteiro depois de `since` (ex.: a ultima troca de degrau) ou se a ultima (a de agora) nao esta calma.
 */
function calmShare(n: NetState, now: number, since: number, ms: number, calm: (w: NetWindow) => boolean): number | null {
    const from = now - ms;
    const last = n.windows.at(-1);
    const first = n.windows[0];
    if (!last || last.at !== now || !calm(last) || since > from || first.at - first.ms > from) return null;
    let total = 0;
    let ok = 0;
    for (const w of n.windows) {
        if (w.at <= from) continue;
        total += w.ms;
        if (calm(w)) ok += w.ms;
    }
    return ok / total;
}

/** Uma casa decimal com virgula. */
const dec = (v: number) => v.toFixed(1).replace(".", ",");

/**
 * O espectador esta preso no piso do estimador? So quem JA teve banda para o degrau (enoughFor) e agora tem o alvo
 * (targetBitrate) abaixo de TARGET_OF_EST_RATIO da estimativa: o GCC ficou no chao depois de uma rajada vinda de tela
 * parada (log: est 233, alvo 30, perda 0), a imagem esta limitada pelo alvo, rebaixar nao ajuda e so atrasa a volta. Quem
 * nunca teve banda para o degrau (caminho estreito de verdade), ou sem alvo medido, desce como antes. Nem o encoder faminto
 * (encoderHungry: no H.265, alvo baixo com quadros descartados e falta de banda, nao tela parada). (estBelow ja exige est.)
 */
function stuckOnFloor(m: WindowMetrics, n: NetState, need: number): boolean {
    const target = m.targetKbps;
    if (target == null || target <= 0 || m.availableKbps == null || encoderHungry(m)) return false;
    return !!n.enoughFor && LEVELS[n.enoughFor].minKbps >= need && target < m.availableKbps * TARGET_OF_EST_RATIO;
}

/** encoderHungry: codificando menos que isto x o fps da fonte = descartando quadros */
const HUNGRY_FPS_RATIO = 0.5;

/**
 * O encoder H.265 da placa esta faminto: codificando menos de HUNGRY_FPS_RATIO do fps da fonte e, com o qp medido, com o qp
 * >= STARVED_QP_H264. O controle de taxa do H.265 do Chromium para no qp 41-42 e passa a descartar quadros (live de 18/11:
 * 4-10 fps no comeco, com a estimativa em 0,5-2 Mbps e o alvo em 0,3-0,6 dela): o alvo baixo ai e o encoder sem banda (ou
 * a fila), nao a tela parada da v0.4.8, e o stuckOnFloor nao pode isentar a banda curta (o espectador ficaria a 4 fps para
 * sempre). So o H.265: no H.264 o caso da v0.4.8 (log de 02/11: fonte 36, 12 fps, qp 45-51, alvo 30 de 233 estimados) e o
 * GCC preso no piso, e rebaixar nao ajuda. Sem o fps da fonte, nao. Exportada para os testes.
 */
export function encoderHungry(m: Pick<WindowMetrics, "mimeType" | "encodedFps" | "sourceFps" | "qp">): boolean {
    if (!/^video\/h265$/i.test(m.mimeType ?? "")) return false;
    const source = m.sourceFps;
    if (source == null || source <= 0 || m.encodedFps >= source * HUNGRY_FPS_RATIO) return false;
    return m.qp == null || m.qp >= STARVED_QP_H264;
}

/**
 * O encoder esta de fato sem banda (NET_FAR_BELOW_RATIO): a fonte em movimento (>= STATIC_SOURCE_FPS) e ele usando o alvo
 * inteiro (TARGET_FULL_RATIO), com o alvo perto da banda estimada (TARGET_OF_EST_RATIO), ou, no H.264, com o qp alto
 * (STARVED_QP_H264). Sem as medidas, nao: so desce com a imagem sofrendo de verdade.
 */
function encoderStarved(m: WindowMetrics): boolean {
    if ((m.sourceFps ?? 0) < STATIC_SOURCE_FPS) return false;
    const target = m.targetKbps;
    if (target != null && target > 0 && m.availableKbps != null && target >= m.availableKbps * TARGET_OF_EST_RATIO
        && m.sentKbps >= target * TARGET_FULL_RATIO) return true;
    return /^video\/h26[45]$/i.test(m.mimeType ?? "") && m.qp != null && m.qp >= STARVED_QP_H264;
}

/**
 * A rede e o gargalo do envio (estimativa abaixo do teto do degrau e enviando quase tudo): o controle de taxa do WebRTC
 * descarta quadros para caber na banda, e quadros a menos nao sao a CPU nem a placa de video.
 */
function netSaturated(m: WindowMetrics, level: QualityLevel): boolean {
    return m.availableKbps != null && m.availableKbps < LEVELS[level].maxKbps * UP_AVAILABLE_RATIO && m.sentKbps >= m.availableKbps * NET_SATURATED;
}

interface ViewerState {
    peerId: PeerId;
    /** o sender ja existe (addStream resolveu) */
    ready: boolean;
    /** performance.now() em que ficou pronto (Infinity = ainda nao); carencia de banda: levels.inBandwidthGrace */
    readyAt: number;
    ignoreUntil: number;
    prev: SenderSample | null;
    metrics: WindowMetrics | null;
    /** metrics e desta avaliacao */
    fresh: boolean;
    /** teto deste espectador por causa da banda dele */
    bwLevel: QualityLevel;
    /**
     * Com o teto reduzido pela captura (syncTop): o degrau de banda ja estava abaixo do teto antigo, ou mudou depois. Quando
     * a captura voltar a crescer ele fica onde esta e sobe pelo caminho normal (com a espera); false = volta direto ao 2K.
     */
    bwHeld: boolean;
    bwHold: Hold;
    net: NetState;
    applied: QualityLevel | null;
    applying: boolean;
    /** reaplicar o mesmo degrau: a captura mudou de tamanho (captureResized) ou o encoder mudou de tipo (reapply) */
    resized: boolean;
    /** antes da primeira medida: o encoder dele deve rodar na placa de video? (addViewer; undefined = como os ja medidos) */
    expectGpu: boolean | undefined;
    /** log de estatisticas deste envio (core/statsLog.ts): linhas a cada STATS_LOG_MS e o resumo quando ele para */
    log: SenderLog;
    /** motivo da proxima troca de degrau que o log anota (setGlobal / setViewerBw → noteLevels) */
    changeWhy: string | null;
    /** performance.now() da ultima troca de degrau deste envio (noteLevels); null = nunca trocou */
    levelChangedAt: number | null;
    /** o motivo curto dela, ex.: "banda: estável" */
    levelWhy: string | null;
}

type Active = ViewerState & { metrics: WindowMetrics; };

function cpuBudget() {
    const cores = typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0 ? navigator.hardwareConcurrency : 4;
    return Math.max(1, cores * 0.5);
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function reasonText(level: QualityLevel, reason: QualityReason | null, viewers: number): string | null {
    if (!reason) return null;
    const why = reason === "cpu"
        ? (viewers > 1 ? `o processador não dá conta de ${viewers} espectadores` : "o processador está sobrecarregado")
        : reason === "gpu"
            ? (viewers > 1 ? `a placa de vídeo não dá conta de ${viewers} espectadores` : "a placa de vídeo está sobrecarregada")
            : reason === "upload"
                ? "o seu upload está no limite"
                : (viewers > 1 ? "a conexão de um espectador está limitada" : "a conexão com o espectador está limitada");
    return `${levelText(level)} — ${why}`;
}

const REASON_LABEL: Record<QualityReason, string> = { cpu: "CPU", gpu: "placa de vídeo", upload: "upload", bandwidth: "banda" };

/** Janela calma para subir para `next`: sem problema nem recuo e com folga de UP_HEADROOM x o piso dele. */
const readyFor = (next: QualityLevel) => (w: NetWindow) => w.quiet && (w.est == null || w.est >= LEVELS[next].minKbps * UP_HEADROOM);

/** Tempo por quadro medido agora nos encoders da placa de video. */
interface GpuSample {
    /** mediana entre os encoders (ms) */
    ms: number;
    /** pixels por segundo somados desses encoders */
    rate: number;
    count: number;
}

export class QualityController {
    private readonly deps: QualityDeps;
    private readonly viewers = new Map<PeerId, ViewerState>();
    /** o teto efetivo: a qualidade escolhida no tamanho atual da captura (fittedCeiling) */
    private top: QualityLevel;
    private global: QualityLevel;
    private globalReason: GlobalReason | null = null;
    /**
     * Com o teto reduzido pela captura (syncTop): o motivo que segura o degrau de todos quando a captura voltar a crescer.
     * E o que o deixava abaixo do teto antigo (apagado do globalReason quando ele ficou no teto novo) ou o da ultima troca
     * depois. Null = estava no teto sem motivo e nao mudou: volta direto ao 2K; com motivo, sobe pelo tryGlobalUp, com a
     * espera e as previsoes de CPU e placa (senao uma janela indo e voltando faria o degrau subir e cair de novo).
     */
    private heldBy: GlobalReason | null = null;
    private globalHold: Hold;
    private fpsStreak = 0;
    private cpuStreak = 0;
    private gpuStreak = 0;
    /** a ultima linha "Placa de vídeo: ... a qualidade fica" (GPU_LATENCY_LOG_MS) */
    private gpuLatencyLoggedAt = -Infinity;
    /** upload total medido quando a maioria dos espectadores estava limitada por banda */
    private uplink: { kbps: number; at: number; } | null = null;
    private sourceFpsEma: number | null = null;
    private evaluating = false;
    private disposed = false;
    private published: AutoQualityState | null = null;
    private publishedKey = "";

    constructor(deps: QualityDeps) {
        this.deps = deps;
        this.top = this.fittedCeiling();
        this.global = this.top;
        this.globalHold = newHold(performance.now(), GLOBAL_HOLD);
        this.published = this.buildState();
        this.publishedKey = JSON.stringify(this.published);
    }

    /** Snapshot imutavel para o store; null = qualidade automatica desligada. */
    get state(): AutoQualityState | null {
        return this.published;
    }

    /** Degrau que o espectador deve receber agora. */
    levelFor(peerId: PeerId): QualityLevel {
        if (!this.deps.enabled()) return this.top;
        const v = this.viewers.get(peerId);
        return v ? meet(this.global, v.bwLevel) : this.global;
    }

    /** So diagnostico: o degrau do espectador, quando (performance.now()) ele trocou pela ultima vez e por que (null = nunca trocou). */
    levelInfo(peerId: PeerId): { level: QualityLevel; changedAt: number | null; why: string | null; } {
        const v = this.viewers.get(peerId);
        return { level: this.levelFor(peerId), changedAt: v?.levelChangedAt ?? null, why: v?.levelWhy ?? null };
    }

    /**
     * Antes de negociar: ja entra no degrau atual (e desce todos se mais um encode nao cabe). `gpu`: o encoder dele deve
     * rodar na placa de video (ex.: H.264 com este PC codificando por hardware); undefined = como os espectadores ja
     * medidos. Vale ate a primeira medida dele.
     */
    addViewer(peerId: PeerId, gpu?: boolean) {
        if (this.disposed || this.viewers.has(peerId)) return;
        this.syncTop();
        const now = performance.now();
        this.viewers.set(peerId, {
            peerId, ready: false, readyAt: Infinity, ignoreUntil: now + WARMUP_MS, prev: null, metrics: null, fresh: false,
            bwLevel: this.top, bwHeld: false, bwHold: newHold(now, BW_HOLD), net: newNet(), applied: null, applying: false, resized: false, expectGpu: gpu,
            log: new SenderLog(now), changeWhy: null, levelChangedAt: null, levelWhy: null
        });
        if (this.deps.enabled()) {
            const before = this.global;
            this.preempt(now);
            // desceu: os encoders que ja estao no ar descem agora, antes de o novo comecar
            if (this.global !== before) for (const v of this.viewers.values()) this.applyViewer(v);
        }
        this.emit();
    }

    /** O sender do espectador existe: aplica o degrau. */
    markReady(peerId: PeerId) {
        const v = this.viewers.get(peerId);
        if (!v || this.disposed) return;
        const now = performance.now();
        v.ready = true;
        if (v.readyAt === Infinity) v.readyAt = now; // so a primeira vez: nao reinicia a carencia
        v.ignoreUntil = Math.max(v.ignoreUntil, now + WARMUP_MS);
        this.applyViewer(v);
    }

    removeViewer(peerId: PeerId) {
        const v = this.viewers.get(peerId);
        if (!v) return;
        this.viewers.delete(peerId);
        this.logSummary(v);
        this.emit();
    }

    /**
     * A captura mudou de tamanho (janela redimensionada): reaplica o degrau de todos, porque a reducao de resolucao e
     * relativa ao tamanho (levels.encodingFor) e a antiga pode dar tamanho impar (H.264 fora da placa de video). Com o
     * acerto do tamanho nunca da (levels.scaleFamily): ali e so a qualidade do degrau.
     */
    captureResized() {
        if (this.disposed) return;
        this.syncTop();
        for (const v of this.viewers.values()) {
            v.resized = true;
            this.applyViewer(v);
        }
    }

    /** Reaplica o degrau atual deste espectador (ex.: o encoder dele mudou de tipo e a degradationPreference tambem). */
    reapply(peerId: PeerId) {
        const v = this.viewers.get(peerId);
        if (!v || this.disposed) return;
        v.resized = true;
        this.applyViewer(v);
    }

    /** A configuracao autoQuality mudou: volta todos para o teto e recomeca. */
    settingChanged() {
        if (this.disposed) return;
        const now = performance.now();
        this.top = this.fittedCeiling();
        this.global = this.top;
        this.globalReason = this.heldBy = null;
        this.globalHold = newHold(now, GLOBAL_HOLD);
        this.fpsStreak = this.cpuStreak = this.gpuStreak = 0;
        this.gpuLatencyLoggedAt = -Infinity;
        this.uplink = null;
        for (const v of this.viewers.values()) {
            v.bwLevel = this.top;
            v.bwHeld = false;
            v.bwHold = newHold(now, BW_HOLD);
            v.net = newNet();
            v.ignoreUntil = Math.max(v.ignoreUntil, now + SETTLE_MS);
            this.applyViewer(v);
        }
        log.info(this.deps.enabled()
            ? `Qualidade automática ligada (teto ${levelText(this.top)})`
            : `Qualidade automática desligada: todos recebem ${levelText(this.top)}`);
        this.emit();
    }

    /** A transmissao acabou (ou trocou de fonte): o resumo de cada envio vai para o log. */
    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        for (const v of this.viewers.values()) this.logSummary(v);
        this.viewers.clear();
    }

    /** Chamado a cada ~2 s enquanto transmite. */
    async evaluate() {
        if (this.evaluating || this.disposed) return;
        this.evaluating = true;
        try {
            await this.sample();
            if (this.disposed) return;
            this.syncTop();
            if (this.deps.enabled()) this.decide(performance.now());
            this.logStats();
            for (const v of this.viewers.values()) this.applyViewer(v);
        } finally {
            this.evaluating = false;
        }
    }

    // #region amostragem

    private async sample() {
        const list = [...this.viewers.values()].filter(v => v.ready);
        const samples = await Promise.all(list.map(async v => {
            const sender = this.deps.sender(v.peerId);
            if (!sender) return null;
            try {
                const s = await readSenderSample(sender);
                if (s && s.powerEfficient == null && !s.implementation) s.powerEfficient = this.deps.hiddenOnGpu?.(v.peerId) ?? null;
                return s;
            } catch {
                return null;
            }
        }));

        let fedFrames = false;
        let maxSourceFps: number | null = null;
        list.forEach((v, i) => {
            const s = samples[i];
            v.fresh = false;
            if (!s) return;
            const m = v.prev ? diffSamples(v.prev, s) : null;
            guardStatsLog(() => v.log.add(v.prev, s));
            v.prev = s;
            if (m) {
                v.metrics = m;
                v.fresh = true;
                if (m.sourceFps != null) maxSourceFps = Math.max(maxSourceFps ?? 0, m.sourceFps);
            }
            if (!fedFrames && s.sourceFrames != null) {
                fedFrames = true;
                this.deps.sourceFrames(v.peerId, s.sourceFrames);
            }
        });
        if (maxSourceFps != null)
            this.sourceFpsEma = this.sourceFpsEma == null ? maxSourceFps : this.sourceFpsEma * 0.7 + maxSourceFps * 0.3;
    }

    // #endregion

    // #region log de estatisticas (so diagnostico: nada aqui entra nas decisoes, e uma excecao daqui nao sai: guardStatsLog)

    private levelsOf(v: ViewerState): SenderLevels {
        return { level: this.levelFor(v.peerId), bw: v.bwLevel, global: this.global, auto: this.deps.enabled() };
    }

    /** Depois de cada avaliacao: a linha periodica de quem completou a janela do log (core/statsLog.ts → STATS_LOG_MS). */
    private logStats() {
        for (const v of this.viewers.values()) {
            guardStatsLog(() => {
                const line = v.fresh && v.prev && v.log.line(v.prev, this.deps.label(v.peerId), this.levelsOf(v));
                if (line) log.info(line);
            });
        }
    }

    /**
     * Degrau de cada espectador para o log (tempo em cada um, no resumo) e, se mudou, mais uma linha de estatisticas
     * dele: a janela desde a ultima linha, logo depois da linha da decisao. Chamado em toda mudanca de estado (emit).
     */
    private noteLevels() {
        const now = performance.now();
        for (const v of this.viewers.values()) {
            guardStatsLog(() => {
                const why = v.changeWhy;
                const changed = v.log.trackLevel(this.levelFor(v.peerId), now, why);
                v.changeWhy = null;
                if (changed) {
                    v.levelChangedAt = now;
                    v.levelWhy = why;
                }
                const line = changed && v.prev && v.log.line(v.prev, this.deps.label(v.peerId), this.levelsOf(v), true);
                if (line) log.info(line);
            });
        }
    }

    private logSummary(v: ViewerState) {
        guardStatsLog(() => {
            const line = v.log.summary(this.deps.label(v.peerId), performance.now());
            if (line) log.info(line);
        });
    }

    // #endregion

    // #region decisao

    /**
     * O teto efetivo: a qualidade escolhida, ou, se ela e 2K e a captura tem 1080p ou menos, a de 1080p no mesmo fps
     * (levels.fitToSource). Sem ampliar, os degraus 2K mandariam o mesmo que os de 1080p, e a qualidade automatica perderia
     * uma descida (2K → 1080p) que nao muda nada; assim ela pula os degraus 2K.
     */
    private fittedCeiling(): QualityLevel {
        return fitToSource(this.deps.ceiling, this.deps.captureSize().height);
    }

    /**
     * A captura mudou de tamanho e o teto efetivo com ela (2K escolhido e a janela passou de 1080p, ou voltou). Baixou: tudo
     * fica no maximo no teto novo, e cada degrau anota se estava no teto antigo sem motivo (heldBy / bwHeld). Subiu: so
     * volta direto ao 2K quem estava nele sem motivo e nao mudou desde entao; o resto fica onde esta e sobe pelo caminho
     * normal (tryGlobalUp / a banda de cada um), com a espera e as previsoes. A cada avaliacao e quando a captura muda.
     */
    private syncTop() {
        const top = this.fittedCeiling();
        if (top === this.top) return;
        const from = this.top;
        this.top = top;
        if (LEVELS[top].height < LEVELS[from].height) {
            this.heldBy = this.global === from ? null : this.globalReason;
            this.global = meet(this.global, top);
            if (this.global === top) this.globalReason = null;
            for (const v of this.viewers.values()) {
                v.bwHeld = v.bwLevel !== from;
                v.bwLevel = meet(v.bwLevel, top);
            }
        } else {
            if (this.global === from && !this.heldBy) {
                this.global = top;
                this.globalReason = null;
            } else this.globalReason ??= this.heldBy;
            for (const v of this.viewers.values()) if (v.bwLevel === from && !v.bwHeld) v.bwLevel = top;
        }
        const height = Math.round(this.deps.captureSize().height);
        // uma janela redimensionada na borda de 1080p cruza o limite varias vezes: no maximo 1 linha a cada 30 s por direcao
        const down = LEVELS[top].height < LEVELS[from].height;
        logThrottled(down ? "capture-fit-down" : "capture-fit-up", "info", down
            ? `2K escolhido, a captura agora tem ${height}p: enviando ${height}p (teto ${levelText(top)})`
            : `2K escolhido, a captura agora tem ${height}p: teto de volta em ${levelText(top)}`, 30_000);
        this.emit();
    }

    /** Conteudo em movimento (jogo): ao descer de 60 fps, manter 60 fps com menos resolucao (1080p60 → 720p60, nao 1080p30). */
    private preferMotion(): boolean {
        if (this.sourceFpsEma != null && this.sourceFpsEma < STATIC_SOURCE_FPS) return false;
        const motion = this.deps.motion();
        return motion == null || motion >= MOTION_THRESHOLD;
    }

    /** A altura que o envio deveria ter no degrau. Com o acerto do tamanho a reducao pode passar dela (996 → 664 no 720p). */
    private targetHeight(level: QualityLevel) {
        const { width, height, multiple } = this.deps.captureSize();
        const sent = multiple ? height / encodingFor(level, width, height, multiple).scaleResolutionDownBy : height;
        return Math.min(LEVELS[level].height, sent || LEVELS[level].height);
    }

    private uplinkFresh(now: number) {
        return this.uplink && now - this.uplink.at < UPLINK_TTL_MS ? this.uplink : null;
    }

    /** Pixels por segundo que UM encoder processa no degrau (fps limitado pelo da fonte). */
    private nominalRate(level: QualityLevel) {
        const { width, height, multiple } = this.deps.captureSize();
        const { fps } = LEVELS[level];
        return pixelRate(level, width || 1920, height || 1080, multiple) / fps * Math.min(fps, this.sourceFpsEma ?? fps);
    }

    /** Intervalo entre quadros (ms) no degrau: o fps dele, ou o da fonte quando ela entrega menos. */
    private frameMs(level: QualityLevel) {
        const { fps } = LEVELS[level];
        return 1000 / Math.max(1, Math.min(fps, this.sourceFpsEma ?? fps));
    }

    /** Algum espectador ja medido codifica na placa de video. */
    private gpuMeasured() {
        for (const v of this.viewers.values()) if (v.metrics?.hardware) return true;
        return false;
    }

    /** O encoder deste espectador roda na placa de video: o medido; antes da 1a medida, o palpite do addViewer. */
    private onGpu(v: ViewerState, gpuMeasured: boolean) {
        return v.metrics ? v.metrics.hardware : v.expectGpu ?? gpuMeasured;
    }

    /**
     * Custo de codificacao previsto no degrau `level`, extrapolado do custo por pixel medido agora (fracao do tempo de
     * parede codificando; somada entre os encoders). So os encoders por software (CPU): o tempo dos por hardware e
     * espera pela placa de video (predictGpu). Sem nenhum na placa de video: todos os espectadores, como sempre foi.
     */
    private predictLoad(level: QualityLevel): { total: number; perEncoder: number; n: number; } | null {
        const gpuMeasured = this.gpuMeasured();
        let sum = 0;
        let count = 0;
        let max = 0;
        let n = 0;
        for (const v of this.viewers.values()) {
            if (this.onGpu(v, gpuMeasured)) continue;
            n++;
            const m = v.metrics;
            if (!m || m.encodeBusy == null || m.pixelsPerSecond <= 0 || m.encodedFps < MIN_ENCODED_FPS) continue;
            const cost = m.encodeBusy / m.pixelsPerSecond;
            sum += cost;
            count++;
            max = Math.max(max, cost);
        }
        if (!count) return null;
        const rate = this.nominalRate(level);
        return { total: (sum / count) * rate * n, perEncoder: max * rate, n };
    }

    /** Mediana do tempo por quadro dos encoders por hardware de `list` com medida. */
    private gpuNow(list: Iterable<ViewerState>): GpuSample | null {
        const times: number[] = [];
        let rate = 0;
        for (const v of list) {
            const m = v.metrics;
            if (!m?.hardware || m.encodeMsPerFrame == null || m.encodedFps < MIN_ENCODED_FPS) continue;
            times.push(m.encodeMsPerFrame);
            rate += m.pixelsPerSecond;
        }
        return times.length ? { ms: median(times), rate, count: times.length } : null;
    }

    /**
     * Com a captura pela placa de video (GPU_KEEP_UP): a mediana de quadros codificados / esperados dos mesmos encoders do
     * gpuNow nesta janela. Fora quem a propria rede limita: com problema agora (trackNet → trouble), preso no piso do estimador (stuckOnFloor), H.265 faminto com a banda abaixo do degrau (hungryBelow), ja abaixo do degrau
     * de todos pela banda dele (no piso, 720p30, a banda curta nao e mais problema), limitado por banda pelo WebRTC ou com a
     * rede cheia (netSaturated, como na regra de CPU; ex.: um pico de movimento com a estimativa pouco acima do que o
     * degrau pede). O WebRTC descarta quadros dele para caber na banda (log de 02/11: 4 de 29 fps com 735 kbps estimados),
     * e isso nao e a placa. null = nenhum para medir.
     */
    private gpuKeepUp(list: Active[]): number | null {
        const ratios: number[] = [];
        for (const v of list) {
            const m = v.metrics;
            if (!m.hardware || m.encodeMsPerFrame == null || m.encodedFps < MIN_ENCODED_FPS) continue;
            const level = this.levelFor(v.peerId);
            if (v.net.trouble || v.net.stuckOnFloor || v.net.hungryBelow || meet(this.global, v.bwLevel) !== this.global || m.bandwidthFraction >= ANY_LIMIT_FRACTION || netSaturated(m, level)) continue;
            const { fps } = LEVELS[level];
            ratios.push(m.encodedFps / Math.min(fps, m.sourceFps != null && m.sourceFps > 0 ? m.sourceFps : fps));
        }
        return ratios.length ? median(ratios) : null;
    }

    /**
     * Tempo por quadro previsto na placa de video com os encoders dela no degrau `level` (cada um limitado pela banda
     * dele), contando os espectadores ainda sem medida que vao codificar nela (o novo, no addViewer): o tempo medido
     * escalado pela taxa de pixels depois/antes, com a parte fixa (GPU_FIXED_RATE) dos dois lados. null = nada medido.
     */
    private predictGpu(level: QualityLevel): { ms: number; n: number; } | null {
        const now = this.gpuNow(this.viewers.values());
        if (!now) return null;
        let after = 0;
        let n = 0;
        for (const v of this.viewers.values()) {
            if (!this.onGpu(v, true)) continue;
            after += this.nominalRate(meet(level, v.bwLevel));
            n++;
        }
        return { ms: now.ms * (after + GPU_FIXED_RATE) / (now.rate + GPU_FIXED_RATE), n };
    }

    /** Mais um espectador = mais um encode e mais upload: desce antes se a previsao ja nao cabe. */
    private preempt(now: number) {
        const n = this.viewers.size;
        let level = this.global;
        let reason: GlobalReason | null = null;
        let why = "";
        // com a captura pela placa de video o tempo medido e quase todo espera pelo quadro atras do jogo (GPU_KEEP_UP):
        // escalar pela taxa de pixels nao preve nada, e um encoder que ainda nao comecou nao tem como ficar para tras. Sem
        // previsao da placa aqui; se o novo encoder lotar a placa de verdade, os encoders ficam para tras e a regra
        // periodica (decide) desce em 2 janelas. CPU e upload como sempre
        const gpuCapture = this.deps.gpuCapture?.() === true;
        for (let i = 0; i < 2; i++) {
            const gpu = gpuCapture ? null : this.predictGpu(level);
            const gpuLimit = GPU_LIMIT * this.frameMs(level);
            const load = this.predictLoad(level);
            const up = this.uplinkFresh(now);
            let r: GlobalReason | null = null;
            if (gpu && gpu.ms > gpuLimit) {
                r = "gpu";
                why = `previsão de ${gpu.ms.toFixed(1)} ms por quadro com ${gpu.n} espectadores em ${levelText(level)}, o limite é ${gpuLimit.toFixed(1)} ms`;
            } else if (load && load.total > cpuBudget()) {
                r = "cpu";
                why = `previsão de ${load.total.toFixed(1)} núcleos codificando para ${load.n} espectadores`;
            } else if (up && n * LEVELS[level].minKbps > up.kbps) {
                r = "upload";
                why = `upload medido de ${Math.round(up.kbps)} kbps para ${n} espectadores`;
            }
            const next = r && stepDown(level, this.preferMotion());
            if (!r || !next) break;
            level = next;
            reason = r;
        }
        if (reason && level !== this.global) this.setGlobal(level, reason, now, `mais um espectador: ${why}`, "down");
    }

    /**
     * A janela nova da rede de UM espectador (ver NET_* no topo): atualiza os periodos seguidos de problema e devolve o
     * motivo para descer o degrau dele quando o problema ja durou mais que um soluco (CONGESTED_MS; so a banda curta,
     * SHORT_MS); null = nao desce. Na carencia de banda do espectador novo (levels.inBandwidthGrace), nada conta.
     */
    private trackNet(v: Active, now: number): { why: string; tag: string; } | null {
        const m = v.metrics;
        const n = v.net;
        const level = this.levelFor(v.peerId);
        if (n.level !== level) {
            n.level = level;
            n.congestedSince = n.troubleSince = null;
            // o envio do degrau de antes nao diz nada deste: a 1a janela nao compara com ele
            n.lastSent = null;
            n.lastBackoff = false;
        }
        const need = LEVELS[level].minKbps;
        const est = m.availableKbps;
        if (m.rttFreshMs != null) n.rtts.push({ at: now, ms: m.rttFreshMs });
        while (n.rtts.length && now - n.rtts[0].at > RTT_BASE_MS) n.rtts.shift();
        const base = percentile(n.rtts.map(r => r.ms), RTT_BASE_PERCENTILE);
        n.backoff = n.lastEst != null && est != null && est <= n.lastEst * BACKOFF_RATIO;
        n.lastEst = est;
        const estBelow = est != null && need > 0 && est < need;

        const rtt = m.rttMs != null && base != null && m.rttMs - base >= NET_RTT_RISE_MS ? `RTT de ${Math.round(m.rttMs)} ms (${Math.round(base)} ms sem fila)` : null;
        // perda: sozinha so a partir de NET_LOSS_ALONE_PCT; de NET_LOSS_PCT para cima, com outro sinal de que o caminho encheu
        const loss = m.lossPct != null && (m.lossPct >= NET_LOSS_ALONE_PCT || (m.lossPct >= NET_LOSS_PCT && (!!rtt || n.backoff || estBelow)))
            ? `perda de ${dec(m.lossPct)}%` : null;
        const queue = m.pacerMs != null && m.pacerMs > NET_PACER_MS ? `fila de ${Math.round(m.pacerMs)} ms no envio` : null;
        const congestion = loss ?? rtt ?? queue;
        n.stuckOnFloor = estBelow && stuckOnFloor(m, n, need);
        // o H.265 faminto (nao e stuckOnFloor) com a banda abaixo do degrau descarta quadros por banda: nao e a placa (gpuKeepUp)
        n.hungryBelow = estBelow && encoderHungry(m);
        const short = estBelow && !n.stuckOnFloor && ((est! < need * NET_FAR_BELOW_RATIO && encoderStarved(m)) || m.sentKbps >= est! * NET_FULL_RATIO)
            ? `banda estimada ${Math.round(est!)} kbps, o degrau pede ${need}` : null;
        if (est != null && est >= need) n.enoughFor = level;
        n.trouble = !!(congestion || short);
        // recuo de quem sondou o caminho: o estimador (GCC) sobe ate passar do que o caminho leva e recua um pouco, de novo a
        // cada 5-15 s (ex.: 720p60 num caminho de ~10 Mbps, que leva o 1080p60 com folga). Um recuo solto (a janela anterior
        // nao recuou), sem outro sinal (problema ou banda estimada abaixo do degrau) e caindo para perto do que enviavamos
        // (PROBE_LANDING) nao tira a calma da janela, senao a subida nunca completa. Queda maior, ou recuos seguidos (um
        // caminho encolhendo, ex.: um download de quem assiste ganhando banda), contam como antes. Corrida aceita: o 1o recuo
        // de um caminho que comeca a encolher, ou de um congestionamento que so aparece na perda ou no RTT na janela
        // seguinte, deixa essa janela calma; os seguintes contam, e uma subida que dai da errado e desfeita e a espera dobra
        // (BW_UNDONE_MS)
        const probed = n.lastSent != null && !n.lastBackoff && est != null && !estBelow && est >= n.lastSent * PROBE_LANDING;
        n.lastSent = m.sentKbps;
        n.lastBackoff = n.backoff;
        n.windows.push({ at: now, ms: m.dt * 1000, quiet: !n.trouble && (!n.backoff || probed) && m.bandwidthFraction < ANY_LIMIT_FRACTION, est });
        while (now - n.windows[0].at > BW_MAX_HOLD_MS + BW_UP_STABLE_MS) n.windows.shift();

        const start = now - m.dt * 1000;
        const counts = !inBandwidthGrace(v.readyAt, now);
        n.congestedSince = counts && congestion ? n.congestedSince ?? start : null;
        n.troubleSince = counts && n.trouble ? n.troubleSince ?? start : null;
        // so a banda curta: depois de um soluco o estimador demora a voltar (SHORT_MS), se ela ja deu o que este degrau pede
        // (aqui ou num degrau que pede mais); senao e caminho estreito (CONGESTED_MS)
        const limit = n.enoughFor && LEVELS[n.enoughFor].minKbps >= need ? SHORT_MS : CONGESTED_MS;
        const since = n.congestedSince != null && now - n.congestedSince >= CONGESTED_MS ? n.congestedSince
            : n.troubleSince != null && now - n.troubleSince >= limit ? n.troubleSince : null;
        if (since == null) return null;
        return { why: `${congestion ?? short} há ${Math.round((now - since) / 1000)} s`, tag: loss ? "perda" : rtt ? "RTT" : queue ? "fila" : "banda estimada" };
    }

    private decide(now: number) {
        relax(this.globalHold, now);
        const active = [...this.viewers.values()].filter((v): v is Active => v.fresh && !!v.metrics && now >= v.ignoreUntil);
        if (!active.length) return;

        // CPU (compartilhada): o encoder nao mantem o fps da fonte, ou o WebRTC corta resolucao por CPU. So encoders por
        // software: num por hardware, quadros atrasados e o "cpu" do WebRTC sao a placa de video (gpuOver)
        let fpsShort: string | null = null;
        let cpuBinding: string | null = null;
        let anyCpu = false;
        for (const v of active) {
            const m = v.metrics;
            if (m.hardware) continue;
            const level = this.levelFor(v.peerId);
            const spec = LEVELS[level];
            const expected = Math.min(spec.fps, m.sourceFps ?? spec.fps);
            if (m.cpuFraction >= ANY_LIMIT_FRACTION) anyCpu = true;
            if (!fpsShort && m.sourceFps != null && m.sourceFps >= MIN_SOURCE_FPS && m.encodedFps < expected * FPS_SHORT_RATIO
                && m.bandwidthFraction < LIMITED_FRACTION && !netSaturated(m, level) && (m.encodeBusy == null || m.encodeBusy >= BUSY_FOR_CPU))
                fpsShort = `${this.deps.label(v.peerId)} codificado a ${Math.round(m.encodedFps)} de ${Math.round(expected)} fps`;
            const target = this.targetHeight(level);
            if (!cpuBinding && m.cpuFraction >= LIMITED_FRACTION && m.frameHeight > 0 && m.frameHeight < target * BINDING_RATIO)
                cpuBinding = `o WebRTC reduziu ${this.deps.label(v.peerId)} para ${m.frameHeight}p por CPU (degrau ${target}p)`;
        }

        // rede: cada espectador com problema que dura (trackNet). Upload do streamer: alguem ja vai descer e a maioria esta
        // com problema agora ha UPLOAD_TROUBLE_MS (espectador novo, ainda na carencia de banda, nunca conta)
        const bwBad = new Map<Active, { why: string; tag: string; }>();
        for (const v of active) {
            const bad = this.trackNet(v, now);
            if (bad) bwBad.set(v, bad);
        }
        const troubled = active.filter(v => v.net.troubleSince != null && now - v.net.troubleSince >= UPLOAD_TROUBLE_MS);
        const uploadWide = this.viewers.size >= 2 && bwBad.size > 0 && troubled.length >= Math.max(2, Math.ceil(active.length / 2));

        // placa de video (compartilhada): a mediana do tempo por quadro dos encoders por hardware passa do limite; com a
        // captura pela placa de video, e os encoders ficam para tras na mesma janela (GPU_KEEP_UP; depois do trackNet, que
        // diz quem a propria rede limita)
        const gpuCapture = this.deps.gpuCapture?.() === true;
        const gpu = this.gpuNow(active);
        const gpuLimit = GPU_LIMIT * this.frameMs(this.global);
        let gpuOver = gpu && gpu.ms > gpuLimit
            ? `mediana de ${gpu.ms.toFixed(1)} ms por quadro em ${gpu.count} ${gpu.count === 1 ? "encoder" : "encoders"} da placa, o limite é ${gpuLimit.toFixed(1)} ms`
            : null;
        if (gpuOver && gpuCapture) {
            const keepUp = this.gpuKeepUp(active);
            const share = keepUp == null ? "sem encoder para medir fora os limitados pela rede" : `codificando ${Math.min(100, Math.round(keepUp * 100))}% dos quadros esperados`;
            if (keepUp != null && keepUp < GPU_KEEP_UP) {
                gpuOver = `${gpuOver}; ${share}`;
            } else {
                if (now - this.gpuLatencyLoggedAt >= GPU_LATENCY_LOG_MS) {
                    this.gpuLatencyLoggedAt = now;
                    log.info(`Placa de vídeo: ${gpuOver}, mas os encoders acompanham a fonte (${share}): com a captura pela placa de vídeo é espera atrás do jogo, a qualidade fica`);
                }
                gpuOver = null;
            }
        }

        this.gpuStreak = gpuOver ? this.gpuStreak + 1 : 0;
        this.fpsStreak = fpsShort ? this.fpsStreak + 1 : 0;
        this.cpuStreak = cpuBinding ? this.cpuStreak + 1 : 0;
        if (gpuOver || fpsShort || cpuBinding || uploadWide || anyCpu) this.globalHold.calmSince = now;

        const sinceDown = now - this.globalHold.lastDownAt;
        let globalChanged = false;
        if (gpuOver && this.gpuStreak >= GPU_STREAK && sinceDown >= DOWN_COOLDOWN_MS) {
            globalChanged = this.stepGlobalDown("gpu", now, gpuOver, gpuCapture ? GPU_TEXTURE_HOLD : GLOBAL_HOLD);
        } else if (fpsShort && this.fpsStreak >= FPS_STREAK && sinceDown >= DOWN_COOLDOWN_MS) {
            globalChanged = this.stepGlobalDown("cpu", now, fpsShort);
        } else if (cpuBinding && this.cpuStreak >= CPU_STREAK && sinceDown >= ADAPTATION_MEMORY_MS) {
            globalChanged = this.stepGlobalDown("cpu", now, cpuBinding);
        } else if (uploadWide && sinceDown >= DOWN_COOLDOWN_MS) {
            const total = active.reduce((acc, v) => acc + v.metrics.sentKbps, 0);
            this.uplink = { kbps: total, at: now };
            globalChanged = this.stepGlobalDown("upload", now, `${troubled.length} de ${active.length} espectadores com banda limitada, ${Math.round(total)} kbps enviados no total`);
        } else if (!gpuOver && !fpsShort && !cpuBinding && !uploadWide && this.global !== this.top) {
            globalChanged = this.tryGlobalUp(active, now, gpuCapture);
        }

        if (uploadWide || globalChanged) {
            // o problema de rede de cada um era o upload (ou o degrau de todos mudou): os periodos recomecam
            for (const v of active) v.net.congestedSince = v.net.troubleSince = null;
            return;
        }

        // banda de cada espectador (so o degrau dele)
        const preferMotion = this.preferMotion();
        for (const v of active) {
            relax(v.bwHold, now);
            const bad = bwBad.get(v);
            const next = v.bwLevel !== this.top ? stepUp(v.bwLevel, this.top, preferMotion) : null;
            if (bad) {
                // sem espera entre duas descidas: depois de uma, o problema precisa durar de novo (trackNet recomeca a conta)
                const down = stepDown(this.levelFor(v.peerId), preferMotion);
                if (down) this.setViewerBw(v, down, now, bad.why, "down", `banda: ${bad.tag}`);
            } else if (next) {
                const share = calmShare(v.net, now, Math.max(v.bwHold.lastDownAt, v.bwHold.lastUpAt), v.bwHold.holdMs, readyFor(next));
                if (share != null && share >= CALM_SHARE)
                    this.setViewerBw(v, next, now, `estável em ${Math.round(share * 100)}% dos últimos ${Math.round(v.bwHold.holdMs / 1000)} s`, "up", "banda: estável");
            }
        }
    }

    private stepGlobalDown(reason: GlobalReason, now: number, why: string, hold = GLOBAL_HOLD): boolean {
        const next = stepDown(this.global, this.preferMotion());
        if (!next) {
            this.fpsStreak = this.cpuStreak = this.gpuStreak = 0;
            this.globalHold.lastDownAt = now; // nao tenta de novo a cada janela
            logThrottled("auto-quality-floor", "warn", `Qualidade automática: já no mínimo (${levelText(this.global)}) e ainda limitado por ${REASON_LABEL[reason]} — ${why}`, 60_000);
            return false;
        }
        this.setGlobal(next, reason, now, why, "down", hold);
        return true;
    }

    private tryGlobalUp(active: Active[], now: number, gpuCapture: boolean): boolean {
        if (now - this.globalHold.calmSince < this.globalHold.holdMs) return false;
        const next = stepUp(this.global, this.top, this.preferMotion());
        if (!next) return false;
        const n = this.viewers.size;
        const gpu = this.predictGpu(next);
        // com a captura pela placa de video e os encoders acompanhando a fonte (ou nenhum para medir), a previsao vem do
        // tempo de espera pelo quadro (GPU_KEEP_UP) e nao segura a subida; se o degrau de cima nao couber, os encoders ficam
        // para tras, a regra periodica desce e a espera dobra
        const gpuLatency = gpuCapture && (this.gpuKeepUp(active) ?? 1) >= GPU_KEEP_UP;
        if (gpu && gpu.ms > GPU_UP_LIMIT * this.frameMs(next) && !gpuLatency) return false;
        const load = this.predictLoad(next);
        if (load && (load.perEncoder > UP_MAX_BUSY || load.total > cpuBudget() * 0.8)) return false;
        const up = this.uplinkFresh(now);
        if (up && n * LEVELS[next].minKbps > up.kbps) return false;
        // desceu pelo upload: sobe a menos que a maioria (a mesma conta da descida) ainda nao esteja estavel ha
        // BW_UP_STABLE_MS com folga para `next`. So conta quem nao esta limitado pela propria rede abaixo de `next`; um Wi-Fi
        // instavel ou um espectador que acabou de entrar nao segura todos
        if (this.globalReason === "upload") {
            const considered = active.filter(v => isAtMost(next, v.bwLevel));
            const unsettled = considered.filter(v => (calmShare(v.net, now, -Infinity, BW_UP_STABLE_MS, readyFor(next)) ?? 0) < CALM_SHARE);
            if (unsettled.length >= Math.max(2, Math.ceil(considered.length / 2))) return false;
        }
        const stable = `estável há ${Math.round((now - this.globalHold.calmSince) / 1000)} s`;
        const gpuText = !gpu ? "" : gpuLatency ? ", os encoders da placa acompanham a fonte" : `, previsão de ${gpu.ms.toFixed(1)} ms por quadro na placa`;
        this.setGlobal(next, this.globalReason ?? "cpu", now, stable + gpuText, "up");
        return true;
    }

    /** `hold`: as regras da espera para subir depois desta descida (GPU_TEXTURE_HOLD; senao GLOBAL_HOLD). */
    private setGlobal(level: QualityLevel, reason: GlobalReason, now: number, why: string, dir: "down" | "up", hold = GLOBAL_HOLD) {
        const from = this.global;
        if (dir === "down") {
            useRules(this.globalHold, hold);
            noteDown(this.globalHold, now);
        } else noteUp(this.globalHold, now);
        this.global = level;
        this.globalReason = level === this.top ? null : reason;
        this.heldBy = reason; // mudou: com o teto reduzido, nao volta direto ao 2K (syncTop)
        this.fpsStreak = this.cpuStreak = this.gpuStreak = 0;
        for (const v of this.viewers.values()) {
            v.ignoreUntil = Math.max(v.ignoreUntil, now + SETTLE_MS);
            v.changeWhy = dir === "up" ? `${REASON_LABEL[reason]}: estável` : REASON_LABEL[reason];
        }
        const n = this.viewers.size;
        log.info(`Qualidade automática: ${levelText(from)} → ${levelText(level)} para ${n === 1 ? "o espectador" : `os ${n} espectadores`} (${REASON_LABEL[reason]}: ${why})`
            + (dir === "down" ? `; nova subida só após ${Math.round(this.globalHold.holdMs / 1000)} s estável` : ""));
        this.emit();
    }

    private setViewerBw(v: ViewerState, level: QualityLevel, now: number, why: string, dir: "down" | "up", tag: string) {
        const from = this.levelFor(v.peerId);
        if (dir === "down") noteDown(v.bwHold, now);
        else noteUp(v.bwHold, now);
        v.bwLevel = level;
        v.bwHeld = true; // mudou: com o teto reduzido, nao volta direto ao 2K (syncTop)
        v.net.congestedSince = v.net.troubleSince = null;
        v.ignoreUntil = Math.max(v.ignoreUntil, now + SETTLE_MS);
        v.changeWhy = tag;
        const to = this.levelFor(v.peerId);
        if (to !== from) log.info(`Qualidade automática: ${levelText(from)} → ${levelText(to)} para ${this.deps.label(v.peerId)} (banda: ${why})`
            + (dir === "down" ? `; nova subida só após ${Math.round(v.bwHold.holdMs / 1000)} s estável` : ""));
        this.emit();
    }

    // #endregion

    // #region aplicacao e estado

    private applyViewer(v: ViewerState) {
        if (!v.ready || v.applying || this.disposed) return;
        const level = this.levelFor(v.peerId);
        if (v.applied === level && !v.resized) return;
        // falhou: o resized volta, para tentar de novo na proxima avaliacao
        const { resized } = v;
        v.resized = false;
        v.applying = true;
        this.deps.apply(v.peerId, level).then(ok => {
            v.applying = false;
            if (!ok) v.resized ||= resized;
            if (!ok || this.disposed || this.viewers.get(v.peerId) !== v) return;
            v.applied = level;
            if (this.levelFor(v.peerId) !== level || v.resized) this.applyViewer(v);
        }, () => {
            v.applying = false;
            v.resized ||= resized;
        });
    }

    private buildState(): AutoQualityState | null {
        if (!this.deps.enabled()) return null;
        const ceiling = this.top;
        const viewers: Record<PeerId, AutoQualityViewer> = {};
        let current: QualityLevel = this.viewers.size ? ceiling : this.global;
        let reason: QualityReason | null = this.viewers.size ? null : this.globalReason;
        for (const v of this.viewers.values()) {
            const level = this.levelFor(v.peerId);
            const r: QualityReason | null = level === ceiling ? null : level === this.global ? this.globalReason : "bandwidth";
            viewers[v.peerId] = { level, reason: r };
            if (rank(level) < rank(current) || (rank(level) === rank(current) && r && !reason)) {
                current = level;
                reason = r;
            }
        }
        return { current, reason, reasonText: reasonText(current, reason, this.viewers.size), viewers };
    }

    private emit() {
        this.noteLevels();
        const next = this.buildState();
        const key = JSON.stringify(next);
        if (key === this.publishedKey) return;
        this.published = next;
        this.publishedKey = key;
        this.deps.changed();
    }

    // #endregion
}
