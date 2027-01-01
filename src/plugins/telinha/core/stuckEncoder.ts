/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A placa de video que trava com H.264 (Telinha 0.2.9). Visto em 31/10/2026 numa placa AMD (MediaFoundation
// AMDh264Encoder): o encoder H.264 da placa sobe e nunca solta um quadro. Parado, ele nao atrapalha (o audio continua e a
// conexao fica no ar), mas desmontar esse envio (trocar o codec com setParameters, removeTrack, fechar a conexao) faz o
// Chromium esperar o encoder para sempre na thread WebRTC_W_and_N, que TODAS as conexoes do Discord usam: as conexoes
// caem e a proxima chamada sincrona congela o Discord. O streaming.ts contem esse envio (containStuck) e aqui fica o
// resto, "cada PC aprende sozinho":
// - travou: o H.264 automatico desliga na hora para o resto da sessao (codec.ts → setH264HwStuck) e o PC lembra, nas
//   configuracoes do plugin (chave privada stuckHwH264), quando foi e em que ambiente (placa de video ativa, driver,
//   Chromium, Discord);
// - nas proximas sessoes com o mesmo ambiente, o H.264 da placa fica desligado e nenhum encoder H.264 da placa e criado
//   (tambem com o codec fixado em H.264; pelo processador, so com o VP9 escolhido na mao: codec.ts → chooseGpuCodec);
// - o H.264 da placa volta a ser tentado quando o ambiente muda (driver, versao principal do Chromium, outra placa; a
//   versao do Discord nao conta) E a sonda deste ambiente diz "ok", ou pelo botao "Tentar a placa de vídeo de novo"
//   (ui/StuckEncoderSection.tsx), que tambem roda a sonda de novo;
// - antes da 1a transmissao, uma vez por ambiente: a sonda WebCodecs (core/encoderProbe.ts) codifica uns quadros com o
//   H.264 da placa num Worker. Travou duas vezes (a 2a rodada confirma) = o mesmo registro de "travou", entao a 1a
//   transmissao ja comeca sem o H.264 da placa e nenhum encoder H.264 do WebRTC e criado. O resultado fica salvo (chave privada
//   hwH264Probe) e ela so roda de novo quando o ambiente muda. O checkStall + containStuck do streaming.ts continuam como
//   rede de seguranca.
// Parte do ambiente desconhecida (o native.ts antigo, getGPUInfo falhou) vale como curinga: o PC continua lembrando, e so
// uma parte conhecida dos dois lados e diferente conta como mudanca (um retry por engano custaria outro travamento).
//
// H.264 High (depois da v0.3.2; core/codec.ts): a sonda acima testa o perfil Baseline (42001f). O High (6400xx) passa
// pelo mesmo encoder da placa com outro perfil, entao tem a SUA sonda (runHighProbe) e o seu resultado salvo (chave
// privada hwH264HighProbe, com o perfil testado), tambem uma vez por ambiente. Ela so roda depois de a do Baseline dizer
// "ok" neste ambiente, nunca com o H.264 da placa travado ou desligado, e segura o H.264 da placa enquanto roda (como a do
// Baseline: nenhum encoder H.264 do WebRTC ao lado do dela). Travou (ou ficou presa) duas vezes = "travou". Sem o "ok"
// dela neste ambiente (nao rodou, inconclusiva, travou), nunca High. Travou: o High fica desligado neste ambiente e, com
// um encoder H.264 preso na placa, nada vai pela placa so nesta sessao. Um envio em High que trava ou cai para
// software no ar marca o High (nunca o Baseline) como travado. O "travou" do High so some quando o ambiente muda (o botao
// "Tentar a placa de vídeo de novo" nao o esquece: High → trava → botao → High de novo seria um laco). Tudo que desliga o
// H.264 da placa (o travamento lembrado, a sonda do Baseline, as quedas no ar) desliga o High junto.
//
// H.265 (depois da v0.3.3; core/codec.ts): o mesmo desenho do High, com a SUA sonda (runH265Probe: um VideoEncoder
// WebCodecs "hvc1.1.6.L<nivel>.B0" Main, h265ProbeCodec) e o seu resultado salvo (chave privada hwH265Probe, com o codec
// testado), uma vez por ambiente, e SO com o H.265 fixado no formato de video (o automatico so usa H.265 num Discord sem
// H.264, e ai ela tambem roda no automatico: codec.ts → hwOnlyWanted; fixado depois do inicio, ela roda na hora:
// onCodecSettingChanged). Ela so roda depois de a do Baseline dizer "ok" neste ambiente (e depois da do High; num Discord
// sem H.264 nao ha a do Baseline, e vale so a dela),
// nunca com o H.264 da placa travado ou desligado (a placa AMD que trava com H.264 nunca cria um encoder H.265), nunca com
// uma transmissao comecando ou no ar, e segura o H.264 da placa enquanto roda (hold "h265": nada vai pela placa nesse
// meio tempo, e nenhum encoder H.264/H.265 do WebRTC sobe ao lado do dela). Travou (ou ficou presa) duas vezes = "travou":
// o H.265 fica desligado neste ambiente e, com um encoder preso na placa, nada pela placa nesta sessao. Um envio em H.265
// que trava ou sai da placa no ar marca o H.265 (nunca o H.264) como travado neste ambiente, sem o registro permanente
// "H.264 da placa travado"; o botao "Tentar a placa de vídeo de novo" so esquece esse "travou" se a sonda dele, rodando
// de novo fora de uma transmissao, disser ok (forgetHwOnly; num Discord sem H.264 o H.265 e o unico formato pela placa).
// O pedido do botao vale UMA tentativa da sonda (dropRetest). Uma sonda (qualquer uma) que travou nesta sessao conta como
// um travamento nesta sessao: o botao so vale depois de reiniciar o Discord (probeStuck).
//
// AV1 (depois da v0.3.3): o mesmo desenho do H.265, com a SUA sonda (um VideoEncoder WebCodecs "av01.0.<nivel>M.08" Main
// 8 bits em "prefer-hardware", av1ProbeCodec; o libaom por software nao passa nela) e o seu resultado salvo (chave privada
// hwAv1Probe), SO com o AV1 fixado, depois da do H.265 (settleUpgrades), e so com o WebRtcAV1HWEncode ligado nesta partida
// do Discord (sem ele o encodingInfo ja diz que nao ha AV1 na placa). As mesmas travas: nunca com o H.264 da placa
// travado ou desligado (a placa que trava nunca cria um encoder AV1), nunca com uma transmissao comecando ou no ar, e
// segura o H.264 da placa enquanto roda (hold "av1"). Um envio em AV1 que trava, ou que sai da placa (o libaom assumiu),
// marca so o AV1 como travado neste ambiente.
//
// O H.265 e o AV1 compartilham o codigo (HW_ONLY, settleHwOnly, runHwOnlyProbe, noteHwOnlyFailed); as funcoes com o nome
// de cada um (settleH265, runAv1Probe...) sao so atalhos.
//
// Uma falha no envio nao desliga o H.265/AV1 de vez (depois da v0.4.10; noteHwOnlySendFailure): o WebRTC trocar sozinho
// de codec, ou o encoder sair da placa, tira so AQUELE espectador do codec (streaming.ts → checkHwOnly / leaveHwOnly), e os
// proximos continuam recebendo ele. So a 2a falha do mesmo codec (separada da 1a: SAME_FAILURE_MS) grava o "travou"/"saiu da
// placa" persistente (como a sonda, que tambem so confirma na 2a rodada). Na live de 18/11 o H.265 da placa falhou 1 vez
// em 5 subidas iguais de 720p para 1080p, e o "travou" gravado na hora mandou todo espectador novo para o VP9 por CPU. Um
// envio que TRAVA (noteStuckEncoder: o encoder preso, o perigo de congelar o Discord) continua gravando na hora. Os
// registros "stream" de versoes anteriores (`v` menor que HW_ONLY_RECORD_VERSION) que podiam ser engano sao descartados uma
// vez (migrateHwOnlyRecords); os da sonda e os de um envio que travou ficam.

import { type CodecSetting, settings } from "@plugins/telinha/settings";

import {
    describeLocalCaps, getLocalCaps, h264Unavailable, hwOnlyWanted, isH264HwStuck, type LocalCodecCaps, probeLocalCaps, setAv1ProbeOk, setH264HighProbeOk, setH264HwProbing,
    setH264HwStuck, setH265ProbeOk, whyNoHwOnlyHere
} from "./codec";
import { rt } from "./context";
import { type ProbeResult, type ProbeVerdict, runEncoderProbe } from "./encoderProbe";
import { describeAdapters, type DualGpuHint, dualGpuHint, type GpuAdapter } from "./gpuAdapters";
import { errorText, log } from "./log";
import { getNativeOrNull } from "./nativeApi";
import { containedCount } from "./peerConnection";
import type { HwOnlyCodec } from "./sdp";

/** O ambiente do encoder. Cada parte null = desconhecida (curinga na comparacao). */
export interface EncoderEnv {
    /** PCI vendor id da placa de video ativa, 4 digitos hex minusculos (ex.: "1002" AMD, "10de" NVIDIA) */
    vendorId: string | null;
    /** PCI device id, 4 digitos hex minusculos */
    deviceId: string | null;
    /** versao do driver da placa de video */
    driver: string | null;
    /** versao do Chromium (ex.: "152.0.7444.59") */
    chrome: string | null;
    /** versao do Discord (ex.: "1.0.9266") */
    discord: string | null;
}

/** O que fica salvo neste PC quando a placa trava (configuracoes do plugin, chave privada stuckHwH264). */
export interface StuckRecord {
    /** Date.now() do travamento */
    at: number;
    env: EncoderEnv;
    /** quem viu: uma transmissao (checkStall) ou a sonda WebCodecs; ausente = transmissao */
    source?: "stream" | "probe";
}

/**
 * O que fica salvo: o da sonda (ProbeVerdict) ou, so no H.265/AV1, "offHw" = o Chromium trocou a placa pelo software num
 * envio (o AV1 no libaom). "offHw" vale como "travou" (o codec nao e mais usado neste ambiente), mas o botao da placa de
 * video o esquece (forgetStuckEncoder); o "travou" de verdade fica. Registro antigo (so ok/broken/unknown) continua valendo.
 */
export type StoredVerdict = ProbeVerdict | "offHw";

/**
 * Resultado da sonda WebCodecs salvo neste PC (chave privada hwH264Probe): com "ok" ou "travou" ela nao roda de novo
 * neste ambiente. "Inconclusiva" nunca e salva (roda de novo a cada abertura).
 */
export interface ProbeRecord {
    at: number;
    env: EncoderEnv;
    verdict: StoredVerdict;
    detail: string;
}

/** O resultado da sonda WebCodecs do High (chave privada hwH264HighProbe): o mesmo, com o perfil testado. */
export interface HighProbeRecord extends ProbeRecord {
    /** profile-level-id testado (ex.: "640032"); null = desconhecido */
    profile: string | null;
    /** quem viu: a sonda, ou um envio em High no ar ("stream": travou ou caiu para software); ausente = a sonda */
    source?: "probe" | "stream";
}

/** O resultado da sonda WebCodecs do H.265 ou do AV1 (chaves privadas hwH265Probe, hwAv1Probe): o mesmo, com o codec WebCodecs testado. */
export interface HwOnlyProbeRecord extends ProbeRecord {
    /** codec testado (ex.: "hvc1.1.6.L123.B0", "av01.0.05M.08"); null = desconhecido */
    codec: string | null;
    /** quem viu: a sonda, ou um envio no ar ("stream": travou ou saiu da placa); ausente = a sonda */
    source?: "probe" | "stream";
}

export type H265ProbeRecord = HwOnlyProbeRecord;

/**
 * Quando a sonda WebCodecs roda: `delayMs` depois da sonda de codecs (fora da partida do Discord) e, se travar, a 2a
 * rodada de confirmacao `confirmMs` depois. Mutavel pelos testes.
 */
export const PROBE_START = { delayMs: 3000, confirmMs: 30_000 };

/** Aviso para quem transmite (barra do Telinha), com o codec no automatico. */
export const STUCK_NOTICE = "A placa de vídeo travou com H.264. Para não travar o Discord, o Telinha não mexe mais nesta transmissão. "
    + "Reinicie o Discord (feche por completo e abra de novo) para transmitir de novo. O H.264 da placa fica desligado neste PC: "
    + "para transmitir pelo processador, escolha VP9 em \"Formato de vídeo\".";
/** O aviso quando o envio que travou era em High: na proxima vez vai o H.264 de sempre, sem o High. */
export const STUCK_NOTICE_HIGH = "A placa de vídeo travou com H.264 High. Para não travar o Discord, o Telinha não mexe mais nesta transmissão. "
    + "Reinicie o Discord (feche por completo e abra de novo) para transmitir de novo: da próxima vez vai sem o High.";
/** O aviso quando o envio que travou era em H.265: na proxima vez vai o H.264 de sempre, sem o H.265. */
export const STUCK_NOTICE_H265 = "A placa de vídeo travou com H.265. Para não travar o Discord, o Telinha não mexe mais nesta transmissão. "
    + "Reinicie o Discord (feche por completo e abra de novo) para transmitir de novo: da próxima vez vai sem o H.265.";
/** O aviso do H.265 num Discord sem H.264 (codec.ts → h264Unavailable): sem o H.265, nada sobra pela placa. */
export const STUCK_NOTICE_H265_ONLY = "A placa de vídeo travou com H.265. Para não travar o Discord, o Telinha não mexe mais nesta transmissão. "
    + "Reinicie o Discord (feche por completo e abra de novo) para transmitir de novo. Este Discord não oferece H.264, e o H.265 da placa "
    + "fica desligado neste PC: para transmitir pelo processador, escolha VP9 em \"Formato de vídeo\".";
/** O aviso de um envio em H.265 que travou (streaming.ts → containStuck): num Discord sem H.264, o STUCK_NOTICE_H265_ONLY. */
export function stuckNoticeH265(): string {
    return h264Unavailable(getLocalCaps()) ? STUCK_NOTICE_H265_ONLY : STUCK_NOTICE_H265;
}
/** O aviso quando o envio que travou era em AV1: na proxima vez vai o H.264 de sempre, sem o AV1. */
export const STUCK_NOTICE_AV1 = "A placa de vídeo travou com AV1. Para não travar o Discord, o Telinha não mexe mais nesta transmissão. "
    + "Reinicie o Discord (feche por completo e abra de novo) para transmitir de novo: da próxima vez vai sem o AV1.";
/** O aviso quando o envio travou ao comecar sem o encoder ser identificado (nada fica marcado): nao culpa codec nenhum. */
export const stuckNoticeUnknown = (label: string) => `A transmissão para ${label} travou ao começar. Para não travar o Discord, o Telinha não mexe mais nela. `
    + "Reinicie o Discord (feche por completo e abra de novo) para transmitir de novo.";
/** O aviso de um envio que nao comecou com outro pela placa andando: ela esta cheia, nao travou (nada fica marcado). */
export const gpuFullNotice = (name: string) => `A placa de vídeo não deu conta de mais um vídeo, e ${name} ficou sem imagem. Quem já assistia continua. `
    + "Para ele poder assistir, reinicie o Discord (feche por completo e abra de novo).";
/** O aviso de um envio que parou no meio (streaming.ts → checkMuted), com o nome de todos em que isso aconteceu. */
export const mutedNotice = (names: string) => `O vídeo para ${names} parou e só volta depois que você reiniciar o Discord (feche por completo e abra de novo).`;
/** O mesmo aviso com o codec fixado em H.264 nas configuracoes (ai o automatico nao vale). */
export const STUCK_NOTICE_PINNED = "A placa de vídeo travou com H.264. Para não travar o Discord, o Telinha não mexe mais nesta transmissão. "
    + "Reinicie o Discord (feche por completo e abra de novo) para transmitir de novo. O formato de vídeo está fixado em H.264, mas o H.264 da placa "
    + "fica desligado neste PC: para transmitir pelo processador, escolha VP9 em \"Formato de vídeo\".";

/** Espera pela placa de video no main (o native.ts tambem limita em 3 s) e pelo WebGPU. */
const ENV_TIMEOUT_MS = 4000;

/** Fabricantes que o WebGPU (GPUAdapterInfo.vendor) da pelo nome. */
const VENDOR_IDS: Record<string, string> = { amd: "1002", nvidia: "10de", intel: "8086", qualcomm: "5143", apple: "106b", microsoft: "1414" };

type PrivateStore = { stuckHwH264?: unknown; hwH264Probe?: unknown; hwH264HighProbe?: unknown; hwH265Probe?: unknown; hwAv1Probe?: unknown; };

/** As configuracoes do plugin com a chave privada (lido so na hora: settings.ts importa o nucleo). */
function privateSettings() {
    return settings.withPrivateSettings<PrivateStore>();
}

let envPromise: Promise<EncoderEnv> | null = null;
/** o ambiente lido nesta sessao (null = ainda lendo); para o diagnostico */
let envNow: EncoderEnv | null = null;
/** de onde veio a placa de video: "main" (app.getGPUInfo), "webgpu", ou o motivo de ter ficado desconhecida */
let envSource = "";
/** as placas e a tela embutida que o main mandou (fora do EncoderEnv: nao entram na mudanca de ambiente); para a dica das duas placas */
let storedAdapters: GpuAdapter[] | undefined;
let storedInternal: boolean | null | undefined;
/** o log da dica das duas placas sai uma vez por sessao */
let dualGpuLogged = false;
/** a placa travou NESTA sessao do Discord (ha conexao contida: o botao so vale depois de reiniciar) */
let stuckThisSession = false;
let started: Promise<void> | null = null;
/** uma transmissao esta comecando (streaming.ts → noteStreamStarting): a sonda WebCodecs nao comeca no meio */
let streamStarting = false;
/** a sonda WebCodecs nesta sessao: o que ela disse, ou por que nao rodou (log e diagnostico) */
let probeNote = "ainda não";
/** a sonda WebCodecs do High nesta sessao: o que ela disse, ou por que nao rodou (log e diagnostico) */
let highNote = "ainda não";
/** as sondas WebCodecs do H.265 e do AV1 nesta sessao: o que disseram, ou por que nao rodaram (log e diagnostico) */
const hwOnlyNotes: Record<HwOnlyCodec, string> = { h265: "ainda não", av1: "ainda não" };
/** quem segura o H.264 da placa agora (setH264HwProbing): a sonda do Baseline (e o inicio), a do High, a do H.265 e a do AV1 */
const holds = { baseline: false, high: false, h265: false, av1: false };

/** Segura (ou solta) o H.264 da placa para `who`; ele so volta quando ninguem mais segura. */
function hold(who: keyof typeof holds, on: boolean) {
    holds[who] = on;
    setH264HwProbing(holds.baseline || holds.high || holds.h265 || holds.av1);
}

/** O que muda entre o H.265 e o AV1 nas sondas deles (o resto e o mesmo codigo). */
interface HwOnlySpec {
    label: string;
    key: "hwH265Probe" | "hwAv1Probe";
    /** um codec WebCodecs valido deste (o salvo pode ter sido editado a mao) */
    codecRe: RegExp;
    /** o fmtp do sender que este PC codifica na placa (encodingInfo); null = nenhum */
    fmtp(caps: LocalCodecCaps): string | null | undefined;
    probeCodec(fmtp: string | null | undefined): string;
    setOk(ok: boolean): void;
}

/** A ordem das sondas depois da do High: o H.265 e depois o AV1, uma de cada vez. */
const HW_ONLY_CODECS: readonly HwOnlyCodec[] = ["h265", "av1"];

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const hex4 = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xFFFF ? n.toString(16).padStart(4, "0") : null);
const text = (s: unknown, max = 64) => (typeof s === "string" && s.trim() ? s.trim().slice(0, max) : null);

