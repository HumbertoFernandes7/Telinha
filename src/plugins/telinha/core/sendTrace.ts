/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Registros para entender uma imagem que para, dos dois lados. So log: nada aqui decide nem mexe no envio, e uma excecao
// daqui nunca sai (guardStatsLog). Nenhuma chamada nova de getStats, getParameters ou setParameters: tudo vem da leitura que
// o tick ja faz, entao os tempos tem a precisao dela (1 s no envio, 2 s em quem assiste) e as linhas dizem "em até".
// - SendTrace, um por envio (streaming.ts): depois de cada troca (tamanho, fps, codec, faixa), quando a imagem nova saiu, ou
//   o aviso de que nao saiu; e a caixa-preta dos ultimos BOX_SAMPLES segundos, escrita so quando o envio para, e contido ou cai.
// - ArrivalTrace, um por transmissao assistida (viewing.ts): quando a imagem para de chegar e quando volta.

import { log, logThrottled } from "./log";
import { delta, num, ratio } from "./quality/stats";
import { coder, dec, formatDuration, guardStatsLog, join, opt, type ReceiverSample } from "./statsLog";

/** Segundos guardados de cada envio (uma leitura por tick). */
export const BOX_SAMPLES = 30;
/** Sem imagem nova ate este tempo depois de uma troca: o aviso. As leituras sao a cada ~1 s: a de "2 s" chega um pouco antes. */
export const NEW_IMAGE_MS = 1900;
/** Um envio parado por este tempo com a captura andando, sem ter sido contido (checkMuted age antes, em MUTED_MS). */
export const STOPPED_MS = 8000;
/** Quadros que ja estavam dentro do encoder na troca e ainda saem no tamanho velho. */
const OLD_FRAMES = 3;
/** Leituras seguidas sem resposta do getStats para dizer que ele parou de responder (a thread do WebRTC esta presa). */
const SILENT_READINGS = 3;
/** O setParameters que ainda nao voltou (a resposta dele espera o WebRTC). */
const NO_ANSWER = "sem resposta";
/** As leituras de uma linha da caixa-preta: com o comeco dela, cabe no registro em arquivo (protocol.ts → DIAG_MAX_LINE_CHARS). */
const BOX_LINE_CHARS = 800;
/**
 * Quem assiste: depois de uma parada registrada, as seguintes so contam por este tempo (uma que dura mais que ele sai). Dobra a
 * cada uma, ate GAP_QUIET_MAX_MS: uma tela que fica parada a noite toda nao enche o arquivo.
 */
export const GAP_QUIET_MS = 30_000;
export const GAP_QUIET_MAX_MS = 480_000;

/** As linhas deste modulo (os testes que conferem o log linha a linha as deixam de fora). */
export const TRACE_LINE_RE = /^(?:Imagem (?:p\/|de)|Caixa-preta p\/) /;

/** O que o tick leu do envio: as estatisticas cruas e o contador da captura (streaming.ts → capturedFrames). */
export interface SendReading {
    captured: number | null;
    /** outbound-rtp */
    out: any;
    /** candidate-pair em uso */
    pair: any;
    /** mimeType do codec em uso (codecId) */
    mime?: string;
    /** RTCPeerConnection.connectionState */
    state?: string;
}

/** Os parametros que um setParameters nosso vai aplicar (streaming.ts → applySenderParams). */
export interface SendParams {
    /** o texto do log, ex.: "720p 60 fps, até 12000 kbps (captura 1920x1080 ÷1.5 = 1280x720)" */
    text: string;
    level: string;
    /** motivo da ultima troca de degrau (quality/controller.ts → levelInfo) */
    why: string | null;
    /** tamanho codificado e da captura, ex.: "1280x720" */
    size: string;
    capture: string;
    fps: number;
    scale: number;
}

/** Uma leitura guardada na caixa-preta. */
interface Sample {
    at: number;
    captured: number | null;
    encoded: number;
    keys: number | null;
    bytes: number | null;
    packets: number | null;
    /** totalPacketSendDelay (s) */
    delay: number | null;
    targetKbps: number | null;
    estKbps: number | null;
    rttMs: number | null;
    size: string | null;
    scale: number | null;
    mime: string | null;
    encoder: string;
    limit: string | null;
    state: string | null;
}

