/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Degraus da qualidade automatica. A captura continua na qualidade escolhida (teto); cada degrau
// so muda o encoder de UM espectador via RTCRtpSender.setParameters (scaleResolutionDownBy,
// maxFramerate, maxBitrate), sem renegociar.

import type { FrameRate, Quality, QualityLevel, Resolution } from "@plugins/telinha/types";

export interface LevelSpec {
    height: Resolution;
    fps: FrameRate;
    /** teto do encoder neste degrau (QUALITY em streaming.ts usa este) */
    maxKbps: number;
    /** banda estimada abaixo disto: o degrau fica borrado demais, desce */
    minKbps: number;
}

// espectador novo: a estimativa de banda oscila nos primeiros segundos (cai para ~0,5 Mbps e volta); nao desce por banda antes disto
export const BW_GRACE_MS = 20_000;

/**
 * O espectador ainda esta na carencia de banda: `readyAt` e o instante (ms) em que o sender dele ficou
 * pronto (Infinity = ainda nao ficou). Problemas de banda dele sao ignorados enquanto isto for true.
 */
export function inBandwidthGrace(readyAt: number, now: number): boolean {
    return now - readyAt < BW_GRACE_MS;
}

/**
 * Banda de cada degrau, pela taxa de pixels (largura x altura x fps), como os quatro de 1080p e 720p ja eram: 720p60
 * (55 Mpx/s) e 1080p30 (62 Mpx/s) tem os mesmos 12000/2500.
 * - 1440p30 = 2560x1440x30 = 111 Mpx/s, quase o 1080p60 (124 Mpx/s): os mesmos 20000/4500.
 * - 1440p60 = 221 Mpx/s, 1,8x o 1080p60: o piso cresce como de 1080p30 para 1080p60 (2500 → 4500, 1,8x), 4500 x 1,8 ≈
 *   8000 (~0,036 bit por pixel, o mesmo do 1080p60 no piso). O teto fica em 20000: 20 Mbps por espectador e o teto do
 *   Telinha em qualquer escolha (regra do dono), entao o 2K a 60 fps tem menos bits por pixel que o 1080p60.
 */
export const LEVELS: Record<QualityLevel, LevelSpec> = {
    "1440p60": { height: 1440, fps: 60, maxKbps: 20000, minKbps: 8000 },
    "1440p30": { height: 1440, fps: 30, maxKbps: 20000, minKbps: 4500 },
    "1080p60": { height: 1080, fps: 60, maxKbps: 20000, minKbps: 4500 },
    "720p60": { height: 720, fps: 60, maxKbps: 12000, minKbps: 2500 },
    "1080p30": { height: 1080, fps: 30, maxKbps: 12000, minKbps: 2500 },
    "720p30": { height: 720, fps: 30, maxKbps: 6000, minKbps: 0 }
};

/** Captura ate isto acima da altura do degrau: sem reducao (encodingFor) e sem os degraus 2K numa de 1080p (fitToSource). */
export const SOURCE_SLACK = 1.02;

function levelOf(height: number, fps: number): QualityLevel {
    const h: Resolution = height >= 1440 ? 1440 : height >= 1080 ? 1080 : 720;
    return `${h}p${fps >= 60 ? 60 : 30}`;
}

/** O mais restritivo dos dois (menor altura e menor fps): ex. 720p60 + 1080p30 = 720p30. */
export function meet(a: QualityLevel, b: QualityLevel): QualityLevel {
    return levelOf(Math.min(LEVELS[a].height, LEVELS[b].height), Math.min(LEVELS[a].fps, LEVELS[b].fps));
}

/** `a` e pior (ou igual) a `b` nas duas dimensoes. */
export function isAtMost(a: QualityLevel, b: QualityLevel): boolean {
    return LEVELS[a].height <= LEVELS[b].height && LEVELS[a].fps <= LEVELS[b].fps;
}

/** Ordem para "o pior entre os espectadores": menor taxa de pixels. */
export function rank(level: QualityLevel): number {
    return LEVELS[level].height * LEVELS[level].height * LEVELS[level].fps;
}