/** Chromium e Discord pelo userAgent do renderer (o main nao respondeu). */
function fromUserAgent(): Pick<EncoderEnv, "chrome" | "discord"> {
    const ua = String(navigator.userAgent);
    return { chrome: /\bChrome\/([\d.]+)/.exec(ua)?.[1] ?? null, discord: /\bdiscord\/([\d.]+)/i.exec(ua)?.[1] ?? null };
}

/** Plano B para a placa de video: o adaptador do WebGPU (so fabricante e, as vezes, o device id; nunca o driver). */
async function fromWebGpu(): Promise<Pick<EncoderEnv, "vendorId" | "deviceId"> | null> {
    const gpu = (globalThis.navigator as any)?.gpu;
    if (typeof gpu?.requestAdapter !== "function") return null;
    const adapter: any = await withTimeout(Promise.resolve(gpu.requestAdapter()), ENV_TIMEOUT_MS);
    const info = adapter?.info;
    const vendor = text(info?.vendor, 32)?.toLowerCase() ?? null;
    if (!vendor) return null;
    const device = /^(?:0x)?([0-9a-f]{1,4})$/i.exec(text(info?.device, 16) ?? "")?.[1];
    return { vendorId: VENDOR_IDS[vendor] ?? vendor, deviceId: device ? device.toLowerCase().padStart(4, "0") : null };
}

/** Le o ambiente agora (sem memorizar; environment() le uma vez por sessao). Nunca rejeita. */
const validAdapter = (a: any): a is GpuAdapter => !!a && typeof a === "object"
    && typeof a.vendorId === "number" && typeof a.deviceId === "number" && typeof a.preference === "number"
    && typeof a.name === "string" && typeof a.driverVendor === "string" && typeof a.driverVersion === "string" && typeof a.active === "boolean";

export async function measureEnvironment(): Promise<EncoderEnv> {
    const env: EncoderEnv = { vendorId: null, deviceId: null, driver: null, chrome: null, discord: null };
    const why: string[] = [];
    storedAdapters = undefined;
    storedInternal = undefined;
    try {
        const native = getNativeOrNull();
        if (typeof native?.gpuEnvironment === "function") {
            const res: any = await withTimeout(native.gpuEnvironment(), ENV_TIMEOUT_MS);
            if (!res) why.push("o processo main não respondeu");
            env.vendorId = hex4(res?.vendorId);
            env.deviceId = hex4(res?.deviceId);
            env.driver = text(res?.driverVersion);
            env.chrome = text(res?.chrome);
            env.discord = text(res?.discord);
            if (Array.isArray(res?.adapters)) storedAdapters = res.adapters.filter(validAdapter).slice(0, 8);
            if (res && "internalDisplay" in res) storedInternal = typeof res.internalDisplay === "boolean" ? res.internalDisplay : null;
            if (typeof res?.error === "string") why.push(res.error.slice(0, 200));
        } else {
            why.push("parte nativa sem gpuEnvironment (Discord ainda não reiniciado depois da atualização)");
        }
    } catch (e) {
        why.push(errorText(e));
    }
    if (env.vendorId) envSource = "main";
    else {
        try {
            const web = await fromWebGpu();
            if (web) {
                env.vendorId = web.vendorId;
                env.deviceId = web.deviceId;
                envSource = "webgpu";
            } else why.push("sem WebGPU");
        } catch (e) {
            why.push("WebGPU: " + errorText(e));
        }
    }
    if (!env.vendorId) envSource = why.join("; ");
    const ua = fromUserAgent();
    env.chrome ??= ua.chrome;
    env.discord ??= ua.discord;
    envNow = env;
    return env;
}

