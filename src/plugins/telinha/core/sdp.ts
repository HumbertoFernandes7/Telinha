/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Ajustes na descricao REMOTA (o SDP que recebemos do outro lado): codec e opus so nas m-sections em
// que NOS enviamos midia para aquele peer; a banda inicial/maxima em todas as de video (RemoteSdpPlan.bitrate).
// Mexer na descricao remota e permitido pelo Chromium
// (o "munging" da descricao local e que esta sendo descontinuado).
//
// Por que funciona: no libwebrtc, o codec e os limites de bitrate de ENVIO saem da descricao remota
// (o primeiro codec da lista do outro lado que nos suportamos; x-google-* do fmtp desse codec). Os OUTROS da lista sao a
// reserva dele: se o encoder falha, o WebRTC passa sozinho para o proximo (VP9, VP8: o processador). Por isso, num envio que
// tem que sair da placa, a lista so leva o codec decidido (GPU_ONLY_LIST, RemoteSdpPlan.gpuOnly).

/**
 * O VP8/VP9 so vai ao ar com o VP9 escolhido na mao: liga a lista curta (sdp.ts, peerConnection.ts) e tudo o que depende
 * dela em streaming.ts (sem o acerto do tamanho pronto nao transmite, troca de codec renegociando, vigia do envio mudo). Deu
 * problema numa live: `false` aqui volta a negociacao e esses vigias ao que eram na 0.4.18 (o VP9 logo depois na lista, e o
 * espectador sai no tick seguinte). O acerto do tamanho (core/evenTrack.ts) e as escalas dele continuam ligados.
 */
const GPU_ONLY_LIST = true;
let gpuOnlyOverride: boolean | null = null;

export function gpuOnlyList(): boolean {
    return gpuOnlyOverride ?? GPU_ONLY_LIST;
}

/** So para testes: liga/desliga a lista curta (null = GPU_ONLY_LIST). */
export function setGpuOnlyListForTests(on: boolean | null) {
    gpuOnlyOverride = on;
}

export type VideoCodecName = "h264" | "h265" | "vp8" | "vp9" | "av1";

export const CODEC_RTP_NAME: Record<VideoCodecName, string> = { h264: "H264", h265: "H265", vp8: "VP8", vp9: "VP9", av1: "AV1" };

const NON_MEDIA_CODECS = /^(rtx|red|ulpfec|flexfec)$/i;

/** profile-level-id (minusculo) de um fmtp H.264, ou null. Aceita so os parametros ou a linha a=fmtp inteira. */
export function h264ProfileLevelId(fmtp: string): string | null {
    const m = /profile-level-id=([0-9a-f]{6})/i.exec(fmtp);
    return m ? m[1].toLowerCase() : null;
}

/** H.264 packetization-mode=1 (o Chromium nunca codifica packetization-mode=0 por hardware). */
export function isPacketizationMode1(fmtp: string): boolean {
    return /packetization-mode=1(?!\d)/.test(fmtp);
}

/** O mesmo perfil H.264: mesmos profile_idc e profile_iop (os 4 primeiros digitos do profile-level-id); o nivel nao importa. */
export function sameH264Profile(a: string | null | undefined, b: string | null | undefined): boolean {
    return !!a && !!b && a.slice(0, 4).toLowerCase() === b.slice(0, 4).toLowerCase();
}

/**
 * H.264 High (profile_idc 100 sem restricoes: "6400" + nivel, ex.: 640032). O Chromium oferece 6400xx para os encoders
 * de placa de video e nunca 640c (Constrained High); 640c1f e outro perfil e nunca conta como High aqui.
 */
export function isH264High(profileLevelId: string | null | undefined): boolean {
    return /^6400[0-9a-f]{2}$/i.test(profileLevelId ?? "");
}

/**
 * Ordem das variantes H.264 (menor vai antes): 0 = o perfil por hardware deste PC com packetization-mode=1 (mesmo perfil
 * = sameH264Profile; o nivel nao importa); com `backup` (o High escolhido e o Baseline da placa como reserva), 1 = o
 * perfil reserva; depois os outros packetization-mode=1; por ultimo o resto. Sem perfil por hardware, so
 * packetization-mode=1 na frente. Sem reserva, os valores sao os de antes (0, 1, 2).
 */
