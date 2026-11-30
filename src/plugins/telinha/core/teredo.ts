/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Teredo: o tunel IPv6-sobre-UDP do Windows (prefixo 2001:0000::/32, passando por servidores da Microsoft). Um amigo
// com fibra assistia a ~1,5-2,6 Mbps porque a conexao dele com o Telinha ia pelo Teredo. Por que o WebRTC escolhe esse
// caminho: o endereco Teredo e um candidato "host" (tipo 126), que vence os pares IPv4 "srflx" (tipo 100) na prioridade
// do ICE, mesmo com a precedencia de endereco do libwebrtc baixa para o Teredo (5 contra 30 do IPv4).
//
// Este modulo:
// - classifica enderecos (addressKind) e diz se o par de candidatos em uso passa pelo Teredo (pairTeredo), para o aviso
//   (session.ts), as linhas do log de estatisticas e o diagnostico. Nunca devolve nem loga o endereco, so o fato;
// - filtra candidatos ICE (TeredoFilter, usado pela RTCPeerConnection do Telinha, peerConnection.ts): um candidato pelo
//   Teredo so sai (o nosso) ou entra (o do outro lado) se nao houver outro caminho para o mesmo componente. O Trystero
//   manda os candidatos aos poucos (trickle); um candidato Teredo que chega antes de qualquer outro espera ate
//   TEREDO_HOLD_MS: se nesse tempo aparece um candidato direto, ele e descartado; senao, passa (sem outro caminho, o
//   Teredo e melhor que nada). Os SDPs (renegociacoes, reinicio do ICE) levam os candidatos ja coletados: filterSdp.
// - "outro caminho" e so a EXISTENCIA de um candidato direto, nao a prova de que ele funciona: com os dois PCs atras de
//   CGNAT (comum na fibra no Brasil) o par srflx x srflx falha e so o Teredo conectaria. Por isso o que ficou de fora e
//   guardado e o resgate (releaseDropped) devolve tudo se a conexao nao abrir TEREDO_RESCUE_MS depois do que vier primeiro:
//   o primeiro candidato posto de lado (onFirstDrop) ou o fim da coleta dos nossos candidatos (peerConnection.ts). Nao
//   depende so do fim da coleta: o adaptador de uma VPN overlay nao tem rota para a internet e o libwebrtc insiste no
//   STUN dele por ~40 s, entao a coleta so acabaria depois de o Trystero desistir da conexao. Depois do resgate o filtro desliga nessa conexao.
//
// Regra a mais, so para o lado remoto: se o IPv6 DESTE PC nesta conexao e so Teredo (nos nossos candidatos: algum Teredo
// e nenhum IPv6 global; ULA fc00::/7 e link-local nao contam), um IPv6 global do outro lado so e alcancado pelo nosso
// tunel, entao conta como Teredo tambem. Sem ela, o PC com Teredo continuaria formando o par (Teredo deste PC x IPv6 do
// amigo) e o filtro nao adiantaria.
//
// As VPNs overlay (Radmin, Hamachi, Tailscale; overlayName) recebem o mesmo tratamento do Teredo: baixa prioridade, fora
// enquanto houver outro caminho, de volta no resgate. Um par host x host dentro da VPN vence o srflx na prioridade do ICE
// e pode ser retransmitido por servidor da VPN ou ser lento, mesmo com os dois PCs na mesma rede ou com caminho direto.

import { logThrottled } from "./log";

/** "ipv6": IPv6 global; "ipv6-local": ULA (fc00::/7), link-local, site-local, loopback, IPv4 dentro do IPv6 (nao vai pela internet). */
export type AddressKind = "teredo" | "ipv4" | "ipv6" | "ipv6-local" | "unknown";

/** Qual lado do par em uso esta no Teredo. */
export type TeredoSide = "local" | "remote" | "both";

/** Texto do marcador nas linhas do log e no diagnostico (sem endereco). */
export const TEREDO_TEXT: Record<TeredoSide, string> = {
    local: "via Teredo (este PC)",
    remote: "via Teredo (o outro PC)",
    both: "via Teredo (os dois PCs)"
};

