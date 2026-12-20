/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A sonda WebCodecs do H.265 num Discord sem H.264 no sender (1.0.9269 no Windows, sem o OpenH264), com o formato de video
// no AUTOMATICO: sem H.264 nao ha sonda do Baseline nem do High, entao a do H.265 roda sozinha (core/stuckEncoder.ts →
// settleHwOnly, com hwOnlyWanted valendo no automatico) e o automatico passa a mandar H.265 pela placa para quem o
// decodifica na placa. Num PC NVIDIA com H.265 Main na placa (a sonda de codecs falsa, com o fmtp do Chrome 156). Estado
// do modulo e do processo: a ordem importa.
// Rodar:  pnpm test:file src/plugins/telinha/core/stuckEncoder.noH264.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { getEventLog } from "@plugins/telinha/store";
import { eventually } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { pluginSettings } from "@test/fakes/vencord";
import { installWebRtc, rtpCapabilities, type WebRtcEnv } from "@test/fakes/webrtc";
import { type FakeWorker, healthyProbe, installWorker, stuckProbe, type WorkerEnv } from "@test/fakes/worker";

import { chooseCodec, getLocalCaps, isH264HwStuck, setH264HwStuck } from "./codec";
import { ENCODER_PROBE_TIMING } from "./encoderProbe";
import {
    type EncoderEnv, forgetStuckEncoder, h265ProbeRecord, h265StuckRecord, noteStreamStarting, onCodecSettingChanged, onStreamStopped, PROBE_START, settleH265, startLocalCaps,
    STUCK_NOTICE_H265_ONLY, stuckEncoderDiagnostics, stuckNoticeH265
} from "./stuckEncoder";

const NV_ENV: EncoderEnv = { vendorId: "10de", deviceId: "2484", driver: "32.0.16.2101", chrome: "152.0.7977.167", discord: "1.0.9269" };
const H265_SEND = "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST";
const CODEC = "hvc1.1.6.L123.B0";
const OK_DETAIL = "30 pacotes de 30 quadros";
const vcodec = (mimeType: string, sdpFmtpLine?: string): RTCRtpCodec => ({ mimeType, clockRate: 90000, ...(sdpFmtpLine ? { sdpFmtpLine } : {}) });
/** O sender desse Discord: sem nenhum H.264. */
const SENDER = [vcodec("video/VP8"), vcodec("video/rtx"), vcodec("video/AV1", "level-idx=5;profile=0;tier=0"), vcodec("video/VP9", "profile-id=0"), vcodec("video/H265", H265_SEND)];
const RECEIVER = [vcodec("video/VP8"), vcodec("video/H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"), vcodec("video/VP9", "profile-id=0"), vcodec("video/H265", H265_SEND)];
const BOTH = { h264HwDecode: true, hwDecode: { v: 1, h264High: true, h265: true } };

let rtc: WebRtcEnv;
let native: NativeEnv;
let workers: WorkerEnv | null = null;
const timing = { ...ENCODER_PROBE_TIMING };

const configOf = (w: FakeWorker) => (w.posted[0] as { config: Record<string, unknown>; }).config;
const h265Line = () => stuckEncoderDiagnostics().split("\n").find(l => l.startsWith("H.265: "));

before(() => {
    rtc = installWebRtc();
    rtpCapabilities.sender = { ...rtpCapabilities.sender, video: SENDER };
    rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video: RECEIVER };
    rtc.mediaCapabilities.hwEncode = ["h265"];
    rtc.mediaCapabilities.hwDecode = ["42001f", "h265"];
    native = installNative({
        gpuEnvironment: async () => ({ vendorId: 0x10de, deviceId: 0x2484, driverVersion: NV_ENV.driver, chrome: NV_ENV.chrome, discord: NV_ENV.discord, error: null })
    });
    pluginSettings.load({ codec: "auto" });
    Object.assign(PROBE_START, { delayMs: 0, confirmMs: 0 });
    Object.assign(ENCODER_PROBE_TIMING, { configureMs: 40, noChunkMs: 60, flushMs: 60 });
});

after(() => {
    workers?.restore();
    Object.assign(ENCODER_PROBE_TIMING, timing);
    native.restore();
    rtc.restore();
});