/** O ambiente desta sessao do Discord (lido uma vez). Nunca rejeita. */
export function environment(): Promise<EncoderEnv> {
    return envPromise ??= measureEnvironment();
}

/** A dica das duas placas (core/gpuAdapters.ts): so com o registro do H.264 Baseline (stuckRecord; High/H.265/AV1 tem outras chaves). */
export function dualGpuTip(): DualGpuHint | null {
    return dualGpuTipFor(!!stuckRecord());
}

/** Igual a dualGpuTip, com o "travou" dado (o registro do primeiro travamento e gravado de forma assincrona). */
export function dualGpuTipFor(stuck: boolean): DualGpuHint | null {
    return dualGpuHint(storedAdapters, storedInternal, stuck);
}

const tipLabel = (tip: DualGpuHint | null) => (tip ? (tip.kind === "disable" ? "desativar a integrada" : "notebook: sem desativar") : "não");

function logDualGpuTipOnce() {
    if (dualGpuLogged) return;
    const tip = dualGpuTip();
    if (!tip) return;
    dualGpuLogged = true;
    log.info(`Dica das duas placas de vídeo (${tipLabel(tip)}): ${describeAdapters(storedAdapters, storedInternal)}`);
}

const ENV_PARTS: readonly [keyof EncoderEnv, string][] = [
    ["vendorId", "fabricante da placa de vídeo"],
    ["deviceId", "placa de vídeo"],
    ["driver", "driver da placa de vídeo"],
    ["chrome", "Chromium"],
    ["discord", "Discord"]
];

/**
 * As partes que, mudando, fazem a placa ser testada de novo. A versao do Discord fica de fora (muda toda semana sem mexer
 * no encoder; so aparece na descricao), e o Chromium conta so pela versao principal (152.0.x → 152.0.y nao muda nada).
 */
const CHANGE_PARTS = ENV_PARTS.filter(([key]) => key !== "discord");

const major = (version: string) => version.split(".")[0];

/** O que mudou entre o ambiente salvo e o atual: so partes conhecidas dos dois lados e diferentes. Vazio = o mesmo. */
export function envChanges(saved: EncoderEnv, now: EncoderEnv): string[] {
    return CHANGE_PARTS
        .filter(([key]) => {
            const a = saved[key];
            const b = now[key];
            if (a == null || b == null) return false;
            return key === "chrome" ? major(a) !== major(b) : a !== b;
        })
        .map(([key, name]) => `${name} ${saved[key]} → ${now[key]}`);
}

/** "1002:73df, driver 31.0.24033.1003; Chromium 152...; Discord 1.0.9266" (partes desconhecidas com "?"). */
export function describeEnv(env: EncoderEnv): string {
    return `placa de vídeo ${env.vendorId ?? "?"}:${env.deviceId ?? "?"}, driver ${env.driver ?? "?"}; Chromium ${env.chrome ?? "?"}; Discord ${env.discord ?? "?"}`;
}

/** Uma chave privada salva, com `at` valido e o ambiente so com os campos conhecidos. null = nada (ou estragado). */
function readSaved(key: keyof PrivateStore): { raw: Record<string, unknown>; at: number; env: EncoderEnv; } | null {
    let raw: unknown;
    try {
        raw = privateSettings().store[key];
    } catch {
        // configuracoes indisponiveis: a pagina do plugin e o diagnostico continuam (sem o registro)
        return null;
    }
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
    const e = r.env && typeof r.env === "object" ? r.env as Record<string, unknown> : {};
    return { raw: r, at: r.at, env: Object.fromEntries(ENV_PARTS.map(([part]) => [part, text(e[part])])) as unknown as EncoderEnv };
}

/**
 * Grava so dados puros (copia em JSON): o que vem do store (readSaved → raw) e um Proxy do Vencord, tambem nos objetos de
 * dentro, e o Vencord recusa gravar um Proxy ("An object could not be cloned"). Foi o que perdeu a suspeita do H.265 na
 * 0.4.11: saveSuspect espalhava o registro "ok" lido (`{ ...kept.raw, suspect }`) e o `env` dele continuava um Proxy.
 */
function save(key: keyof PrivateStore, value: unknown, what: string) {
    try {
        privateSettings().store[key] = value == null ? null : JSON.parse(JSON.stringify(value));
    } catch (e) {
        log.warn(`Não deu para salvar nas configurações ${what}: ${errorText(e)}`);
    }
}

/** O travamento salvo neste PC, validado (as configuracoes podem ter sido editadas a mao). null = nenhum. */
export function stuckRecord(): StuckRecord | null {
    const saved = readSaved("stuckHwH264");
    if (!saved) return null;
    return { at: saved.at, env: saved.env, ...(saved.raw.source === "probe" ? { source: "probe" as const } : {}) };
}

function writeRecord(record: StuckRecord | null) {
    save("stuckHwH264", record ? { at: record.at, env: { ...record.env }, source: record.source ?? "stream" } : null, "que a placa de vídeo travou");
}

/** Detalhe salvo de um envio H.265/AV1 que falhou (noteHwOnlyFailed): cabe o contexto da troca (tamanho, nivel, tempo no ar). */
const HW_ONLY_DETAIL_MAX = 300;
/** Ao ler o registro salvo: um pouco acima do que se grava, para nunca cortar um detalhe valido */
const DETAIL_LOAD_MAX = 320;

const VERDICTS: readonly StoredVerdict[] = ["ok", "broken", "unknown"];

function readProbe(key: "hwH264Probe" | "hwH264HighProbe" | "hwH265Probe" | "hwAv1Probe") {
    const saved = readSaved(key);
    // "offHw" so existe no H.265/AV1 (noteHwOnlyFailed); nas chaves do H.264 um valor assim e lixo
    const verdict = (key === "hwH265Probe" || key === "hwAv1Probe" ? [...VERDICTS, "offHw" as const] : VERDICTS).find(v => v === saved?.raw.verdict);
    if (!saved || !verdict) return null;
    return { saved, record: { at: saved.at, env: saved.env, verdict, detail: text(saved.raw.detail, DETAIL_LOAD_MAX) ?? "" } };
}

/** O resultado da sonda WebCodecs salvo neste PC (de qualquer ambiente). null = nenhum. */
export function probeRecord(): ProbeRecord | null {
    return readProbe("hwH264Probe")?.record ?? null;
}

/** O resultado da sonda WebCodecs do High salvo neste PC (de qualquer ambiente). null = nenhum. */
export function highProbeRecord(): HighProbeRecord | null {
    const read = readProbe("hwH264HighProbe");
    if (!read) return null;
    const profile = text(read.saved.raw.profile, 6)?.toLowerCase() ?? null;
    return {
        ...read.record, profile: profile && /^[0-9a-f]{6}$/.test(profile) ? profile : null,
        ...(read.saved.raw.source === "stream" ? { source: "stream" as const } : {})
    };
}

function saveHigh(record: HighProbeRecord) {
    save("hwH264HighProbe", { at: record.at, env: { ...record.env }, verdict: record.verdict, detail: record.detail, profile: record.profile, source: record.source ?? "probe" },
        "o resultado da sonda do H.264 High");
}

/** O resultado da sonda WebCodecs do H.265 ou do AV1 salvo neste PC (de qualquer ambiente). null = nenhum. */
function hwOnlyProbeRecord(codec: HwOnlyCodec): HwOnlyProbeRecord | null {
    const spec = HW_ONLY[codec];
    const read = readProbe(spec.key);
    // um registro so com a suspeita (verdict "unknown" + suspect) nao e resultado de sonda: nao desliga nem aparece como "inconclusiva"
    if (!read || (read.record.verdict === "unknown" && read.saved.raw.suspect != null)) return null;
    const tested = text(read.saved.raw.codec, 32);
    return {
        ...read.record, codec: tested && spec.codecRe.test(tested) ? tested : null,
        ...(read.saved.raw.source === "stream" ? { source: "stream" as const } : {})
    };
}

/** O resultado da sonda WebCodecs do H.265 salvo neste PC (de qualquer ambiente). null = nenhum. */
export function h265ProbeRecord(): HwOnlyProbeRecord | null {
    return hwOnlyProbeRecord("h265");
}

/** O resultado da sonda WebCodecs do AV1 salvo neste PC (de qualquer ambiente). null = nenhum. */
export function av1ProbeRecord(): HwOnlyProbeRecord | null {
    return hwOnlyProbeRecord("av1");
}

/**
 * O "travou" do H.265 para a pagina do plugin (ui/StuckEncoderSection.tsx), com o botao que testa ele de novo: so quando
 * o H.265 vale agora (fixado, ou no automatico num Discord sem H.264, onde ele e o unico formato pela placa). null = nada.
 */
export function h265StuckRecord(): HwOnlyProbeRecord | null {
    const record = h265ProbeRecord();
    return record?.verdict === "broken" && wanted("h265") ? record : null;
}

/**
 * Versao do registro do H.265/AV1 (campo `v`). Sem ela (ate a v0.4.10), um "stream" podia ser UMA falha no envio. Na 2,
 * a mesma falha vista por 2 espectadores contava como 2, e o tamanho impar da janela contava como defeito. A partir da 3,
 * um "stream" so e gravado na 2a falha (separada da 1a: SAME_FAILURE_MS) ou num envio que travou (migrateHwOnlyRecords).
 */
export const HW_ONLY_RECORD_VERSION = 3;

function saveHwOnly(codec: HwOnlyCodec, record: HwOnlyProbeRecord) {
    const spec = HW_ONLY[codec];
    // um "ok" da sonda nao apaga a suspeita de uma falha no envio (so um "travou"/"saiu da placa", que a confirma, ou o botao)
    const suspect = record.verdict === "ok" ? readSuspect(codec) : null;
    save(spec.key, {
        at: record.at, env: { ...record.env }, verdict: record.verdict, detail: record.detail, codec: record.codec, source: record.source ?? "probe",
        v: HW_ONLY_RECORD_VERSION, ...(suspect ? { suspect } : {})
    }, `o resultado da sonda do ${spec.label}`);
}

/**
 * A 1a falha no envio do H.265/AV1 (noteHwOnlySendFailure), salva no registro do codec (campo `suspect`): NAO desliga o
 * codec. Fica num campo separado para nao perder o "ok" da sonda; sem sonda salva, o registro e so a suspeita
 * (verdict "unknown", que o automatico e a sonda tratam como nenhum registro). Vale como suspeita so no mesmo ambiente.
 */
interface Suspect {
    at: number;
    env: EncoderEnv;
    verdict: "broken" | "offHw";
    detail: string;
}

function readSuspect(codec: HwOnlyCodec): Suspect | null {
    const raw = readSaved(HW_ONLY[codec].key)?.raw.suspect;
    if (!raw || typeof raw !== "object") return null;
    const s = raw as Record<string, unknown>;
    if (typeof s.at !== "number" || !Number.isFinite(s.at)) return null;
    const e = s.env && typeof s.env === "object" ? s.env as Record<string, unknown> : {};
    return {
        at: s.at, verdict: s.verdict === "offHw" ? "offHw" : "broken", detail: text(s.detail, DETAIL_LOAD_MAX) ?? "",
        env: Object.fromEntries(ENV_PARTS.map(([part]) => [part, text(e[part])])) as unknown as EncoderEnv
    };
}

