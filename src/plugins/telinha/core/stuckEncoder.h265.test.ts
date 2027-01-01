/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A rede de seguranca do H.265 (core/stuckEncoder.ts → settleH265 / runH265Probe / noteH265Failed), num PC com NVIDIA
// que codifica e decodifica 42001f, 640032 e H.265 Main na placa (a sonda de codecs falsa, com o fmtp do Chrome 156). A
// sonda WebCodecs do H.265 (hvc1.1.6.L123.B0, sobre um Worker falso) so roda depois das do Baseline e do High, segura o
// H.264 da placa enquanto roda, confirma um "travou" com uma 2a rodada (um Worker preso conta como travou), e o resultado
// fica salvo por ambiente (hwH265Probe). Um envio em H.265 que falha marca o H.265, nunca o H.264. Estado do modulo e do
// processo: a ordem importa.
// Rodar:  pnpm test:file src/plugins/telinha/core/stuckEncoder.h265.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { after, before, describe, test, type TestContext } from "node:test";

import { getEventLog, type TelinhaEvent } from "@plugins/telinha/store";
import { eventually } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { pluginSettings } from "@test/fakes/vencord";
import { DEFAULT_VIDEO_CODECS, installWebRtc, rtpCapabilities, type WebRtcEnv } from "@test/fakes/webrtc";
import { type FakeWorker, healthyProbe, installWorker, stuckProbe, type WorkerEnv } from "@test/fakes/worker";

import { chooseCodec, getLocalCaps, setH264HwStuck, setH265ProbeOk } from "./codec";
import { ENCODER_PROBE_TIMING } from "./encoderProbe";
import {
    type EncoderEnv, forgetStuckEncoder, h265ProbeCodec, h265ProbeRecord, HW_ONLY_RECORD_VERSION, noteH265Failed, noteHwOnlySendFailure, noteStreamStarting, noteStuckEncoder, onCodecSettingChanged,
    onStreamStopped, PROBE_START, probeRecord, resetHwOnlySendFailuresForTests, runH265Probe, settleH265, startLocalCaps, STUCK_NOTICE_H265, stuckEncoderDiagnostics, stuckNoticeH265,
    stuckRecord
} from "./stuckEncoder";