describe("Discord sem H.264, formato de video no automatico", () => {
    test("inicio da sessao: so a sonda do H.265 roda (sem Baseline nem High) e o automatico manda H.265 pela placa, sem reserva H.264", async () => {
        workers = installWorker(healthyProbe());
        const lines: string[] = [];
        await startLocalCaps(line => lines.push(line));
        await eventually(() => lines.length === 1);
        assert.deepEqual(workers.instances.map(w => configOf(w).codec), [CODEC], "nem a sonda do Baseline, nem a do High, nem a do AV1");
        assert.match(lines[0], /^Capacidades locais: H\.264 por hardware — decodifica: sim, codifica: não \(este Discord não oferece H\.264\); envia: vp8, av1, vp9, h265; /);
        assert.match(lines[0], /; sonda WebCodecs H\.264 placa: não feita \(este Discord não oferece H\.264\)/);
        assert.ok(lines[0].endsWith(`; sonda WebCodecs H.265: ok (${OK_DETAIL})`), lines[0]);
        assert.equal(h265ProbeRecord()?.verdict, "ok");
        assert.equal(getLocalCaps().h265ProbeOk, true);
        const d = chooseCodec(BOTH, "auto");
        assert.equal(d.codec, "h265");
        assert.ok(!("h264Profile" in d), "sem reserva H.264");
        assert.match(d.reason, /^automático: este Discord não oferece H\.264 → H\.265 pela placa/);
        assert.match(h265Line()!, /; H\.265 no automático \(este Discord não oferece H\.264\) ligado \(só com quem anuncia H\.265 por hardware\)$/);
        workers.restore();
        workers = null;
    });

    test("um envio em H.265 que travou: o aviso diz que nada sobra pela placa (sem H.264 aqui), so o VP9 escolhido na mao", () => {
        assert.equal(stuckNoticeH265(), STUCK_NOTICE_H265_ONLY);
        assert.match(STUCK_NOTICE_H265_ONLY, /Este Discord não oferece H\.264, e o H\.265 da placa fica desligado neste PC: para transmitir pelo processador, escolha VP9/);
        assert.ok(!/da próxima vez vai sem o H\.265/.test(stuckNoticeH265()));
    });

    test("fixado em H.265: o mesmo H.265 (o diagnostico diz 'fixado'); em VP9: a sonda do H.265 nao vale", () => {
        pluginSettings.set("codec", "h265");
        assert.match(h265Line()!, /; H\.265 fixado ligado \(só com quem anuncia H\.265 por hardware\)$/);
        pluginSettings.set("codec", "vp9");
        assert.equal(onCodecSettingChanged(), null);
        assert.match(h265Line()!, /; H\.265 fixado desligado \(o formato de vídeo não está em H\.265\)$/);
        pluginSettings.set("codec", "auto");
    });

    test("a placa travada (o registro do H.264 deste PC) segura a sonda do H.265 tambem; o H.265 no automatico fica desligado", () => {
        pluginSettings.set("hwH265Probe", null);
        setH264HwStuck(true);
        assert.equal(settleH265(NV_ENV, 0), null);
        assert.match(h265Line()!, /sonda WebCodecs H\.265: não feita \(o H\.264 da placa está desligado neste PC, e o H\.265 vai junto\); H\.265 no automático \(este Discord não oferece H\.264\) desligado$/);
        assert.equal(chooseCodec(BOTH, "auto").codec, "vp9");
        setH264HwStuck(false);
    });

    test("o botao 'Tentar a placa de vídeo de novo' (sem H.264 para testar: 'h265Now'): a sonda do H.265 roda de novo na hora", async () => {
        workers = installWorker(healthyProbe());
        assert.equal(forgetStuckEncoder(), "h265Now");
        await eventually(() => getLocalCaps().h265ProbeOk === true);
        assert.deepEqual(workers.instances.map(w => configOf(w).codec), [CODEC]);
        assert.equal(chooseCodec(BOTH, "auto").codec, "h265");
        workers.restore();
        workers = null;
    });

    test("o botao com transmissao no ar: 'h265Later' (o H.265 dela fica como esta, nada de sonda agora); quando ela acaba, o botao vale e a sonda roda", async () => {
        workers = installWorker(healthyProbe());
        noteStreamStarting(true);
        try {
            assert.equal(forgetStuckEncoder(), "h265Later");
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.equal(workers.instances.length, 0, "com a transmissao no ar a sonda nao roda");
            assert.equal(getLocalCaps().h265ProbeOk, true, "o H.265 que a transmissao usa nao muda");
            assert.equal(h265ProbeRecord()?.verdict, "ok", "nem o resultado salvo");
            assert.equal(chooseCodec(BOTH, "auto").codec, "h265", "quem chega agora ainda recebe H.265");
        } finally {
            noteStreamStarting(false);
        }
        const run = onStreamStopped();
        assert.equal(h265ProbeRecord(), null, "a transmissao acabou: o botao esquece o ok");
        assert.ok(run, "e a sonda roda");
        await run;
        assert.equal(workers.instances.length, 1);
        assert.equal(getLocalCaps().h265ProbeOk, true);
        assert.equal(onStreamStopped(), null, "o botao vale uma vez so");
        workers.restore();
        workers = null;
    });
});