/** Candidato Teredo sem outro caminho conhecido espera isto por um candidato direto antes de passar. */
export const TEREDO_HOLD_MS = 2500;
/**
 * A conexao nao abriu ate isto depois de a coleta dos nossos candidatos acabar: os candidatos pelo Teredo que ficaram de
 * fora entram (o "outro caminho" nao funcionou). Antes dos 15 s em que o Trystero desiste do handshake.
 */
export const TEREDO_RESCUE_MS = 8000;

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HEXTET_RE = /^[0-9a-f]{1,4}$/;

/**
 * Tipo do endereco de um candidato. Nome mDNS (host oculto pelo Chromium: "<uuid>.local"), vazio ou invalido: "unknown"
 * (nao da para saber, nunca e tratado como Teredo).
 */
export function addressKind(address: unknown): AddressKind {
    if (typeof address !== "string") return "unknown";
    const a = address.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
    if (IPV4_RE.test(a)) return "ipv4";
    if (!a.includes(":")) return "unknown";
    const halves = a.split("::");
    if (halves.length > 2) return "unknown";
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    // IPv4 no fim (ex.: ::ffff:1.2.3.4) conta como dois grupos
    const last = tail.length ? tail : head;
    const v4Tail = last.length > 0 && IPV4_RE.test(last[last.length - 1]);
    if (v4Tail) last.pop();
    const groups = head.length + tail.length + (v4Tail ? 2 : 0);
    if (![...head, ...tail].every(g => HEXTET_RE.test(g))) return "unknown";
    if (halves.length === 1 ? groups !== 8 : groups > 7) return "unknown";
    // 2001:0000::/32: o 1o grupo e 2001 e o 2o e zero (escrito, ou comprimido em "2001::")
    const second = head.length > 1 ? head[1] : "0";
    if (head[0] === "2001" && parseInt(second, 16) === 0) return "teredo";
    // so 2000::/3 (unicast global) vai pela internet: ULA fc00::/7, link-local fe80::/10, "::1", "::ffff:..." nao
    const first = head.length ? parseInt(head[0], 16) : 0;
    return first >= 0x2000 && first <= 0x3fff ? "ipv6" : "ipv6-local";
}

/** VPNs de sobreposicao (overlay) que o Telinha reconhece pelo endereco do candidato. */
export type OverlayName = "Radmin" | "Hamachi" | "Tailscale";

/** Um par em uso que passa por uma VPN overlay: qual e o lado (o mesmo formato do Teredo). */
export interface PairOverlay {
    name: OverlayName;
    side: TeredoSide;
}

/** Os 8 grupos (numeros) de um IPv6 ja validado por addressKind; null se nao for IPv6 valido. */
function ipv6Groups(a: string): number[] | null {
    if (!a.includes(":")) return null;
    const halves = a.split("::");
    const part = (h: string) => (h ? h.split(":") : []);
    const toGroups = (items: string[]): number[] | null => {
        const out: number[] = [];
        for (let i = 0; i < items.length; i++) {
            if (IPV4_RE.test(items[i])) {
                if (i !== items.length - 1) return null;
                const o = items[i].split(".").map(Number);
                out.push(o[0] * 256 + o[1], o[2] * 256 + o[3]);
            } else out.push(parseInt(items[i], 16));
        }
        return out;
    };
    const head = toGroups(part(halves[0]));
    const tail = halves.length === 2 ? toGroups(part(halves[1])) : [];
    if (!head || !tail) return null;
    if (halves.length === 1) return head.length === 8 ? head : null;
    const fill = 8 - head.length - tail.length;
    return fill < 0 ? null : [...head, ...new Array<number>(fill).fill(0), ...tail];
}

/**
 * Nome da VPN overlay a que o endereco pertence, ou null. Radmin: 26.0.0.0/8 e fdfd::/96; Hamachi: 25.0.0.0/8 e
 * 2620:9b::/96; Tailscale: so o IPv6 fd7a:115c:a1e0::/48 (o 100.64/10 e o CGNAT de qualquer operadora, nao conta).
 * Nome mDNS, vazio ou invalido: null. Nunca devolve o endereco.
 */
