/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do codec de envio (core/codec.ts + a ordem dos codecs no SDP remoto, core/sdp.ts): sonda de H.264 por hardware
// por perfil, chooseCodec, ordem das variantes e a checagem do encoder no ar. RTCRtpSender/RTCRtpReceiver e
// navigator.mediaCapabilities sao falsos em globalThis. Nao entra no build (nada importa este arquivo).
// Rodar:  pnpm test:file src/plugins/telinha/core/codec.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
    applyCodecPreferences, chooseCodec, type CodecDecision, describeLocalCaps, type EncoderReport, getLocalCaps, h264Candidates, h264HwAcceptsSize, h264Unavailable, hwOnlyWanted,
    isForeignEncoder, isOffHardwareAv1, isOffHardwareH265, isSoftwareH264, isTransientSoftwareH264, type LocalCodecCaps, measureLocalCaps, noteH264Fallback, pickNegotiatedCodec, probeLocalCaps,
    setH264HighProbeOk, softwareFallback, sortCodecs, whyNoHigh, whyNoHwOnlyHere
} from "./codec";
import { h264ProfileLevelId, h264Rank, mungeRemoteSdp, setGpuOnlyListForTests } from "./sdp";

type Codec = RTCRtpCodec;

const h264 = (mode: 0 | 1, profile: string): Codec => ({
    mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: `level-asymmetry-allowed=1;packetization-mode=${mode};profile-level-id=${profile}`
});
const plain = (name: string, fmtp?: string): Codec => ({ mimeType: `video/${name}`, clockRate: 90000, ...(fmtp ? { sdpFmtpLine: fmtp } : {}) });

/** Como o Chromium 152 lista as capacidades de video (rtx/red/ulpfec sem fmtp). */
const CHROMIUM_CAPS: Codec[] = [
    h264(1, "42001f"), plain("rtx"), plain("VP8"), h264(0, "42001f"), h264(1, "42e01f"), h264(0, "42e01f"),
    h264(1, "4d001f"), h264(0, "4d001f"), plain("AV1", "level-idx=5;profile=0;tier=0"), plain("VP9", "profile-id=0"),
    plain("VP9", "profile-id=2"), h264(1, "640032"), h264(0, "640032"), plain("H265", "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST"),
    plain("red"), plain("ulpfec")
];

const g = globalThis as any;

function setCaps(sender: Codec[] | null, receiver: Codec[] | null = sender) {
    const api = (codecs: Codec[] | null) => (codecs ? { getCapabilities: (kind: string) => (kind === "video" ? { codecs, headerExtensions: [] } : null) } : undefined);
    g.RTCRtpSender = api(sender);
    g.RTCRtpReceiver = api(receiver);
}

interface FakeMc {
    /** perfis (profile-level-id) que o falso diz serem por hardware com packetization-mode=1; "h265" = o H.265, "av1" = o AV1 */
    encode?: string[];
    decode?: string[];
    /** perfis cuja consulta nunca responde */
    hang?: string[];
    /** perfis cuja consulta lanca */
    throws?: string[];
}

interface ProbeCall {
    kind: "encodingInfo" | "decodingInfo";
    config: any;
    profile: string | null;
}

/** navigator.mediaCapabilities falso; devolve a lista de consultas feitas. */
function setMediaCapabilities(fake: FakeMc | null): ProbeCall[] {
    const calls: ProbeCall[] = [];
    const answer = (kind: ProbeCall["kind"], hw: string[]) => (config: any) => {
        const { contentType } = config.video as { contentType: string; };
        // H.265/AV1: "h265"/"av1" nas listas do falso (o fmtp deles nao tem profile-level-id)
        const profile = /^video\/H265;/i.test(contentType) ? "h265" : /^video\/AV1;/i.test(contentType) ? "av1" : h264ProfileLevelId(contentType);
        calls.push({ kind, config, profile });
        if (profile && fake?.throws?.includes(profile)) throw new TypeError("configuração inválida");
        if (profile && fake?.hang?.includes(profile)) return new Promise(() => { });
        const powerEfficient = !!profile && hw.includes(profile) && (profile === "h265" || profile === "av1" || /packetization-mode=1/.test(contentType));
        return Promise.resolve({ supported: true, smooth: true, powerEfficient });
    };
    const mediaCapabilities = fake ? { encodingInfo: answer("encodingInfo", fake.encode ?? []), decodingInfo: answer("decodingInfo", fake.decode ?? []) } : undefined;
    Object.defineProperty(globalThis, "navigator", { value: { mediaCapabilities }, configurable: true, writable: true });
    return calls;
}

/** RTX 3070 (spike): codifica por hardware em 42001f, 4d001f e 640032 (packetization-mode=1); decodifica tudo. */
const RTX_3070: FakeMc = { encode: ["42001f", "4d001f", "640032"], decode: ["42001f", "42e01f", "4d001f", "640032"] };

const FAST = { callMs: 40, totalMs: 1000 };

const encodeCalls = (calls: ProbeCall[]) => calls.filter(c => c.kind === "encodingInfo");

function caps(over: Partial<LocalCodecCaps> = {}): LocalCodecCaps {
    return {
        h264HwDecode: true, h264HwEncode: true, h264HwProfile: "42001f", h264HighHwDecode: false, h264HighHwProfile: null, h264HighProbeOk: false,
        sendable: new Set(["h264", "vp8", "vp9", "av1"]), ...over
    };
}