// O botao com o H.265 marcado "travou" (num Discord sem H.264, o unico formato pela placa): o "travou" fica, marcado para
// outro teste (campo `retest`), e so um "ok" da sonda dele, rodando fora de uma transmissao, o troca. Nunca as cegas. O
// pedido vale UMA tentativa da sonda; com uma sonda que travou nesta sessao, o botao so vale depois de reiniciar.
describe("Discord sem H.264: o botao com o H.265 que travou", () => {
    const BROKEN = { at: new Date(2026, 10, 18, 22, 0).getTime(), env: NV_ENV, verdict: "broken", detail: "o encoder da placa de vídeo travou numa transmissão em H.265", codec: CODEC, source: "stream", v: 2 };
    const raw = () => pluginSettings.get("hwH265Probe") as Record<string, unknown> | null;
    const marked = () => {
        pluginSettings.set("hwH265Probe", BROKEN);
        assert.equal(settleH265(NV_ENV, 0), null, "o travou salvo vale: sem sonda");
        assert.equal(getLocalCaps().h265ProbeOk, false);
        assert.equal(chooseCodec(BOTH, "auto").codec, "vp9", "sem nada pela placa (quem transmite deixa o espectador de fora)");
    };

    test("a sonda passa: o travou some e o H.265 volta", async () => {
        marked();
        workers = installWorker(healthyProbe());
        assert.equal(forgetStuckEncoder(), "h265Now");
        assert.deepEqual(raw(), { ...BROKEN, retest: true }, "na hora: o travou fica, so marcado para outro teste");
        await eventually(() => h265ProbeRecord()?.verdict === "ok");
        assert.deepEqual(workers.instances.map(w => configOf(w).codec), [CODEC]);
        assert.ok(!("retest" in raw()!), "o ok da sonda troca o registro inteiro");
        assert.equal(getLocalCaps().h265ProbeOk, true);
        assert.equal(chooseCodec(BOTH, "auto").codec, "h265");
        workers.restore();
        workers = null;
    });

    test("a sonda inconclusiva: o travou fica, sem o pedido (ele vale uma tentativa: a proxima abertura nao roda a sonda de novo)", async () => {
        marked();
        workers = installWorker(w => w.emit({ ev: "done", verdict: "unsupported" }));
        assert.equal(forgetStuckEncoder(), "h265Now");
        await eventually(() => /sonda WebCodecs H\.265: inconclusiva/.test(h265Line()!));
        assert.equal(workers.instances.length, 1);
        assert.deepEqual(raw(), BROKEN, "o pedido saiu; o travou fica");
        assert.equal(getLocalCaps().h265ProbeOk, false);
        assert.equal(chooseCodec(BOTH, "auto").codec, "vp9");
        workers.restore();
        // a proxima abertura (settleH265): o travou salvo vale, sem rodar (so outro aperto no botao testa de novo)
        workers = installWorker(healthyProbe());
        assert.equal(settleH265(NV_ENV, 0), null);
        assert.equal(workers.instances.length, 0);
        assert.equal(h265ProbeRecord()?.verdict, "broken");
        workers.restore();
        workers = null;
    });

    test("travou uma vez e a 2a inconclusiva (nada pela placa nesta sessao): o pedido tambem sai, para nao repetir isso a cada abertura", async () => {
        marked();
        let round = 0;
        workers = installWorker((w, data) => (round++ === 0 ? stuckProbe()(w, data) : w.emit({ ev: "done", verdict: "unsupported" })));
        const seen = new Set(getEventLog());
        assert.equal(forgetStuckEncoder(), "h265Now");
        await eventually(() => /a 2ª rodada não conseguiu dizer/.test(h265Line()!));
        assert.equal(workers.instances.length, 2);
        assert.deepEqual(raw(), BROKEN);
        // o log nao promete outra sonda na proxima abertura (o "travou" salvo vale e o pedido ja saiu): diz o que fazer
        const warn = getEventLog().filter(e => !seen.has(e)).map(e => e.msg).find(m => m.startsWith("A sonda WebCodecs travou com o H.265")) ?? "";
        assert.ok(warn.endsWith("e o \"travou\" salvo do H.265 continua valendo (o novo teste pedido pelo botão foi este); para testar de novo, aperte "
            + "\"Tentar a placa de vídeo de novo\" outra vez e reinicie o Discord"), warn);
        assert.ok(!warn.includes("roda de novo na próxima vez"), warn);
        workers.restore();
        workers = null;
        setH264HwStuck(false);
    });

    test("sem sonda (sem Worker): o travou fica, com o pedido", async () => {
        marked();
        assert.equal(forgetStuckEncoder(), "h265Now");
        await eventually(() => /sonda WebCodecs H\.265: não feita \(sem Worker\)/.test(h265Line()!));
        assert.deepEqual(raw(), { ...BROKEN, retest: true });
        assert.equal(getLocalCaps().h265ProbeOk, false);
    });

    test("a sonda trava de novo (2 rodadas): o travou novo fica, sem o pedido (so outro aperto no botao testa de novo)", async () => {
        marked();
        workers = installWorker(stuckProbe());
        assert.equal(forgetStuckEncoder(), "h265Now");
        await eventually(() => h265ProbeRecord()?.detail.endsWith("confirmado na 2ª rodada"));
        assert.equal(h265ProbeRecord()?.verdict, "broken");
        assert.equal(h265ProbeRecord()?.source, undefined, "agora visto pela sonda");
        assert.ok(!("retest" in raw()!));
        assert.equal(getLocalCaps().h265ProbeOk, false);
        workers.restore();
        workers = null;
        setH264HwStuck(false);
        assert.equal(settleH265(NV_ENV, 0), null, "na proxima abertura: vale sem rodar");
    });

    test("a sonda travou NESTA sessao (um encoder pode estar preso na placa): o botao responde 'restart', sem soltar nada nem rodar a sonda", async () => {
        pluginSettings.set("hwH265Probe", null);
        workers = installWorker(stuckProbe());
        await settleH265(NV_ENV, 0);
        assert.equal(h265ProbeRecord()?.verdict, "broken");
        assert.ok(h265StuckRecord(), "a pagina mostra a linha e o botao");
        assert.equal(forgetStuckEncoder(), "restart");
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(workers.instances.length, 2, "nenhuma rodada nova");
        assert.equal(isH264HwStuck(), true, "nada pela placa ate reiniciar");
        assert.equal(raw()!.retest, true, "o pedido fica para a proxima abertura");
        workers.restore();
        // a proxima abertura do Discord: o pedido vale, e a sonda roda (aqui passa)
        setH264HwStuck(false);
        workers = installWorker(healthyProbe());
        await settleH265(NV_ENV, 0);
        assert.equal(workers.instances.length, 1);
        assert.equal(h265ProbeRecord()?.verdict, "ok");
        workers.restore();
        workers = null;
    });

    test("com transmissao no ar: nada muda agora (nem o pedido e gravado); quando ela acaba, a sonda roda e so o ok esquece", async () => {
        marked();
        workers = installWorker(healthyProbe());
        noteStreamStarting(true);
        try {
            assert.equal(forgetStuckEncoder(), "h265Later");
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.deepEqual(raw(), BROKEN, "o registro fica como esta");
            assert.equal(workers.instances.length, 0);
            assert.equal(onStreamStopped(), null, "ainda no ar: o botao continua esperando");
            assert.deepEqual(raw(), BROKEN);
        } finally {
            noteStreamStarting(false);
        }
        const run = onStreamStopped();
        assert.deepEqual(raw(), { ...BROKEN, retest: true }, "a transmissao acabou: o botao vale");
        assert.ok(run);
        await run;
        assert.equal(workers.instances.length, 1);
        assert.equal(h265ProbeRecord()?.verdict, "ok");
        assert.equal(getLocalCaps().h265ProbeOk, true);
        workers.restore();
        workers = null;
    });

    test("a linha da pagina do plugin (h265StuckRecord): so com o travou e o H.265 valendo (no automatico, num Discord sem H.264)", () => {
        assert.equal(h265StuckRecord(), null, "ok: nada");
        pluginSettings.set("hwH265Probe", BROKEN);
        assert.equal(h265StuckRecord()?.at, BROKEN.at);
        pluginSettings.set("codec", "vp9");
        assert.equal(h265StuckRecord(), null, "VP9 escolhido na mao: o H.265 nao vale");
        pluginSettings.set("codec", "auto");
        pluginSettings.set("hwH265Probe", null);
    });
});