export function h264Rank(fmtp: string, hwProfile: string | null | undefined, backup?: string | null): number {
    const extra = backup ? 1 : 0;
    if (!isPacketizationMode1(fmtp)) return 2 + extra;
    const profile = h264ProfileLevelId(fmtp);
    if (sameH264Profile(profile, hwProfile)) return 0;
    return backup && sameH264Profile(profile, backup) ? 1 : 1 + extra;
}

/**
 * H.265 Main (profile-id=1, ou sem profile-id: o padrao do RFC 7798 e Main) com tx-mode SRST (ou sem tx-mode), o que o
 * Chromium oferece para o encoder da placa de video. Medido no Chrome 156 (RTX 3070): o sender oferece so
 * "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" (Main, nivel 4.1); o receiver, Main e Main 10 em level-id=180.
 */
export function isH265Main(fmtp: string): boolean {
    const profile = /profile-id=(\d+)/.exec(fmtp)?.[1];
    const tx = /tx-mode=([a-z]+)/i.exec(fmtp)?.[1];
    return (profile === undefined || profile === "1") && (tx === undefined || tx.toUpperCase() === "SRST");
}

/** Ordem das variantes H.265 (menor vai antes): Main/SRST, depois o resto (Main 10 nunca na frente: o envio e 8 bits). */
export function h265Rank(fmtp: string): number {
    return isH265Main(fmtp) ? 0 : 1;
}

/**
 * AV1 Main (profile=0, ou sem profile: o padrao do RTP payload format do AV1 e Main), o que o encoder da placa de video
 * codifica. Medido no Edge 156 (RTX 3070): o sender oferece so "level-idx=5;profile=0;tier=0"; o receiver, profile=0 e
 * profile=1 (High, 4:4:4), os dois em level-idx=5.
 */
export function isAv1Main(fmtp: string): boolean {
    const profile = /(?:^|[;\s])profile=(\d+)/.exec(fmtp)?.[1];
    return profile === undefined || profile === "0";
}

/** Ordem das variantes AV1 (menor vai antes): Main, depois o resto (o High 4:4:4 nunca na frente). */
export function av1Rank(fmtp: string): number {
    return isAv1Main(fmtp) ? 0 : 1;
}

/** Os codecs so da placa de video e so fixados (o automatico nunca os escolhe; core/codec.ts → chooseCodec): H.265 e AV1. */
export type HwOnlyCodec = "h265" | "av1";

export const isHwOnlyCodec = (codec: string | null | undefined): codec is HwOnlyCodec => codec === "h265" || codec === "av1";

/** Ordem das variantes de um codec so da placa (h265Rank ou av1Rank). */
export function hwOnlyRank(codec: HwOnlyCodec, fmtp: string): number {
    return codec === "av1" ? av1Rank(fmtp) : h265Rank(fmtp);
}

const HW_ONLY_MAIN: Record<HwOnlyCodec, string> = { h265: "H.265 Main", av1: "AV1 Main" };

export interface RemoteSdpPlan {
    /** mids das m-sections de video em que enviamos para este peer */
    videoMids: Set<string>;
    /** mids das m-sections de audio em que enviamos para este peer */
    audioMids: Set<string>;
    /** codec de video que queremos ENVIAR (vai para o inicio da lista) */
    codec: VideoCodecName | null;
    /**
     * H.264: perfil por hardware deste PC (profile-level-id), na frente das outras variantes H.264. H.265 e AV1: o perfil do
     * H.264 reserva (o que iria sem eles), com as variantes H.264 logo depois das H.265/AV1
     */
    h264Profile?: string | null;
    /** H.264 High: o perfil Baseline da placa, logo depois do High (se o outro lado nao tiver High, fica ele, nunca o 42e01f) */
    h264Backup?: string | null;
    /**
     * nas m-sections de videoMids a lista so fica com o codec decidido e os auxiliares dele (gpuPayloads, keepOnly): o WebRTC
     * nao tem para onde trocar sozinho. So com quadros que nunca sao impares (streaming.ts): H.265 sozinho na lista com um
     * quadro impar derruba o Discord de quem transmite (core/evenTrack.ts)
     */
    gpuOnly?: boolean;
    /**
     * gpuOnly, so quando a descricao e uma OFERTA: o que ele envia em cada m-section (mid → codec), pela marca dele
     * (takeGpuMarks). A nossa resposta sai do que a oferta lista, entao tirar um codec daqui tira dele tambem: na m-section em
     * que ele manda video, o codec da marca fica junto do nosso, e sem marca (versao antiga, VP9 na mao) ela fica inteira.
     * Ausente = uma resposta: tirar dela so muda o que NOS enviamos (conferido: ele segue em VP9 na mesma m-section)
     */
    offerMarks?: ReadonlyMap<string, VideoCodecName>;
    /**
     * x-google-start/max-bitrate em kbps nos codecs de video reais de TODAS as m-sections de video (as que enviamos e as que
     * so recebemos): a banda da conexao e uma so, e cada m-section de video reaplica a dela quando o codec muda; uma sem o
     * inicio no meio faria a proxima com ele reiniciar a estimativa (streaming.ts → START_KBPS)
     */
    bitrate: { startKbps: number; maxKbps: number; } | null;
}