function saveSuspect(codec: HwOnlyCodec, suspect: Suspect) {
    const spec = HW_ONLY[codec];
    const kept = readSaved(spec.key);
    // um "ok" ou "inconclusiva" do mesmo ambiente fica (so ganha o campo); o resto (outro ambiente, "travou") some: a suspeita e a falha mais nova
    const keep = kept && kept.raw.verdict === "ok" && !envChanges(kept.env, suspect.env).length;
    // a versao de agora tambem no "ok" antigo que fica: senao a migracao da proxima sessao tiraria esta suspeita
    save(spec.key, keep ? { ...kept.raw, suspect, v: HW_ONLY_RECORD_VERSION } : { at: suspect.at, env: { ...suspect.env }, verdict: "unknown", detail: "", codec: null, source: "stream", v: HW_ONLY_RECORD_VERSION, suspect },
        `a suspeita do ${spec.label}`);
}

/**
 * O detalhe de um envio que travou de verdade (o encoder preso), nao uma troca de codec: o de noteStuckEncoder e o do
 * checkStall (streaming.ts: o encoder sem soltar quadro, "não codificou nenhum quadro em 8 s" / "codificou quadros, mas
 * nenhum saiu deste PC"), que sempre gravaram na hora.
 */
const STUCK_DETAIL_RE = /travou numa transmissão|não codificou nenhum quadro em|codificou quadros, mas nenhum saiu deste PC/;

/**
 * Uma vez por sessao (startLocalCaps): descarta o que versoes anteriores a HW_ONLY_RECORD_VERSION (sem `v`, ou menor)
 * gravaram no H.265/AV1 por engano. O "travou"/"saiu da placa" de um envio (source "stream") que nao travou de verdade sai
 * inteiro; de um registro que fica (o da sonda, o ok, o de um envio que travou) sai so a suspeita (campo `suspect`), e um
 * registro que era so a suspeita vira nada. O H.264 (Baseline e High) nao e tocado. Devolve os codecs religados.
 */
export function migrateHwOnlyRecords(): HwOnlyCodec[] {
    const dropped: HwOnlyCodec[] = [];
    for (const codec of HW_ONLY_CODECS) {
        const spec = HW_ONLY[codec];
        const raw = readSaved(spec.key)?.raw;
        if (!raw || (typeof raw.v === "number" && raw.v >= HW_ONLY_RECORD_VERSION)) continue;
        const what = `o resultado da sonda do ${spec.label}`;
        const disabled = raw.source === "stream" && (raw.verdict === "broken" || raw.verdict === "offHw");
        if (disabled && !STUCK_DETAIL_RE.test(typeof raw.detail === "string" ? raw.detail : "")) {
            save(spec.key, null, what);
            dropped.push(codec);
            log.info(`O ${spec.label} da placa de vídeo estava desligado neste PC por um registro que podia ser engano (uma falha só num envio, ou o `
                + `tamanho da janela): ${text(raw.detail, 200) ?? "sem detalhe"}. O registro foi descartado e o ${spec.label} volta a ser usado (a sonda dele roda de novo)`);
        } else if (raw.suspect != null) {
            const kept = { ...raw };
            delete kept.suspect;
            save(spec.key, raw.verdict === "unknown" ? null : kept, what);
        }
    }
    return dropped;
}

/**
 * O codec WebCodecs da sonda do H.265 para o fmtp que o Chromium oferece (Main, nivel do level-id; ex.:
 * "level-id=123;profile-id=1;..." → "hvc1.1.6.L123.B0"). Sem level-id, o nivel 4.0 (L120). Medido no Chrome 156 (RTX
 * 3070): isConfigSupported aceita L93/L120/L123 em prefer-hardware, e 30 quadros 1280x720 saem em ~1 s (1o pacote em ~170 ms).
 */
export function h265ProbeCodec(fmtp: string | null | undefined): string {
    const level = /level-id=(\d{1,3})/.exec(fmtp ?? "")?.[1];
    return `hvc1.1.6.L${level ?? "120"}.B0`;
}

/**
 * O codec WebCodecs da sonda do AV1 para o fmtp que o Chromium oferece (Main 8 bits, tier Main, nivel do level-idx; ex.:
 * "level-idx=5;profile=0;tier=0" → "av01.0.05M.08", o nivel 3.1, que cobre os 1280x720@30 da sonda). Sem level-idx, o
 * nivel 4.0 (08). Medido no Edge 156 (RTX 3070, sem AV1 na placa): isConfigSupported diz false para av01.0.05M.08 e
 * av01.0.08M.08 em prefer-hardware (true em no-preference, o libaom), entao a sonda so passa com o encoder da placa.
 */
export function av1ProbeCodec(fmtp: string | null | undefined): string {
    const level = Number(/level-idx=(\d{1,2})/.exec(fmtp ?? "")?.[1] ?? 8);
    return `av01.0.${pad2(level)}M.08`;
}

const HW_ONLY: Record<HwOnlyCodec, HwOnlySpec> = {
    h265: { label: "H.265", key: "hwH265Probe", codecRe: /^(hvc1|hev1)\.[0-9a-z.]+$/i, fmtp: caps => caps.h265HwFmtp, probeCodec: h265ProbeCodec, setOk: setH265ProbeOk },
    av1: { label: "AV1", key: "hwAv1Probe", codecRe: /^av01\.[0-9a-z.]+$/i, fmtp: caps => caps.av1HwFmtp, probeCodec: av1ProbeCodec, setOk: setAv1ProbeOk }
};

/** Um resultado salvo que vale neste ambiente (ok ou travou; "inconclusiva" nunca e salva, mas pode ter sido editada a mao). */
function doneIn<R extends ProbeRecord>(saved: R | null, env: EncoderEnv): R | null {
    return saved && saved.verdict !== "unknown" && !envChanges(saved.env, env).length ? saved : null;
}

const PROBE_LABEL: Record<StoredVerdict, string> = { ok: "ok", broken: "travou", unknown: "inconclusiva", offHw: "saiu da placa" };

const pad2 = (n: number) => String(n).padStart(2, "0");

/** "31/10" (hora local). */
export function shortDate(at: number): string {
    const d = new Date(at);
    return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;
}

/** Linha da pagina do plugin para um travamento lembrado. */
export function stuckLine(record: StuckRecord): string {
    return `A placa de vídeo travou com H.264 neste PC em ${shortDate(record.at)}; o H.264 dela está desligado. `
        + "Para transmitir pelo processador, escolha VP9 em \"Formato de vídeo\".";
}

/**
 * O travamento salvo e de outro ambiente (driver, Chromium ou placa mudou): so a sonda DESTE ambiente dizendo "ok" o
 * esquece. Inconclusiva (ou sem sonda) mantem o H.264 da placa desligado: um retry as cegas custaria outro travamento.
 */
function settleChangedEnv(record: StuckRecord, env: EncoderEnv, verdict: StoredVerdict) {
    const changes = envChanges(record.env, env).join("; ");
    if (verdict === "ok") {
        writeRecord(null);
        setH264HwStuck(stuckThisSession, true);
        log.info(`A placa de vídeo tinha travado com H.264 neste PC em ${shortDate(record.at)}, mas o ambiente mudou (${changes}) e a sonda deste `
            + "ambiente passou: o automático volta a tentar o H.264 da placa de vídeo");
        return;
    }
    setH264HwStuck(true);
    log.info(`A placa de vídeo tinha travado com H.264 neste PC em ${shortDate(record.at)}; o ambiente mudou (${changes}), mas a sonda deste `
        + `ambiente não confirmou que ela funciona (${PROBE_LABEL[verdict]}): o H.264 da placa continua desligado`);
}

/** O formato de video nas configuracoes; indisponiveis = null (o diagnostico continua). */
function codecSetting(): CodecSetting | null {
    try {
        return settings.store.codec as CodecSetting;
    } catch {
        return null;
    }
}

/**
 * A sonda do H.265/AV1 vale agora: o formato de video fixado nele, ou ele no automatico (codec.ts → hwOnlyWanted: os dois
 * sao so manuais, menos o H.265 num Discord sem H.264, com as capacidades ja medidas). Configuracoes indisponiveis = nao.
 */
function wanted(codec: HwOnlyCodec): boolean {
    const setting = codecSetting();
    return setting !== null && hwOnlyWanted(codec, setting);
}

const canProbe = () => typeof (globalThis as { Worker?: unknown; }).Worker === "function";
const streamBusy = () => streamStarting || !!rt.local;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Inicio da sessao (session.ts). A sonda de codecs (codec.ts → probeLocalCaps) e a leitura do ambiente correm juntas;
 * so o H.264 automatico espera (setH264HwProbing) ate o travamento lembrado ser aplicado, para nenhum envio H.264 da placa
 * comecar antes. Travamento lembrado no mesmo ambiente: H.264 automatico desligado. Ambiente mudou: continua desligado ate
 * a sonda deste ambiente dizer "ok" (settleChangedEnv). Resolve depois das duas (a presenca sai). Se a sonda WebCodecs
 * ainda nao rodou neste ambiente (e a placa codifica H.264), ela roda em segundo plano depois de PROBE_START.delayMs
 * (runStartupProbe). Depois do Baseline, o High (settleHigh: o resultado salvo deste ambiente, ou a sonda dele). `report`
 * recebe UMA linha das capacidades, com a placa de video, o travamento e as sondas (quando uma sonda roda, so no fim
 * dela). Uma vez por sessao do Discord. Nunca rejeita.
 */
export function startLocalCaps(report: (line: string) => void): Promise<void> {
    return started ??= (async () => {
        hold("baseline", true);
        // antes de qualquer settle do H.265/AV1: o que versoes anteriores gravaram por engano nao vale mais
        migrateHwOnlyRecords();
        const measuring = probeLocalCaps();
        const env = await environment();
        const record = stuckRecord();
        logDualGpuTipOnce();
        const sameEnv = !!record && !envChanges(record.env, env).length;
        // "inconclusiva" nunca e salva, entao `done` e ok ou travou
        const done = doneIn(probeRecord(), env);
        // a sonda deste ambiente travou mas o registro do travamento sumiu (a gravacao falhou): vale como o registro
        if (record || done?.verdict === "broken") setH264HwStuck(true);
        const caps = await measuring;
        const line = () => {
            const rec = stuckRecord();
            logDualGpuTipOnce();
            report(`${describeLocalCaps({ ...caps, av1HwFeature: getLocalCaps().av1HwFeature })}; ${describeEnv(env)}; sonda WebCodecs H.264 placa: ${probeNote}`
                + (caps.h264HighHwProfile ? `; sonda WebCodecs H.264 High: ${highNote}` : "")
                + (caps.h265HwFmtp ? `; sonda WebCodecs H.265: ${hwOnlyNotes.h265}` : "")
                + (caps.av1HwFmtp || wanted("av1") ? `; sonda WebCodecs AV1: ${hwOnlyNotes.av1}` : "")
                + (rec && isH264HwStuck() ? `; H.264 automático desligado: a placa de vídeo travou com H.264 neste PC em ${shortDate(rec.at)} `
                    + "(os espectadores ficam de fora, a não ser com VP9 escolhido na mão)" : ""));
        };
        if (!sameEnv && !done && canProbe() && caps.h264HwEncode && caps.h264HwProfile) {
            // o High e o H.265 logo depois do Baseline (sem esperar de novo), so se ele passar
            void runStartupProbe(env, caps.h264HwProfile).then(() => settleUpgrades(env, 0)).then(line);
            return;
        }
        if (record && !sameEnv) settleChangedEnv(record, env, done?.verdict ?? "unknown");
        hold("baseline", false);
        probeNote = sameEnv ? "não feita (a placa já travou neste PC)"
            : done ? `${PROBE_LABEL[done.verdict]} (feita em ${shortDate(done.at)} neste ambiente: ${done.detail})`
                : h264Unavailable(caps) ? "não feita (este Discord não oferece H.264)"
                    : !caps.h264HwEncode ? "não feita (este PC não codifica H.264 na placa)"
                        : "não feita (sem Worker)";
        // o Baseline ja vale; o High e o H.265 so depois das sondas deles (fora da partida do Discord, como a do Baseline)
        const high = settleUpgrades(env, PROBE_START.delayMs);
        if (high) void high.then(line);
        else line();
    })();
}