/**
 * Proximo degrau abaixo. De 60 fps com as duas saidas: conteudo em movimento (jogos) mantem 60 fps e desce a resolucao
 * (1440p60 → 1080p60, 1080p60 → 720p60); conteudo parado mantem a resolucao (texto nitido) e desce para 30 fps
 * (1440p60 → 1440p30, 1080p60 → 1080p30). Depois: 1440p30 → 1080p30 → 720p30, 720p60 → 720p30. Null = ja no piso (720p30).
 */
export function stepDown(level: QualityLevel, preferMotion: boolean): QualityLevel | null {
    switch (level) {
        case "1440p60": return preferMotion ? "1080p60" : "1440p30";
        case "1440p30": return "1080p30";
        case "1080p60": return preferMotion ? "720p60" : "1080p30";
        case "720p60":
        case "1080p30": return "720p30";
        default: return null;
    }
}

/**
 * Proximo degrau acima (o caminho do stepDown ao contrario) sem passar do teto (a qualidade escolhida). Com as duas
 * saidas, movimento sobe o fps primeiro e conteudo parado a resolucao; a que passa do teto fica de fora. Null = ja no teto.
 */
export function stepUp(level: QualityLevel, ceiling: Quality, preferMotion: boolean): QualityLevel | null {
    let options: QualityLevel[];
    switch (level) {
        case "720p30": options = preferMotion ? ["720p60", "1080p30"] : ["1080p30", "720p60"]; break;
        case "720p60": options = ["1080p60"]; break;
        case "1080p30": options = preferMotion ? ["1080p60", "1440p30"] : ["1440p30", "1080p60"]; break;
        case "1080p60":
        case "1440p30": options = ["1440p60"]; break;
        default: options = [];
    }
    return options.find(l => isAtMost(l, ceiling)) ?? null;
}

/**
 * O degrau numa captura de altura `sourceHeight`: os 2K (1440p) viram os de 1080p no mesmo fps quando a captura tem
 * 1080p ou menos (ate SOURCE_SLACK acima). Nada amplia (encodingFor nunca usa escala abaixo de 1): ali o 2K mandaria o
 * mesmo tamanho que o 1080p, e descer de um para o outro nao mudaria nada. Altura desconhecida (0): fica como esta.
 */
export function fitToSource(level: QualityLevel, sourceHeight: number): QualityLevel {
    const { height, fps } = LEVELS[level];
    return height > 1080 && sourceHeight > 0 && sourceHeight <= 1080 * SOURCE_SLACK ? levelOf(1080, fps) : level;
}

export interface EncodingTarget {
    maxBitrate: number;
    maxFramerate: number;
    scaleResolutionDownBy: number;
}

/**
 * Lado (largura ou altura) que o WebRTC codifica com scaleResolutionDownBy `scale`: o inteiro mais proximo
 * (EncoderStreamFactory: static_cast<int>(lado / escala + 0.5)). Conferido no Electron 44.9.3 (Chromium 152) com
 * captura de janela: 1798x1080 ÷1,5 = 1199x720, 1904x1040 ÷1,501 = 1268x693, 1798x1080 ÷1,501 = 1198x720.
 */
export function scaledSide(side: number, scale: number): number {
    return scale > 1 ? Math.floor(side / scale + 0.5) : side;
}

/** Tamanho que o encoder recebe com a escala `scale` (scaledSide nos dois lados). */
export function scaledSize(width: number, height: number, scale: number): { width: number; height: number; } {
    return { width: scaledSide(width, scale), height: scaledSide(height, scale) };
}

function roundTo(value: number, decimals: number): number {
    const f = 10 ** decimals;
    return Math.round(value * f) / f;
}

function evenAt(width: number, height: number, scale: number): boolean {
    return scaledSide(width, scale) % 2 === 0 && scaledSide(height, scale) % 2 === 0;
}

/** Ate quantas alturas pares abaixo do degrau (2 px cada) a busca por um tamanho par desce. Na pratica 0 ou 1 bastam. */
const EVEN_SEARCH_STEPS = 8;