export interface MungeResult {
    sdp: string;
    /** o que mudou (SDP so e reescrito se houver algo aqui) */
    changes: string[];
    /** observacoes sem mudanca (ex.: codec escolhido ausente do outro lado) */
    notes: string[];
    /** gpuOnly: o outro lado nao oferece o codec decidido numa m-section em que enviamos (fica inteira: quem chama nao envia) */
    missing?: true;
}

interface Rtpmap {
    pt: string;
    name: string;
    line: number;
}

function parseRtpmaps(lines: string[]) {
    const maps: Rtpmap[] = [];
    lines.forEach((line, i) => {
        const m = /^a=rtpmap:(\d+) ([^/\s]+)\//.exec(line);
        if (m) maps.push({ pt: m[1], name: m[2], line: i });
    });
    return maps;
}

function fmtpIndex(lines: string[], pt: string) {
    return lines.findIndex(l => l.startsWith(`a=fmtp:${pt} `));
}

/**
 * Poe as variantes do codec escolhido no inicio da linha m= (H.264: o perfil por hardware, depois o reserva, depois
 * packetization-mode=1; VP9 perfil 0 primeiro). Ex.: o outro lado lista 42e01f (OpenH264 aqui) antes de 42001f (placa de
 * video): 42001f vai na frente. Com High (640032) e reserva 42001f: 6400xx, depois 42001f, depois o resto.
 * H.265: H.265 Main, depois as variantes H.264 na ordem do H.264 reserva (`h264Profile`/`h264Backup`), depois o resto.
 * Sem H.265 do outro lado, o H.264 reserva vai na frente (nunca o VP8 que o Chromium lista primeiro). H.265 sem reserva
 * H.264 (o automatico seria o VP9, ex.: este Discord sem H.264; codec.ts → sortCodecs): o VP9 (perfil 0 primeiro) no lugar
 * do H.264 reserva. AV1: o mesmo, com o AV1 Main no lugar do H.265 Main (sem reserva, a ordem do outro lado).
 */