/** A sonda do Baseline passou neste ambiente (salva). */
function baselineOkIn(env: EncoderEnv) {
    return doneIn(probeRecord(), env)?.verdict === "ok";
}

/**
 * O High depois que o Baseline se resolveu (inicio da sessao, ou o botao): o resultado salvo deste ambiente E deste perfil
 * (o profile-level-id que o Chromium oferece agora) vale; sem ele, a sonda do High roda (runHighProbe, depois de
 * `delayMs`) se este PC codifica High por hardware (encodingInfo), o H.264 da placa nao esta desligado e a sonda do
 * Baseline deu "ok" neste ambiente. Senao, sem High nesta sessao. Devolve a promessa da sonda quando ela roda (null = nao roda).
 */
export function settleHigh(env: EncoderEnv, delayMs: number): Promise<void> | null {
    const profile = getLocalCaps().h264HighHwProfile;
    const saved = doneIn(highProbeRecord(), env);
    const done = saved?.profile === profile ? saved : null;
    const skip = (why: string) => {
        setH264HighProbeOk(false);
        highNote = `não feita (${why})`;
        return null;
    };
    if (!profile) return skip("este PC não codifica High na placa");
    if (done) {
        setH264HighProbeOk(done.verdict === "ok");
        highNote = `${PROBE_LABEL[done.verdict]} (feita em ${shortDate(done.at)} neste ambiente: ${done.detail})`;
        return null;
    }
    if (isH264HwStuck()) return skip("o H.264 da placa está desligado neste PC");
    if (!baselineOkIn(env)) return skip("a sonda do H.264 Baseline não deu ok neste ambiente; sem High nesta sessão");
    if (!canProbe()) return skip("sem Worker");
    return runHighProbe(env, profile, delayMs);
}

/**
 * O High, depois o H.265 e depois o AV1 (settleHigh, settleHwOnly), um depois do outro: nenhuma sonda roda ao lado de
 * outra, e so a primeira que roda espera `delayMs`. Devolve a promessa quando alguma sonda roda (null = nenhuma).
 */
export function settleUpgrades(env: EncoderEnv, delayMs: number): Promise<void> | null {
    let chain = settleHigh(env, delayMs);
    for (const codec of HW_ONLY_CODECS) chain = chain ? chain.then(() => settleHwOnly(codec, env, 0) ?? undefined) : settleHwOnly(codec, env, delayMs);
    return chain;
}

/**
 * O H.265 (ou o AV1) depois que o Baseline e o High se resolveram: o resultado salvo deste ambiente E deste codec vale;
 * sem ele, a sonda roda (runHwOnlyProbe, depois de `delayMs`) se ele esta fixado, este PC o codifica por hardware
 * (encodingInfo), o H.264 da placa nao esta desligado e a sonda do Baseline deu "ok" neste ambiente. AV1: tambem so com
 * o WebRtcAV1HWEncode ligado nesta partida do Discord. Senao, sem ele nesta sessao. O "travou" do H.265 que o botao
 * mandou testar de novo (forgetHwOnly, campo `retest`) nao vale como resultado: a sonda roda, com as mesmas travas.
 */
function settleHwOnly(codec: HwOnlyCodec, env: EncoderEnv, delayMs: number): Promise<void> | null {
    const spec = HW_ONLY[codec];
    const caps = getLocalCaps();
    const fmtp = spec.fmtp(caps);
    const tested = fmtp ? spec.probeCodec(fmtp) : null;
    const saved = doneIn(hwOnlyProbeRecord(codec), env);
    // o "travou" fica salvo ate a sonda dizer outra coisa: so um "ok" o troca; o pedido vale uma tentativa (dropRetest), e
    // sem a sonda poder rodar (sem Worker, a placa desligada, uma transmissao no ar) ele fica para a proxima
    const retest = codec === "h265" && saved?.verdict === "broken" && readSaved(spec.key)?.raw.retest === true;
    const done = saved && saved.codec === tested && !retest ? saved : null;
    const skip = (why: string) => {
        spec.setOk(false);
        hwOnlyNotes[codec] = `não feita (${why})`;
        return null;
    };
    // sem o recurso, o WebRTC so teria o AV1 por software (e o encodingInfo ja diz que nao ha AV1 na placa)
    if (codec === "av1" && caps.av1HwFeature === false) return skip("o WebRtcAV1HWEncode não está ligado nesta partida do Discord; liga quando o Discord abrir com o AV1 fixado");
    if (!tested) return skip(`este PC não codifica ${spec.label} na placa`);
    if (done) {
        spec.setOk(done.verdict === "ok");
        hwOnlyNotes[codec] = `${PROBE_LABEL[done.verdict]} (feita em ${shortDate(done.at)} neste ambiente: ${done.detail})${done.source === "stream" ? " [visto numa transmissão]" : ""}`;
        return null;
    }
    // so manual: sem ele fixado, a sonda nunca roda (a abertura do Discord custa o mesmo de antes); o H.265 tambem roda no
    // automatico num Discord sem H.264 (hwOnlyWanted)
    if (!wanted(codec)) return skip(`só roda com o ${spec.label} fixado no formato de vídeo`);
    if (isH264HwStuck()) return skip(`o H.264 da placa está desligado neste PC, e o ${spec.label} vai junto`);
    // num Discord sem H.264 nao ha sonda do Baseline (nao ha H.264 para testar): o H.265 fica so com a sonda dele (com a
    // confirmacao de um "travou") e o registro do H.264 travado deste PC (isH264HwStuck, acima). O AV1 sempre a exige
    const noBaseline = codec === "h265" && h264Unavailable(caps);
    if (!noBaseline && !baselineOkIn(env)) return skip(`a sonda do H.264 Baseline não deu ok neste ambiente; sem ${spec.label} nesta sessão`);
    if (!canProbe()) return skip("sem Worker");
    return runHwOnlyProbe(codec, env, tested, delayMs);
}

/** settleHwOnly do H.265. */
export function settleH265(env: EncoderEnv, delayMs: number): Promise<void> | null {
    return settleHwOnly("h265", env, delayMs);
}

/** settleHwOnly do AV1. */
export function settleAv1(env: EncoderEnv, delayMs: number): Promise<void> | null {
    return settleHwOnly("av1", env, delayMs);
}

/**
 * O formato de video mudou nas configuracoes (settings.ts → codec.onChange): fixado em H.265 ou AV1 depois do inicio da
 * sessao, a sonda dele roda agora (settleHwOnly, as mesmas regras: nunca com uma transmissao comecando ou no ar, nem ao
 * lado de outra sonda; com uma transmissao no ar, ela roda quando a transmissao acabar: onStreamStopped). Antes do inicio,
 * ou com outra sonda rodando, quem vem depois (startLocalCaps, o botao) ja olha o formato. Devolve a promessa da sonda
 * quando ela roda (null = nao roda). O AV1 sem o WebRtcAV1HWEncode nesta partida nao roda (so depois de reiniciar).
 */
export function onCodecSettingChanged(): Promise<void> | null {
    return settleHwOnlyNow();
}

/**
 * A transmissao acabou (streaming.ts → stopStreaming): com o H.265 ou o AV1 fixado e a sonda dele ainda sem resultado
 * (ela nao roda com uma transmissao no ar), ela roda agora, PROBE_START.delayMs depois e com as mesmas regras (uma
 * transmissao que comeca nesse meio tempo a adia de novo). Com resultado salvo, ou sem nenhum dos dois fixado, nada. O
 * botao apertado com a transmissao no ar vale agora para o H.265 (forgetHwOnly), antes de olhar a sonda.
 */
export function onStreamStopped(): Promise<void> | null {
    if (h265ForgetPending && !streamBusy()) {
        h265ForgetPending = false;
        forgetHwOnly("h265");
    }
    return settleHwOnlyNow();
}

function settleHwOnlyNow(): Promise<void> | null {
    const codecs = HW_ONLY_CODECS.filter(wanted);
    if (!codecs.length || !started || !envNow || probeRunning || highProbeRunning || HW_ONLY_CODECS.some(c => hwOnlyRunning[c])) return null;
    const env = envNow;
    let chain: Promise<void> | null = null;
    for (const codec of codecs) chain = chain ? chain.then(() => settleHwOnly(codec, env, 0) ?? undefined) : settleHwOnly(codec, env, PROBE_START.delayMs);
    return chain;
}

/**
 * A 1a rodada travou e nao deu para confirmar (`why`): nada pela placa so nesta sessao, nada salvo, e a sonda roda de novo na proxima
 * abertura do Discord.
 */
function sessionOnly(note: string, why: string) {
    probeNote = `${note}: nada pela placa nesta sessão`;
    probeStuck();
    log.warn(`A sonda WebCodecs travou com o H.264 da placa de vídeo, mas ${why}: nesta sessão nada vai pela placa (os espectadores ficam de fora, `
        + "a não ser com VP9 escolhido na mão), e a sonda roda de novo na próxima vez que o Discord abrir");
}

/** Uma rodada da sonda, com a linha do log quando o Worker fica preso. `what` = "H.264" (o Baseline), "H.264 High", "H.265" ou "AV1". */
async function probeOnce(profile: string, what = "H.264"): Promise<ProbeResult> {
    const result = await runEncoderProbe(profile, what === "H.265" ? "h265" : what === "AV1" ? "av1" : "h264");
    if (result.hung) log.warn(`Sonda WebCodecs do ${what} da placa de vídeo: o encoder ficou preso (${result.detail}); o Worker dela fica como está até o Discord fechar`);
    return result;
}

/** a sonda WebCodecs esta rodando (inicio da sessao ou o botao): nao comeca outra */
let probeRunning = false;

/**
 * uma sonda WebCodecs travou NESTA sessao do Discord (um encoder dela pode ter ficado preso na placa, num Worker que so
 * fecha com o Discord): como um envio que travou, o botao so vale depois de reiniciar (forgetStuckEncoder → "restart")
 */
let probeStuckThisSession = false;

/**
 * Uma sonda travou (confirmado, ou uma vez sem dar para confirmar): nada pela placa no resto desta sessao (setH264HwStuck),
 * e o botao nao solta isso nem roda as sondas de novo antes de o Discord reiniciar.
 */
function probeStuck() {
    probeStuckThisSession = true;
    setH264HwStuck(true, true);
}

/**
 * A sonda WebCodecs (core/encoderProbe.ts), uma vez por ambiente, fora da partida do Discord (espera `delayMs`). Uma
 * transmissao comecando ou no ar nessa hora: nao roda (fica para a proxima vez que o Discord abrir). Enquanto roda, o
 * H.264 automatico fica desligado (setH264HwProbing): uma transmissao que comeca no meio deixa de fora quem pedir.
 * - Travou: confirma com uma 2a rodada PROBE_START.confirmMs depois (um encoder preso continua preso; uma placa so
 *   ocupada naquela hora nao). Travou de novo = o mesmo registro de um travamento numa transmissao (source "probe"),
 *   antes de soltar a trava, entao nenhum encoder H.264 do WebRTC e criado. Uma transmissao comecou no meio: nada pela placa so nesta
 *   sessao, nada salvo (a sonda roda de novo na proxima abertura).
 * - Ok ou inconclusiva: como antes; um travamento salvo de outro ambiente so e esquecido com "ok" (settleChangedEnv).
 */