describe("sonda de H.264 por hardware, por perfil", () => {
    test("RTX 3070: 42001f por hardware (o primeiro packetization-mode=1 da lista); a sonda para nele", async () => {
        setCaps(CHROMIUM_CAPS);
        const calls = setMediaCapabilities(RTX_3070);
        const local = await measureLocalCaps(FAST);
        assert.equal(local.h264HwEncode, true);
        assert.equal(local.h264HwProfile, "42001f");
        assert.equal(local.h264HwDecode, true);
        assert.deepEqual([...local.sendable].sort(), ["av1", "h264", "h265", "vp8", "vp9"]);
        assert.equal(local.h264HighHwProfile, "640032", "o High (no nivel que o Chromium lista) tambem por hardware");
        assert.equal(local.h264HighHwDecode, true);
        assert.equal(local.h264HighProbeOk, false, "a medicao nunca diz que a sonda do High passou");
        const enc = encodeCalls(calls);
        assert.deepEqual(enc.map(c => c.profile), ["42001f", "640032", "h265", "av1"], "a lista para no 42001f; o High, o H.265 e o AV1 sao consultas a parte, em paralelo");
        assert.equal(local.h265HwFmtp, null, "este falso nao diz que o H.265 e por hardware");
        assert.equal(local.av1HwFmtp, null, "nem que o AV1 e (a RTX 3070 nao codifica AV1)");
        assert.deepEqual(enc[0].config, {
            type: "webrtc",
            video: { contentType: "video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f", width: 1920, height: 1080, bitrate: 8e6, framerate: 60 }
        });
    });

    test("so 42001f por hardware, lista com 42e01f primeiro: pula o 42e01f", async () => {
        setCaps([h264(1, "42e01f"), h264(0, "42e01f"), h264(0, "42001f"), h264(1, "42001f"), plain("VP9", "profile-id=0")]);
        const calls = setMediaCapabilities({ encode: ["42001f"], decode: ["42001f"] });
        const local = await measureLocalCaps(FAST);
        assert.equal(local.h264HwProfile, "42001f");
        assert.deepEqual(encodeCalls(calls).map(c => c.profile), ["42e01f", "42001f"]);
    });

    test("hardware so no High: percorre os packetization-mode=1 em ordem e nunca consulta packetization-mode=0", async () => {
        setCaps(CHROMIUM_CAPS);
        const calls = setMediaCapabilities({ encode: ["640032"], decode: [] });
        const local = await measureLocalCaps(FAST);
        assert.equal(local.h264HwProfile, "640032");
        assert.equal(local.h264HighHwProfile, "640032");
        assert.equal(local.h264HwDecode, false);
        // a lista inteira em ordem (42001f, 42e01f, 4d001f, 640032) e, em paralelo, a consulta so do High (a 2a), a do H.265 e a do AV1
        assert.deepEqual(encodeCalls(calls).map(c => c.profile), ["42001f", "640032", "h265", "av1", "42e01f", "4d001f", "640032"]);
        for (const c of calls.filter(c => c.profile !== "h265" && c.profile !== "av1")) assert.match(c.config.video.contentType, /packetization-mode=1/);
    });

    test("nenhum perfil por hardware: codifica nao, perfil null", async () => {
        setCaps(CHROMIUM_CAPS);
        const calls = setMediaCapabilities({ encode: [], decode: ["42001f"] });
        const local = await measureLocalCaps(FAST);
        assert.equal(local.h264HwEncode, false);
        assert.equal(local.h264HwProfile, null);
        assert.equal(local.h264HwDecode, true);
        assert.equal(encodeCalls(calls).length, 7, "os 4 perfis, a consulta do High, a do H.265 e a do AV1");
        assert.equal(local.h264HighHwProfile, null);
        assert.match(describeLocalCaps(local), /codifica: não; envia: .*; H\.264 High por hardware — decodifica: não, codifica: não; H\.265 por hardware — decodifica: não, codifica: não$/);
    });

    test("consulta que nao responde conta como nao (timeout por consulta) e a sonda segue", async () => {
        setCaps(CHROMIUM_CAPS);
        setMediaCapabilities({ ...RTX_3070, hang: ["42001f"] });
        const started = Date.now();
        const local = await measureLocalCaps(FAST);
        assert.equal(local.h264HwProfile, "4d001f");
        assert.ok(Date.now() - started < 600, "uma consulta travada custa so callMs");
        assert.ok(!local.measureInconclusive, "a placa respondeu num perfil seguinte: a medicao e clara");
    });

    test("encoder que nao responde ou lanca sem nenhum perfil pela placa: medicao inconclusiva (whyNoGpuSendHere nao bloqueia)", async () => {
        setCaps(CHROMIUM_CAPS);
        setMediaCapabilities({ ...RTX_3070, hang: ["h265"] });
        let local = await measureLocalCaps(FAST);
        assert.equal(local.measureInconclusive, true, "o H.265 nao respondeu");
        assert.match(describeLocalCaps(local), /; medição dos encoders incompleta \(alguma consulta não respondeu a tempo\)$/);
        setMediaCapabilities({ ...RTX_3070, throws: ["av1"] });
        local = await measureLocalCaps(FAST);
        assert.equal(local.measureInconclusive, true, "o AV1 lancou");
        // so os encoders contam: um decodificador travado nao muda nada
        setMediaCapabilities({ encode: [], decode: [], hang: [] });
        local = await measureLocalCaps(FAST);
        assert.ok(!local.measureInconclusive, "todos responderam nao: clara");
        assert.doesNotMatch(describeLocalCaps(local), /incompleta/);
    });

    test("teto da sonda inteira: tudo travado termina em totalMs, sem hardware", async () => {
        setCaps(CHROMIUM_CAPS);
        const calls = setMediaCapabilities({ hang: ["42001f", "42e01f", "4d001f", "640032", "h265", "av1"] });
        const started = Date.now();
        const local = await measureLocalCaps({ callMs: 60, totalMs: 100 });
        const elapsed = Date.now() - started;
        assert.equal(local.h264HwEncode, false);
        assert.equal(local.h264HwDecode, false);
        assert.ok(elapsed < 500, `demorou ${elapsed} ms`);
        assert.ok(encodeCalls(calls).length <= 5, "parou antes de consultar todos os perfis (2 da lista + a do High + a do H.265 + a do AV1, em paralelo)");
        assert.equal(local.h264HighHwProfile, null);
        assert.equal(local.measureInconclusive, true, "nada respondeu: nao da para dizer que este PC nao tem a placa");
    });

    test("consulta que lanca conta como nao", async () => {
        setCaps(CHROMIUM_CAPS);
        setMediaCapabilities({ ...RTX_3070, throws: ["42001f"] });
        const local = await measureLocalCaps(FAST);
        assert.equal(local.h264HwProfile, "4d001f");
    });

    test("sem mediaCapabilities ou sem RTCRtpSender: tudo nao", async () => {
        setCaps(CHROMIUM_CAPS);
        setMediaCapabilities(null);
        assert.deepEqual({ ...(await measureLocalCaps(FAST)), sendable: null }, {
            h264HwDecode: false, h264HwEncode: false, h264HwProfile: null, h264HighHwDecode: false, h264HighHwProfile: null, h264HighProbeOk: false,
            h265HwDecode: false, h265HwFmtp: null, h265ProbeOk: false, av1HwDecode: false, av1HwFmtp: null, av1ProbeOk: false, sendable: null
        });
        setCaps(null);
        setMediaCapabilities(RTX_3070);
        const local = await measureLocalCaps(FAST);
        assert.equal(local.h264HwEncode, false);
        assert.equal(local.sendable.size, 0);
    });

    test("decodifica: uma consulta, no primeiro packetization-mode=1 do RECEIVER", async () => {
        setCaps(CHROMIUM_CAPS, [h264(0, "42e01f"), h264(1, "4d001f"), h264(1, "42001f")]);
        const calls = setMediaCapabilities({ decode: ["4d001f"] });
        const local = await measureLocalCaps(FAST);
        const dec = calls.filter(c => c.kind === "decodingInfo");
        assert.deepEqual(dec.map(c => c.profile), ["4d001f"]);
        assert.equal(dec[0].config.type, "webrtc");
        assert.equal(local.h264HwDecode, true);
    });

    test("h264Candidates: um fmtp por perfil, so packetization-mode=1, na ordem", () => {
        assert.deepEqual(h264Candidates([...CHROMIUM_CAPS, h264(1, "42001f")]).map(f => h264ProfileLevelId(f)), ["42001f", "42e01f", "4d001f", "640032"]);
    });

    test("linha de log com o perfil", () => {
        assert.equal(
            describeLocalCaps(caps({ sendable: new Set(["h264", "vp9"]) })),
            "Capacidades locais: H.264 por hardware — decodifica: sim, codifica: sim (perfil 42001f); envia: h264, vp9; H.264 High por hardware — decodifica: não, codifica: não"
        );
        assert.equal(
            describeLocalCaps(caps({ sendable: new Set(["h264"]), h264HighHwDecode: true, h264HighHwProfile: "640032" })),
            "Capacidades locais: H.264 por hardware — decodifica: sim, codifica: sim (perfil 42001f); envia: h264; H.264 High por hardware — decodifica: sim, codifica: sim (perfil 640032)"
        );
    });
});

describe("chooseCodec", () => {
    const HW = { h264HwDecode: true };
    const NO_HW = { h264HwDecode: false };

    test("automatico", () => {
        const both = chooseCodec(HW, "auto", caps());
        assert.equal(both.codec, "h264");
        assert.equal(both.h264Profile, "42001f");
        assert.equal(both.reason, "automático: H.264 por hardware nos dois lados (perfil 42001f; High não: este PC não codifica High por hardware)");
        assert.equal("h264Backup" in both, false, "Baseline: sem reserva (a mesma decisao de antes)");

        // espectador sem H.264 na placa + este PC codifica H.264 na placa: Baseline da placa (decodificar por software e leve; VP9 por software satura a CPU daqui)
        const swViewer = { codec: "h264", h264Profile: "42001f", reason: "automático: o espectador decodifica H.264 por software e este PC codifica H.264 na placa (perfil 42001f)" };
        assert.deepEqual(chooseCodec(NO_HW, "auto", caps()), swViewer);
        assert.equal(chooseCodec(undefined, "auto", caps()).codec, "h264", "sem presenca: nao decodifica na placa, mesma regra");
        // mesmo espectador, este PC sem H.264 na placa: VP9
        assert.deepEqual(chooseCodec(NO_HW, "auto", caps({ h264HwEncode: false, h264HwProfile: null })), { codec: "vp9", reason: "automático: este PC não codifica H.264 por hardware → VP9" });
        // H.264 da placa desligado na sessao (queda/travou): VP9 tambem para este espectador
        assert.equal(chooseCodec(NO_HW, "auto", caps({ h264HwEncode: false })).codec, "vp9");
        assert.equal(chooseCodec(NO_HW, "auto", caps({ sendable: new Set(["vp8", "vp9"]) })).codec, "vp9", "este cliente nao envia H.264");
        assert.deepEqual(chooseCodec(HW, "auto", caps({ h264HwEncode: false, h264HwProfile: null })), { codec: "vp9", reason: "automático: este PC não codifica H.264 por hardware → VP9" });
        // perfil achado, mas o encoder caiu para software no ar (h264HwEncode desligado)
        assert.equal(chooseCodec(HW, "auto", caps({ h264HwEncode: false })).codec, "vp9");
        assert.equal(chooseCodec(HW, "auto", caps({ sendable: new Set(["vp8", "vp9"]) })).codec, "vp9");
        assert.deepEqual(chooseCodec(NO_HW, "auto", caps({ h264HwEncode: false, sendable: new Set(["h264", "vp8"]) })).codec, "vp8");
        // sendable vazio = desconhecido: nao bloqueia
        assert.equal(chooseCodec(HW, "auto", caps({ sendable: new Set() })).codec, "h264");
    });

    test("fixado nas configuracoes", () => {
        assert.deepEqual(chooseCodec(NO_HW, "h264", caps()), { codec: "h264", h264Profile: "42001f", reason: "fixado nas configurações" });
        assert.deepEqual(chooseCodec(NO_HW, "h264", caps({ h264HwEncode: false, h264HwProfile: null })), { codec: "h264", h264Profile: null, reason: "fixado nas configurações" });
        // AV1 fixado sem o AV1 da placa (codec.av1.test.ts): o automatico, nunca o AV1 por software
        assert.deepEqual(chooseCodec(HW, "av1", caps({ av1HwFeature: true })), {
            codec: "h264", h264Profile: "42001f",
            reason: "AV1 fixado nas configurações, mas este PC não codifica AV1 por hardware (só placas RTX 40/50, Radeon RX 7000, Intel Arc ou mais novas) → automático: "
                + "H.264 por hardware nos dois lados (perfil 42001f; High não: este PC não codifica High por hardware)"
        });
        assert.deepEqual(chooseCodec(HW, "av1", caps({ sendable: new Set(["h264", "vp9"]) })).codec, "h264");
        assert.match(chooseCodec(HW, "av1", caps({ sendable: new Set(["h264", "vp9"]) })).reason, /^AV1 fixado nas configurações, mas este cliente não envia AV1/);
    });
});