function reorderVideoCodecs(lines: string[], codec: VideoCodecName, h264Profile: string | null | undefined, h264Backup: string | null | undefined, notes: string[]): string | null {
    const parts = lines[0].split(" ");
    if (parts.length < 4) return null;
    const pts = parts.slice(3);
    const names = new Map(parseRtpmaps(lines).map(r => [r.pt, r.name.toUpperCase()]));
    const fmtp = (pt: string) => lines[fmtpIndex(lines, pt)] ?? "";
    const pick = (name: string, rank: (pt: string) => number) => pts.filter(pt => names.get(pt) === name).sort((a, b) => rank(a) - rank(b));

    if (isHwOnlyCodec(codec)) {
        const name = CODEC_RTP_NAME[codec];
        const hw = pick(name, pt => hwOnlyRank(codec, fmtp(pt)));
        const reserve = h264Profile && !sameH264Profile(h264Profile, h264Backup) ? h264Backup : null;
        const vp9Next = !h264Profile && codec === "h265";
        const backup = h264Profile ? pick("H264", pt => h264Rank(fmtp(pt), h264Profile, reserve))
            : vp9Next ? pick("VP9", pt => (/profile-id=[1-3]/.test(fmtp(pt)) ? 1 : 0)) : [];
        const reserveName = vp9Next ? "VP9" : "H.264";
        if (!hw.length) notes.push(`${name} ausente no SDP do outro lado; ${backup.length ? `fica o ${reserveName} reserva` : "fica o codec padrão"}`);
        else if (hwOnlyRank(codec, fmtp(hw[0])) !== 0) notes.push(`${HW_ONLY_MAIN[codec]} ausente no SDP do outro lado; fica outra variante ${codec === "av1" ? "AV1" : "H.265"}`);
        const front = [...hw, ...backup];
        const next = [...front, ...pts.filter(pt => !front.includes(pt))];
        if (!front.length || next.every((pt, i) => pt === pts[i])) return null;
        lines[0] = [...parts.slice(0, 3), ...next].join(" ");
        const reserveText = vp9Next ? "VP9 reserva" : `H264 reserva${h264Profile ? ` (perfil ${h264Profile})` : ""}`;
        return hw.length ? `${name} primeiro${backup.length ? `, ${reserveText} logo depois` : ""}` : `${reserveText} primeiro`;
    }

    const wantedName = CODEC_RTP_NAME[codec];
    const backup = codec === "h264" && h264Profile && !sameH264Profile(h264Profile, h264Backup) ? h264Backup : null;

    const rank = (pt: string) => {
        if (codec === "h264") return h264Rank(fmtp(pt), h264Profile, backup);
        if (codec === "vp9") return /profile-id=[1-3]/.test(fmtp(pt)) ? 1 : 0;
        return 0;
    };

    const wanted = pick(wantedName, rank);
    if (!wanted.length) {
        notes.push(`${wantedName} ausente no SDP do outro lado; fica o codec padrão`);
        return null;
    }
    const hwFirst = codec === "h264" && !!h264Profile && rank(wanted[0]) === 0;
    const backupFirst = !hwFirst && !!backup && rank(wanted[0]) === 1;
    if (codec === "h264" && h264Profile && !hwFirst) {
        notes.push(`perfil H.264 ${h264Profile} (placa de vídeo) ausente no SDP do outro lado; ${backupFirst ? `fica o perfil reserva ${backup}` : "fica outra variante H.264"}`);
    }

    const next = [...wanted, ...pts.filter(pt => !wanted.includes(pt))];
    if (next.every((pt, i) => pt === pts[i])) return null;

    lines[0] = [...parts.slice(0, 3), ...next].join(" ");
    return `${wantedName}${hwFirst ? ` (perfil ${h264Profile})` : backupFirst ? ` (perfil ${backup})` : ""} primeiro`;
}

/**
 * O H.264 que a placa codifica: packetization-mode=1 e nunca o Constrained Baseline (42e01f), que cai no OpenH264 (o
 * processador; core/codec.ts).
 */
const isHwH264 = (fmtp: string) => isPacketizationMode1(fmtp) && !sameH264Profile(h264ProfileLevelId(fmtp), "42e01f");

/**
 * gpuOnly: os payloads de video que ficam na lista, o preferido primeiro. H.265/AV1: o Main dele (sem ele, as variantes que
 * houver); sem nenhuma, a reserva H.264 da placa da decisao. H.264: o perfil da placa e o Baseline de reserva (sem eles, as
 * outras variantes da placa). Vazio = o outro lado nao oferece nada que a decisao mande.
 */
function gpuPayloads(lines: string[], pts: string[], { codec, h264Profile, h264Backup }: Pick<RemoteSdpPlan, "codec" | "h264Profile" | "h264Backup">): string[] {
    const names = new Map(parseRtpmaps(lines).map(r => [r.pt, r.name.toUpperCase()]));
    const fmtp = (pt: string) => lines[fmtpIndex(lines, pt)] ?? "";
    const of = (name: string, rank: (fmtp: string) => number) => pts.filter(pt => names.get(pt) === name).sort((a, b) => rank(fmtp(a)) - rank(fmtp(b)));
    if (isHwOnlyCodec(codec)) {
        const all = of(CODEC_RTP_NAME[codec], f => hwOnlyRank(codec, f));
        const main = all.filter(pt => hwOnlyRank(codec, fmtp(pt)) === 0);
        if (all.length) return main.length ? main : all;
        if (!h264Profile) return [];
    }
    const chosen = [h264Profile, h264Backup];
    const h264 = of("H264", f => h264Rank(f, h264Profile, sameH264Profile(h264Profile, h264Backup) ? null : h264Backup));
    const wanted = h264.filter(pt => isPacketizationMode1(fmtp(pt)) && chosen.some(p => sameH264Profile(p, h264ProfileLevelId(fmtp(pt)))));
    return wanted.length ? wanted : h264.filter(pt => isHwH264(fmtp(pt)));
}

/**
 * Deixa na m-section so os payloads `keep` (nesta ordem), os auxiliares (red, ulpfec, flexfec) e o rtx de cada um que ficou:
 * o resto sai da linha m= e perde rtpmap, fmtp e rtcp-fb. Devolve a mudanca para o log, ou null se ja estava assim.
 */