export async function runStartupProbe(env: EncoderEnv, profile: string, delayMs = PROBE_START.delayMs) {
    probeRunning = true;
    hold("baseline", true);
    try {
        await sleep(delayMs);
        if (streamBusy()) {
            probeNote = "não feita (uma transmissão estava começando ou no ar; tenta de novo na próxima vez que o Discord abrir)";
            return;
        }
        probeNote = "rodando";
        const first = await probeOnce(profile);
        let result = first;
        if (first.verdict === "broken") {
            log.info(`Sonda WebCodecs do H.264 da placa de vídeo: travou (${first.detail}); confirmando em ${PROBE_START.confirmMs / 1000} s`);
            probeNote = "travou uma vez; confirmando";
            await sleep(PROBE_START.confirmMs);
            if (streamBusy()) {
                sessionOnly(`travou uma vez (${first.detail}), sem confirmar (uma transmissão começou)`, "uma transmissão começou antes da confirmação");
                return;
            }
            // juncao conservadora: so "ok" na 2a desfaz a 1a. O encoder preso da 1a pode travar o caminho do driver, entao
            // uma 2a presa (inconclusiva e "hung", ex.: sem resposta no isConfigSupported) confirma; inconclusiva sem nada
            // preso nao confirma nem libera: VP9 nesta sessao, nada salvo
            const second = await probeOnce(profile);
            if (second.verdict === "ok") result = { verdict: "ok", detail: `${second.detail} (a 1ª rodada tinha travado: ${first.detail})` };
            else if (second.verdict === "broken" || second.hung) result = { verdict: "broken", detail: `${second.detail}; confirmado na 2ª rodada` };
            else {
                sessionOnly(`travou uma vez (${first.detail}); a 2ª rodada não conseguiu dizer (${second.detail})`, "a 2ª rodada não conseguiu confirmar");
                return;
            }
        }
        probeNote = `${PROBE_LABEL[result.verdict]} (${result.detail})`;
        // "inconclusiva" nunca fica salva: a sonda roda de novo na proxima abertura (um travamento de outro ambiente
        // continua valendo ate ela dizer "ok")
        if (result.verdict !== "unknown") save("hwH264Probe", { at: Date.now(), env: { ...env }, verdict: result.verdict, detail: result.detail }, "o resultado da sonda do H.264");
        if (result.verdict === "broken") {
            // antes de soltar a trava (finally): nenhum envio H.264 da placa comeca no meio
            probeStuck();
            writeRecord({ at: Date.now(), env, source: "probe" });
            log.warn(`A sonda WebCodecs mostrou que o H.264 da placa de vídeo trava neste PC (${result.detail}): `
                + "o H.264 da placa fica desligado, sem criar o encoder H.264 dela, até o driver, o Chromium ou a placa mudarem");
            return;
        }
        const record = stuckRecord();
        if (record && envChanges(record.env, env).length) settleChangedEnv(record, env, result.verdict);
    } finally {
        probeRunning = false;
        hold("baseline", false);
    }
}

/** a sonda WebCodecs do High esta rodando: nao comeca outra */
let highProbeRunning = false;

/** A rodada travou: nenhum pacote no prazo, ou o Worker ficou preso (um passo ou o flush sem resposta). */
const isBad = (r: ProbeResult) => r.verdict === "broken" || !!r.hung;

/**
 * A sonda WebCodecs do High (avc1.6400xx, core/encoderProbe.ts), uma vez por ambiente, depois de a do Baseline dizer
 * "ok" (settleHigh). Uma transmissao comecando ou no ar nessa hora: nao roda (fica para a proxima vez que o Discord
 * abrir). Enquanto roda (com a confirmacao), segura o H.264 da placa (hold): uma transmissao que comeca no meio deixa de fora quem pedir,
 * e nenhum encoder H.264 do WebRTC sobe ao lado do dela.
 * - Travou ou ficou presa: confirma com uma 2a rodada PROBE_START.confirmMs depois, como a do Baseline (uma placa so
 *   ocupada com um jogo nao fica presa). Ok na 2a = ok. Travou ou presa de novo = "travou", salvo: o High desligado neste
 *   ambiente (so o Baseline; o botao nao esquece) e, com um encoder H.264 preso na placa, nada pela placa no resto desta sessao.
 *   Inconclusiva sem nada preso na 2a, ou uma transmissao comecando antes dela: nada salvo, nada pela placa nesta sessao.
 * - Ok: fica salvo; o automatico usa High com quem tambem decodifica High por hardware.
 * - Inconclusiva sem nada preso: nada salvo; sem High nesta sessao (o Baseline continua) e ela roda de novo na proxima abertura.
 */
export async function runHighProbe(env: EncoderEnv, profile: string, delayMs = PROBE_START.delayMs) {
    if (highProbeRunning) return;
    highProbeRunning = true;
    setH264HighProbeOk(false);
    try {
        await sleep(delayMs);
        if (streamBusy()) {
            highNote = "não feita (uma transmissão estava começando ou no ar; tenta de novo na próxima vez que o Discord abrir)";
            return;
        }
        if (isH264HwStuck()) {
            highNote = "não feita (o H.264 da placa está desligado neste PC)";
            return;
        }
        hold("high", true);
        highNote = "rodando";
        const first = await probeOnce(profile, "H.264 High");
        let result = first;
        if (isBad(first)) {
            log.info(`Sonda WebCodecs do H.264 High (perfil ${profile}) da placa de vídeo: travou (${first.detail}); confirmando em ${PROBE_START.confirmMs / 1000} s`);
            highNote = "travou uma vez; confirmando";
            await sleep(PROBE_START.confirmMs);
            const unconfirmed = (note: string, why: string) => {
                highNote = `${note}: nada pela placa nesta sessão`;
                probeStuck();
                log.warn(`A sonda WebCodecs travou com o H.264 High da placa de vídeo, mas ${why}: nesta sessão nada vai pela placa (os espectadores `
                    + "ficam de fora, a não ser com VP9 escolhido na mão), e a sonda do High roda de novo na próxima vez que o Discord abrir");
            };
            if (streamBusy()) {
                unconfirmed(`travou uma vez (${first.detail}), sem confirmar (uma transmissão começou)`, "uma transmissão começou antes da confirmação");
                return;
            }
            const second = await probeOnce(profile, "H.264 High");
            if (second.verdict === "ok") result = { verdict: "ok", detail: `${second.detail} (a 1ª rodada tinha travado: ${first.detail})` };
            else if (isBad(second)) result = { verdict: "broken", detail: `${second.detail}; confirmado na 2ª rodada` };
            else {
                unconfirmed(`travou uma vez (${first.detail}); a 2ª rodada não conseguiu dizer (${second.detail})`, "a 2ª rodada não conseguiu confirmar");
                return;
            }
        }
        highNote = `${PROBE_LABEL[result.verdict]} (${result.detail})`;
        if (result.verdict !== "unknown") saveHigh({ at: Date.now(), env, verdict: result.verdict, detail: result.detail, profile });
        if (result.verdict === "ok") {
            setH264HighProbeOk(true);
            log.info(`Sonda WebCodecs do H.264 High (perfil ${profile}) da placa de vídeo: ok (${result.detail}); `
                + "o automático manda High para quem também decodifica High por hardware");
        } else if (result.verdict === "broken") {
            // antes de soltar a trava (finally): nenhum envio H.264 da placa comeca no meio
            probeStuck();
            log.warn(`A sonda WebCodecs do H.264 High (perfil ${profile}) travou neste PC (${result.detail}): o High fica desligado neste ambiente `
                + "(só o Baseline) e, com um encoder H.264 preso na placa de vídeo, nada vai pela placa nesta sessão");
        } else {
            log.info(`Sonda WebCodecs do H.264 High (perfil ${profile}) da placa de vídeo: inconclusiva (${result.detail}); `
                + "sem High nesta sessão (o Baseline continua), e ela roda de novo na próxima vez que o Discord abrir");
        }
    } finally {
        highProbeRunning = false;
        hold("high", false);
    }
}

/** as sondas WebCodecs do H.265 e do AV1 rodando: nao comeca outra do mesmo */
const hwOnlyRunning: Record<HwOnlyCodec, boolean> = { h265: false, av1: false };

/**
 * A sonda WebCodecs do H.265 ou do AV1 (`tested`, ex.: hvc1.1.6.L123.B0, av01.0.05M.08; core/encoderProbe.ts), uma vez
 * por ambiente, depois das do Baseline e do High (settleUpgrades). As mesmas regras da do High: nao roda com uma
 * transmissao comecando ou no ar, nem com o H.264 da placa desligado; enquanto roda (com a confirmacao), segura o H.264
 * da placa (hold "h265"/"av1"), entao nenhum encoder do WebRTC na placa sobe ao lado do dela.
 * - Travou ou ficou presa: confirma com uma 2a rodada PROBE_START.confirmMs depois. Ok na 2a = ok. Travou ou presa de novo
 *   = "travou", salvo: ele desligado neste ambiente (o botao nao esquece; o do H.265, so com um ok desta sonda de novo) e,
 *   com um encoder preso na placa, nada pela placa no resto desta sessao. Inconclusiva sem nada preso na 2a, ou uma
 *   transmissao comecando antes dela: nada salvo, nada pela placa nesta sessao.
 * - Ok: fica salvo; com ele fixado, vai ele para quem tambem o decodifica por hardware.
 * - Inconclusiva sem nada preso: nada salvo; sem ele nesta sessao (o H.264 continua) e ela roda de novo na proxima abertura.
 */
async function runHwOnlyProbe(codec: HwOnlyCodec, env: EncoderEnv, tested: string, delayMs = PROBE_START.delayMs) {
    if (hwOnlyRunning[codec]) return;
    const { label, setOk } = HW_ONLY[codec];
    const note = (text: string) => { hwOnlyNotes[codec] = text; };
    hwOnlyRunning[codec] = true;
    setOk(false);
    try {
        await sleep(delayMs);
        if (streamBusy()) {
            note("não feita (uma transmissão estava começando ou no ar; tenta de novo na próxima vez que o Discord abrir)");
            return;
        }
        if (isH264HwStuck()) {
            note(`não feita (o H.264 da placa está desligado neste PC, e o ${label} vai junto)`);
            return;
        }
        hold(codec, true);
        // a tentativa comeca: o pedido do botao vale so esta (ok, travou ou inconclusiva), senao uma inconclusiva rodaria a
        // sonda de novo em toda abertura do Discord
        const retest = dropRetest(codec);
        note("rodando");
        const first = await probeOnce(tested, label);
        let result = first;
        if (isBad(first)) {
            log.info(`Sonda WebCodecs do ${label} (${tested}) da placa de vídeo: travou (${first.detail}); confirmando em ${PROBE_START.confirmMs / 1000} s`);
            note("travou uma vez; confirmando");
            await sleep(PROBE_START.confirmMs);
            const unconfirmed = (text: string, why: string) => {
                note(`${text}: nada pela placa nesta sessão`);
                probeStuck();
                // o reteste do botao: o "travou" salvo continua e o pedido ja saiu (dropRetest), entao a sonda NAO roda sozinha de novo
                const next = retest
                    ? `o "travou" salvo do ${label} continua valendo (o novo teste pedido pelo botão foi este); para testar de novo, aperte `
                    + "\"Tentar a placa de vídeo de novo\" outra vez e reinicie o Discord"
                    : `a sonda do ${label} roda de novo na próxima vez que o Discord abrir`;
                log.warn(`A sonda WebCodecs travou com o ${label} da placa de vídeo, mas ${why}: nesta sessão nada vai pela placa (os espectadores `
                    + `ficam de fora, a não ser com VP9 escolhido na mão), e ${next}`);
            };
            if (streamBusy()) {
                unconfirmed(`travou uma vez (${first.detail}), sem confirmar (uma transmissão começou)`, "uma transmissão começou antes da confirmação");
                return;
            }
            const second = await probeOnce(tested, label);
            if (second.verdict === "ok") result = { verdict: "ok", detail: `${second.detail} (a 1ª rodada tinha travado: ${first.detail})` };
            else if (isBad(second)) result = { verdict: "broken", detail: `${second.detail}; confirmado na 2ª rodada` };
            else {
                unconfirmed(`travou uma vez (${first.detail}); a 2ª rodada não conseguiu dizer (${second.detail})`, "a 2ª rodada não conseguiu confirmar");
                return;
            }
        }
        note(`${PROBE_LABEL[result.verdict]} (${result.detail})`);
        if (result.verdict !== "unknown") saveHwOnly(codec, { at: Date.now(), env, verdict: result.verdict, detail: result.detail, codec: tested });
        if (result.verdict === "ok") {
            setOk(true);
            log.info(`Sonda WebCodecs do ${label} (${tested}) da placa de vídeo: ok (${result.detail}); `
                + `com o ${label} fixado, vai ${label} para quem também decodifica ${label} por hardware`);
        } else if (result.verdict === "broken") {
            // antes de soltar a trava (finally): nenhum envio da placa comeca no meio
            probeStuck();
            log.warn(`A sonda WebCodecs do ${label} (${tested}) travou neste PC (${result.detail}): o ${label} fica desligado neste ambiente `
                + "(só o H.264) e, com um encoder preso na placa de vídeo, nada vai pela placa nesta sessão");
        } else {
            log.info(`Sonda WebCodecs do ${label} (${tested}) da placa de vídeo: inconclusiva (${result.detail}); `
                + `sem ${label} nesta sessão (o H.264 continua), e ela roda de novo na próxima vez que o Discord abrir`);
        }
    } finally {
        hwOnlyRunning[codec] = false;
        hold(codec, false);
    }
}