describe("ordem das variantes (setCodecPreferences)", () => {
    const fmtps = (list: Codec[]) => list.map(c => `${c.mimeType.slice(6)} ${c.sdpFmtpLine ?? ""}`.trim());
    const REMOTE_ORDER: Codec[] = [h264(1, "42e01f"), h264(0, "42001f"), plain("VP8"), h264(1, "42001f"), h264(1, "4d001f"), h264(0, "42e01f"), plain("VP9", "profile-id=2"), plain("VP9", "profile-id=0")];

    test("H.264: o perfil por hardware primeiro, depois os outros packetization-mode=1, depois o resto", () => {
        const { sorted, matched } = sortCodecs(REMOTE_ORDER, "h264", "42001f");
        assert.equal(matched, 5);
        assert.deepEqual(fmtps(sorted), [
            "H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
            "H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
            "H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f",
            "H264 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f",
            "H264 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f",
            "VP8",
            "VP9 profile-id=2",
            "VP9 profile-id=0"
        ]);
    });

    test("H.264 sem perfil por hardware: so packetization-mode=1 na frente (como na v0.2.0)", () => {
        assert.deepEqual(fmtps(sortCodecs(REMOTE_ORDER, "h264").sorted).slice(0, 3), [
            "H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
            "H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
            "H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f"
        ]);
    });

    test("perfil compara profile_idc + profile_iop, nao o nivel", () => {
        assert.equal(h264Rank("packetization-mode=1;profile-level-id=640034", "640032"), 0);
        assert.equal(h264Rank("packetization-mode=1;profile-level-id=42E01F", "42001f"), 1);
        assert.equal(h264Rank("packetization-mode=0;profile-level-id=42001f", "42001f"), 2);
        assert.equal(h264Rank("a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f", "42001f"), 0);
    });

    test("VP9: perfil 0 na frente", () => {
        assert.deepEqual(fmtps(sortCodecs(REMOTE_ORDER, "vp9").sorted).slice(0, 2), ["VP9 profile-id=0", "VP9 profile-id=2"]);
    });

    test("applyCodecPreferences: perfil por hardware primeiro; cai para as capacidades do receiver", () => {
        setCaps(REMOTE_ORDER);
        let applied: Codec[] = [];
        const ok = { setCodecPreferences: (list: Codec[]) => { applied = list; } } as unknown as RTCRtpTransceiver;
        assert.equal(applyCodecPreferences(ok, "h264", "42001f"), "H264 (perfil 42001f) primeiro (5 variante(s), capacidades do sender)");
        assert.equal(applied[0].sdpFmtpLine, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f");

        let tries = 0;
        const picky = {
            setCodecPreferences: (list: Codec[]) => {
                if (tries++ === 0) throw new DOMException("codec do sender recusado", "InvalidModificationError");
                applied = list;
            }
        } as unknown as RTCRtpTransceiver;
        assert.equal(applyCodecPreferences(picky, "vp9"), "VP9 primeiro (2 variante(s), capacidades do receiver)");
        assert.equal(applied[0].sdpFmtpLine, "profile-id=0");

        setCaps([plain("VP8")]);
        assert.equal(applyCodecPreferences(ok, "h264", "42001f"), "setCodecPreferences não aplicado (H264 ausente em receiver.getCapabilities)");
    });
});

describe("SDP remoto (mungeRemoteSdp)", () => {
    // resposta de um espectador que lista 42e01f (OpenH264 aqui) antes de 42001f (placa de video)
    const REMOTE = [
        "v=0",
        "o=- 1 2 IN IP4 127.0.0.1",
        "s=-",
        "t=0 0",
        "a=group:BUNDLE 0",
        "m=video 9 UDP/TLS/RTP/SAVPF 108 109 114 102 103 104 116 96 98",
        "c=IN IP4 0.0.0.0",
        "a=mid:0",
        "a=recvonly",
        "a=rtpmap:108 H264/90000",
        "a=fmtp:108 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
        "a=rtpmap:109 rtx/90000",
        "a=fmtp:109 apt=108",
        "a=rtpmap:114 H264/90000",
        "a=fmtp:114 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f",
        "a=rtpmap:102 H264/90000",
        "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
        "a=rtpmap:103 rtx/90000",
        "a=fmtp:103 apt=102",
        "a=rtpmap:104 H264/90000",
        "a=fmtp:104 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f",
        "a=rtpmap:116 H264/90000",
        "a=fmtp:116 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f",
        "a=rtpmap:96 VP8/90000",
        "a=rtpmap:98 VP9/90000",
        "a=fmtp:98 profile-id=0",
        ""
    ].join("\r\n");
    const plan = (h264Profile: string | null) => ({ videoMids: new Set(["0"]), audioMids: new Set<string>(), codec: "h264" as const, h264Profile, bitrate: null });
    const mLine = (sdp: string) => sdp.split("\r\n").find(l => l.startsWith("m=video"));

    test("o outro lado lista 42e01f primeiro: 42001f (hardware) vai na frente", () => {
        const r = mungeRemoteSdp(REMOTE, plan("42001f"));
        assert.equal(mLine(r.sdp), "m=video 9 UDP/TLS/RTP/SAVPF 102 108 116 114 104 109 103 96 98");
        assert.deepEqual(r.changes, ["mid 0: H264 (perfil 42001f) primeiro"]);
        assert.deepEqual(r.notes, []);
        // so a linha m= muda; CRLF mantido
        assert.equal(r.sdp.replace(/^m=video.*$/m, ""), REMOTE.replace(/^m=video.*$/m, ""));
    });

    test("sem perfil por hardware: so packetization-mode=1 na frente (como na v0.2.0)", () => {
        assert.equal(mLine(mungeRemoteSdp(REMOTE, plan(null)).sdp), "m=video 9 UDP/TLS/RTP/SAVPF 108 102 116 114 104 109 103 96 98");
    });

    test("perfil por hardware ausente do outro lado: avisa e fica outra variante H.264", () => {
        const r = mungeRemoteSdp(REMOTE, plan("640032"));
        assert.equal(mLine(r.sdp), "m=video 9 UDP/TLS/RTP/SAVPF 108 102 116 114 104 109 103 96 98");
        assert.deepEqual(r.notes, ["perfil H.264 640032 (placa de vídeo) ausente no SDP do outro lado; fica outra variante H.264"]);
    });

    test("ja na ordem certa: SDP intacto; m-section em que nao enviamos: intacta", () => {
        const once = mungeRemoteSdp(REMOTE, plan("42001f")).sdp;
        assert.deepEqual(mungeRemoteSdp(once, plan("42001f")), { sdp: once, changes: [], notes: [] });
        assert.deepEqual(mungeRemoteSdp(REMOTE, { ...plan("42001f"), videoMids: new Set(["1"]) }), { sdp: REMOTE, changes: [], notes: [] });
    });
});

describe("checagem do encoder no ar", () => {
    const OPENH264: EncoderReport = { mimeType: "video/H264", implementation: "OpenH264", powerEfficient: false, framesEncoded: 30 };
    const NVIDIA: EncoderReport = { mimeType: "video/H264", implementation: "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)", powerEfficient: true, framesEncoded: 30 };
    const HW = { h264HwDecode: true };

    test("isSoftwareH264 so com evidencia", () => {
        assert.equal(isSoftwareH264(OPENH264), true);
        assert.equal(isSoftwareH264({ ...OPENH264, powerEfficient: undefined }), true, "sem powerEfficientEncoder: pelo nome");
        assert.equal(isSoftwareH264({ ...NVIDIA, powerEfficient: false }), true, "powerEfficientEncoder false manda");
        assert.equal(isSoftwareH264(NVIDIA), false);
        assert.equal(isSoftwareH264({ ...OPENH264, framesEncoded: 0 }), false, "encoder ainda sem quadros");
        assert.equal(isSoftwareH264({ mimeType: "video/H264", framesEncoded: 30 }), false, "sem captura no ar o Chromium nao expoe os campos");
        assert.equal(isSoftwareH264({ ...OPENH264, mimeType: "video/VP9", implementation: "libvpx" }), false);
    });

    test("encoder de outro codec no relatorio do H.264 (libaom do AV1 de antes da troca): nunca e o H.264 caindo para software", () => {
        const local = caps();
        for (const implementation of ["libaom", "SVT-AV1", "rav1e", "libvpx", "MediaFoundationVideoEncodeAccelerator (NVIDIA AV1 Encoder MFT)", "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)"]) {
            const stale: EncoderReport = { mimeType: "video/H264", implementation, powerEfficient: false, framesEncoded: 30 };
            assert.equal(isForeignEncoder(stale), true, implementation);
            assert.equal(isSoftwareH264(stale), false, implementation);
            assert.equal(isSoftwareH264({ ...stale, powerEfficient: undefined }), false, `${implementation}, sem powerEfficientEncoder`);
            assert.equal(softwareFallback(stale, false, HW, "auto", local), null, implementation);
            assert.equal(softwareFallback({ ...stale, width: 1920, height: 1080 }, false, HW, "auto", local), null, `${implementation}, com tamanho`);
        }
        // o encoder certo do codec continua valendo, e nome sem familia (ExternalEncoder) nao descarta nada
        assert.equal(isForeignEncoder(OPENH264), false);
        assert.equal(isForeignEncoder(NVIDIA), false);
        assert.equal(isForeignEncoder({ mimeType: "video/H264", implementation: "ExternalEncoder" }), false);
        assert.equal(isForeignEncoder({ mimeType: "video/H264" }), false);
        assert.equal(isForeignEncoder({ mimeType: "video/AV1", implementation: "libaom" }), false);
        assert.equal(isForeignEncoder({ mimeType: "video/VP9", implementation: "libvpx" }), false);
        assert.equal(isForeignEncoder({ mimeType: "video/AV1", implementation: "OpenH264" }), true);
        // nomes colados (o fabricante junto do codec): AMDav1Encoder e do AV1, nao do H.264
        assert.equal(isForeignEncoder({ mimeType: "video/H264", implementation: "MediaFoundationVideoEncodeAccelerator (AMDav1Encoder)" }), true);
        assert.equal(isForeignEncoder({ mimeType: "video/AV1", implementation: "MediaFoundationVideoEncodeAccelerator (AMDav1Encoder)" }), false);
        assert.equal(isSoftwareH264({ mimeType: "video/H264", implementation: "ExternalEncoder", powerEfficient: false, framesEncoded: 30 }), true, "sem familia no nome: vale o powerEfficientEncoder");
        // o mesmo no AV1 e no H.265: o OpenH264 de antes nao e o AV1/H.265 saindo da placa
        assert.equal(isOffHardwareAv1({ mimeType: "video/AV1", implementation: "OpenH264", powerEfficient: false, framesEncoded: 30 }), false);
        assert.equal(isOffHardwareAv1({ mimeType: "video/AV1", implementation: "libaom", powerEfficient: false, framesEncoded: 30 }), true);
        assert.equal(isOffHardwareH265({ mimeType: "video/H265", implementation: "libaom", powerEfficient: false, framesEncoded: 30 }), false);
        assert.equal(isOffHardwareH265({ mimeType: "video/H265", powerEfficient: false, framesEncoded: 30 }), true);
    });

    test("softwareFallback: H.264 por software → VP9, uma vez por espectador", () => {
        const local = caps();
        const next = softwareFallback(OPENH264, false, HW, "auto", local) as CodecDecision;
        assert.deepEqual(next, { codec: "vp9", reason: "automático: este PC não codifica H.264 por hardware → VP9" });
        assert.equal(local.h264HwEncode, true, "nao mexe no objeto recebido");
        assert.equal(softwareFallback(OPENH264, true, HW, "auto", local), null, "ja tratado: nunca de novo");
        assert.equal(softwareFallback(NVIDIA, false, HW, "auto", local), null);
        assert.equal(softwareFallback({ ...OPENH264, mimeType: "video/VP9" }, false, HW, "auto", local), null, "ja em VP9: nao repete");
        assert.equal(softwareFallback(OPENH264, false, HW, "auto", caps({ sendable: new Set(["h264", "vp8"]) }))?.codec, "vp8");
    });

    test("softwareFallback: H.264 fixado nas configuracoes continua H.264", () => {
        assert.deepEqual(softwareFallback(OPENH264, false, HW, "h264", caps()), { codec: "h264", h264Profile: "42001f", reason: "fixado nas configurações" });
    });

    test("tamanhos que a placa de video aceita para H.264 (medidos no Chromium 152, RTX 3070)", () => {
        for (const [w, h] of [[1920, 1080], [1280, 720], [960, 540], [800, 450], [768, 432], [714, 500], [640, 360], [1000, 700]])
            assert.equal(h264HwAcceptsSize(w, h), true, `${w}x${h} na placa`);
        for (const [w, h] of [[853, 480], [1136, 639], [1001, 701], [480, 270], [427, 240], [320, 180], [640, 358]])
            assert.equal(h264HwAcceptsSize(w, h), false, `${w}x${h} no OpenH264`);
    });

    test("OpenH264 de passagem: o WebRTC reduziu a resolucao para um tamanho que a placa nao aceita", () => {
        const sw = (width: number, height: number, limitation?: string): EncoderReport => ({ ...OPENH264, width, height, limitation });
        // log de 29/10: banda ~0,5 Mbps + degrau 720p → 853x480 (largura impar), depois 427x240 / 320x180 (abaixo de 360p)
        assert.equal(isTransientSoftwareH264(sw(853, 480, "bandwidth")), true);
        assert.equal(isTransientSoftwareH264(sw(480, 270, "bandwidth")), true);
        assert.equal(isTransientSoftwareH264(sw(427, 240, "cpu")), true);
        assert.equal(softwareFallback(sw(853, 480, "bandwidth"), false, HW, "auto", caps()), null, "nao e queda: nao troca o codec");
        assert.equal(softwareFallback(sw(320, 180, "bandwidth"), false, HW, "h264", caps()), null);

        // queda de verdade: OpenH264 num tamanho que a placa aceita
        assert.equal(isTransientSoftwareH264(sw(1280, 720, "bandwidth")), false, "1280x720 a placa aceita");
        assert.equal(isTransientSoftwareH264({ ...OPENH264, limitation: "bandwidth" }), false, "sem tamanho: como antes");
        assert.equal(isTransientSoftwareH264({ ...NVIDIA, width: 427, height: 240, limitation: "bandwidth" }), false, "na placa nao e software");
        assert.equal(softwareFallback(sw(1280, 720, "bandwidth"), false, HW, "auto", caps())?.codec, "vp9");
        assert.equal(softwareFallback(sw(1920, 1080, "none"), false, HW, "auto", caps())?.codec, "vp9");
    });

    test("tamanho que a placa nao aceita nunca e queda, seja qual for o qualityLimitationReason (log de 31/10)", () => {
        const sw = (width: number, height: number, limitation?: string): EncoderReport => ({ ...OPENH264, width, height, limitation });
        // o WebRTC reduziu por banda e o motivo voltou para "none" com o 853x480 / 427x240 ainda no ar
        for (const [w, h] of [[853, 480], [427, 240]]) {
            for (const limitation of ["none", undefined, "other"]) {
                assert.equal(isTransientSoftwareH264(sw(w, h, limitation)), true, `${w}x${h} ${limitation}`);
                assert.equal(softwareFallback(sw(w, h, limitation), false, HW, "auto", caps()), null, `${w}x${h} ${limitation}: nao troca`);
            }
        }
        // uma reducao nossa com largura impar (evenScale evita) tambem nao e a placa falhando
        assert.equal(softwareFallback(sw(1199, 720, "none"), false, HW, "auto", caps()), null);
    });

    test("pickNegotiatedCodec: variante certa entre os ja negociados, so os campos de RTCRtpCodec", () => {
        const negotiated: RTCRtpCodecParameters[] = [
            { payloadType: 108, ...h264(1, "42e01f") },
            { payloadType: 102, ...h264(1, "42001f") },
            { payloadType: 100, mimeType: "video/VP9", clockRate: 90000, sdpFmtpLine: "profile-id=2;x-google-max-bitrate=8000" },
            { payloadType: 98, mimeType: "video/VP9", clockRate: 90000, sdpFmtpLine: "profile-id=0;x-google-max-bitrate=8000" }
        ];
        assert.deepEqual(pickNegotiatedCodec(negotiated, { codec: "vp9", reason: "" }), { mimeType: "video/VP9", clockRate: 90000, sdpFmtpLine: "profile-id=0;x-google-max-bitrate=8000" });
        assert.equal(pickNegotiatedCodec(negotiated, { codec: "h264", h264Profile: "42001f", reason: "" })?.sdpFmtpLine, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f");
        assert.equal(pickNegotiatedCodec(negotiated, { codec: "av1", reason: "" }), null);
    });

    test("sessao: cada queda tira so aquele espectador do H.264 (noteH264Fallback so conta); os proximos sempre tentam a placa", async () => {
        setCaps(CHROMIUM_CAPS);
        setMediaCapabilities(RTX_3070);
        const lines: string[] = [];
        const first = probeLocalCaps(line => lines.push(line));
        assert.equal(probeLocalCaps(line => lines.push(line)), first, "memorizado");
        await first;
        assert.deepEqual(lines, [
            "Capacidades locais: H.264 por hardware — decodifica: sim, codifica: sim (perfil 42001f); envia: h264, vp8, av1, vp9, h265; "
            + "H.264 High por hardware — decodifica: sim, codifica: sim (perfil 640032); H.265 por hardware — decodifica: não, codifica: não"
        ]);

        // a placa codifica High, mas sem a sonda do High (core/stuckEncoder.ts) nunca vai High
        const viewer = { h264HwDecode: true, hwDecode: { v: 1, h264High: true } };
        const hwH264 = { codec: "h264", h264Profile: "42001f", reason: "automático: H.264 por hardware nos dois lados (perfil 42001f; High não: a sonda WebCodecs do High não passou neste PC)" };
        assert.deepEqual(chooseCodec(viewer, "auto"), hwH264);

        // 1a queda (espectador A): so A vai para VP9; quem entra depois (B) ainda recebe H.264 pela placa
        assert.equal(softwareFallback(OPENH264, false, viewer, "auto")?.codec, "vp9", "A sai do H.264");
        assert.equal(noteH264Fallback(), 1);
        assert.equal(getLocalCaps().h264HwEncode, true, "a sessao continua com H.264 automatico");
        assert.deepEqual(chooseCodec(viewer, "auto"), hwH264, "B: H.264 pela placa");
        assert.equal(softwareFallback(OPENH264, true, viewer, "auto"), null, "A: uma vez por espectador");

        // 2a e 3a quedas (B, C): so eles saem do H.264; a placa nunca desliga por queda (regra do dono, 19/12)
        assert.equal(softwareFallback(OPENH264, false, viewer, "auto")?.codec, "vp9", "B sai do H.264");
        assert.equal(noteH264Fallback(), 2);
        assert.equal(noteH264Fallback(), 3);
        assert.equal(getLocalCaps().h264HwEncode, true, "a 2a queda nao desliga mais o H.264 da placa");
        assert.ok(!getLocalCaps().h264HwOff);
        assert.deepEqual(chooseCodec(viewer, "auto"), hwH264, "D, que entra depois: H.264 pela placa");

        // codec fixado em H.264: chooseCodec segue H.264 (quem tira o espectador e streaming.ts → fallBack, sem o VP9 na mao)
        assert.equal(chooseCodec(viewer, "h264").codec, "h264");
        assert.deepEqual(softwareFallback(OPENH264, false, viewer, "h264"), { codec: "h264", h264Profile: "42001f", reason: "fixado nas configurações" });
    });

    test("sem framesEncoded relatado: sem evidencia, nao e software", () => {
        assert.equal(isSoftwareH264({ ...OPENH264, framesEncoded: undefined }), false);
    });
});

describe("casos de borda das capacidades e da ordem", () => {
    test("getCapabilities que lanca ou nao tem video: como sem capacidades", async () => {
        g.RTCRtpSender = { getCapabilities: () => { throw new Error("nao implementado"); } };
        g.RTCRtpReceiver = { getCapabilities: () => null };
        setMediaCapabilities(RTX_3070);
        const local = await measureLocalCaps(FAST);
        assert.deepEqual({ ...local, sendable: [...local.sendable] }, {
            h264HwDecode: false, h264HwEncode: false, h264HwProfile: null, h264HighHwDecode: false, h264HighHwProfile: null, h264HighProbeOk: false,
            h265HwDecode: false, h265HwFmtp: null, h265ProbeOk: false, av1HwDecode: false, av1HwFmtp: null, av1ProbeOk: false, sendable: []
        });
    });

    test("uma entrada estragada na lista do sender nao derruba a sonda (fica o que ja foi lido)", async () => {
        setCaps([plain("VP8"), { clockRate: 90000 } as unknown as Codec, plain("VP9", "profile-id=0"), h264(1, "42001f")]);
        setMediaCapabilities(RTX_3070);
        const local = await measureLocalCaps(FAST);
        assert.deepEqual([...local.sendable], ["vp8"]);
        assert.equal(local.h264HwProfile, "42001f");
    });

    test("linha de log sem perfil e sem lista de envio; motivo automatico sem perfil", () => {
        assert.equal(
            describeLocalCaps(caps({ h264HwDecode: false, h264HwProfile: null, sendable: new Set() })),
            "Capacidades locais: H.264 por hardware — decodifica: não, codifica: sim; envia: ?; H.264 High por hardware — decodifica: não, codifica: não"
        );
        assert.equal(chooseCodec({ h264HwDecode: true }, "auto", caps({ h264HwProfile: null })).reason, "automático: H.264 por hardware nos dois lados (High não: este PC não codifica High por hardware)");
    });

    test("ordem: variantes sem fmtp, e codecs sem preferencia de perfil (VP8/AV1) ficam na ordem original", () => {
        const list: Codec[] = [plain("VP8"), plain("H264"), h264(1, "42001f"), plain("VP9"), plain("VP8", "x=1")];
        assert.deepEqual(sortCodecs(list, "h264", "42001f").sorted.map(c => c.sdpFmtpLine ?? "-"), [
            "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f", "-", "-", "-", "x=1"
        ]);
        assert.deepEqual(sortCodecs(list, "vp9").sorted[0], plain("VP9"));
        const vp8 = sortCodecs(list, "vp8");
        assert.equal(vp8.matched, 2);
        assert.deepEqual(vp8.sorted.slice(0, 2), [plain("VP8"), plain("VP8", "x=1")]);
    });

    test("applyCodecPreferences: lista vazia no sender, perfil ausente, erro que nao e Error, nenhuma capacidade", () => {
        let applied: Codec[] = [];
        const ok = { setCodecPreferences: (list: Codec[]) => { applied = list; } } as unknown as RTCRtpTransceiver;
        setCaps([], [h264(1, "42e01f")]);
        assert.equal(applyCodecPreferences(ok, "h264", "42001f"), "H264 primeiro (1 variante(s), capacidades do receiver)", "sem 42001f: sem '(perfil ...)'");
        assert.equal(applied.length, 1);
        setCaps([plain("H264")]);
        assert.equal(applyCodecPreferences(ok, "h264", "42001f"), "H264 primeiro (1 variante(s), capacidades do sender)", "H.264 sem fmtp: sem perfil");

        const throwsString = { setCodecPreferences: () => { throw "recusado"; } } as unknown as RTCRtpTransceiver;
        setCaps([plain("VP9")]);
        assert.equal(applyCodecPreferences(throwsString, "vp9"), "setCodecPreferences não aplicado (recusado)");

        g.RTCRtpSender = g.RTCRtpReceiver = { getCapabilities: () => null };
        assert.equal(applyCodecPreferences(ok, "vp9"), "setCodecPreferences não aplicado (sem capacidades)");
        setCaps([]);
        assert.equal(applyCodecPreferences(ok, "vp9"), "setCodecPreferences não aplicado (sem capacidades)");
    });

    test("pickNegotiatedCodec: leva channels quando existe e omite o fmtp ausente", () => {
        const negotiated = [{ payloadType: 96, mimeType: "video/VP8", clockRate: 90000, channels: 1 }] as RTCRtpCodecParameters[];
        assert.deepEqual(pickNegotiatedCodec(negotiated, { codec: "vp8", reason: "" }), { mimeType: "video/VP8", clockRate: 90000, channels: 1 });
    });
});

describe("H.264 High (6400xx) so quando os dois lados tem High na placa", () => {
    /** Este PC: Baseline 42001f e High 640032 na placa, sonda do High ok neste ambiente. */
    const HIGH_PC = caps({ h264HighHwDecode: true, h264HighHwProfile: "640032", h264HighProbeOk: true });
    /** Espectador desta versao com High na placa (presenca caps.hwDecode, protocol.ts passo 11). */
    const HIGH_VIEWER = { h264HwDecode: true, hwDecode: { v: 1, h264High: true } };
    /** Espectador na v0.3.2 ou antes: so o booleano de sempre. */
    const OLD_VIEWER = { h264HwDecode: true };
    const HIGH_REASON = "automático: H.264 High por hardware nos dois lados (perfil 640032: este PC codifica High na placa, com a sonda do High ok, "
        + "e o espectador decodifica High na placa; reserva 42001f)";
    const baseline = (why: string): CodecDecision => ({ codec: "h264", h264Profile: "42001f", reason: `automático: H.264 por hardware nos dois lados (perfil 42001f; High não: ${why})` });

    test("matriz do automatico", () => {
        // os dois lados com High: High, com o Baseline da placa como reserva
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "auto", HIGH_PC), { codec: "h264", h264Profile: "640032", h264Backup: "42001f", reason: HIGH_REASON });
        // so este PC tem High: o espectador nao anuncia (versao antiga, ou sem High na placa)
        const noViewer = baseline("o espectador não anuncia High por hardware (não tem, ou é uma versão antiga do Telinha)");
        assert.deepEqual(chooseCodec(OLD_VIEWER, "auto", HIGH_PC), noViewer, "v0.3.2 ou antes: o Baseline de sempre");
        assert.deepEqual(chooseCodec({ h264HwDecode: true, hwDecode: { v: 1 } }, "auto", HIGH_PC), noViewer, "versao nova sem High na placa");
        assert.deepEqual(chooseCodec({ h264HwDecode: true, hwDecode: { v: 1, h264High: false } }, "auto", HIGH_PC), noViewer);
        // so o espectador tem High: este PC nao codifica High na placa
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "auto", caps()), baseline("este PC não codifica High por hardware"));
        // a sonda do High nao passou (nao rodou, inconclusiva ou travou)
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "auto", { ...HIGH_PC, h264HighProbeOk: false }), baseline("a sonda WebCodecs do High não passou neste PC"));
        // o espectador anuncia High mas nao o Baseline: nada de H.264 (como antes)
        // nunca High para quem nao decodifica H.264 na placa: Baseline da placa, sem reserva
        const swBaseline = chooseCodec({ h264HwDecode: false, hwDecode: { v: 1, h264High: true } }, "auto", HIGH_PC);
        assert.equal(swBaseline.codec, "h264");
        assert.equal(swBaseline.h264Profile, "42001f");
        assert.equal("h264Backup" in swBaseline, false);
        assert.equal(chooseCodec(undefined, "auto", HIGH_PC).h264Profile, "42001f", "sem presenca: Baseline da placa");
    });

    test("a placa travada (o registro por PC) ou a sonda do Baseline rodando: nem High nem Baseline, VP9", () => {
        // setH264HwStuck / setH264HwProbing desligam h264HwEncode; o High vai junto
        const off = { ...HIGH_PC, h264HwEncode: false };
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "auto", off), { codec: "vp9", reason: "automático: este PC não codifica H.264 por hardware → VP9" });
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "auto", { ...off, sendable: new Set(["h264", "vp8"]) }).codec, "vp8");
    });

    test("codec fixado nas configuracoes: o mesmo de antes (H.264 fixado = Baseline, sem reserva; VP9 fixado; AV1 sem a placa = o automatico)", () => {
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "h264", HIGH_PC), { codec: "h264", h264Profile: "42001f", reason: "fixado nas configurações" });
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "vp9", HIGH_PC), { codec: "vp9", reason: "fixado nas configurações" });
        const av1 = chooseCodec(HIGH_VIEWER, "av1", HIGH_PC);
        assert.deepEqual({ ...av1, reason: "" }, { codec: "h264", h264Profile: "640032", h264Backup: "42001f", reason: "" }, "AV1 fixado sem o AV1 da placa: o High do automatico");
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "vp8", HIGH_PC), { codec: "vp8", reason: "fixado nas configurações" });
    });

    test("placa que so codifica High (o 1o perfil por hardware ja e 640032): High sem reserva; queda no ar vai para VP9", () => {
        const onlyHigh = caps({ h264HwProfile: "640032", h264HighHwProfile: "640032", h264HighProbeOk: true });
        assert.deepEqual(chooseCodec(HIGH_VIEWER, "auto", onlyHigh), {
            codec: "h264", h264Profile: "640032",
            reason: "automático: H.264 High por hardware nos dois lados (perfil 640032: este PC codifica High na placa, com a sonda do High ok, e o espectador decodifica High na placa)"
        });
        // espectador sem High: vai o unico perfil da placa (o High, como antes desta versao), e o log diz isso
        assert.deepEqual(chooseCodec(OLD_VIEWER, "auto", onlyHigh), {
            codec: "h264", h264Profile: "640032",
            reason: "automático: H.264 por hardware nos dois lados (perfil 640032: o único que a placa codifica por hardware, então vai High mesmo assim, "
                + "como antes; o espectador não anuncia High por hardware (não tem, ou é uma versão antiga do Telinha))"
        });
        const OPENH264: EncoderReport = { mimeType: "video/H264", implementation: "OpenH264", powerEfficient: false, framesEncoded: 30 };
        assert.equal(softwareFallback(OPENH264, false, HIGH_VIEWER, "auto", HIGH_PC)?.codec, "vp9", "queda de um envio High: VP9 para ele, como no Baseline");
    });

    test("whyNoHigh: nesta ordem (este PC, a sonda, o espectador); null = vai High", () => {
        assert.equal(whyNoHigh(HIGH_VIEWER, HIGH_PC), null);
        assert.equal(whyNoHigh(undefined, caps()), "este PC não codifica High por hardware");
        assert.equal(whyNoHigh(undefined, { ...HIGH_PC, h264HighProbeOk: false }), "a sonda WebCodecs do High não passou neste PC");
        assert.match(whyNoHigh(undefined, HIGH_PC)!, /^o espectador não anuncia High/);
    });

    test("sonda por capacidades: 6400xx no nivel que o Chromium lista; 640c (Constrained High) nunca e High; sem 6400xx, nenhuma consulta", async () => {
        setCaps([h264(1, "42001f"), h264(1, "640c1f"), h264(1, "640034"), h264(0, "640034")]);
        let calls = setMediaCapabilities({ encode: ["42001f", "640c1f", "640034"], decode: ["42001f", "640c1f", "640034"] });
        let local = await measureLocalCaps(FAST);
        assert.equal(local.h264HighHwProfile, "640034", "o nivel que o Chromium oferece");
        assert.equal(local.h264HighHwDecode, true);
        assert.ok(!calls.some(c => c.profile === "640c1f" && c.kind === "decodingInfo"), "o 640c1f nunca e consultado como High");

        // o receiver nao tem High por hardware (so por software): decodifica High nao
        calls = setMediaCapabilities({ encode: ["42001f", "640034"], decode: ["42001f"] });
        local = await measureLocalCaps(FAST);
        assert.equal(local.h264HighHwDecode, false);
        assert.equal(local.h264HighHwProfile, "640034");

        // so 640c1f na lista (sem 6400xx): High nao, e nenhuma consulta a mais
        setCaps([h264(1, "42001f"), h264(1, "640c1f")]);
        calls = setMediaCapabilities({ encode: ["42001f", "640c1f"], decode: ["42001f", "640c1f"] });
        local = await measureLocalCaps(FAST);
        assert.equal(local.h264HighHwProfile, null);
        assert.equal(local.h264HighHwDecode, false);
        assert.deepEqual(calls.map(c => `${c.kind}:${c.profile}`), ["decodingInfo:42001f", "encodingInfo:42001f"]);
    });

    test("setH264HighProbeOk: so a sonda liga o High na sessao (e desliga)", () => {
        setH264HighProbeOk(true);
        assert.equal(getLocalCaps().h264HighProbeOk, true);
        const same = getLocalCaps();
        setH264HighProbeOk(true);
        assert.equal(getLocalCaps(), same, "sem mudanca: o mesmo objeto");
        setH264HighProbeOk(false);
        assert.equal(getLocalCaps().h264HighProbeOk, false);
    });

    test("ordem das variantes com High: 6400xx, depois o Baseline da placa, depois os outros packetization-mode=1", () => {
        const fmtps = (list: Codec[]) => list.map(c => h264ProfileLevelId(c.sdpFmtpLine ?? "") ?? c.mimeType.slice(6)).join(" ");
        const { sorted, matched } = sortCodecs(CHROMIUM_CAPS, "h264", "640032", "42001f");
        assert.equal(matched, 8);
        assert.equal(fmtps(sorted.slice(0, 8)), "640032 42001f 42e01f 4d001f 42001f 42e01f 4d001f 640032");
        assert.match(sorted[0].sdpFmtpLine!, /packetization-mode=1/);
        assert.match(sorted[1].sdpFmtpLine!, /packetization-mode=1;profile-level-id=42001f/);
        // reserva igual ao perfil: ignorada (a ordem de sempre)
        assert.deepEqual(sortCodecs(CHROMIUM_CAPS, "h264", "640032", "640034").sorted, sortCodecs(CHROMIUM_CAPS, "h264", "640032").sorted);

        // ja negociado (troca no ar): High se houver, senao o Baseline da placa, nunca o 42e01f
        const high: CodecDecision = { codec: "h264", h264Profile: "640032", h264Backup: "42001f", reason: "" };
        const negotiated = (list: Codec[]) => list.map((c, i) => ({ ...c, payloadType: 100 + i }) as RTCRtpCodecParameters);
        assert.equal(h264ProfileLevelId(pickNegotiatedCodec(negotiated(CHROMIUM_CAPS), high)!.sdpFmtpLine!), "640032");
        assert.equal(pickNegotiatedCodec(negotiated([h264(1, "42e01f"), h264(1, "42001f")]), high)?.sdpFmtpLine, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f");
    });

    test("applyCodecPreferences com High: o High primeiro; sem High nas capacidades, o Baseline da placa (dito no log)", () => {
        let applied: Codec[] = [];
        const ok = { setCodecPreferences: (list: Codec[]) => { applied = list; } } as unknown as RTCRtpTransceiver;
        setCaps(CHROMIUM_CAPS);
        assert.equal(applyCodecPreferences(ok, "h264", "640032", "42001f"), "H264 (perfil 640032) primeiro (8 variante(s), capacidades do sender)");
        assert.equal(h264ProfileLevelId(applied[0].sdpFmtpLine!), "640032");
        setCaps([h264(1, "42e01f"), h264(1, "42001f"), plain("VP9")]);
        assert.equal(applyCodecPreferences(ok, "h264", "640032", "42001f"), "H264 (perfil 42001f, sem o 640032) primeiro (2 variante(s), capacidades do sender)");
        assert.equal(h264ProfileLevelId(applied[0].sdpFmtpLine!), "42001f");
        setCaps([h264(1, "42e01f"), plain("VP9")]);
        assert.equal(applyCodecPreferences(ok, "h264", "640032", "42001f"), "H264 primeiro (1 variante(s), capacidades do sender)");
    });
});