function keepOnly(lines: string[], keep: string[]): string | null {
    const parts = lines[0].split(" ");
    const names = new Map(parseRtpmaps(lines).map(r => [r.pt, r.name.toLowerCase()]));
    const aptOf = (pt: string) => /[ ;]apt=(\d+)/.exec(lines[fmtpIndex(lines, pt)] ?? "")?.[1];
    const stay = new Set(keep);
    for (const pt of parts.slice(3)) if (/^(red|ulpfec|flexfec)/.test(names.get(pt) ?? "")) stay.add(pt);
    for (const pt of parts.slice(3)) if (names.get(pt) === "rtx" && stay.has(aptOf(pt) ?? "")) stay.add(pt);
    const next = [...parts.slice(0, 3), ...keep, ...parts.slice(3).filter(pt => stay.has(pt) && !keep.includes(pt))].join(" ");
    if (next === lines[0]) return null;
    lines[0] = next;
    const gone = parts.slice(3).filter(pt => !stay.has(pt));
    for (let i = lines.length - 1; i > 0; i--) {
        const pt = /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+) /.exec(lines[i])?.[1];
        if (pt && gone.includes(pt)) lines.splice(i, 1);
    }
    const nameOf = (pt: string) => (names.get(pt) ?? pt).toUpperCase();
    const kept = new Set(keep.map(nameOf));
    const out = new Set(gone.map(nameOf).filter(n => n !== "RTX" && !kept.has(n)));
    return `só ${[...kept].join("/")} na lista${out.size ? ` (fora: ${[...out].join("/")})` : ""}`;
}

/** O outro lado manda video nesta m-section (sem direcao escrita vale sendrecv). */
const remoteSends = (lines: string[]) => !lines.some(l => /^a=(recvonly|inactive)\s*$/.test(l));

/**
 * A marca do Telinha numa m-section de video da OFERTA que sai pela sinalizacao: "eu envio aqui, pela placa, em X, e a minha
 * lista ja e so ele". Quem recebe pode entao tirar o resto da oferta sem tirar o codec de ninguem (RemoteSdpPlan.offerMarks).
 * Nunca chega num setLocal/RemoteDescription nosso (peerConnection.ts); uma versao antiga a recebe crua, e o Chromium ignora
 * atributo desconhecido.
 */
const GPU_MARK = "a=x-telinha-gpu:";
/** Os valores aceitos: o da marca vem da rede, so e comparado com estes. */
const MARK_CODECS: readonly VideoCodecName[] = ["h265", "av1", "h264"];

/** As m-sections do SDP, cada uma a partir da linha m= (a 1a parte e o cabecalho). Juntar de volta da o mesmo texto. */
const splitSections = (sdp: string) => sdp.split(/^(?=m=)/m);
const midOf = (section: string) => /^a=mid:(\S+)/m.exec(section)?.[1] ?? null;

/** Poe a marca nas m-sections de video `mids` (as em que enviamos). */
export function addGpuMarks(sdp: string, mids: ReadonlySet<string>, codec: VideoCodecName | null): string {
    if (!codec || !MARK_CODECS.includes(codec)) return sdp;
    return splitSections(sdp).map(s => s.startsWith("m=video") && mids.has(midOf(s) ?? "")
        ? s.replace(/^(a=mid:[^\r\n]*)(\r?\n)/m, (_, line, eol) => `${line}${eol}${GPU_MARK}${CODEC_RTP_NAME[codec]}${eol}`) : s).join("");
}

/** Le as marcas (mid → codec; so os valores de MARK_CODECS, so em m-section de video) e as tira do SDP. */
export function takeGpuMarks(sdp: string): { sdp: string; marks: Map<string, VideoCodecName>; } {
    const marks = new Map<string, VideoCodecName>();
    if (!sdp.includes(GPU_MARK)) return { sdp, marks };
    for (const section of splitSections(sdp)) {
        const mid = midOf(section);
        const value = section.split(/\r?\n/).find(l => l.startsWith(GPU_MARK))?.slice(GPU_MARK.length);
        const codec = MARK_CODECS.find(c => CODEC_RTP_NAME[c] === value);
        if (section.startsWith("m=video") && mid && codec) marks.set(mid, codec);
    }
    return { sdp: sdp.split(/(?<=\n)/).filter(l => !l.startsWith(GPU_MARK)).join(""), marks };
}