/** runHwOnlyProbe do H.265 (`codec`, ex.: hvc1.1.6.L123.B0). */
export function runH265Probe(env: EncoderEnv, codec: string, delayMs = PROBE_START.delayMs) {
    return runHwOnlyProbe("h265", env, codec, delayMs);
}

/** runHwOnlyProbe do AV1 (`codec`, ex.: av01.0.05M.08). */
export function runAv1Probe(env: EncoderEnv, codec: string, delayMs = PROBE_START.delayMs) {
    return runHwOnlyProbe("av1", env, codec, delayMs);
}

/**
 * O H.265 ou o AV1 falhou de vez neste PC: um envio travou (containStuck → noteStuckEncoder) ou a 2a falha no envio da
 * sessao (noteHwOnlySendFailure: o WebRTC trocou sozinho de codec, ou o encoder deixou de ser da placa: no AV1, o libaom
 * por software). A culpa e dele, nunca do H.264: fica salvo "travou" para ele neste ambiente (source "stream") e o
 * automatico deixa de manda-lo agora, sem o registro "H.264 da placa travado". "broken" (travou, o padrao): o botao nao
 * esquece (o do H.265, so com um ok da sonda dele de novo: forgetHwOnly); fora isso, so um ambiente novo testa ele de
 * novo. "offHw" (o Chromium trocou a placa pelo software, so o AV1): o mesmo efeito, mas o botao esquece.
 */
export function noteHwOnlyFailed(codec: HwOnlyCodec, detail: string, verdict: "broken" | "offHw" = "broken") {
    const at = Date.now();
    const spec = HW_ONLY[codec];
    const tested = spec.probeCodec(spec.fmtp(getLocalCaps()));
    spec.setOk(false);
    hwOnlyNotes[codec] = `${verdict === "offHw" ? "saiu da placa" : "travou"} num envio (${detail.slice(0, HW_ONLY_DETAIL_MAX)})`;
    void environment().then(env => saveHwOnly(codec, { at, env, verdict, detail: detail.slice(0, HW_ONLY_DETAIL_MAX), codec: tested, source: "stream" }));
}

/** noteHwOnlyFailed do H.265. */
export function noteH265Failed(detail: string) {
    noteHwOnlyFailed("h265", detail);
}

/** noteHwOnlyFailed do AV1. */
export function noteAv1Failed(detail: string) {
    noteHwOnlyFailed("av1", detail);
}

/** Falhas no envio (sem travar) que desligam o H.265/AV1 de vez: a 1a so tira aquele espectador e fica salva como suspeita (noteHwOnlySendFailure). */
const HW_ONLY_FAILURES_TO_CONFIRM = 2;

/** Chamadas do mesmo codec ate este tempo depois do COMECO de uma falha sao a mesma falha (2 espectadores veem o mesmo problema). */
const SAME_FAILURE_MS = 15_000;

/** As falhas no envio de um codec nesta sessao do Discord: quantas, se alguma foi "broken" (nao so "offHw") e a ultima contada. */
interface SendFailures {
    count: number;
    broken: boolean;
    last: { at: number; result: HwOnlyFailure; verdict: "broken" | "offHw"; detail: string; } | null;
}

const noSendFailures = (): SendFailures => ({ count: 0, broken: false, last: null });

const sendFailures: Record<HwOnlyCodec, SendFailures> = { h265: noSendFailures(), av1: noSendFailures() };

/** Grava a 1a falha como suspeita (com o ambiente, quando ele for lido). */
function noteSuspect(codec: HwOnlyCodec, detail: string, verdict: "broken" | "offHw") {
    const at = Date.now();
    void environment().then(env => saveSuspect(codec, { at, env, verdict, detail }));
}

/** O que noteHwOnlySendFailure fez: "first" = so aquele espectador sai; "confirmed" = desligado de vez neste PC. */
export type HwOnlyFailure = "first" | "confirmed";

/**
 * Um envio em H.265 ou AV1 falhou sem travar (streaming.ts → checkHwOnly: o WebRTC trocou sozinho de codec; leaveHwOnly:
 * o encoder saiu da placa). Quem chama ja tira AQUELE espectador do codec. A 1a falha do codec fica salva como SUSPEITA
 * no registro dele (saveSuspect: nao desliga nada; o automatico continua mandando ele para os proximos, a sonda do H.265
 * tambem so confirma um "travou" na 2a rodada; na live de 18/11 foi 1 falha em 5 subidas iguais de 720p para 1080p).
 * A suspeita sobrevive ao Discord reiniciar (um encoder sempre quebrado, com 1 espectador por sessao, nao escapa). A 2a falha
 * do mesmo codec confirma, na mesma sessao ou numa seguinte com o MESMO ambiente (outro driver/Chromium/placa recomeca a
 * contagem): noteHwOnlyFailed ("broken" se alguma das falhas foi "broken"; senao "offHw"). O detalhe salvo e o da 2a.
 * Chamadas ate SAME_FAILURE_MS depois do comeco de uma falha sao ela mesma: nao somam e devolvem o mesmo resultado, sem
 * gravar de novo (so um "broken" depois de um "offHw" regrava o que foi salvo, como "broken").
 */
export function noteHwOnlySendFailure(codec: HwOnlyCodec, detail: string, verdict: "broken" | "offHw" = "broken"): HwOnlyFailure {
    const f = sendFailures[codec];
    if (verdict === "broken") f.broken = true;
    const { last } = f;
    if (last && Date.now() - last.at <= SAME_FAILURE_MS) {
        if (verdict === "broken" && last.verdict === "offHw") {
            last.verdict = "broken";
            if (last.result === "first") noteSuspect(codec, last.detail, "broken");
            else noteHwOnlyFailed(codec, last.detail, "broken");
        }
        return last.result;
    }
    f.count++;
    // a suspeita de uma sessao anterior vale se o ambiente e o mesmo (envNow ainda lendo = desconhecido: so a contagem desta sessao)
    const earlier = envNow ? readSuspect(codec) : null;
    const prior = earlier && !envChanges(earlier.env, envNow!).length ? earlier : null;
    if (f.count < HW_ONLY_FAILURES_TO_CONFIRM && !prior) {
        hwOnlyNotes[codec] = `falhou uma vez num envio nesta sessão (${detail.slice(0, 200)}); só aquele espectador saiu, desliga de vez se falhar de novo`;
        const cut = detail.slice(0, HW_ONLY_DETAIL_MAX);
        f.last = { at: Date.now(), result: "first", verdict, detail: cut };
        noteSuspect(codec, cut, verdict);
        return "first";
    }
    const mark = prior && f.count < HW_ONLY_FAILURES_TO_CONFIRM ? " [2ª falha, confirmada de uma sessão anterior]" : " [2ª falha nesta sessão]";
    const marked = detail.slice(0, HW_ONLY_DETAIL_MAX - mark.length) + mark;
    const confirmed = f.broken || prior?.verdict === "broken" ? "broken" : "offHw";
    f.last = { at: Date.now(), result: "confirmed", verdict: confirmed, detail: marked };
    noteHwOnlyFailed(codec, marked, confirmed);
    return "confirmed";
}

/** A contagem de falhas no envio do codec recomeca (sessao nova, ou o botao). */
function resetSendFailures(codec: HwOnlyCodec) {
    sendFailures[codec] = noSendFailures();
}

/** Para os testes: zera a contagem de falhas no envio (uma sessao nova do Discord). */
export function resetHwOnlySendFailuresForTests() {
    HW_ONLY_CODECS.forEach(resetSendFailures);
}

/**
 * Um envio em High falhou no ar (streaming.ts): travou (containStuck → noteStuckEncoder) ou caiu para o OpenH264 de verdade
 * (fallBack). A culpa e do High, nunca do Baseline: fica salvo "travou" para o High neste ambiente (source "stream") e o
 * automatico deixa de mandar High agora. O botao nao esquece; so um ambiente novo testa o High de novo.
 */
export function noteHighFailed(profile: string, detail: string) {
    const at = Date.now();
    setH264HighProbeOk(false);
    highNote = `travou num envio (${detail.slice(0, 200)})`;
    void environment().then(env => saveHigh({ at, env, verdict: "broken", detail: detail.slice(0, 200), profile, source: "stream" }));
}

/** streaming.ts → startStreaming: uma transmissao esta comecando (true) ou acabou de comecar/falhar (false). */
export function noteStreamStarting(starting: boolean) {
    streamStarting = starting;
}

/**
 * A placa de video travou num envio H.264 (streaming.ts → containStuck): o H.264 automatico desliga agora para o resto
 * da sessao e o PC lembra (com o ambiente atual; desconhecido tambem vale). Envio em High (`highProfile`): lembra que o
 * HIGH trava (noteHighFailed), nao o Baseline, que passou na sonda dele; depois de reiniciar o Discord, vai o Baseline.
 * Envio em H.265 ou AV1 (`hwOnly`, pelo codec que estava de fato no ar): lembra que ELE trava (noteHwOnlyFailed), sem o
 * registro do H.264; depois de reiniciar o Discord, vai o H.264.
 */
export function noteStuckEncoder(highProfile?: string | null, hwOnly: HwOnlyCodec | null = null) {
    const at = Date.now();
    stuckThisSession = true;
    setH264HwStuck(true, true);
    if (hwOnly) {
        noteHwOnlyFailed(hwOnly, `o encoder da placa de vídeo travou numa transmissão em ${HW_ONLY[hwOnly].label}`);
        return;
    }
    if (highProfile) {
        noteHighFailed(highProfile, "o encoder da placa de vídeo travou numa transmissão em High");
        return;
    }
    void environment().then(env => writeRecord({ at, env }));
}

/** A placa travou nesta sessao do Discord. */
export function stuckInThisSession() {
    return stuckThisSession;
}

/**
 * O que o botao fez: "testing" = a sonda roda agora e o H.264 so volta se ela disser ok/inconclusiva ("testingH265": o
 * mesmo, com o H.265 travado valendo, que e testado de novo depois do H.264); "restart" = um envio ou uma sonda travou
 * nesta sessao, ou ha uma transmissao no ar: a sonda roda na proxima abertura do Discord; "now" = nao ha sonda possivel
 * (sem Worker, ou a placa nem codifica H.264): o H.264 automatico volta ja, como antes.
 */
