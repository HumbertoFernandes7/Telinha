/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Teste de ponta a ponta da sonda WebCodecs no inicio da sessao (core/session.ts → stuckEncoder.ts → startLocalCaps →
// runStartupProbe → encoderProbe.ts), num PC como o do amigo em 31/10: a sonda de codecs diz que a placa codifica H.264,
// mas o encoder WebCodecs dela nunca solta um pacote (Worker falso, @test/fakes/worker). A parte nativa e antiga (sem
// gpuEnvironment: o Discord ainda nao reiniciou depois da atualizacao), entao a placa vem do WebGPU. Resultado: antes da
// 1a transmissao o PC ja esta marcado e a transmissao nem comeca (codec.ts → whyNoGpuSendHere: sem H.264 na placa nem um
// espectador ideal teria formato pela placa; antes ela comecava e todo espectador era recusado, "nogpu"), com o motivo e
// "reinicie o Discord" (a sonda travou nesta sessao); nenhum encoder H.264 do WebRTC e criado; o Worker preso nunca e terminado. Enquanto a sonda
// roda, o H.264 da placa tambem fica desligado.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.probe.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getEventLog } from "@plugins/telinha/store";
import { pluginSettings } from "@test/fakes/vencord";
import { installWorker, stuckProbe, type WorkerEnv } from "@test/fakes/worker";
import { createRig, destroyRig, enterCall, screenOptions, type StreamingRig, turns } from "@test/helpers/wpb-streaming";

import { getLocalCaps, NO_GPU_SEND_TEXT } from "./codec";
import { rt } from "./context";
import { ENCODER_PROBE_TIMING } from "./encoderProbe";
import { startStreaming, stopStreaming } from "./streaming";
import { PROBE_START, probeRecord, stuckEncoderDiagnostics, stuckRecord } from "./stuckEncoder";

let rig: StreamingRig;
let workers: WorkerEnv;
const nav = globalThis.navigator as unknown as { gpu?: unknown; };

before(() => {
    PROBE_START.delayMs = 1000;
    workers = installWorker(stuckProbe());
    Object.defineProperty(nav, "gpu", {
        configurable: true,
        value: { requestAdapter: async () => ({ info: { vendor: "amd", architecture: "rdna-4", device: "0x7550", description: "" } }) }
    });
});

after(async () => {
    stopStreaming();
    await destroyRig(rig);
    workers.restore();
    delete nav.gpu;
});

test("a sonda trava antes da 1a transmissao: o PC fica marcado e a transmissao nem comeca (sem formato pela placa, com \"reinicie o Discord\"); o Worker preso fica", async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtc.mediaCapabilities.hwEncode = ["42001f"];
            rtc.mediaCapabilities.hwDecode = ["42001f"];
        }
    });
    // a sonda de codecs mediu a placa; a WebCodecs espera PROBE_START.delayMs (fora da partida do Discord) com o automatico em VP9
    for (let i = 0; i < 200 && getLocalCaps().h264HwProfile == null; i++) await turns(1);
    assert.equal(getLocalCaps().h264HwProfile, "42001f");
    assert.equal(getLocalCaps().h264HwEncode, false, "esperando a sonda: VP9");
    assert.equal(workers.instances.length, 0, "ainda nao: espera um pouco depois do inicio");
    rig.clock.tick(PROBE_START.delayMs);
    await turns();
    assert.equal(workers.instances.length, 1);
    assert.deepEqual((workers.instances[0].posted[0] as { config: { codec: string; }; }).config.codec, "avc1.42001f");

    // configure ok, o 1o quadro entrou, nenhum pacote e o flush sem fim: no prazo, travou; nada salvo ainda
    rig.clock.tick(ENCODER_PROBE_TIMING.noChunkMs + 1);
    await turns();
    assert.equal(probeRecord(), null, "a 1a rodada so nao basta");
    assert.equal(getLocalCaps().h264HwEncode, false, "esperando a confirmacao: VP9");
    // a 2a rodada, PROBE_START.confirmMs depois, trava de novo: confirmado
    rig.clock.tick(PROBE_START.confirmMs);
    await turns();
    assert.equal(workers.instances.length, 2);
    rig.clock.tick(ENCODER_PROBE_TIMING.noChunkMs + 1);
    await turns();
    assert.equal(probeRecord()?.verdict, "broken");
    assert.equal(stuckRecord()?.source, "probe");
    assert.deepEqual(stuckRecord()?.env, { vendorId: "1002", deviceId: "7550", driver: null, chrome: null, discord: null }, "placa pelo WebGPU");
    assert.deepEqual(workers.instances.map(w => w.terminated), [false, false]);
    assert.equal(getLocalCaps().h264HwEncode, false);
    const caps = getEventLog().filter(e => e.msg.startsWith("Capacidades locais:")).map(e => e.msg);
    assert.equal(caps.length, 1);
    assert.ok(caps[0].includes("; placa de vídeo 1002:7550, driver ?;"), caps[0]);
    assert.ok(caps[0].includes("; sonda WebCodecs H.264 placa: travou (nenhum pacote em 10 s desde o 1º quadro (o flush() não terminou); confirmado na 2ª rodada)"), caps[0]);
    assert.ok(stuckEncoderDiagnostics().includes("(placa via webgpu)"));

    // a 1a transmissao: este PC nao codifica pela placa nem para um espectador ideal (o H.264 travou; o H.265/AV1 dependem
    // dele): a live nem comeca (antes comecava e todo espectador era recusado, "nogpu"), com o motivo. A sonda travou NESTA
    // sessao (um encoder dela pode estar preso na placa): o botao so responderia "reinicie", entao o motivo manda reiniciar
    const STUCK = "a placa de vídeo travou nesta sessão e o H.264 dela fica desligado: reinicie o Discord (feche por completo e abra de novo)";
    await enterCall(rig, []);
    pluginSettings.set("requireVerifiedIdentity", false);
    await assert.rejects(startStreaming(screenOptions()), { message: NO_GPU_SEND_TEXT(STUCK) });
    assert.equal(rt.local, null, "nada no ar");
    assert.equal(rt.lastError, NO_GPU_SEND_TEXT(STUCK));
    assert.ok(!rt.lastError?.includes("Tentar a placa de vídeo de novo"), "o botao so responderia \"reinicie\" nesta sessao");
    // com o VP9 escolhido na mao (o processador, a unica excecao), comeca
    pluginSettings.set("codec", "vp9");
    try {
        await startStreaming(screenOptions());
        assert.ok(rt.local, "no ar com o VP9 na mao");
    } finally {
        stopStreaming();
        pluginSettings.set("codec", "auto");
    }
});
