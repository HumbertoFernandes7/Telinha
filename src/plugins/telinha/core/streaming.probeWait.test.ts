/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Quem pede para assistir enquanto uma sonda WebCodecs segura a placa (codec.ts → setH264HwProbing, chamado por
// stuckEncoder.ts; aqui direto): a recusa do sendTo viria so da sonda, que acaba em segundos. O pedido espera, sem
// resposta, e o sendTo tenta de novo a cada PROBE_WAIT_RETRY_MS ate PROBE_WAIT_MAX_MS (streaming.ts → waitForProbe); a
// espera acaba se ele deixar de pedir, sair da sala ou a transmissao parar.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.probeWait.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";

import { pluginSettings } from "@test/fakes/vencord";
import { connectViewer, createRig, destroyRig, enterCall, logMark, repliesTo, screenOptions, seconds, type StreamingRig, streamsTo, turns } from "@test/helpers/wpb-streaming";

import { getLocalCaps, isH264HwProbing, setH264HwProbing } from "./codec";
import { rt, setLastError } from "./context";
import { PROBE_WAIT_MAX_MS, PROBE_WAIT_RETRY_MS, sendPlanFor, startStreaming, stopStreaming } from "./streaming";

let rig: StreamingRig;
let seq = 0;

/** Um espectador que decodifica H.264 na placa entra na sala e pede para assistir. */
async function asks(name: string): Promise<{ peerId: string; label: string; }> {
    seq++;
    const peerId = `w${name}`;
    await connectViewer(rig, peerId, String(830_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: true });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    return { peerId, label: `${name} (${peerId.slice(0, 6)})` };
}

/** As linhas do log sobre o pedido dele (sem as de entrar na sala e da presenca). */
const asked = (lines: string[], label: string) => lines.filter(l => l.startsWith(`${label} pediu para assistir`));

const waitLine = (label: string) => `${label} pediu para assistir enquanto a placa de vídeo é testada (sonda WebCodecs): o pedido espera a sonda acabar `
    + `(até ${PROBE_WAIT_MAX_MS / 1000} s)`;

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtc.mediaCapabilities.hwEncode = ["42001f"];
            rtc.mediaCapabilities.hwDecode = ["42001f"];
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h264HwEncode; i++) await turns(1);
    assert.equal(getLocalCaps().h264HwProfile, "42001f", "a sonda de codecs achou o H.264 na placa");
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
});

afterEach(() => {
    setH264HwProbing(false);
    stopStreaming();
    setLastError(null);
});

after(() => destroyRig(rig));

test("com a sonda rodando, o pedido espera (sem resposta, um log so) e recebe o H.264 da placa quando ela acaba", async () => {
    await startStreaming(screenOptions());
    setH264HwProbing(true);
    assert.equal(isH264HwProbing(), true);
    const since = logMark();
    const v = await asks("espera");
    assert.equal(streamsTo(rig.room, v.peerId).length, 0, "ainda nada para ele");
    assert.deepEqual(repliesTo(rig.room, v.peerId), [], "nem recusado");
    assert.ok(!rt.local?.viewers.has(v.peerId));

    // tenta de novo a cada PROBE_WAIT_RETRY_MS; o log nao se repete
    await seconds(rig, 3 * PROBE_WAIT_RETRY_MS / 1000);
    assert.deepEqual(asked(since(), v.label), [waitLine(v.label)]);
    assert.deepEqual(repliesTo(rig.room, v.peerId), []);
    assert.equal(rt.lastError, null, "nada na barra");

    // a sonda acabou: a proxima tentativa manda o H.264 da placa
    setH264HwProbing(false);
    await seconds(rig, PROBE_WAIT_RETRY_MS / 1000);
    assert.equal(streamsTo(rig.room, v.peerId).length, 1);
    assert.ok(rt.local?.viewers.has(v.peerId));
    assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
    assert.ok(!repliesTo(rig.room, v.peerId).some(r => r.op === "denied"));
    // e nao tenta mais
    await seconds(rig, 2 * PROBE_WAIT_RETRY_MS / 1000);
    assert.equal(streamsTo(rig.room, v.peerId).length, 1);
});

test("a sonda passa do limite (PROBE_WAIT_MAX_MS): recusado (nogpu) com o motivo da sonda, uma vez; a barra pede para ele tentar de novo", async () => {
    await startStreaming(screenOptions());
    setH264HwProbing(true);
    const since = logMark();
    const v = await asks("limite");
    await seconds(rig, PROBE_WAIT_MAX_MS / 1000 - PROBE_WAIT_RETRY_MS / 1000);
    assert.deepEqual(repliesTo(rig.room, v.peerId), [], "ainda dentro do limite");
    await seconds(rig, 2 * PROBE_WAIT_RETRY_MS / 1000);
    assert.deepEqual(repliesTo(rig.room, v.peerId), [{ op: "denied", reason: "nogpu" }]);
    assert.equal(streamsTo(rig.room, v.peerId).length, 0);
    assert.deepEqual(asked(since(), v.label), [
        waitLine(v.label),
        `${v.label} pediu para assistir, mas não há formato pela placa de vídeo para ele (automático: a placa de vídeo está sendo testada agora): recusado`
    ]);
    // e temporario: o aviso pede para ele tentar de novo, nao o VP9 na mao
    assert.equal(rt.lastError, "limite ficou de fora: a placa de vídeo estava sendo testada. Peça para ele tentar assistir de novo em alguns segundos.");
    // recusado: nenhuma tentativa depois, nem com a sonda acabando
    setH264HwProbing(false);
    await seconds(rig, 2 * PROBE_WAIT_RETRY_MS / 1000);
    assert.equal(repliesTo(rig.room, v.peerId).length, 1);
    assert.equal(streamsTo(rig.room, v.peerId).length, 0);
});

test("quem deixa de pedir ou sai da sala durante a espera: nada vai para ele quando a sonda acaba", async () => {
    await startStreaming(screenOptions());
    setH264HwProbing(true);
    const quit = await asks("desistiu");
    const gone = await asks("saiu");
    rig.room.receive("watch", { op: "stop" }, quit.peerId);
    // sai da sala e volta (mesmo peer) sem pedir: a espera antiga nao manda nada para ele
    rig.room.disconnectPeer(gone.peerId);
    await turns();
    await connectViewer(rig, gone.peerId, String(830_000_000_000_000_000n + BigInt(seq)), "saiu", { h264HwDecode: true });
    setH264HwProbing(false);
    await seconds(rig, 2 * PROBE_WAIT_RETRY_MS / 1000);
    for (const v of [quit, gone]) {
        assert.equal(streamsTo(rig.room, v.peerId).length, 0, v.label);
        assert.ok(!rt.local?.viewers.has(v.peerId), v.label);
        assert.ok(!repliesTo(rig.room, v.peerId).some(r => r.op === "denied"), v.label);
    }
});

test("a transmissao para durante a espera: numa transmissao nova, nada vai para quem nao pediu de novo", async () => {
    await startStreaming(screenOptions());
    setH264HwProbing(true);
    const v = await asks("parou");
    stopStreaming();
    setH264HwProbing(false);
    await startStreaming(screenOptions());
    await seconds(rig, 2 * PROBE_WAIT_RETRY_MS / 1000);
    assert.equal(streamsTo(rig.room, v.peerId).length, 0);
    assert.ok(!rt.local?.viewers.has(v.peerId));
});