export type RetryOutcome = "testing" | "testingH265" | "restart" | "now" | "h265Now" | "h265Later";

/** o botao com uma transmissao no ar (ou comecando): o H.265 dela fica como esta, e o botao vale para ele quando ela acabar (onStreamStopped) */
let h265ForgetPending = false;

/**
 * O que o botao faz com o H.265 ou o AV1: esquece o resultado salvo (a sonda roda de novo), menos o "travou" de verdade.
 * O "travou" do H.265 fica, mas marcado para outro teste (campo `retest`): a sonda dele roda de novo (settleHwOnly, as
 * mesmas travas: nunca com uma transmissao comecando ou no ar) e so um "ok" dela o troca. O pedido vale UMA tentativa
 * (dropRetest): inconclusiva mantem o "travou", sem o pedido; sem a sonda poder rodar (sem Worker, a placa desligada, uma
 * transmissao no ar), o pedido fica para a proxima abertura. Num Discord sem H.264 ele e o unico formato pela placa. O
 * "travou" do AV1 fica ate o ambiente mudar.
 */
function forgetHwOnly(codec: HwOnlyCodec) {
    const spec = HW_ONLY[codec];
    // tambem com o "travou" salvo: senao, depois do 1o desligamento, qualquer queda desligaria de novo ate reiniciar
    resetSendFailures(codec);
    // "offHw" (o Chromium caiu para o software) o botao esquece; so o "travou" de verdade fica
    if (hwOnlyProbeRecord(codec)?.verdict !== "broken") {
        save(spec.key, null, `o resultado da sonda do ${spec.label}`);
        hwOnlyNotes[codec] = "não feita (esquecida pelo botão; roda depois da do Baseline)";
    } else if (codec === "h265") {
        save(spec.key, { ...readSaved(spec.key)?.raw, retest: true }, `o pedido de testar o ${spec.label} de novo`);
    }
    spec.setOk(false);
}

/**
 * A sonda do H.265/AV1 vai rodar agora (runHwOnlyProbe): o pedido do botao (campo `retest`) sai do registro, que fica.
 * Devolve true se havia o pedido (esta e a tentativa do botao).
 */
function dropRetest(codec: HwOnlyCodec): boolean {
    const spec = HW_ONLY[codec];
    const raw = readSaved(spec.key)?.raw;
    if (raw?.retest !== true) return false;
    const kept = { ...raw };
    delete kept.retest;
    save(spec.key, kept, `o pedido de testar o ${spec.label} de novo`);
    return true;
}

/**
 * Botao "Tentar a placa de vídeo de novo": esquece o travamento E o resultado das sondas, para o H.264 da placa so voltar
 * depois de a sonda deste ambiente dizer ok/inconclusiva (nunca as cegas). Do High, esquece so um "ok" (a sonda dele roda
 * de novo, logo depois da do Baseline: settleHigh); um "travou" do High fica ate o ambiente mudar (High → trava → botao →
 * High de novo seria um laco que trava o Discord a cada volta). Do H.265, o "travou" so sai com um "ok" da sonda dele de
 * novo (forgetHwOnly); com uma transmissao no ar (ou comecando), o H.265 dela fica como esta ate ela acabar. Uma sonda
 * que travou nesta sessao (probeStuck) vale como um envio que travou: nada e solto nem testado antes de reiniciar.
 */
export function forgetStuckEncoder(): RetryOutcome {
    writeRecord(null);
    save("hwH264Probe", null, "o resultado da sonda do H.264");
    const high = highProbeRecord();
    if (high?.verdict !== "broken") {
        save("hwH264HighProbe", null, "o resultado da sonda do H.264 High");
        highNote = "não feita (esquecida pelo botão; roda depois da do Baseline)";
    }
    setH264HighProbeOk(false);
    // com uma transmissao no ar (ou comecando), o H.265 que ela usa nao muda agora: o botao vale para ele quando ela acabar
    h265ForgetPending = streamBusy();
    for (const codec of HW_ONLY_CODECS) {
        if (codec !== "h265" || !h265ForgetPending) forgetHwOnly(codec);
    }
    const profile = getLocalCaps().h264HwProfile;
    const probeable = canProbe() && !!profile;
    let outcome: RetryOutcome;
    // a sonda que travou nesta sessao segura o H.264 da placa ate reiniciar (um encoder dela pode estar preso na placa)
    if (stuckThisSession || (probeStuckThisSession && isH264HwStuck()) || (probeable && streamBusy())) {
        outcome = "restart";
    } else if (probeable) {
        // com o H.265 travado valendo (a pagina mostra a linha dele), a sonda dele roda de novo depois da do H.264
        outcome = h265StuckRecord() ? "testingH265" : "testing";
        // a trava da sonda antes de soltar a do travamento: nenhum envio H.264 da placa comeca no meio
        hold("baseline", true);
        setH264HwStuck(false);
        if (!probeRunning) {
            void environment().then(async env => {
                await runStartupProbe(env, profile, 0);
                await settleUpgrades(env, 0);
            });
        }
    } else if (h264Unavailable(getLocalCaps())) {
        // num Discord sem H.264 o H.265 do automatico depende so da sonda dele (esquecida ou marcada para outro teste em
        // forgetHwOnly): com transmissao no ar, o botao vale para ele quando ela acabar (onStreamStopped); sem transmissao, roda agora
        setH264HwStuck(false);
        if (streamBusy()) outcome = "h265Later";
        else {
            outcome = "h265Now";
            if (!probeRunning) void environment().then(env => settleUpgrades(env, 0));
        }
    } else {
        outcome = "now";
        setH264HwStuck(false);
    }
    log.info("Você pediu para tentar o H.264 da placa de vídeo de novo: " + {
        testing: "testando a placa agora (sonda WebCodecs); o H.264 só volta se ela não travar no teste",
        testingH265: "testando a placa agora (sondas WebCodecs, o H.264 e depois o H.265); cada um só volta se passar no teste",
        restart: "a placa é testada de novo quando o Discord reiniciar",
        now: "vale a partir da próxima pessoa que assistir",
        h265Now: "este Discord não oferece H.264: testando o H.265 da placa agora; ele só volta se passar no teste",
        h265Later: "este Discord não oferece H.264: a transmissão no ar continua como está, e o H.265 da placa é testado de novo quando ela acabar"
    }[outcome]);
    return outcome;
}

/** "; suspeita salva: ..." quando o codec falhou uma vez num envio (ainda nao desliga). */
function suspectNote(codec: HwOnlyCodec): string {
    const s = readSuspect(codec);
    return s ? `; suspeita salva (1ª falha, ainda ligado) em ${new Date(s.at).toISOString()}: ${s.detail}` : "";
}

/** Linhas do "Copiar diagnóstico": a placa de video, o travamento lembrado e o desta sessao, e o High. */
export function stuckEncoderDiagnostics(): string {
    const record = stuckRecord();
    const env = envNow;
    const remembered = record
        ? `em ${new Date(record.at).toISOString()} (${describeEnv(record.env)})${env && envChanges(record.env, env).length ? " — o ambiente mudou desde então" : ""}`
        : "não";
    const contained = containedCount();
    const saved = probeRecord();
    const savedHigh = highProbeRecord();
    const caps = getLocalCaps();
    const highOn = caps.h264HwEncode && !!caps.h264HighHwProfile && caps.h264HighProbeOk;
    const savedH265 = h265ProbeRecord();
    // as mesmas redes de seguranca de este PC mandar H.265 (num Discord sem H.264, sem exigir o h264HwEncode)
    const h265On = !whyNoHwOnlyHere("h265", caps);
    const h265Pinned = codecSetting() === "h265";
    const savedAv1 = av1ProbeRecord();
    const av1On = caps.h264HwEncode && caps.sendable.has("av1") && caps.av1HwFeature !== false && !!caps.av1HwFmtp && caps.av1ProbeOk === true;
    const feature = caps.av1HwFeature === true ? "ligado" : caps.av1HwFeature === false ? "desligado" : "desconhecido";
    return [
        `ambiente do encoder: ${env ? `${describeEnv(env)} (placa via ${envSource})` : "ainda lendo"}`,
        `placas de vídeo: dica duas placas: ${tipLabel(dualGpuTip())}; ${describeAdapters(storedAdapters, storedInternal)}`,
        `H.264 da placa travado neste PC: ${remembered}${record?.source === "probe" ? " [visto pela sonda]" : ""}; H.264 automático ${isH264HwStuck() ? "desligado" : "ligado"}`,
        `travou nesta sessão: ${stuckThisSession ? `sim (${contained} ${contained === 1 ? "conexão contida" : "conexões contidas"})` : "não"}`,
        `sonda WebCodecs H.264 placa: ${probeNote}${saved ? `; salva: ${PROBE_LABEL[saved.verdict]} em ${new Date(saved.at).toISOString()} (${saved.detail})` : ""}`,
        `H.264 High: codifica na placa ${caps.h264HighHwProfile ? `sim (perfil ${caps.h264HighHwProfile})` : "não"}, decodifica na placa ${caps.h264HighHwDecode ? "sim" : "não"}; `
        + `sonda WebCodecs High: ${highNote}${savedHigh ? `; salva: ${PROBE_LABEL[savedHigh.verdict]} em ${new Date(savedHigh.at).toISOString()} (perfil ${savedHigh.profile ?? "?"}: ${savedHigh.detail})${savedHigh.source === "stream" ? " [visto numa transmissão]" : ""}` : ""}; `
        + `High automático ${highOn ? "ligado (só com quem anuncia High por hardware)" : "desligado"}`,
        `H.265: codifica na placa ${caps.h265HwFmtp ? `sim (${caps.h265HwFmtp})` : "não"}, decodifica na placa ${caps.h265HwDecode ? "sim" : "não"}, `
        + `envia ${caps.sendable.has("h265") ? "sim" : "não (o Chromium não oferece)"}; sonda WebCodecs H.265: ${hwOnlyNotes.h265}`
        + `${savedH265 ? `; salva: ${PROBE_LABEL[savedH265.verdict]} em ${new Date(savedH265.at).toISOString()} (${savedH265.codec ?? "?"}: ${savedH265.detail})${savedH265.source === "stream" ? " [visto numa transmissão]" : ""}` : ""}${suspectNote("h265")}; `
        + (!wanted("h265") ? "H.265 fixado desligado (o formato de vídeo não está em H.265)"
            : `H.265 ${h265Pinned ? "fixado" : "no automático (este Discord não oferece H.264)"} ${h265On ? "ligado (só com quem anuncia H.265 por hardware)" : "desligado"}`),
        `AV1: codifica na placa ${caps.av1HwFmtp ? `sim (${caps.av1HwFmtp})` : "não"}, decodifica na placa ${caps.av1HwDecode ? "sim" : "não"}, `
        + `WebRtcAV1HWEncode nesta partida ${feature}; sonda WebCodecs AV1: ${hwOnlyNotes.av1}`
        + `${savedAv1 ? `; salva: ${PROBE_LABEL[savedAv1.verdict]} em ${new Date(savedAv1.at).toISOString()} (${savedAv1.codec ?? "?"}: ${savedAv1.detail})${savedAv1.source === "stream" ? " [visto numa transmissão]" : ""}` : ""}${suspectNote("av1")}; `
        + (!wanted("av1") ? "AV1 fixado desligado (o formato de vídeo não está em AV1)"
            : `AV1 fixado ${av1On ? "ligado (só com quem anuncia AV1 por hardware)" : "desligado (vai o do automático)"}`)
    ].join("\n");
}