/** A escala com menos casas decimais (3 a 6) em (lo, hi]; senao o meio da faixa. */
function shortestIn(lo: number, hi: number): number {
    const mid = (lo + hi) / 2;
    for (let d = 3; d <= 6; d++) {
        const s = roundTo(mid, d);
        if (s > lo && s <= hi) return s;
    }
    return mid;
}

/**
 * scaleResolutionDownBy que leva a captura `width`x`height` para a altura `targetHeight` (ou ate 16 px abaixo) com
 * largura E altura PARES. O RTCVideoEncoder do Chromium so codifica H.264 na placa de video em tamanho par
 * (codec.ts → h264HwAcceptsSize); fora disso o WebRTC usa o OpenH264 (por software) e, como a reducao e nossa, o
 * tamanho nao muda sozinho: o espectador ficaria no OpenH264 ate o degrau mudar (nao conta como queda). A escala
 * simples (altura / alvo, 3 casas) da tamanho impar em metade das capturas de janela entre 736 e 1080 de altura, ex.:
 * 1798x1080 ÷1,5 = 1199x720 (OpenH264, medido); aqui sai ÷1,501 = 1198x720 (placa de video, medido).
 * Mantem a escala simples quando ela ja da par (ex.: 1920x1080 ÷1,5 = 1280x720) ou quando nao precisa reduzir (<= 1).
 */
export function evenScale(width: number, height: number, targetHeight: number): number {
    const plain = roundTo(height / targetHeight, 3);
    if (plain <= 1 || evenAt(width, height, plain)) return plain;
    let h = targetHeight - (targetHeight % 2);
    for (let step = 0; step < EVEN_SEARCH_STEPS && h > 0; step++, h -= 2) {
        // escalas que dao a altura h: height / (h + 0,5) < s <= height / (h - 0,5)
        const hLo = height / (h + 0.5);
        const hHi = height / (h - 0.5);
        // larguras pares possiveis nessa faixa, a mais perto da proporcao da captura primeiro
        const near = 2 * Math.round((width * h) / height / 2);
        for (const w of [near, near - 2, near + 2]) {
            if (w <= 0) continue;
            const lo = Math.max(hLo, width / (w + 0.5));
            const hi = Math.min(hHi, width / (w - 0.5));
            if (hi <= lo) continue;
            const s = shortestIn(lo, hi);
            if (s > 1 && scaledSide(width, s) === w && scaledSide(height, s) === h) return s;
        }
    }
    return plain;
}

/** O tamanho que os encoders recebem. `multiple`: so com o acerto do tamanho (core/evenTrack.ts), o multiplo dos dois lados. */
export interface CaptureSize {
    width: number;
    height: number;
    multiple?: number;
}

/**
 * De que multiplo o acerto do tamanho completa os quadros (core/evenTrack.ts), pela altura da captura quando ela comeca:
 * - 12 (÷1,5, ÷2 e ÷3): 1080p → 720p e 4K → 1440p, 1080p e 720p exatos; 1920x1080, 1920x1032 (a janela maximizada) e
 *   3840x2160 passam intactos;
 * - 8 entre 1200 e 1800 (÷4/3 e ÷2): 1440p → 1080p e 720p exatos; 2560x1440 e 3440x1440 passam intactos.
 * Nao muda ate a captura acabar: escala de uma familia num tamanho da outra pode dar impar (scaleFamily).
 */
export function frameMultiple(captureHeight: number): number {
    return captureHeight > 1200 && captureHeight < 1800 ? 8 : 12;
}

/**
 * O N do acerto do tamanho numa tela (frameMultiple, pela altura real). Em 720p, o degrau mais baixo, nada e reduzido
 * depois: basta 8, e o 1280x720 da tela comum segue intacto (com 12 viraria 1284x720, pintado a cada quadro).
 */
export function screenMultiple(real: CaptureSize, limit: { height: number; }): number {
    return limit.height <= 720 && real.height <= limit.height ? 8 : frameMultiple(real.height);
}

/** A maior escala da familia (scaleFamily): quanto maior ela, mais preto numa janela pequena (minSide). */
const MAX_FAMILY_SCALE = 3;