/** Uma troca cuja imagem nova ainda nao foi vista. */
interface Pending {
    at: number;
    /** a ultima leitura antes dela */
    before: Sample;
    text: string;
    /** trocas anteriores que tambem ficaram sem imagem nova (at e before sao da 1a) */
    more: number;
    size?: string;
    mime?: string;
    /** os contadores da 1a leitura depois dela */
    first: { encoded: number; captured: number | null; } | null;
    told: boolean;
}

/** Quanto um contador andou; se ele recomecou (encoder ou faixa nova), o que ja conta desde entao. */
const grown = (a: number | null, b: number | null) => (a != null && b != null && b < a ? b : delta(a, b));

const ago = (now: number, at: number) => formatDuration(now - at);

/** captura, codificados, quadros-chave e kB entre duas leituras, ex.: "54 quadros da captura, 47 codificados, kf 1, 812 kB". */
function counts(a: Sample, b: Sample): string {
    return join([
        opt(grown(a.captured, b.captured), n => `${n} quadros da captura`),
        `${grown(a.encoded, b.encoded)} codificados`,
        opt(grown(a.keys, b.keys), n => `kf ${n}`),
        opt(grown(a.bytes, b.bytes), n => `${Math.round(n / 1000)} kB`)
    ], ", ");
}

/** O que so aparece na caixa-preta quando muda. */
const steady = (s: Sample) => [s.encoder || null, s.size, opt(s.scale, v => `÷${+v.toFixed(3)}`), opt(s.limit, l => `lim ${l}`), s.state];

/** Um segundo da caixa-preta, ex.: "-7s 57>57 kf1 3243/12000/18360 r32 f0 1920x1080 ÷1". */
function boxEntry(prev: Sample, cur: Sample, now: number, first: boolean): string {
    const was = first ? [] : steady(prev);
    const kbps = opt(grown(prev.bytes, cur.bytes), b => Math.round(b * 8 / Math.max(1, cur.at - prev.at)));
    return join([
        `${-Math.round((now - cur.at) / 1000) || 0}s`,
        `${grown(prev.captured, cur.captured) ?? "?"}>${grown(prev.encoded, cur.encoded)}`,
        opt(grown(prev.keys, cur.keys) || null, n => `kf${n}`),
        [kbps, cur.targetKbps, cur.estKbps].map(v => v ?? "?").join("/"),
        opt(cur.rttMs, v => `r${v}`),
        opt(ratio(delta(prev.delay, cur.delay), delta(prev.packets, cur.packets)), v => `f${Math.round(v * 1000)}`),
        ...steady(cur).filter((v, i) => v !== was[i])
    ]);
}

/** As entradas da caixa-preta em linhas de ate BOX_LINE_CHARS. */
function boxLines(entries: readonly string[]): string[] {
    const lines: string[] = [];
    for (const entry of entries) {
        const line = lines.at(-1);
        if (line !== undefined && line.length + entry.length + 3 <= BOX_LINE_CHARS) lines[lines.length - 1] = `${line} | ${entry}`;
        else lines.push(entry);
    }
    return lines;
}

/** Os registros de UM envio. `around`: o que esta em volta dele na hora da parada (streaming.ts → traceAround). */
export class SendTrace {
    /** as ultimas leituras; a 1a so serve de base para a conta da seguinte */
    private box: Sample[] = [];
    private pending: Pending | null = null;
    /** o ultimo setParameters nosso e no que deu, ex.: "levou 58 ms" */
    private lastSet: { at: number; text: string; result: string; } | null = null;
    /** os ultimos parametros aceitos */
    private applied: SendParams | null = null;
    private lastChange: { at: number; text: string; newMs: number | null; } | null = null;
    /** a ultima leitura em que o encoder tinha soltado quadro novo */
    private movedAt: number | null = null;
    /** sem quadro novo com a captura andando, desde quando (STOPPED_MS) */
    private still: { since: number; told: boolean; } | null = null;
    private unanswered = 0;

    constructor(private readonly label: () => string, private readonly around: () => string) { }