/** Os mids das m-sections de video do SDP. */
export function videoMidsOf(sdp: string): Set<string> {
    return new Set(splitSections(sdp).filter(s => s.startsWith("m=video")).map(midOf).filter((m): m is string => !!m));
}

function addVideoBitrate(lines: string[], startKbps: number, maxKbps: number): string | null {
    const params = `x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps}`;
    const touched: string[] = [];

    for (const map of parseRtpmaps(lines)) {
        if (NON_MEDIA_CODECS.test(map.name)) continue;
        const idx = fmtpIndex(lines, map.pt);
        if (idx >= 0) {
            if (lines[idx].includes("x-google-")) continue;
            lines[idx] += `;${params}`;
        } else {
            // a linha de rtpmap pode ter mudado de posicao por insercoes anteriores
            const at = lines.findIndex(l => l.startsWith(`a=rtpmap:${map.pt} `));
            lines.splice(at + 1, 0, `a=fmtp:${map.pt} ${params}`);
        }
        touched.push(map.name);
    }

    return touched.length ? `${params} em ${[...new Set(touched)].join("/")}` : null;
}

/** Opus estereo a ate 192 kbps (o padrao do Chromium e mono ~32 kbps, ruim para jogo/musica). */
function addOpusStereo(lines: string[]): string | null {
    const opus = parseRtpmaps(lines).find(m => /^opus$/i.test(m.name));
    if (!opus) return null;
    const idx = fmtpIndex(lines, opus.pt);
    const params = "stereo=1;sprop-stereo=1;maxaveragebitrate=192000";
    if (idx >= 0) {
        if (/stereo=/.test(lines[idx])) return null;
        lines[idx] += `;${params}`;
    } else {
        lines.splice(opus.line + 1, 0, `a=fmtp:${opus.pt} ${params}`);
    }
    return "opus estéreo 192 kbps";
}

/** Aplica o plano (codec e opus nas m-sections em que enviamos; banda em todas as de video). Lanca em SDP inesperado (quem chama cai para o original). */
export function mungeRemoteSdp(sdp: string, plan: RemoteSdpPlan): MungeResult {
    const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
    const head: string[] = [];
    const sections: string[][] = [];
    for (const line of sdp.split(eol)) {
        if (line.startsWith("m=")) sections.push([line]);
        else if (sections.length) sections[sections.length - 1].push(line);
        else head.push(line);
    }

    const changes: string[] = [];
    const notes: string[] = [];
    let missing: true | undefined;
    for (const lines of sections) {
        const kind = /^m=(\w+)/.exec(lines[0])?.[1];
        const mid = lines.find(l => l.startsWith("a=mid:"))?.slice(6).trim();
        if (!mid || /^m=\w+ 0 /.test(lines[0])) continue; // sem mid ou m-section rejeitada

        if (kind === "video") {
            if (plan.codec && plan.videoMids.has(mid)) {
                const pts = lines[0].split(" ").slice(3);
                const ours = plan.gpuOnly ? gpuPayloads(lines, pts, plan) : [];
                if (plan.gpuOnly && !ours.length) missing = true;
                // o que ele envia aqui e tem que continuar na lista; null = ele envia e nao disse em que: a oferta fica inteira
                let his: string[] | null = [];
                if (plan.offerMarks && remoteSends(lines)) {
                    const mark = plan.offerMarks.get(mid);
                    his = mark ? gpuPayloads(lines, pts, { codec: mark }) : null;
                }
                const c = ours.length && his ? keepOnly(lines, [...new Set([...ours, ...his])])
                    : reorderVideoCodecs(lines, plan.codec, plan.h264Profile, plan.h264Backup, notes);
                if (c) changes.push(`mid ${mid}: ${c}`);
            }
            if (plan.bitrate) {
                const b = addVideoBitrate(lines, plan.bitrate.startKbps, plan.bitrate.maxKbps);
                if (b) changes.push(`mid ${mid}: ${b}`);
            }
        } else if (kind === "audio" && plan.audioMids.has(mid)) {
            const a = addOpusStereo(lines);
            if (a) changes.push(`mid ${mid}: ${a}`);
        }
    }

    const result: Omit<MungeResult, "sdp"> = { changes, notes, ...(missing ? { missing } : {}) };
    return { sdp: changes.length ? [...head, ...sections.flat()].join(eol) : sdp, ...result };
}