describe("Discord sem H.264 (1.0.9269 no Windows, sem o OpenH264): o automatico usa o H.265 da placa antes do VP9 por software", () => {
    const H265_SEND = "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST";
    const AV1_SEND = "level-idx=5;profile=0;tier=0";
    /** Este PC nesse Discord: o sender sem H.264 (h264HwEncode false so por falta de perfil), o H.265 na placa com a sonda ok. */
    const noH264 = (over: Partial<LocalCodecCaps> = {}) => caps({
        h264HwEncode: false, h264HwProfile: null, h265HwDecode: true, h265HwFmtp: H265_SEND, h265ProbeOk: true, sendable: new Set(["vp8", "av1", "vp9", "h265"]), ...over
    });
    const VIEWER = { h264HwDecode: true, hwDecode: { v: 1, h264High: true, h265: true } };
    const NO_H265 = { h264HwDecode: true, hwDecode: { v: 1, h264High: true } };
    const OLD = "o espectador não anuncia H.265 por hardware (não tem, ou é uma versão antiga do Telinha)";
    const AUTO_H265 = "automático: este Discord não oferece H.264 → H.265 pela placa (H.265 por hardware nos dois lados, com a sonda do H.265 ok; "
        + "sem reserva H.264 na placa para este espectador)";
    const OFF = "a placa de vídeo está desligada neste PC (travou ou sonda rodando), e o H.265 vai junto";

    test("h264Unavailable: so com a lista do sender medida (nao vazia) e sem H.264", () => {
        assert.ok(h264Unavailable(noH264()));
        assert.ok(!h264Unavailable(caps()));
        assert.ok(!h264Unavailable(noH264({ sendable: new Set() })), "lista desconhecida: nunca 'sem H.264'");
    });

    test("com a lista curta desligada, o motivo volta a dizer que o VP9 vem logo depois na negociacao", () => {
        setGpuOnlyListForTests(false);
        try {
            assert.match(chooseCodec(VIEWER, "auto", noH264()).reason, /; sem reserva H\.264 na placa; o VP9 logo depois na negociação\)$/);
            // sem VP9 neste cliente: o motivo nao promete o VP9
            assert.match(chooseCodec(VIEWER, "auto", noH264({ sendable: new Set(["vp8", "h265"]) })).reason, /; sem reserva H\.264 na placa para este espectador\)$/);
        } finally {
            setGpuOnlyListForTests(null);
        }
    });

    test("automatico com o H.265 da placa ok nos dois lados: H.265, sem reserva H.264", () => {
        assert.deepEqual(chooseCodec(VIEWER, "auto", noH264()), { codec: "h265", reason: AUTO_H265 });
        // quem decodifica H.264 por software mas H.265 na placa tambem recebe H.265
        assert.deepEqual(chooseCodec({ h264HwDecode: false, hwDecode: { v: 1, h265: true } }, "auto", noH264()), { codec: "h265", reason: AUTO_H265 });
        // sem VP9 neste cliente: o motivo nao promete o VP9
        assert.deepEqual(chooseCodec(VIEWER, "auto", noH264({ sendable: new Set(["vp8", "h265"]) })), {
            codec: "h265", reason: "automático: este Discord não oferece H.264 → H.265 pela placa (H.265 por hardware nos dois lados, com a sonda do H.265 ok; sem reserva H.264 na placa para este espectador)"
        });
    });

    test("automatico sem o H.265 (espectador, este PC ou a sonda): VP9, e o motivo diz que este Discord nao oferece H.264 e por que o H.265 nao foi", () => {
        const why = (no: string) => `automático: este Discord não oferece H.264, e o H.265 da placa não vai (${no}) → VP9`;
        assert.deepEqual(chooseCodec(NO_H265, "auto", noH264()), { codec: "vp9", reason: why(OLD) });
        assert.deepEqual(chooseCodec(undefined, "auto", noH264()), { codec: "vp9", reason: why(OLD) });
        assert.deepEqual(chooseCodec(VIEWER, "auto", noH264({ h265HwFmtp: null })), { codec: "vp9", reason: why("este PC não codifica H.265 por hardware") });
        assert.deepEqual(chooseCodec(VIEWER, "auto", noH264({ h265ProbeOk: false })), { codec: "vp9", reason: why("a sonda WebCodecs do H.265 não passou neste PC") });
        assert.deepEqual(chooseCodec(VIEWER, "auto", noH264({ sendable: new Set(["vp8", "vp9"]) })), { codec: "vp9", reason: why("este cliente não envia H.265 (o Chromium dele não oferece)") });
        assert.deepEqual(chooseCodec(NO_H265, "auto", noH264({ sendable: new Set(["vp8", "h265"]) })), {
            codec: "vp8", reason: `automático: este Discord não oferece H.264, e o H.265 da placa não vai (${OLD}); VP9 indisponível → VP8`
        });
        for (const v of [NO_H265, VIEWER]) assert.ok(!chooseCodec(v, "auto", noH264({ h265ProbeOk: false })).reason.includes("não codifica H.264"));
    });

    test("H.265 fixado sem H.264: vai, sem reserva H.264; sem as redes de seguranca, o automatico deste Discord (VP9)", () => {
        assert.deepEqual(chooseCodec(VIEWER, "h265", noH264()), {
            codec: "h265", reason: "fixado nas configurações (H.265 por hardware nos dois lados, com a sonda do H.265 ok; sem reserva H.264 na placa para este espectador)"
        });
        assert.deepEqual(chooseCodec(NO_H265, "h265", noH264()), { codec: "vp9", reason: `H.265 fixado nas configurações, mas ${OLD} → automático: este Discord não oferece H.264 → VP9` });
        assert.deepEqual(chooseCodec(VIEWER, "h264", noH264()), { codec: "vp9", reason: "H264 (configurações) indisponível neste cliente → VP9" });
    });

    test("as travas reais da placa (h264HwOff: travou ou sonda rodando) barram o H.265; a falta do perfil H.264 nao", () => {
        assert.equal(whyNoHwOnlyHere("h265", noH264()), null);
        assert.equal(whyNoHwOnlyHere("h265", noH264({ h264HwOff: false })), null);
        assert.equal(whyNoHwOnlyHere("h265", noH264({ h264HwOff: true })), OFF);
        assert.deepEqual(chooseCodec(VIEWER, "auto", noH264({ h264HwOff: true })), { codec: "vp9", reason: `automático: este Discord não oferece H.264, e o H.265 da placa não vai (${OFF}) → VP9` });
        assert.equal(chooseCodec(VIEWER, "h265", noH264({ h264HwOff: true })).codec, "vp9", "nem o fixado");
        // com H.264 neste Discord: exatamente como antes (o h264HwEncode false barra, com ou sem h264HwOff)
        const withH264 = noH264({ sendable: new Set(["vp8", "h264", "vp9", "h265"]) });
        assert.equal(whyNoHwOnlyHere("h265", withH264), "o H.264 da placa está desligado neste PC (travou ou sonda rodando), e o H.265 vai junto");
        // o AV1 fixado sem H.264 segue barrado (depende da reserva H.264), mas o motivo e o Discord; com falha real da placa, o da placa
        const av1 = noH264({ av1HwFmtp: AV1_SEND, av1ProbeOk: true, av1HwFeature: true });
        assert.equal(whyNoHwOnlyHere("av1", av1), "este Discord não oferece H.264, e o AV1 fixado ainda depende dele");
        assert.equal(whyNoHwOnlyHere("av1", { ...av1, h264HwOff: true }), "o H.264 da placa está desligado neste PC (travou ou sonda rodando), e o AV1 vai junto");
        assert.equal(chooseCodec({ h264HwDecode: true, hwDecode: { v: 1, av1: true, h265: true } }, "av1", av1).codec, "vp9");
    });

    test("com H.264 neste Discord nada muda: o automatico nunca vai de H.265, e o motivo do VP9 continua culpando este PC", () => {
        const h265 = { h265HwDecode: true, h265HwFmtp: H265_SEND, h265ProbeOk: true, sendable: new Set<CodecDecision["codec"]>(["vp8", "h264", "vp9", "h265"]) };
        assert.deepEqual([chooseCodec(VIEWER, "auto", caps(h265)).codec, chooseCodec(VIEWER, "auto", caps(h265)).h264Profile], ["h264", "42001f"]);
        assert.deepEqual(chooseCodec(VIEWER, "auto", caps({ ...h265, h264HwEncode: false, h264HwProfile: null })), { codec: "vp9", reason: "automático: este PC não codifica H.264 por hardware → VP9" });
        assert.deepEqual(chooseCodec(VIEWER, "auto", caps({ ...h265, h264HwEncode: false, sendable: new Set() })), { codec: "vp9", reason: "automático: este PC não codifica H.264 por hardware → VP9" });
    });

    test("describeLocalCaps: o 'codifica: não' do H.264 diz que este Discord nao oferece H.264", () => {
        assert.equal(describeLocalCaps(noH264()), "Capacidades locais: H.264 por hardware — decodifica: sim, codifica: não (este Discord não oferece H.264); envia: vp8, av1, vp9, h265; "
            + `H.264 High por hardware — decodifica: não, codifica: não; H.265 por hardware — decodifica: sim, codifica: sim (${H265_SEND})`);
        assert.match(describeLocalCaps(caps({ h264HwEncode: false, h264HwProfile: null })), /codifica: não; envia: h264, vp8, vp9, av1;/);
        assert.match(describeLocalCaps(noH264({ sendable: new Set() })), /codifica: não; envia: \?;/);
    });

    test("hwOnlyWanted: o H.265 vale no automatico so num Discord sem H.264; o AV1 nunca", () => {
        for (const s of ["auto", null, undefined] as const) assert.ok(hwOnlyWanted("h265", s, noH264()), String(s));
        assert.ok(hwOnlyWanted("h265", "h265", noH264()));
        for (const s of ["vp9", "h264", "av1"] as const) assert.ok(!hwOnlyWanted("h265", s, noH264()), s);
        assert.ok(!hwOnlyWanted("h265", "auto", caps()), "com H.264: so fixado");
        assert.ok(!hwOnlyWanted("h265", "auto", noH264({ sendable: new Set() })), "antes da medicao: nao");
        assert.ok(!hwOnlyWanted("av1", "auto", noH264()), "nem a sonda nem o recurso do AV1");
        assert.ok(hwOnlyWanted("av1", "av1", noH264()));
    });

    test("negociacao: o H.265 primeiro, o VP9 logo depois (nunca o VP8); sem VP9, a ordem do Chromium; o H.265 negociado na troca no ar", () => {
        let applied: Codec[] = [];
        const ok = { setCodecPreferences: (list: Codec[]) => { applied = list; } } as unknown as RTCRtpTransceiver;
        setCaps([plain("VP8"), plain("AV1", AV1_SEND), plain("VP9", "profile-id=0"), plain("VP9", "profile-id=2"), plain("H265", H265_SEND)]);
        const d = chooseCodec(VIEWER, "auto", noH264());
        assert.equal(applyCodecPreferences(ok, d.codec, d.h264Profile, d.h264Backup), "H265 primeiro (1 variante(s), capacidades do sender; sem reserva H.264)", "com a lista curta, o log não promete o VP9");
        setGpuOnlyListForTests(false);
        try {
            assert.equal(applyCodecPreferences(ok, d.codec, d.h264Profile, d.h264Backup), "H265 primeiro (1 variante(s), capacidades do sender; sem reserva H.264; VP9 logo depois)");
        } finally {
            setGpuOnlyListForTests(null);
        }
        assert.deepEqual(applied.map(c => `${c.mimeType.slice(6)} ${c.sdpFmtpLine ?? ""}`.trim()), [`H265 ${H265_SEND}`, "VP9 profile-id=0", "VP9 profile-id=2", "VP8", `AV1 ${AV1_SEND}`]);
        setCaps([plain("VP8"), plain("H265", H265_SEND)]);
        assert.equal(applyCodecPreferences(ok, "h265", null), "H265 primeiro (1 variante(s), capacidades do sender; sem reserva H.264)");
        assert.deepEqual(applied.map(c => c.mimeType), ["video/H265", "video/VP8"]);
        // com reserva H.264 (um Discord com H.264): como antes, sem o VP9 no texto
        setCaps([plain("VP8"), plain("VP9", "profile-id=0"), h264(1, "42001f"), plain("H265", H265_SEND)]);
        assert.equal(applyCodecPreferences(ok, "h265", "42001f"), "H265 primeiro (1 variante(s), capacidades do sender; reserva H.264 perfil 42001f logo depois)");
        assert.deepEqual(applied.slice(0, 3).map(c => c.mimeType), ["video/H265", "video/H264", "video/VP8"]);
        const negotiated = [plain("VP9", "profile-id=0"), plain("H265", `${H265_SEND};x-google-max-bitrate=8000`)];
        assert.equal(pickNegotiatedCodec(negotiated, d)?.mimeType, "video/H265");
        // o espectador nao negociou H.265: a troca no ar acha o VP9 (o que o automatico escolheria)
        assert.equal(pickNegotiatedCodec(negotiated, chooseCodec(NO_H265, "auto", noH264()))?.mimeType, "video/VP9");
        // o AV1 sem reserva continua com a ordem do Chromium (sem o VP9 na frente)
        assert.deepEqual(sortCodecs([plain("VP8"), plain("VP9", "profile-id=0"), plain("AV1", AV1_SEND)], "av1").sorted.map(c => c.mimeType), ["video/AV1", "video/VP8", "video/VP9"]);
    });
});