    /** O tick vai pedir as estatisticas deste envio. Sem resposta das anteriores, as checagens dele tambem nao rodam: so isto avisa. */
    ask() {
        guardStatsLog(() => {
            if (++this.unanswered === SILENT_READINGS + 1) this.stop(`as estatísticas não respondem há uns ${SILENT_READINGS} s`, true);
        });
    }

    /** A leitura do tick; null = o getStats respondeu, mas este envio ainda nao tem video la (o comeco, negociando). */
    read(r: SendReading | null) {
        guardStatsLog(() => {
            this.unanswered = 0;
            if (!r) return;
            const { out, pair } = r;
            const kbps = (v: unknown) => opt(num(v), n => Math.round(n / 1000));
            const cur: Sample = {
                at: performance.now(), captured: r.captured, encoded: num(out.framesEncoded) ?? 0, keys: num(out.keyFramesEncoded), bytes: num(out.bytesSent),
                packets: num(out.packetsSent), delay: num(out.totalPacketSendDelay), targetKbps: kbps(out.targetBitrate), estKbps: kbps(pair?.availableOutgoingBitrate),
                rttMs: opt(num(pair?.currentRoundTripTime), s => Math.round(s * 1000)), size: out.frameWidth && out.frameHeight ? `${out.frameWidth}x${out.frameHeight}` : null,
                scale: this.applied?.scale ?? null, mime: r.mime?.toLowerCase() ?? null, encoder: coder(r.mime ?? null, out.encoderImplementation || null, null),
                limit: out.qualityLimitationReason ?? null, state: r.state ?? null
            };
            const prev = this.box.at(-1);
            this.box.push(cur);
            if (this.box.length > BOX_SAMPLES + 1) this.box.shift();
            if (prev && cur.encoded !== prev.encoded) this.movedAt = cur.at;
            const seen = !!this.pending && this.judge(this.pending, cur);
            if (prev) this.watch(prev, cur, seen);
        });
    }

    /** Um setParameters nosso vai sair agora; devolve o que chamar com o resultado dele. */
    params(p: SendParams): ((ok: boolean) => void) | undefined {
        return guardStatsLog(() => {
            const { applied: old, lastChange } = this;
            const set = this.lastSet = { at: performance.now(), text: p.text, result: NO_ANSWER };
            const what = old && join([old.size !== p.size && `tamanho ${old.size} → ${p.size}`, old.fps !== p.fps && `${old.fps} → ${p.fps} fps`], ", ");
            if (old && what) {
                const why = old.level !== p.level ? join([`nível ${old.level} → ${p.level}`, p.why], ", ") : `a captura mudou de ${old.capture} para ${p.capture}`;
                this.arm(`${what}; ${why}`, old.size !== p.size ? { size: p.size } : {});
            }
            return (ok: boolean) => void guardStatsLog(() => {
                set.result = ok ? `levou ${Math.round(performance.now() - set.at)} ms` : "recusado";
                if (ok) this.applied = p;
                else if (what) {
                    this.pending = null;
                    this.lastChange = lastChange;
                }
            });
        });
    }

    /** Uma troca que ja foi feita: o codec (`mime`: o novo; `set`: por setParameters) ou a faixa. */
    changed(text: string, mime?: string, set = false) {
        guardStatsLog(() => {
            if (set) this.lastSet = { at: performance.now(), text, result: "aceito" };
            this.arm(text, mime ? { mime: mime.toLowerCase() } : {});
        });
    }

    /** "saindo", "parado há 5 s" ou sem leitura (o VP9 na mao sai da leitura do tick): para a parada de OUTRO envio. */
    flow(): string {
        const now = performance.now();
        const last = this.box.at(-1);
        if (!last || now - last.at > NEW_IMAGE_MS * 2) return "sem leitura agora";
        if (this.movedAt == null) return "sem quadro novo ainda";
        return now - this.movedAt <= NEW_IMAGE_MS ? "saindo" : `parado há ${ago(now, this.movedAt)}`;
    }