export function overlayName(address: unknown): OverlayName | null {
    if (typeof address !== "string") return null;
    const a = address.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
    const kind = addressKind(a);
    if (kind === "ipv4") {
        const first = Number(a.split(".")[0]);
        return first === 26 ? "Radmin" : first === 25 ? "Hamachi" : null;
    }
    if (kind === "unknown") return null;
    const g = ipv6Groups(a);
    if (!g) return null;
    const low6 = g.slice(0, 6);
    if (low6[0] === 0xfdfd && low6.slice(1).every(x => x === 0)) return "Radmin";
    if (low6[0] === 0x2620 && low6[1] === 0x9b && low6.slice(2).every(x => x === 0)) return "Hamachi";
    if (g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0) return "Tailscale";
    return null;
}

/** Texto do marcador da VPN overlay nas linhas do log e no diagnostico (sem endereco). */
export const OVERLAY_SIDE_TEXT: Record<TeredoSide, string> = {
    local: "este PC",
    remote: "o outro PC",
    both: "os dois PCs"
};
export const overlayText = (o: PairOverlay): string => `via VPN ${o.name} (${OVERLAY_SIDE_TEXT[o.side]})`;

/** O lado do par no Teredo; null = nenhum (ou desconhecido). */
export function teredoSide(local: AddressKind, remote: AddressKind): TeredoSide | null {
    if (local === "teredo") return remote === "teredo" ? "both" : "local";
    return remote === "teredo" ? "remote" : null;
}

/** Endereco de uma estatistica de candidato (address; Chromium antigo: ip). */
const statsAddress = (c: any): unknown => c?.address ?? c?.ip;

/**
 * O par de candidatos em uso (o selectedCandidatePairId do transport; sem ele, o nomeado e bem-sucedido) de um
 * RTCStatsReport. null = ainda nenhum.
 */