/**
 * As unicas escalas usadas com o acerto do tamanho: N/(2k), ate MAX_FAMILY_SCALE (8: 1 · 4/3 · 2; 12: 1 · 1,2 · 1,5 · 2 · 3).
 * Com os lados multiplos de N, lado ÷ N/(2k) = 2k × (lado/N): SEMPRE par, em qualquer tamanho. E o que segura o H.265 da
 * placa (impar derruba o Discord de quem transmite): a escala nova demora a valer (o setParameters espera um quadro), e ate
 * la a antiga continua no tamanho novo. Nunca arredondar: 3840 ÷ 1,333 = 2881.
 */
export function scaleFamily(multiple: number): number[] {
    return Array.from({ length: multiple / 2 }, (_, i) => multiple / (multiple - 2 * i)).filter(s => s <= MAX_FAMILY_SCALE);
}

/**
 * O menor lado que pode chegar ao encoder. Medido (Electron 152, RTX 3070): H.265 com 124 linhas ou menos trava o
 * decodificador de quem assiste PARA SEMPRE (nem voltar ao tamanho normal resolve), e largura 120 o encoder recusa.
 */
export const MIN_ENCODED_SIDE = 144;

/**
 * Com o acerto do tamanho, o menor lado do que sai dele: MIN_ENCODED_SIDE com a maior escala da familia (12: 432; 8: 288,
 * os dois multiplos de N). Assim nem a escala antiga, no tamanho novo de uma janela que ficou minuscula, passa do minimo.
 */
export function minSide(multiple: number): number {
    return MIN_ENCODED_SIDE * Math.max(...scaleFamily(multiple));
}

/** O lado que o acerto do tamanho entrega para um lado `side` da captura (o Worker faz a mesma conta: evenTrackWorker.ts). */
export function paddedSide(side: number, multiple: number): number {
    return Math.max(Math.ceil(side / multiple) * multiple, minSide(multiple));
}

/** Com o acerto do tamanho, ate quanto acima da altura do degrau pode sair (as escalas sao poucas): 900p no 720p = 750. */
const FAMILY_SLACK = 1.15;

/** A menor escala da familia que chega na altura do degrau (com FAMILY_SLACK); nenhuma chega: a maior. */
function familyScale(multiple: number, height: number, targetHeight: number): number {
    const family = scaleFamily(multiple);
    return family.find(s => height / s <= targetHeight * FAMILY_SLACK) ?? family[family.length - 1];
}

/**
 * Parametros do encoding para o degrau, relativos ao tamanho real da captura. A reducao (scaleResolutionDownBy) sai
 * em tamanho par sempre que possivel (evenScale), para o H.264 continuar na placa de video. Com o acerto do tamanho
 * (`multiple`, CaptureSize), ela sai da familia fixa dele (scaleFamily): par sempre.
 */
export function encodingFor(level: QualityLevel, captureWidth: number, captureHeight: number, multiple?: number): EncodingTarget {
    const spec = LEVELS[level];
    let scale = 1;
    if (captureHeight > spec.height * SOURCE_SLACK)
        scale = multiple ? familyScale(multiple, captureHeight, spec.height) : evenScale(captureWidth, captureHeight, spec.height);
    return {
        maxBitrate: spec.maxKbps * 1000,
        maxFramerate: spec.fps,
        scaleResolutionDownBy: scale
    };
}

/** Pixels por segundo que o encoder processa no degrau (custo de CPU ~ proporcional). */
export function pixelRate(level: QualityLevel, captureWidth: number, captureHeight: number, multiple?: number): number {
    const { scaleResolutionDownBy: s, maxFramerate } = encodingFor(level, captureWidth, captureHeight, multiple);
    return (captureWidth / s) * (captureHeight / s) * maxFramerate;
}

/** O degrau como a interface o chama: "720p 30 fps", "1080p 60 fps", "2K 60 fps" (o 1440p so nos identificadores). */
export function levelText(level: QualityLevel): string {
    const { height, fps } = LEVELS[level];
    return `${height >= 1440 ? "2K" : `${height}p`} ${fps} fps`;
}