    /**
     * O envio parou, foi contido ou caiu (`what`): o que estava acontecendo e a caixa-preta, cada segundo escrito uma vez so.
     * Sem nada lido desde a ultima escrita (a mesma parada, vista por outra checagem; ou o envio nem comecou), so com `force`.
     */
    stop(what: string, force = false) {
        guardStatsLog(() => {
            const { box, lastSet: set, lastChange: change } = this;
            if (box.length < 2 && !force) return;
            const now = performance.now();
            this.box = box.slice(-1);
            log.warn(`Imagem p/ ${this.label()}: ${what} · ` + join([
                set && `último setParameters há ${ago(now, set.at)} (${set.text}; ${set.result})`,
                change ? `última troca há ${ago(now, change.at)} (${change.text}; ${change.newMs != null ? `imagem nova em até ${change.newMs} ms` : "a imagem nova não foi vista"})` : "nenhuma troca",
                this.around()
            ], " · "));
            const lines = boxLines(box.slice(1).map((s, i) => boxEntry(box[i], s, now, !i)));
            lines.forEach((line, i) => log.info(`Caixa-preta p/ ${this.label()} ${i + 1}/${lines.length}`
                + (i ? "" : " (captura>codificados, kf, enviado/alvo/estimado em kbps, r = rtt e f = fila em ms; o resto só quando muda)") + `: ${line}`));
        });
    }

    private arm(text: string, sees: { size?: string; mime?: string; }) {
        const at = performance.now();
        const before = this.box.at(-1);
        this.lastChange = { at, text, newMs: null };
        // nenhuma imagem saiu ainda: e o comeco do envio (checkStall), nao uma troca
        if (!before?.encoded) return;
        const old = this.pending;
        this.pending = { at: old?.at ?? at, before: old?.before ?? before, text, more: old ? old.more + 1 : 0, ...sees, first: null, told: old?.told ?? false };
    }

    /** O 1o quadro depois da troca ja saiu? `cur` = a leitura de agora. */
    private isNew(p: Pending, cur: Sample): boolean {
        const { before, first } = p;
        if (!cur.encoded || (p.mime && cur.mime !== p.mime)) return false;
        // o tamanho das estatisticas e o do ultimo quadro codificado: outro tamanho = um quadro novo. Sem mudar (o WebRTC ja
        // reduzia sozinho, ou a leitura nao diz): quadros saindo depois da 1a leitura tambem dizem que nada parou
        if (p.size && p.size !== before.size) return (cur.size != null && cur.size !== before.size) || (first != null && cur.encoded > first.encoded + OLD_FRAMES);
        // no resto nada diz qual quadro e novo: um contador que recomecou, mais quadros do que cabiam (a 75 fps) entre a leitura
        // de antes e a troca, ou mais do que na 1a leitura depois dela
        return cur.encoded < before.encoded || cur.encoded > before.encoded + Math.ceil((p.at - before.at) * 0.075) + 2
            || (first != null && cur.encoded > first.encoded);
    }

    /** Confere a troca pendente; true = a imagem nova saiu agora. */
    private judge(p: Pending, cur: Sample): boolean {
        const ms = Math.round(cur.at - p.at);
        const what = `${p.text}${p.more ? `; +${p.more} antes, também sem imagem nova` : ""}`;
        if (this.isNew(p, cur)) {
            this.pending = null;
            if (this.lastChange) this.lastChange.newMs = Math.round(cur.at - this.lastChange.at);
            const same = p.size && p.size !== p.before.size && cur.size === p.before.size;
            const line = `Imagem p/ ${this.label()}: nova em até ${ms} ms depois da troca (${what}): ${counts(p.before, cur)}${same ? `, ainda em ${cur.size ?? "tamanho não lido"}` : ""}`;
            // arrastando a borda da janela sao varias seguidas: as que deram certo nao enchem o arquivo
            if (p.told) log.info(line);
            else logThrottled(`trace-new:${this.label()}`, "info", line);
            return true;
        }
        const first = p.first ??= { encoded: cur.encoded, captured: cur.captured };
        // a captura sem quadro novo (tela parada, janela minimizada): o encoder nao tem o que soltar
        if (p.told || ms < NEW_IMAGE_MS || (first.captured != null && first.captured === cur.captured)) return false;
        p.told = true;
        log.warn(`Imagem p/ ${this.label()}: nada novo ${dec(ms / 1000)} s depois da troca (${what}): ` + join([
            counts(p.before, cur),
            this.lastSet?.result === NO_ANSWER && `setParameters ${NO_ANSWER}`,
            `alvo ${cur.targetKbps ?? "?"} est ${cur.estKbps ?? "?"} kbps`,
            opt(cur.rttMs, v => `rtt ${v} ms`),
            ...steady(cur)
        ], " · "));
        return false;
    }

