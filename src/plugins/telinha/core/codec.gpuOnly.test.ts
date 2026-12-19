/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A decisao so pela placa (core/codec.ts → chooseGpuCodec): regra do dono (19/12), sem processador automatico; a unica
// excecao e o VP9 fixado na mao. Todo o resto vai pela placa (H.264, H.265, AV1) ou e recusado, com o motivo.
// Rodar:  pnpm test:file src/plugins/telinha/core/codec.gpuOnly.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { chooseGpuCodec, type LocalCodecCaps, whyNoGpuSendHere } from "./codec";

const H265_SEND = "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST";
const AV1_SEND = "level-idx=5;profile=0;tier=0";

/** Este PC: H.264 na placa, H.265 e AV1 na placa, sondas ok. */
function pc(over: Partial<LocalCodecCaps> = {}): LocalCodecCaps {
    return {
        h264HwDecode: true, h264HwEncode: true, h264HwProfile: "42001f", h264HighHwDecode: false, h264HighHwProfile: null, h264HighProbeOk: false,
        h265HwDecode: true, h265HwFmtp: H265_SEND, h265ProbeOk: true, av1HwDecode: true, av1HwFmtp: AV1_SEND, av1ProbeOk: true, av1HwFeature: true,
        sendable: new Set(["vp8", "h264", "av1", "vp9", "h265"]), ...over
    };
}

/** Um Discord sem H.264 (sem OpenH264): o H.264 nao e enviavel e a placa nao tem perfil H.264. */
const noH264 = (over: Partial<LocalCodecCaps> = {}) => pc({ h264HwEncode: false, h264HwProfile: null, sendable: new Set(["vp8", "av1", "vp9", "h265"]), ...over });
/** Um PC com H.264 no Discord, mas sem H.264 pela placa. */
const noGpuH264 = (over: Partial<LocalCodecCaps> = {}) => pc({ h264HwEncode: false, h264HwProfile: null, ...over });

const HW = { h264HwDecode: true, hwDecode: { v: 1, h265: true, av1: true } };
const SW_DECODE = { h264HwDecode: false, hwDecode: { v: 1, h265: true, av1: true } };
const NO_H265 = { h264HwDecode: true, hwDecode: { v: 1, av1: true } };
const NO_AV1 = { h264HwDecode: true, hwDecode: { v: 1, h265: true } };

const PREFIX = "H.264 fixado nas configurações, mas este PC não codifica H.264 pela placa → ";
const NO_VIEWER_H265 = "o espectador não anuncia H.265 por hardware (não tem, ou é uma versão antiga do Telinha)";
const NO_H264_REFUSAL = `automático: este Discord não oferece H.264, e o H.265 da placa não vai (${NO_VIEWER_H265})`;

describe("chooseGpuCodec: Discord com H.264", () => {
    test("automatico com H.264 na placa e o espectador com H.264 na placa: h264", () => {
        const r = chooseGpuCodec(HW, "auto", pc());
        assert.equal(r.refused, undefined);
        assert.equal(r.decision?.codec, "h264");
        assert.equal(r.decision?.h264Profile, "42001f");
    });

    test("automatico sem H.264 pela placa: recusa, sem '→ VP9'", () => {
        assert.deepEqual(chooseGpuCodec(HW, "auto", noGpuH264()), { refused: "automático: este PC não codifica H.264 por hardware" });
    });

    test("espectador sem H.264 na placa, este PC com: h264 (a placa codifica e o espectador decodifica por software)", () => {
        const r = chooseGpuCodec(SW_DECODE, "auto", pc());
        assert.equal(r.decision?.codec, "h264");
        assert.match(r.decision?.reason ?? "", /o espectador decodifica H\.264 por software/);
    });
});

describe("chooseGpuCodec: Discord sem H.264", () => {
    test("H.265 liberado e o espectador com H.265: h265", () => {
        const r = chooseGpuCodec(HW, "auto", noH264());
        assert.equal(r.decision?.codec, "h265");
        assert.match(r.decision?.reason ?? "", /^automático: este Discord não oferece H\.264 → H\.265 pela placa/);
    });

    test("espectador sem H.265: recusa, com o motivo sem '→ VP9'", () => {
        assert.deepEqual(chooseGpuCodec(NO_H265, "auto", noH264()), { refused: NO_H264_REFUSAL });
    });

    test("H.265 travado (a sonda nao passou): recusa", () => {
        const r = chooseGpuCodec(HW, "auto", noH264({ h265ProbeOk: false }));
        assert.equal(r.decision, undefined);
        assert.equal(r.refused, "automático: este Discord não oferece H.264, e o H.265 da placa não vai (a sonda WebCodecs do H.265 não passou neste PC)");
    });

    test("a placa desligada (h264HwOff): recusa", () => {
        const r = chooseGpuCodec(HW, "auto", noH264({ h264HwOff: true }));
        assert.match(r.refused ?? "", /a placa de vídeo está desligada neste PC/);
        assert.doesNotMatch(r.refused ?? "", /VP9|VP8/);
    });
});