export function selectedPair(report: RTCStatsReport): any {
    let pair: any = null;
    report.forEach((s: any) => {
        if (!pair && s.type === "transport" && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId) ?? null;
    });
    if (!pair) report.forEach((s: any) => {
        if (!pair && s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
    return pair;
}

/** O par `pair` (das estatisticas `report`) passa pelo Teredo? null = nao, ou nao da para saber. */
export function pairTeredo(report: RTCStatsReport, pair: any): TeredoSide | null {
    if (!pair) return null;
    return teredoSide(addressKind(statsAddress(report.get(pair.localCandidateId))), addressKind(statsAddress(report.get(pair.remoteCandidateId))));
}

/**
 * O par `pair` passa por uma VPN overlay? A VPN do par e a do lado local, se houver, senao a do remoto; o lado diz qual
 * PC esta nela ("both" so quando os dois estao na mesma VPN). null = nao, ou nao da para saber.
 */
export function pairOverlay(report: RTCStatsReport, pair: any): PairOverlay | null {
    if (!pair) return null;
    const local = overlayName(statsAddress(report.get(pair.localCandidateId)));
    const remote = overlayName(statsAddress(report.get(pair.remoteCandidateId)));
    if (local && remote) return local === remote ? { name: local, side: "both" } : { name: local, side: "local" };
    if (local) return { name: local, side: "local" };
    if (remote) return { name: remote, side: "remote" };
    return null;
}

/**
 * Familia do IP do par `pair`: a do candidato local; se ele for desconhecido (nome mDNS, vazio), a do remoto. Teredo e
 * IPv6 local contam como IPv6. null = os dois desconhecidos, ou sem par. Nunca devolve o endereco.
 */
export function pairFamily(report: RTCStatsReport, pair: any): "IPv4" | "IPv6" | null {
    if (!pair) return null;
    let kind = addressKind(statsAddress(report.get(pair.localCandidateId)));
    if (kind === "unknown") kind = addressKind(statsAddress(report.get(pair.remoteCandidateId)));
    return kind === "ipv4" ? "IPv4" : kind === "unknown" ? null : "IPv6";
}

// #region filtro de candidatos

/** Partes de uma linha de candidato ("candidate:..." ou "a=candidate:...") que o filtro usa. */
export interface ParsedCandidate {
    component: string;
    kind: AddressKind;
    /** VPN overlay do endereco (Radmin/Hamachi/Tailscale), se for de uma */
    overlay: OverlayName | null;
}

/** "candidate:<fundacao> <componente> <transporte> <prioridade> <endereco> <porta> typ <tipo> ..." */
export function parseCandidate(line: unknown): ParsedCandidate | null {
    if (typeof line !== "string") return null;
    const parts = line.trim().replace(/^a=/, "").split(/\s+/);
    if (!/^candidate:/.test(parts[0]) || parts.length < 8) return null;
    return { component: parts[1], kind: addressKind(parts[4]), overlay: overlayName(parts[4]) };
}

type Side = "local" | "remote";
type Route = "low" | "direct" | "unknown";
/** Por que um candidato e de baixa prioridade: o Teredo ou o nome da VPN overlay (so para o log). */
type LowTag = "Teredo" | OverlayName;

interface Held<T> {
    /** os segurados e o texto de cada um (para o resgate) */
    items: { item: T; candidate: string; tag: LowTag; }[];
    /** para onde os segurados vao quando passam */
    pass: (item: T) => void;
    timer: ReturnType<typeof setTimeout>;
}

class SideState<T> {
    /** chaves (ufrag|mid|componente) com algum candidato direto ja visto */
    readonly direct = new Set<string>();
    readonly held = new Map<string, Held<T>>();
}

const keyOf = (ufrag: string | null | undefined, mid: string | number | null | undefined, component: string) => `${ufrag ?? ""}|${mid ?? ""}|${component}`;

/** Um candidato que ficou de fora, e por onde ele entra se o resgate precisar. */
interface Dropped {
    item: unknown;
    pass: (item: any) => void;
}

/**
 * Filtro de candidatos de UMA RTCPeerConnection (ver o topo). `label()`: nome do peer para o log (uma linha por conexao
 * e lado, sem enderecos).
 */
export class TeredoFilter {
    private readonly local = new SideState<RTCPeerConnectionIceEvent>();
    private readonly remote = new SideState<RTCIceCandidateInit>();
    /** o IPv6 deste PC visto nos nossos candidatos desta conexao */
    private readonly ipv6 = { teredo: false, global: false };
    /** o que ficou de fora, para o resgate; `seen`: lado|candidato (o mesmo pelo trickle e pelo SDP entra uma vez) */
    private readonly dropped: Dropped[] = [];
    private readonly seen = new Set<string>();
    /** o resgate ja aconteceu: nesta conexao tudo passa */
    private off = false;
    private readonly id = Math.random().toString(36).slice(2, 10);

    /** onFirstDrop acontece uma vez, quando o primeiro candidato e posto de lado (nunca depois do resgate) */
    private firstDropDone = false;

    constructor(private readonly label: () => string, private readonly onFirstDrop?: () => void) { }

    /** O IPv6 deste PC nesta conexao e so Teredo (algum candidato nosso no Teredo e nenhum IPv6 global). */
    ipv6OnlyTeredo(): boolean {
        return this.ipv6.teredo && !this.ipv6.global;
    }

    /** Algum candidato ficou de fora (o resgate tem o que devolver). */
    hasDropped(): boolean {
        return this.dropped.length > 0;
    }

    /**
     * Resgate: a conexao nao abriu sem o Teredo. Devolve tudo o que ficou de fora (e o que ainda espera) por onde cada um
     * entraria, e desliga o filtro nesta conexao. Quantos candidatos voltaram.
     */
    releaseDropped(): number {
        this.off = true;
        this.releaseAll(this.local);
        this.releaseAll(this.remote);
        const items = this.dropped.splice(0);
        for (const d of items) d.pass(d.item);
        return items.length;
    }

    /** Candidato nosso (onicecandidate): `emit` agora, depois (segurado) ou nunca (descartado). null = fim da coleta. */
    localCandidate(event: RTCPeerConnectionIceEvent, emit: (event: RTCPeerConnectionIceEvent) => void) {
        const c = event.candidate;
        if (!c) {
            this.releaseAll(this.local);
            emit(event);
            return;
        }
        const parsed = parseCandidate(c.candidate);
        if (!parsed) return emit(event);
        this.learn(parsed.kind, parsed.overlay);
        const route = this.routeOf("local", parsed.kind, parsed.overlay);
        this.route("local", this.local, keyOf(c.usernameFragment, c.sdpMid ?? c.sdpMLineIndex, parsed.component), route, this.tagOf(parsed.overlay), event, emit, c.candidate);
    }

    /** Candidato do outro lado (addIceCandidate): `add` agora, depois ou nunca. */
    remoteCandidate(init: RTCIceCandidateInit, add: (init: RTCIceCandidateInit) => void) {
        const parsed = parseCandidate(init.candidate);
        if (!parsed) return add(init);
        const route = this.routeOf("remote", parsed.kind, parsed.overlay);
        this.route("remote", this.remote, keyOf(init.usernameFragment, init.sdpMid ?? init.sdpMLineIndex, parsed.component), route, this.tagOf(parsed.overlay), init, add, init.candidate!);
    }

    /**
     * Tira do SDP (`side`: o nosso, que vai para o outro lado, ou o recebido) as linhas de candidato pelo Teredo cujo
     * componente tem outro caminho (no proprio SDP ou ja visto por trickle). Os candidatos diretos do SDP passam a contar
     * para os que chegarem depois. `rescue`: por onde uma linha tirada entra se o resgate precisar (o lado remoto; os
     * nossos ja foram guardados quando sairam pelo trickle). Devolve o mesmo texto quando nada sai.
     */
    filterSdp(sdp: string, side: Side, rescue?: (init: RTCIceCandidateInit) => void): string {
        if (this.off) return sdp;
        const state = side === "local" ? this.local : this.remote;
        const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
        const lines = sdp.split(eol);
        const sessionUfrag = ufragIn(lines.slice(0, Math.max(0, lines.findIndex(l => l.startsWith("m=")))));
        // m-sections: [inicio, fim)
        const starts = lines.map((l, i) => (l.startsWith("m=") ? i : -1)).filter(i => i >= 0);
        const drop = new Map<number, { init: RTCIceCandidateInit; tag: LowTag; }>();
        starts.forEach((start, n) => {
            const section = lines.slice(start, starts[n + 1] ?? lines.length);
            const ufrag = ufragIn(section) ?? sessionUfrag;
            const mid = section.find(l => l.startsWith("a=mid:"))?.slice(6).trim();
            const low: { at: number; key: string; init: RTCIceCandidateInit; tag: LowTag; }[] = [];
            section.forEach((line, i) => {
                const parsed = parseCandidate(line);
                if (!parsed) return;
                if (side === "local") this.learn(parsed.kind, parsed.overlay);
                const key = keyOf(ufrag, mid, parsed.component);
                const route = this.routeOf(side, parsed.kind, parsed.overlay);
                if (route === "direct") state.direct.add(key);
                else if (route === "low") low.push({ at: start + i, key, init: { candidate: line.slice(2), sdpMid: mid, usernameFragment: ufrag }, tag: this.tagOf(parsed.overlay) });
            });
            for (const t of low) if (state.direct.has(t.key)) drop.set(t.at, { init: t.init, tag: t.tag });
        });
        if (!drop.size) return sdp;
        if (rescue) for (const d of drop.values()) this.keep(side, d.init.candidate!, d.init, rescue);
        this.noteTags(side, [...drop.values()].map(d => d.tag));
        return lines.filter((_, i) => !drop.has(i)).join(eol);
    }

    private learn(kind: AddressKind, overlay: OverlayName | null) {
        // o IPv6 de uma VPN overlay (ex.: 2620:9b:: do Hamachi, "global" para o addressKind) nao e o IPv6 real deste PC
        if (overlay) return;
        if (kind === "teredo") this.ipv6.teredo = true;
        else if (kind === "ipv6") this.ipv6.global = true;
    }

    /** O caminho de um candidato: baixa prioridade (VPN overlay ou Teredo), direto (IPv4 ou IPv6) ou desconhecido (mDNS). */
    private routeOf(side: Side, kind: AddressKind, overlay: OverlayName | null): Route {
        if (overlay) return "low";
        if (kind === "teredo") return "low";
        if (kind === "unknown") return "unknown";
        // regra do lado remoto: com o IPv6 deste PC so no Teredo, o IPv6 global do outro lado so e alcancado por ele
        return side === "remote" && kind === "ipv6" && this.ipv6OnlyTeredo() ? "low" : "direct";
    }

    /** O motivo (para o log) de um candidato de baixa prioridade: a VPN, ou o Teredo (inclusive a regra do IPv6 remoto). */
    private tagOf(overlay: OverlayName | null): LowTag {
        return overlay ?? "Teredo";
    }

    /** Guarda um candidato que ficou de fora para o resgate (uma vez por lado e candidato). */
    private keep(side: Side, candidate: string, item: unknown, pass: (item: any) => void) {
        const key = `${side}|${candidate}`;
        if (this.seen.has(key)) return;
        this.seen.add(key);
        this.dropped.push({ item, pass });
        if (!this.firstDropDone && !this.off) {
            this.firstDropDone = true;
            this.onFirstDrop?.();
        }
    }

    private route<T>(side: Side, state: SideState<T>, key: string, route: Route, tag: LowTag, item: T, pass: (item: T) => void, candidate: string) {
        if (this.off || route === "unknown") return pass(item);
        if (route === "direct") {
            state.direct.add(key);
            const held = state.held.get(key);
            if (held) {
                clearTimeout(held.timer);
                state.held.delete(key);
                for (const h of held.items) this.keep(side, h.candidate, h.item, held.pass);
                this.noteTags(side, held.items.map(h => h.tag));
            }
            return pass(item);
        }
        if (state.direct.has(key)) {
            this.keep(side, candidate, item, pass);
            return this.noteTags(side, [tag]);
        }
        const held = state.held.get(key);
        if (held) {
            held.items.push({ item, candidate, tag });
            return;
        }
        state.held.set(key, { items: [{ item, candidate, tag }], pass, timer: setTimeout(() => this.release(state, key), TEREDO_HOLD_MS) });
    }

    /** Segurado sem candidato direto ate o fim da espera (ou da coleta): passa (o Teredo e o unico caminho conhecido). */
    private release<T>(state: SideState<T>, key: string) {
        // a espera e cancelada sempre que a chave sai de `held`: aqui ela ainda esta la
        const held = state.held.get(key)!;
        clearTimeout(held.timer);
        state.held.delete(key);
        for (const h of held.items) held.pass(h.item);
    }

    /** Fim da coleta dos nossos candidatos (ou o resgate): o que estava segurado passa agora. */
    private releaseAll<T>(state: SideState<T>) {
        for (const key of [...state.held.keys()]) this.release(state, key);
    }

    /** Um aviso por lado e motivo (Teredo, ou cada VPN): um nao engole o outro. */
    private noteTags(side: Side, tags: LowTag[]) {
        for (const tag of new Set(tags)) this.noteDropped(side, tag, tags.filter(t => t === tag).length);
    }

    private noteDropped(side: Side, tag: LowTag, count: number) {
        const via = tag === "Teredo" ? "pelo Teredo" : `pela VPN ${tag}`;
        logThrottled(`teredo-drop:${this.id}:${side}:${tag}`, "info", `${this.label()}: ${count === 1 ? "um candidato" : `${count} candidatos`} `
            + `${side === "local" ? "deste PC" : "do outro PC"} ${via} deixado${count === 1 ? "" : "s"} de fora (há outro caminho, mais rápido)`, 60_000);
    }
}

/** a=ice-ufrag de um trecho do SDP. */
function ufragIn(lines: string[]): string | null {
    return lines.find(l => l.startsWith("a=ice-ufrag:"))?.slice(12).trim() ?? null;
}

// #endregion