    /** O encoder parado com a captura andando, com ou sem troca antes, quando nada mais age (checkMuted nao conta ali). */
    private watch(prev: Sample, cur: Sample, seen: boolean) {
        const { still } = this;
        if (!cur.encoded || cur.encoded !== prev.encoded) {
            if (still?.told && !seen) log.info(`Imagem p/ ${this.label()}: voltou a sair depois de ${ago(cur.at, still.since)} parado (${counts(prev, cur)})`);
            this.still = null;
            return;
        }
        // captura parada, ou sem contador, ou o WebRTC pausou o envio (alvo 0): nao diz nada do encoder; a conta recomeca
        if (cur.captured == null || cur.captured === prev.captured || cur.targetKbps === 0) {
            if (still) still.since = cur.at;
            return;
        }
        const s = this.still ??= { since: prev.at, told: false };
        if (s.told || cur.at - s.since < STOPPED_MS) return;
        s.told = true;
        this.stop(`parado há ${ago(cur.at, s.since)} com a captura andando, sem ser contido`);
    }
}

/** A chegada da imagem de UMA transmissao assistida, com a leitura de 2 s da tela (viewing.ts → sampleStats). */
export class ArrivalTrace {
    private prev: ReceiverSample | null = null;
    /** parada: `before` = a ultima leitura com quadro novo; `last` = a ultima sem */
    private gap: { before: ReceiverSample; last: ReceiverSample; told: boolean; } | null = null;
    private quietUntil = -Infinity;
    private quietMs = GAP_QUIET_MS;
    private skipped = 0;

    constructor(private readonly label: () => string) { }

    read(s: ReceiverSample) {
        guardStatsLog(() => {
            const { prev, gap } = this;
            this.prev = s;
            // antes do 1o quadro quem fala e o aviso de 45 s
            if (!prev?.framesDecoded) return;
            if (s.framesDecoded !== prev.framesDecoded) {
                this.gap = null;
                if (gap?.told) this.back(gap.before, gap.last, s);
                else if (gap) this.skipped++;
                return;
            }
            const g = this.gap ??= { before: prev, last: s, told: false };
            g.last = s;
            if (g.told || s.at < this.quietUntil) return;
            g.told = true;
            const frames = grown(g.before.log.framesReceived, s.log.framesReceived);
            const packets = grown(g.before.log.packetsReceived, s.log.packetsReceived);
            log.info(`Imagem de ${this.label()}: parou de chegar há pelo menos ${ago(s.at, g.before.at)} (estava em ${s.width}x${s.height}): ` + join([
                frames ? `chegaram ${frames} quadros e nenhum foi decodificado` : "nenhum quadro chegou",
                opt(packets, n => `${n} pacotes de vídeo`)
            ], ", ") + (this.skipped ? ` (+${this.skipped} paradas curtas antes, não registradas)` : ""));
            this.skipped = 0;
        });
    }

    private back(before: ReceiverSample, last: ReceiverSample, s: ReceiverSample) {
        this.quietUntil = s.at + this.quietMs;
        this.quietMs = Math.min(this.quietMs * 2, GAP_QUIET_MAX_MS);
        // o WebRTC mede o congelamento quando o quadro seguinte aparece; se nao mediu este, so o que as leituras dizem
        const froze = delta(before.log.freezeSeconds, s.log.freezeSeconds) ?? 0;
        const atLeast = (last.at - before.at) / 1000;
        const lasted = froze >= atLeast ? `${dec(froze)} s` : `${Math.round(atLeast)} a ${Math.round((s.at - before.at) / 1000)} s`;
        log.info(`Imagem de ${this.label()}: voltou depois de ${lasted} (antes ${before.width}x${before.height}, agora ${s.width}x${s.height})`);
    }
}