const NV_ENV: EncoderEnv = { vendorId: "10de", deviceId: "2484", driver: "32.0.16.2101", chrome: "152.0.7977.167", discord: "1.0.9266" };
const H265_SEND = "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST";
const CODEC = "hvc1.1.6.L123.B0";
const h264 = (profile: string): RTCRtpCodec => ({ mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}` });
/** Espectadores: com H.265 e High na placa, e um da v0.3.3 (so High). */
const BOTH = { h264HwDecode: true, hwDecode: { v: 1, h264High: true, h265: true } };
const V033 = { h264HwDecode: true, hwDecode: { v: 1, h264High: true } };
const OK_DETAIL = "30 pacotes de 30 quadros";
const STUCK = "nenhum pacote em 0.06 s desde o 1º quadro (o flush() não terminou)";
const AT = new Date(2026, 10, 2, 10, 0).getTime();

let rtc: WebRtcEnv;
let native: NativeEnv;
let workers: WorkerEnv | null = null;
const timing = { ...ENCODER_PROBE_TIMING };

function logMark() {
    const seen = new Set<TelinhaEvent>(getEventLog());
    return () => getEventLog().filter(e => !seen.has(e)).map(e => `${e.level}: ${e.msg}`);
}

function workersFor(...scripts: NonNullable<WorkerEnv["script"]>[]) {
    let n = 0;
    return installWorker((w, data) => scripts[Math.min(n++, scripts.length - 1)](w, data));
}

const configOf = (w: FakeWorker) => (w.posted[0] as { config: Record<string, unknown>; }).config;
const h265Line = () => stuckEncoderDiagnostics().split("\n").find(l => l.startsWith("H.265: "));

before(() => {
    rtc = installWebRtc();
    const video = [...DEFAULT_VIDEO_CODECS, h264("640032"), { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: H265_SEND }];
    rtpCapabilities.sender = { ...rtpCapabilities.sender, video };
    rtpCapabilities.receiver = { ...rtpCapabilities.receiver, video };
    rtc.mediaCapabilities.hwEncode = ["42001f", "640032", "h265"];
    rtc.mediaCapabilities.hwDecode = ["42001f", "640032", "h265"];
    native = installNative({
        gpuEnvironment: async () => ({ vendorId: 0x10de, deviceId: 0x2484, driverVersion: NV_ENV.driver, chrome: NV_ENV.chrome, discord: NV_ENV.discord, error: null })
    });
    // o H.265 e so manual: a sonda dele so roda com ele fixado
    pluginSettings.load({ codec: "h265" });
    Object.assign(PROBE_START, { delayMs: 0, confirmMs: 0 });
    Object.assign(ENCODER_PROBE_TIMING, { configureMs: 40, noChunkMs: 60, flushMs: 60 });
});

after(() => {
    workers?.restore();
    Object.assign(ENCODER_PROBE_TIMING, timing);
    native.restore();
    rtc.restore();
});

describe("inicio da sessao num ambiente novo", () => {
    test("Baseline, High e H.265 (hvc1.1.6.L123.B0, Main, annexb), uma depois da outra: ok as tres, H.265 so com quem anuncia H.265", async () => {
        workers = installWorker(healthyProbe());
        const lines: string[] = [];
        const since = logMark();
        await startLocalCaps(line => lines.push(line));
        await eventually(() => lines.length === 1);
        assert.deepEqual(workers.instances.map(w => configOf(w).codec), ["avc1.42001f", "avc1.640032", CODEC]);
        assert.deepEqual(configOf(workers.instances[2]), {
            codec: CODEC, width: 1280, height: 720, framerate: 30, bitrate: 2_000_000, hardwareAcceleration: "prefer-hardware", latencyMode: "realtime", hevc: { format: "annexb" }
        });
        assert.ok(workers.instances.every(w => w.terminated));
        assert.match(lines[0], new RegExp(`H\\.265 por hardware — decodifica: sim, codifica: sim \\(${H265_SEND}\\); placa de vídeo 10de:2484, `));
        assert.ok(lines[0].endsWith(`; sonda WebCodecs H.264 High: ok (${OK_DETAIL}); sonda WebCodecs H.265: ok (${OK_DETAIL})`), lines[0]);
        assert.deepEqual({ ...h265ProbeRecord()!, at: 0 }, { at: 0, env: NV_ENV, verdict: "ok", detail: OK_DETAIL, codec: CODEC });
        assert.ok(since().includes(`info: Sonda WebCodecs do H.265 (${CODEC}) da placa de vídeo: ok (${OK_DETAIL}); com o H.265 fixado, vai H.265 para quem também decodifica H.265 por hardware`));

        assert.equal(getLocalCaps().h265ProbeOk, true);
        assert.deepEqual({ ...chooseCodec(BOTH, "h265"), reason: "" }, { codec: "h265", h264Profile: "640032", h264Backup: "42001f", reason: "" });
        assert.equal(chooseCodec(V033, "auto").h264Profile, "640032", "espectador na v0.3.3: o High de antes");
        assert.match(h265Line()!, new RegExp(`^H\\.265: codifica na placa sim \\(${H265_SEND}\\), decodifica na placa sim, envia sim; sonda WebCodecs H\\.265: ok \\(${OK_DETAIL}\\); `
            + `salva: ok em \\S+ \\(${CODEC}: ${OK_DETAIL}\\); H\\.265 fixado ligado \\(só com quem anuncia H\\.265 por hardware\\)$`));
        workers.restore();
        workers = null;
    });
});

describe("settleH265: o resultado salvo deste ambiente, ou por que a sonda nao roda", () => {
    test("salvo neste ambiente: vale sem rodar; de outro driver ou de outro nivel: roda de novo", async () => {
        workers = installWorker(healthyProbe());
        assert.equal(settleH265(NV_ENV, 0), null);
        assert.equal(getLocalCaps().h265ProbeOk, true);
        pluginSettings.set("hwH265Probe", { at: AT, env: NV_ENV, verdict: "broken", detail: "x", codec: CODEC, source: "stream" });
        assert.equal(settleH265(NV_ENV, 0), null);
        assert.equal(getLocalCaps().h265ProbeOk, false);
        assert.match(h265Line()!, /sonda WebCodecs H\.265: travou \(feita em 02\/11 neste ambiente: x\) \[visto numa transmissão\]; salva: travou .* H\.265 fixado desligado$/);
        assert.equal(chooseCodec(BOTH, "auto").codec, "h264", "o H.265 travado: o High");
        assert.equal(workers.instances.length, 0);

        pluginSettings.set("hwH265Probe", { at: 1, env: { ...NV_ENV, driver: "31.0.1" }, verdict: "broken", detail: "x", codec: CODEC });
        await settleH265(NV_ENV, 0);
        assert.equal(workers.instances.length, 1, "outro driver: testa de novo");
        pluginSettings.set("hwH265Probe", { at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: "hvc1.1.6.L120.B0" });
        await settleH265(NV_ENV, 0);
        assert.equal(workers.instances.length, 2, "outro nivel: testa de novo");
        assert.equal(h265ProbeRecord()?.codec, CODEC);
        workers.restore();
    });

    test("nao roda: o H.264 da placa desligado (a placa AMD que trava nunca cria um encoder H.265), Baseline sem ok, sem Worker", () => {
        pluginSettings.set("hwH265Probe", null);
        workers = installWorker(healthyProbe());
        setH264HwStuck(true);
        assert.equal(settleH265(NV_ENV, 0), null);
        assert.match(h265Line()!, /não feita \(o H\.264 da placa está desligado neste PC, e o H\.265 vai junto\)/);
        assert.equal(chooseCodec(BOTH, "auto").codec, "vp9", "a placa travada: nem H.265 nem H.264");
        assert.equal(chooseCodec(BOTH, "h265").codec, "vp9", "nem fixado em H.265");
        setH264HwStuck(false);
        const baseline = pluginSettings.get("hwH264Probe");
        pluginSettings.set("hwH264Probe", { at: 1, env: NV_ENV, verdict: "unknown", detail: "x" });
        assert.equal(settleH265(NV_ENV, 0), null);
        assert.match(h265Line()!, /não feita \(a sonda do H\.264 Baseline não deu ok neste ambiente; sem H\.265 nesta sessão\)/);
        pluginSettings.set("hwH264Probe", baseline);
        assert.equal(workers.instances.length, 0);
        workers.restore();
        assert.equal(settleH265(NV_ENV, 0), null);
        assert.match(h265Line()!, /não feita \(sem Worker\)/);
    });

    test("no automatico (o H.265 nao fixado) a sonda nunca roda; fixar o H.265 depois do inicio roda ela na hora", async () => {
        pluginSettings.set("hwH265Probe", null);
        pluginSettings.set("codec", "auto");
        workers = installWorker(healthyProbe());
        try {
            assert.equal(settleH265(NV_ENV, 0), null);
            assert.match(h265Line()!, /sonda WebCodecs H\.265: não feita \(só roda com o H\.265 fixado no formato de vídeo\)/);
            assert.equal(onCodecSettingChanged(), null, "o automatico: nada");
            assert.equal(workers.instances.length, 0, "nenhum encoder H.265 criado");
            // o onChange da opcao (settings.ts) chama onCodecSettingChanged: a sonda roda na hora
            pluginSettings.set("codec", "h265");
            assert.equal(onCodecSettingChanged(), null, "ja rodando: nao abre outra");
            await eventually(() => h265ProbeRecord()?.verdict === "ok");
            assert.equal(workers.instances.length, 1);
            assert.equal(h265ProbeRecord()?.verdict, "ok");
            assert.equal(chooseCodec(BOTH, "h265").codec, "h265");
            assert.equal(chooseCodec(BOTH, "auto").codec, "h264", "o automatico nunca usa H.265, nem com a sonda ok");
        } finally {
            pluginSettings.set("codec", "h265");
            workers.restore();
        }
    });

    test("fixado com uma transmissao no ar: a sonda espera e roda quando ela acabar (onStreamStopped)", async () => {
        pluginSettings.set("hwH265Probe", null);
        pluginSettings.set("codec", "auto");
        workers = installWorker(healthyProbe());
        try {
            noteStreamStarting(true);
            pluginSettings.set("codec", "h265");
            await eventually(() => /não feita \(uma transmissão estava começando ou no ar/.test(h265Line()!));
            assert.equal(workers.instances.length, 0, "nada com a transmissao no ar");
            noteStreamStarting(false);
            const run = onStreamStopped();
            assert.ok(run, "a transmissao acabou: roda");
            await run;
            assert.equal(workers.instances.length, 1);
            assert.equal(h265ProbeRecord()?.verdict, "ok");
            assert.equal(onStreamStopped(), null, "com resultado salvo: nada");
            pluginSettings.set("codec", "auto");
            pluginSettings.set("hwH265Probe", null);
            assert.equal(onStreamStopped(), null, "sem o H.265 fixado: nada");
        } finally {
            noteStreamStarting(false);
            // um ok salvo antes de voltar ao H.265: o onChange nao abre outra sonda (o proximo teste conta os Workers)
            pluginSettings.set("hwH265Probe", { at: AT, env: NV_ENV, verdict: "ok", detail: OK_DETAIL, codec: CODEC });
            pluginSettings.set("codec", "h265");
            workers.restore();
        }
    });

    test("h265ProbeCodec: o nivel do level-id do Chromium; sem ele, L120", () => {
        assert.equal(h265ProbeCodec(H265_SEND), CODEC);
        assert.equal(h265ProbeCodec("profile-id=1"), "hvc1.1.6.L120.B0");
        assert.equal(h265ProbeCodec(null), "hvc1.1.6.L120.B0");
    });
});

describe("runH265Probe", () => {
    test("enquanto roda, segura o H.264 da placa (VP9: nenhum encoder da placa no WebRTC ao lado do dela); uma segunda chamada nao abre outra", async () => {
        pluginSettings.set("hwH265Probe", null);
        let held: FakeWorker | null = null;
        workers = installWorker(w => {
            held = w;
        });
        const run = runH265Probe(NV_ENV, CODEC, 0);
        await eventually(() => held);
        assert.equal(getLocalCaps().h264HwEncode, false, "segurado");
        assert.equal(chooseCodec(BOTH, "auto").codec, "vp9");
        assert.match(h265Line()!, /sonda WebCodecs H\.265: rodando/);
        await runH265Probe(NV_ENV, CODEC, 0);
        assert.equal(workers.instances.length, 1);
        healthyProbe()(held!, null);
        await run;
        assert.equal(getLocalCaps().h264HwEncode, true, "solto");
        assert.equal(chooseCodec(BOTH, "h265").codec, "h265");
        workers.restore();
    });

    test("uma transmissao comecando: nao roda (nunca no inicio de uma transmissao)", async () => {
        pluginSettings.set("hwH265Probe", null);
        workers = installWorker(healthyProbe());
        noteStreamStarting(true);
        try {
            await runH265Probe(NV_ENV, CODEC, 0);
        } finally {
            noteStreamStarting(false);
        }
        assert.equal(workers.instances.length, 0);
        assert.match(h265Line()!, /não feita \(uma transmissão estava começando ou no ar; tenta de novo na próxima vez que o Discord abrir\)/);
        assert.equal(h265ProbeRecord(), null);
        workers.restore();
    });

    test("o H.264 da placa desligado na hora de rodar: nao roda", async () => {
        pluginSettings.set("hwH265Probe", null);
        workers = installWorker(healthyProbe());
        setH264HwStuck(true);
        await runH265Probe(NV_ENV, CODEC, 0);
        setH264HwStuck(false);
        assert.equal(workers.instances.length, 0);
        assert.match(h265Line()!, /não feita \(o H\.264 da placa está desligado neste PC, e o H\.265 vai junto\)/);
        workers.restore();
    });

    test("travou uma vez e uma transmissao comecou antes da confirmacao: nada salvo, VP9 nesta sessao", async () => {
        pluginSettings.set("hwH265Probe", null);
        workers = installWorker((w, data) => {
            stuckProbe()(w, data);
            noteStreamStarting(true);
        });
        try {
            await runH265Probe(NV_ENV, CODEC, 0);
        } finally {
            noteStreamStarting(false);
        }
        assert.equal(workers.instances.length, 1);
        assert.equal(h265ProbeRecord(), null);
        assert.equal(getLocalCaps().h264HwEncode, false);
        assert.ok(h265Line()!.includes(`travou uma vez (${STUCK}), sem confirmar (uma transmissão começou): nada pela placa nesta sessão`));
        workers.restore();
        setH264HwStuck(false);
    });

    test("inconclusiva sem nada preso (a placa nao aceita o hvc1): nada salvo, sem H.265 nesta sessao, o H.264 continua", async () => {
        workers = installWorker(w => w.emit({ ev: "done", verdict: "unsupported" }));
        await runH265Probe(NV_ENV, CODEC, 0);
        assert.equal(h265ProbeRecord(), null);
        assert.equal(getLocalCaps().h265ProbeOk, false);
        assert.equal(getLocalCaps().h264HwEncode, true);
        assert.match(h265Line()!, new RegExp(`inconclusiva \\(sem suporte: a placa não aceita ${CODEC.replace(/\./g, "\\.")}\\)`));
        assert.equal(chooseCodec(BOTH, "auto").h264Profile, "640032");
        workers.restore();
    });

    test("travou na 1a e passou na 2a: ok, salvo; o preso da 1a fica", async () => {
        workers = workersFor(stuckProbe(), healthyProbe());
        await runH265Probe(NV_ENV, CODEC, 0);
        assert.equal(workers.instances.length, 2, "a 2a rodada confirma");
        assert.equal(workers.instances[0].terminated, false);
        assert.deepEqual({ ...h265ProbeRecord()!, at: 0 }, { at: 0, env: NV_ENV, verdict: "ok", detail: `${OK_DETAIL} (a 1ª rodada tinha travado: ${STUCK})`, codec: CODEC });
        assert.equal(chooseCodec(BOTH, "h265").codec, "h265");
        workers.restore();
    });

    test("travou duas vezes: salvo por ambiente, H.265 desligado, VP9 so nesta sessao; o H.264 nao fica marcado", async () => {
        pluginSettings.set("hwH265Probe", null);
        workers = installWorker(stuckProbe());
        const since = logMark();
        await runH265Probe(NV_ENV, CODEC, 0);
        const detail = `${STUCK}; confirmado na 2ª rodada`;
        assert.deepEqual({ ...h265ProbeRecord()!, at: 0 }, { at: 0, env: NV_ENV, verdict: "broken", detail, codec: CODEC });
        assert.deepEqual(workers.instances.map(w => w.terminated), [false, false], "nunca terminados");
        assert.equal(stuckRecord(), null, "o H.264 nao fica marcado como travado");
        assert.equal(probeRecord()?.verdict, "ok");
        assert.equal(getLocalCaps().h264HwEncode, false, "nesta sessao: VP9");
        assert.ok(since().includes(`warn: A sonda WebCodecs do H.265 (${CODEC}) travou neste PC (${detail}): o H.265 fica desligado neste ambiente (só o H.264) e, `
            + "com um encoder preso na placa de vídeo, nada vai pela placa nesta sessão"));
        workers.restore();
        setH264HwStuck(false);
        assert.equal(settleH265(NV_ENV, 0), null, "na proxima abertura: vale sem rodar");
        assert.equal(chooseCodec(BOTH, "auto").h264Profile, "640032", "o High de antes");
    });

    test("Worker preso (um passo sem resposta) duas vezes: vale como travou", async () => {
        pluginSettings.set("hwH265Probe", null);
        workers = installWorker(w => w.emit({ ev: "phase", phase: "isConfigSupported" }));
        await runH265Probe(NV_ENV, CODEC, 0);
        assert.equal(h265ProbeRecord()?.verdict, "broken");
        assert.equal(h265ProbeRecord()?.detail, "isConfigSupported sem resposta em 0.04 s; confirmado na 2ª rodada");
        assert.deepEqual(workers.instances.map(w => w.terminated), [false, false]);
        workers.restore();
        setH264HwStuck(false);
    });

    test("travou e a 2a e inconclusiva sem nada preso: nada salvo, VP9 nesta sessao", async () => {
        pluginSettings.set("hwH265Probe", null);
        workers = workersFor(stuckProbe(), w => w.emit({ ev: "done", verdict: "unsupported" }));
        await runH265Probe(NV_ENV, CODEC, 0);
        assert.equal(h265ProbeRecord(), null);
        assert.equal(getLocalCaps().h264HwEncode, false);
        assert.ok(h265Line()!.includes(`travou uma vez (${STUCK}); a 2ª rodada não conseguiu dizer`));
        workers.restore();
        setH264HwStuck(false);
    });

    test("travou NESTA sessao: o botao responde 'restart' e nao solta nada (um encoder pode estar preso na placa), nem roda sonda nenhuma", async () => {
        pluginSettings.set("hwH265Probe", null);
        const baseline = pluginSettings.get("hwH264Probe");
        workers = installWorker(stuckProbe());
        await runH265Probe(NV_ENV, CODEC, 0);
        assert.equal(h265ProbeRecord()?.verdict, "broken");
        const since = logMark();
        assert.equal(forgetStuckEncoder(), "restart");
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(workers.instances.length, 2, "nenhuma sonda nova (nem a do Baseline)");
        assert.equal(getLocalCaps().h264HwEncode, false, "nada pela placa ate reiniciar");
        assert.equal((pluginSettings.get("hwH265Probe") as { retest?: boolean; }).retest, true, "a sonda dele roda de novo na proxima abertura");
        assert.deepEqual(since(), ["info: Você pediu para tentar o H.264 da placa de vídeo de novo: a placa é testada de novo quando o Discord reiniciar"]);
        workers.restore();
        workers = null;
        // a proxima abertura do Discord
        setH264HwStuck(false);
        pluginSettings.set("hwH264Probe", baseline);
    });
});

describe("falhas no ar e o botao", () => {
    test("noteH265Failed: travou salvo para o H.265 (source stream), o H.265 sai agora; nada do H.264", async () => {
        pluginSettings.set("hwH265Probe", { at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: CODEC });
        settleH265(NV_ENV, 0);
        assert.equal(chooseCodec(BOTH, "h265").codec, "h265");
        noteH265Failed("o WebRTC trocou o H.265 por H264");
        assert.equal(chooseCodec(BOTH, "auto").codec, "h264");
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        assert.deepEqual({ ...h265ProbeRecord()!, at: 0 }, { at: 0, env: NV_ENV, verdict: "broken", detail: "o WebRTC trocou o H.265 por H264", codec: CODEC, source: "stream" });
        assert.equal(stuckRecord(), null);
        assert.equal(getLocalCaps().h264HwEncode, true, "o H.264 da placa continua");
    });

    test("o botao com o travou do H.265 (fixado): o Baseline, o High e de novo a sonda do H.265; so o ok dela esquece o travou", async () => {
        workers = installWorker(healthyProbe());
        assert.equal(h265ProbeRecord()?.verdict, "broken");
        const since = logMark();
        assert.equal(forgetStuckEncoder(), "testingH265", "o aviso fala do H.265 (e do H.264, testado antes)");
        assert.ok(since().includes("info: Você pediu para tentar o H.264 da placa de vídeo de novo: testando a placa agora "
            + "(sondas WebCodecs, o H.264 e depois o H.265); cada um só volta se passar no teste"));
        assert.equal(h265ProbeRecord()?.verdict, "broken", "na hora: o travou fica");
        assert.equal((pluginSettings.get("hwH265Probe") as { retest?: boolean; }).retest, true, "marcado para outro teste");
        await eventually(() => h265ProbeRecord()?.verdict === "ok");
        assert.deepEqual(workers.instances.map(w => configOf(w).codec), ["avc1.42001f", "avc1.640032", CODEC]);
        assert.ok(!("retest" in (pluginSettings.get("hwH265Probe") as object)));
        assert.equal(getLocalCaps().h265ProbeOk, true);
        assert.equal(chooseCodec(BOTH, "h265").codec, "h265");
        workers.restore();
        workers = null;
    });

    test("o botao com uma transmissao no ar ('restart'): o H.265 que ela usa fica como esta; quando ela acaba, o botao vale para ele", () => {
        const baseline = pluginSettings.get("hwH264Probe");
        workers = installWorker(healthyProbe());
        noteStreamStarting(true);
        try {
            assert.equal(forgetStuckEncoder(), "restart");
            assert.equal(h265ProbeRecord()?.verdict, "ok", "o ok do H.265 fica durante a transmissao");
            assert.equal(getLocalCaps().h265ProbeOk, true);
            assert.equal(chooseCodec(BOTH, "h265").codec, "h265", "quem chega agora ainda recebe H.265");
        } finally {
            noteStreamStarting(false);
        }
        // o Baseline foi esquecido pelo botao (a sonda dele so roda quando o Discord reiniciar): a do H.265 espera tambem
        assert.equal(onStreamStopped(), null);
        assert.equal(h265ProbeRecord(), null, "a transmissao acabou: o ok do H.265 e esquecido");
        assert.equal(getLocalCaps().h265ProbeOk, false);
        assert.match(h265Line()!, /sonda WebCodecs H\.265: não feita \(a sonda do H\.264 Baseline não deu ok neste ambiente; sem H\.265 nesta sessão\)/);
        assert.equal(workers.instances.length, 0);
        workers.restore();
        workers = null;
        pluginSettings.set("hwH264Probe", baseline);
    });

    test("noteStuckEncoder de um envio em H.265: VP9 nesta sessao, o H.265 marcado, sem o registro permanente do H.264", async () => {
        pluginSettings.set("hwH265Probe", null);
        noteStuckEncoder(null, "h265");
        assert.equal(getLocalCaps().h264HwEncode, false);
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        assert.equal(h265ProbeRecord()?.detail, "o encoder da placa de vídeo travou numa transmissão em H.265");
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(stuckRecord(), null, "o H.264 nao leva a culpa");
        assert.equal(stuckNoticeH265(), STUCK_NOTICE_H265, "num Discord com H.264: da proxima vez vai sem o H.265 (o H.264 continua)");
    });

    test("\"Tentar a placa de vídeo de novo\" nunca esquece o travou do H.265 as cegas (fica, marcado para outro teste); esquece um ok", async () => {
        assert.equal(forgetStuckEncoder(), "restart", "travou nesta sessao: so depois de reiniciar");
        assert.equal(h265ProbeRecord()?.verdict, "broken", "o travou do H.265 fica");
        assert.equal((pluginSettings.get("hwH265Probe") as { retest?: boolean; }).retest, true, "a sonda dele roda de novo na proxima abertura");
        assert.equal(settleH265(NV_ENV, 0), null, "nesta sessao (o H.264 da placa desligado: travou num envio) a sonda nao roda");
        assert.equal(h265ProbeRecord()?.verdict, "broken");
        pluginSettings.set("hwH265Probe", { at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: CODEC });
        forgetStuckEncoder();
        assert.equal(h265ProbeRecord(), null, "o ok e esquecido (a sonda roda de novo depois da do Baseline)");
        assert.equal(getLocalCaps().h265ProbeOk, false);
    });
});

describe("falhas no envio sem travar (noteHwOnlySendFailure): so a 2a da sessao desliga o H.265 de vez", () => {
    test("1a falha: so nesta sessao (nada salvo, o H.265 continua para os proximos); 2a: travou salvo (source stream, com a versao e a marca)", async t => {
        t.mock.timers.enable({ apis: ["Date"], now: AT });
        resetHwOnlySendFailuresForTests();
        pluginSettings.set("hwH265Probe", { at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: CODEC });
        settleH265(NV_ENV, 0);
        assert.equal(getLocalCaps().h265ProbeOk, true);
        assert.equal(noteHwOnlySendFailure("h265", "o WebRTC trocou o H.265 por VP9 numa transmissão (theeux)"), "first");
        assert.equal(getLocalCaps().h265ProbeOk, true, "os proximos espectadores continuam recebendo H.265");
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(h265ProbeRecord()?.verdict, "ok", "nada salvo");
        assert.match(h265Line()!, /sonda WebCodecs H\.265: falhou uma vez num envio nesta sessão \(o WebRTC trocou o H\.265 por VP9 numa transmissão \(theeux\)\); só aquele espectador saiu, desliga de vez se falhar de novo; /);

        t.mock.timers.tick(16_000);
        assert.equal(noteHwOnlySendFailure("h265", "o WebRTC trocou o H.265 por VP9 numa transmissão (gupi)"), "confirmed");
        assert.equal(getLocalCaps().h265ProbeOk, false, "a 2a desliga agora");
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        assert.deepEqual({ ...h265ProbeRecord()!, at: 0 }, {
            at: 0, env: NV_ENV, verdict: "broken", detail: "o WebRTC trocou o H.265 por VP9 numa transmissão (gupi) [2ª falha nesta sessão]", codec: CODEC, source: "stream"
        });
        assert.equal((pluginSettings.get("hwH265Probe") as { v?: number; }).v, HW_ONLY_RECORD_VERSION);
        assert.equal(stuckRecord(), null, "o H.264 nao leva a culpa");
    });

    test("depois de confirmado, outra falha grava de novo; o detalhe longo e cortado para caber a marca (300 caracteres)", async t => {
        // o episodio confirmado do teste anterior ja passou
        t.mock.timers.enable({ apis: ["Date"], now: AT + 60_000 });
        const long = "z".repeat(400);
        assert.equal(noteHwOnlySendFailure("h265", long), "confirmed");
        await eventually(() => h265ProbeRecord()?.detail.startsWith("zzz") === true);
        const { detail } = h265ProbeRecord()!;
        assert.equal(detail.length, 300);
        assert.ok(detail.endsWith("z [2ª falha nesta sessão]"), detail);
        resetHwOnlySendFailuresForTests();
        pluginSettings.set("hwH265Probe", null);
    });
});

// A 1a falha no envio fica salva como SUSPEITA no registro do codec (campo `suspect`): nao desliga nada, sobrevive ao Discord
// reiniciar, e a proxima falha (mesma sessao ou seguinte, no MESMO ambiente) confirma.
describe("a 1a falha no envio fica salva como suspeita; a proxima, em outra sessao, confirma", () => {
    const raw = () => pluginSettings.get("hwH265Probe") as Record<string, unknown> | null;
    const suspectOf = () => raw()?.suspect as { env: EncoderEnv; verdict: string; detail: string; } | undefined;
    const newSession = () => resetHwOnlySendFailuresForTests();

    test("sem registro: a suspeita e salva (unknown + suspect), nao desliga o H.265 e nao aparece como resultado da sonda", async () => {
        newSession();
        pluginSettings.set("hwH265Probe", null);
        setH265ProbeOk(true);
        assert.equal(noteHwOnlySendFailure("h265", "o WebRTC trocou o H.265 por VP9 numa transmissão (a)"), "first");
        await eventually(() => suspectOf() !== undefined);
        assert.deepEqual({ ...raw()!, at: 0, suspect: { ...suspectOf()!, at: 0 } }, {
            at: 0, env: NV_ENV, verdict: "unknown", detail: "", codec: null, source: "stream", v: HW_ONLY_RECORD_VERSION,
            suspect: { at: 0, env: NV_ENV, verdict: "broken", detail: "o WebRTC trocou o H.265 por VP9 numa transmissão (a)" }
        });
        assert.equal(h265ProbeRecord(), null, "a suspeita nao e resultado de sonda (nem 'inconclusiva' no diagnostico)");
        assert.equal(getLocalCaps().h265ProbeOk, true, "o H.265 continua ligado");
        assert.match(h265Line()!, /suspeita salva \(1ª falha, ainda ligado\) em \S+: o WebRTC trocou o H\.265 por VP9 numa transmissão \(a\); /);
        assert.ok(!/salva: inconclusiva/.test(h265Line()!));
        assert.equal(stuckRecord(), null);
    });

    test("outra sessao (a contagem em memoria morreu), mesmo ambiente: a proxima falha confirma e grava 'travou' (a suspeita some)", async () => {
        newSession();
        assert.equal(noteHwOnlySendFailure("h265", "o WebRTC trocou o H.265 por VP9 numa transmissão (b)", "offHw"), "confirmed", "o 'broken' da suspeita vale");
        assert.equal(getLocalCaps().h265ProbeOk, false, "desliga agora");
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        assert.equal(h265ProbeRecord()?.detail, "o WebRTC trocou o H.265 por VP9 numa transmissão (b) [2ª falha, confirmada de uma sessão anterior]");
        assert.equal(h265ProbeRecord()?.source, "stream");
        assert.equal(raw()?.suspect, undefined);
        assert.equal(stuckRecord(), null, "o H.264 nao leva a culpa");
    });

    test("ambiente diferente (driver mudou): a suspeita antiga nao conta, a contagem recomeca com o ambiente de agora", async () => {
        newSession();
        for (const verdict of ["unknown", "ok"]) {
            const old = { ...NV_ENV, driver: "31.0.1" };
            pluginSettings.set("hwH265Probe", {
                at: AT, env: old, verdict, detail: "", codec: CODEC, source: "stream", v: 2,
                suspect: { at: AT, env: old, verdict: "broken", detail: "antiga" }
            });
            assert.equal(noteHwOnlySendFailure("h265", "nova"), "first", verdict);
            await eventually(() => suspectOf()?.detail === "nova");
            assert.deepEqual(suspectOf()!.env, NV_ENV);
            assert.equal(raw()!.verdict, "unknown", "o registro de outro ambiente (mesmo um ok) e trocado pela suspeita nova");
            newSession();
        }
    });

    test("o ok da sonda sobrevive a suspeita (campo separado) e um ok novo da sonda nao a apaga; so a 2a falha ou o botao", async () => {
        pluginSettings.set("hwH265Probe", { at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: CODEC, source: "probe", v: 2 });
        newSession();
        assert.equal(noteHwOnlySendFailure("h265", "falha 1", "offHw"), "first");
        await eventually(() => suspectOf() !== undefined);
        assert.equal(h265ProbeRecord()?.verdict, "ok", "o ok fica");
        assert.equal(raw()!.detail, "x");
        assert.equal(suspectOf()!.verdict, "offHw");
        workers = installWorker(healthyProbe());
        await runH265Probe(NV_ENV, CODEC, 0);
        workers.restore();
        assert.equal(h265ProbeRecord()?.verdict, "ok");
        assert.equal(suspectOf()?.detail, "falha 1", "o ok novo da sonda nao apaga a suspeita");
        newSession();
        assert.equal(noteHwOnlySendFailure("h265", "falha 2", "offHw"), "confirmed");
        await eventually(() => h265ProbeRecord()?.verdict === "offHw");
        assert.equal(raw()?.suspect, undefined);
    });

    test("o ok lido do store e um Proxy do Vencord (tambem o env): a suspeita e gravada so com dados clonaveis (0.4.11: 'An object could not be cloned')", async () => {
        const proxied = { at: AT, env: new Proxy({ ...NV_ENV }, {}), verdict: "ok", detail: "x", codec: CODEC, source: "probe", v: 2 };
        pluginSettings.set("hwH265Probe", new Proxy(proxied, {}));
        assert.throws(() => structuredClone({ ...(pluginSettings.get("hwH265Probe") as object) }), /could not be cloned/, "o espalhado continua com o env Proxy");
        newSession();
        const since = logMark();
        assert.equal(noteHwOnlySendFailure("h265", "falha clonavel"), "first");
        await eventually(() => suspectOf()?.detail === "falha clonavel");
        const saved = structuredClone(raw());
        assert.deepEqual({ ...saved, suspect: { ...(saved!.suspect as object), at: 0 } }, {
            at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: CODEC, source: "probe", v: HW_ONLY_RECORD_VERSION,
            suspect: { at: 0, env: NV_ENV, verdict: "broken", detail: "falha clonavel" }
        });
        assert.ok(!since().some(l => l.includes("Não deu para salvar")), since().join("\n"));
        pluginSettings.set("hwH265Probe", null);
        newSession();
    });

    test("\"Tentar a placa de vídeo de novo\" limpa a suspeita (sozinha ou junto de um ok)", () => {
        const suspect = { at: AT, env: NV_ENV, verdict: "broken", detail: "s" };
        for (const record of [
            { at: AT, env: NV_ENV, verdict: "unknown", detail: "", codec: null, source: "stream", v: 2, suspect },
            { at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: CODEC, v: 2, suspect }
        ]) {
            pluginSettings.set("hwH265Probe", record);
            forgetStuckEncoder();
            assert.equal(raw(), null, JSON.stringify(record));
        }
    });

    test("registro editado a mao: suspeita que nao e objeto, sem data ou com o ambiente incompleto nao quebra nada", async () => {
        const base = { at: AT, env: NV_ENV, verdict: "unknown", detail: "", codec: null, source: "stream", v: 2 };
        // nao e objeto / sem data valida: nao ha suspeita, a falha vira a 1a
        for (const suspect of ["x", { verdict: "broken" }, { at: Infinity }]) {
            pluginSettings.set("hwH265Probe", { ...base, suspect });
            newSession();
            assert.equal(noteHwOnlySendFailure("h265", "x"), "first", JSON.stringify(suspect));
            await eventually(() => suspectOf()?.detail === "x");
        }
        // ambiente ausente (partes desconhecidas valem como iguais), verdict e detalhe estranhos: confirma como "travou"
        pluginSettings.set("hwH265Probe", { ...base, suspect: { at: AT, verdict: "outro", detail: 5 } });
        newSession();
        assert.equal(noteHwOnlySendFailure("h265", "y", "offHw"), "confirmed");
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        pluginSettings.set("hwH265Probe", null);
        newSession();
    });
});

// Com 2 espectadores o mesmo problema chama noteHwOnlySendFailure 2 vezes em menos de 1 s: e UMA falha.
describe("chamadas ate 15 s do comeco de uma falha sao a mesma falha", () => {
    const raw = () => pluginSettings.get("hwH265Probe") as Record<string, unknown> | null;
    const suspectOf = () => raw()?.suspect as { verdict: string; detail: string; } | undefined;
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    const OK = { at: AT, env: NV_ENV, verdict: "ok", detail: "x", codec: CODEC, source: "probe", v: HW_ONLY_RECORD_VERSION };
    const start = (t: TestContext) => {
        t.mock.timers.enable({ apis: ["Date"], now: AT });
        resetHwOnlySendFailuresForTests();
        pluginSettings.set("hwH265Probe", OK);
        setH265ProbeOk(true);
    };

    test("2 falhas juntas: \"first\" nas duas, o H.265 continua; a janela conta do comeco (14 s: a mesma; 16 s: confirma)", async t => {
        start(t);
        assert.equal(noteHwOnlySendFailure("h265", "a"), "first");
        assert.equal(noteHwOnlySendFailure("h265", "b"), "first");
        await eventually(() => suspectOf() !== undefined);
        t.mock.timers.tick(14_000);
        assert.equal(noteHwOnlySendFailure("h265", "c"), "first", "a suspeita do proprio episodio nao conta como anterior");
        await settle();
        assert.equal(suspectOf()?.detail, "a", "sem gravar de novo");
        assert.equal(getLocalCaps().h265ProbeOk, true);
        t.mock.timers.tick(2_000);
        assert.equal(noteHwOnlySendFailure("h265", "d"), "confirmed", "a chamada dos 14 s nao estendeu o episodio");
        assert.equal(getLocalCaps().h265ProbeOk, false);
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
    });

    test("broken depois de offHw no mesmo episodio: o que foi gravado vira broken (a suspeita e o confirmado)", async t => {
        start(t);
        assert.equal(noteHwOnlySendFailure("h265", "1", "offHw"), "first");
        assert.equal(noteHwOnlySendFailure("h265", "2"), "first");
        await eventually(() => suspectOf()?.verdict === "broken");
        assert.equal(suspectOf()?.detail, "1");

        resetHwOnlySendFailuresForTests();
        pluginSettings.set("hwH265Probe", OK);
        assert.equal(noteHwOnlySendFailure("h265", "1", "offHw"), "first");
        await eventually(() => suspectOf() !== undefined);
        t.mock.timers.tick(16_000);
        assert.equal(noteHwOnlySendFailure("h265", "2", "offHw"), "confirmed");
        await eventually(() => h265ProbeRecord()?.verdict === "offHw");
        assert.equal(noteHwOnlySendFailure("h265", "3"), "confirmed");
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        assert.equal(h265ProbeRecord()?.detail, "2 [2ª falha nesta sessão]");
    });

    test("episodio confirmado repetido devolve \"confirmed\" sem gravar de novo", async t => {
        start(t);
        assert.equal(noteHwOnlySendFailure("h265", "1"), "first");
        t.mock.timers.tick(16_000);
        assert.equal(noteHwOnlySendFailure("h265", "2"), "confirmed");
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        pluginSettings.set("hwH265Probe", OK);
        t.mock.timers.tick(1_000);
        assert.equal(noteHwOnlySendFailure("h265", "3"), "confirmed");
        await settle();
        assert.deepEqual(raw(), OK);
    });

    test("o botao zera a contagem, mesmo com o travou salvo: a proxima falha e a 1a", async t => {
        start(t);
        assert.equal(noteHwOnlySendFailure("h265", "1"), "first");
        t.mock.timers.tick(16_000);
        assert.equal(noteHwOnlySendFailure("h265", "2"), "confirmed");
        await eventually(() => h265ProbeRecord()?.verdict === "broken");
        forgetStuckEncoder();
        assert.equal(h265ProbeRecord()?.verdict, "broken", "o travou salvo fica");
        t.mock.timers.tick(1_000);
        assert.equal(noteHwOnlySendFailure("h265", "3"), "first");
        await eventually(() => suspectOf()?.detail === "3");
        resetHwOnlySendFailuresForTests();
        pluginSettings.set("hwH265Probe", null);
    });
});