describe("chooseGpuCodec: formatos fixados", () => {
    test("vp9 fixado: decision vp9, exatamente o do chooseCodec", () => {
        assert.deepEqual(chooseGpuCodec(HW, "vp9", pc()), { decision: { codec: "vp9", reason: "fixado nas configurações" } });
    });

    test("vp8 (velho) fixado vale como vp9", () => {
        assert.deepEqual(chooseGpuCodec(HW, "vp8", pc()), { decision: { codec: "vp9", reason: "fixado nas configurações" } });
    });

    test("vp9 fixado com VP9 nao enviavel: o que o chooseCodec der (vp8)", () => {
        const r = chooseGpuCodec(HW, "vp9", pc({ sendable: new Set(["vp8", "h264"]) }));
        assert.deepEqual(r, { decision: { codec: "vp8", reason: "VP9 (configurações) indisponível neste cliente; VP9 indisponível → VP8" } });
    });

    test("h264 fixado com H.264 na placa: h264", () => {
        const r = chooseGpuCodec(HW, "h264", pc());
        assert.equal(r.decision?.codec, "h264");
        assert.equal(r.decision?.reason, "fixado nas configurações");
    });

    test("h264 fixado sem placa, Discord sem H.264, com H.265 ok: h265 com o prefixo", () => {
        const r = chooseGpuCodec(HW, "h264", noH264());
        assert.equal(r.decision?.codec, "h265");
        assert.ok(r.decision?.reason.startsWith(`${PREFIX}automático: este Discord não oferece H.264 → H.265 pela placa`));
    });

    test("h264 fixado sem placa e sem H.265: recusa com o prefixo", () => {
        assert.deepEqual(chooseGpuCodec(NO_H265, "h264", noH264()), { refused: PREFIX + NO_H264_REFUSAL });
    });

    test("h264 fixado, Discord com H.264 mas sem H.264 na placa: recusa com o prefixo (nunca o OpenH264)", () => {
        assert.deepEqual(chooseGpuCodec(HW, "h264", noGpuH264()), { refused: `${PREFIX}automático: este PC não codifica H.264 por hardware` });
    });

    test("h264 fixado, Discord sem H.264 mas com a placa marcada (h264HwEncode ligado): ainda vale como sem H.264", () => {
        const r = chooseGpuCodec(NO_H265, "h264", noH264({ h264HwEncode: true }));
        assert.ok(r.refused?.startsWith(PREFIX));
    });

    test("h265 fixado que vai: h265", () => {
        const r = chooseGpuCodec(HW, "h265", pc());
        assert.equal(r.decision?.codec, "h265");
        assert.match(r.decision?.reason ?? "", /^fixado nas configurações \(H\.265 por hardware nos dois lados/);
    });

    test("h265 fixado que nao vai, com H.264 na placa: cai no automatico (h264), motivo do H.265 na frente", () => {
        const r = chooseGpuCodec(NO_H265, "h265", pc());
        assert.equal(r.decision?.codec, "h264");
        assert.ok(r.decision?.reason.startsWith(`H.265 fixado nas configurações, mas ${NO_VIEWER_H265} → automático:`));
    });

    test("h265 fixado que nao vai, sem H.264 na placa: o automatico cairia no VP9, entao recusa (sem '→ VP9')", () => {
        const r = chooseGpuCodec(NO_H265, "h265", noGpuH264());
        assert.equal(r.decision, undefined);
        assert.equal(r.refused, "H.265 fixado nas configurações, mas o H.264 da placa está desligado neste PC (travou, sonda rodando ou quedas para software), e o H.265 vai junto → automático: este PC não codifica H.264 por hardware");
        assert.doesNotMatch(r.refused ?? "", /VP9/);
    });

    test("av1 fixado que vai: av1", () => {
        assert.equal(chooseGpuCodec(HW, "av1", pc()).decision?.codec, "av1");
    });

    test("av1 fixado que nao vai, com H.264 na placa: cai no h264; sem placa, recusa", () => {
        assert.equal(chooseGpuCodec(NO_AV1, "av1", pc()).decision?.codec, "h264");
        const r = chooseGpuCodec(NO_AV1, "av1", noGpuH264());
        assert.equal(r.decision, undefined);
        assert.doesNotMatch(r.refused ?? "", /VP9|VP8/);
    });

    test("av1 fixado, VP9 nao enviavel, sem placa: recusa sem '; VP9 indisponível → VP8'", () => {
        const r = chooseGpuCodec(SW_DECODE, "av1", noGpuH264({ av1ProbeOk: false, sendable: new Set(["vp8", "h264", "av1"]) }));
        assert.equal(r.decision, undefined);
        assert.doesNotMatch(r.refused ?? "", /VP8|VP9/);
    });
});

describe("whyNoGpuSendHere: este PC claramente sem encoder pela placa", () => {
    const NONE = { h264HwEncode: false, h264HwProfile: null, h265HwFmtp: null, av1HwFmtp: null };
    const TEXT = "este PC não tem codificador de vídeo pela placa de vídeo (H.264, H.265 ou AV1) que o Discord ofereça";

    test("medição não terminou (sendable vazio): null", () => {
        assert.equal(whyNoGpuSendHere(pc({ ...NONE, sendable: new Set() })), null);
    });

    for (const [name, over] of [
        ["só H.264", { h264HwEncode: true, h264HwProfile: "42001f" }],
        ["só H.264 High", { h264HighHwProfile: "640032" }],
        ["só H.265", { h265HwFmtp: H265_SEND }],
        ["só AV1", { av1HwFmtp: AV1_SEND }]
    ] as const) {
        test(`${name}: null`, () => {
            assert.equal(whyNoGpuSendHere(pc({ ...NONE, ...over })), null);
        });
    }

    test("nada: o texto", () => {
        assert.equal(whyNoGpuSendHere(pc(NONE)), TEXT);
    });

    test("H.264 com perfil mas desligado por trava (h264HwOff, h264HwEncode false): null", () => {
        assert.equal(whyNoGpuSendHere(pc({ ...NONE, h264HwProfile: "42001f", h264HwOff: true })), null);
    });
});
