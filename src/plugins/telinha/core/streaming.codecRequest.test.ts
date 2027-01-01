/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do pedido de codec do espectador, do lado de quem transmite (acao "codec", protocol.ts passo 8 →
// core/session.ts → core/streaming.ts → onCodecRequest): quem assiste recebeu o H.264 e nao decodificou nenhum quadro, e
// pede VP9. Com o VP9 escolhido na mao, so o envio para ele vira VP9 (sem reconectar); no automatico ele sai da live
// (regra do dono, 19/12: nada vai pelo processador sozinho, e o VP9 e o processador). Nenhum dos dois conta como queda do
// H.264 deste PC (pode ser o decodificador dele); fixado em H.264, so loga; quem nao esta assistindo e ignorado; com a
// captura sem quadro novo em CODEC_REQUEST_CAPTURE_MS (janela minimizada) ou sem contador de quadros, ignorado sem marcar
// (o VP9 so pesaria a CPU; o proximo pedido do espectador vale). O contador da captura vem do media-source das
// estatisticas do envio, lidas pelo tick a cada segundo: os pedidos esperam 2 leituras. O espectador pede aos
// NO_FRAME_HINT_MS e repete a cada NO_FRAME_HINT_MS sem quadro: os pedidos daqui seguem esse ritmo (o lado de quem
// assiste, que manda os pedidos sozinho, fica em viewing.codecRequest.test.ts; os dois nao rodam juntos num processo).
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.codecRequest.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { parseCodecRequest } from "@plugins/telinha/protocol";
import { pluginSettings } from "@test/fakes/vencord";
import { type FakeRTCRtpSender, videoSenderStats } from "@test/fakes/webrtc";
import { connectViewer, createRig, destroyRig, enterCall, logMark, removalsFrom, repliesTo, screenOptions, seconds, type StreamingRig, turns, videoSenderOf } from "@test/helpers/wpb-streaming";

import { getLocalCaps } from "./codec";
import { rt } from "./context";
import { containPeerConnection } from "./peerConnection";
import { TRACE_LINE_RE } from "./sendTrace";
import { STATS_LINE_RE } from "./statsLog";
import { CODEC_REQUEST_CAPTURE_MS, sendPlanFor, startStreaming, stopStreaming } from "./streaming";
import { NO_FRAME_HINT_MS } from "./viewing";

const NVENC = "MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)";

let rig: StreamingRig;
let seq = 0;

/**
 * A captura vista no media-source do envio: quadros por segundo (0 = parada, janela minimizada; 0.25 = um quadro a cada
 * 4 s, desktop parado; null = sem contador).
 */
interface Capture {
    fps: number | null;
}

interface TestViewer {
    peerId: string;
    label: string;
    sender: FakeRTCRtpSender;
    capture: Capture;
}

/**
 * Estatisticas de um envio que ja sai do PC (5 MB enviados: o checkStall nao age), com o contador de quadros da captura
 * seguindo o relogio (`capture.fps`, mudavel no meio).
 */
function senderStats(hw: boolean, capture: Capture) {
    let frames = 0;
    let at = rig.clock.now();
    return () => {
        const now = rig.clock.now();
        frames += (now - at) / 1000 * (capture.fps ?? 0);
        at = now;
        // o que a captura entrega sai (parado com ela andando seria o envio mudo: streaming.ts → checkMuted)
        return videoSenderStats({
            mimeType: hw ? "video/H264" : "video/VP9", encoderImplementation: hw ? NVENC : "libvpx", powerEfficientEncoder: hw, framesEncoded: 600 + Math.floor(frames),
            bytesSent: 5_000_000 + Math.floor(frames) * 1000, sourceFrames: capture.fps == null ? null : Math.floor(frames + 1e-9), sourceFps: capture.fps
        });
    };
}

/** Um espectador novo que pede para assistir; `hw`: decodifica H.264 por hardware (presenca). Os quadros saem daqui. */
async function watcher(name: string, hw = true, capture: Capture = { fps: 60 }): Promise<TestViewer> {
    seq++;
    const peerId = `c${name}`;
    const pc = await connectViewer(rig, peerId, String(820_000_000_000_000_000n + BigInt(seq)), name, { h264HwDecode: hw });
    rig.room.receive("watch", { op: "start" }, peerId);
    await turns();
    const sender = videoSenderOf(pc)!;
    sender.stats = senderStats(hw, capture);
    return { peerId, label: `${name} (${peerId.slice(0, 6)})`, sender, capture };
}

/** O espectador pede VP9 (o que viewing.ts → askForVp9 manda). */
async function asks(v: { peerId: string; }, data: unknown = { codec: "vp9" }) {
    rig.room.receive("codec", data, v.peerId);
    await turns();
}

const about = (lines: string[], v: TestViewer) => lines.filter(l => l.includes(v.label) && !STATS_LINE_RE.test(l) && !TRACE_LINE_RE.test(l));

/** O codec fixado no encodings[0] do envio (undefined = o negociado). */
const sentCodec = (sender: FakeRTCRtpSender) => sender.encoding.codec?.mimeType;

/**
 * O VP9 escolhido na mao em "Formato de vídeo" durante `fn` (a unica forma de ir pelo processador). Os envios ja no ar
 * continuam no H.264 decidido antes: os espectadores sao criados no automatico, e so o pedido cai dentro de `fn`.
 */
async function byHand(fn: () => Promise<void>) {
    pluginSettings.set("codec", "vp9");
    try {
        await fn();
    } finally {
        pluginSettings.set("codec", "auto");
    }
}

/** A linha do log de quem sai da live porque nao abriu o H.264 (dropNoGpu). */
const leftLive = (v: TestViewer) => `${v.label} saiu da live: ele não conseguiu abrir o vídeo em H.264. Não há outro formato pela placa de vídeo para ele, `
    + "e o Telinha só codifica pelo processador com o VP9 escolhido na mão em \"Formato de vídeo\"";

before(async () => {
    rig = createRig({
        beforeSession: rtc => {
            rtc.mediaCapabilities.hwEncode = ["42001f"];
            rtc.mediaCapabilities.hwDecode = ["42001f"];
        }
    });
    for (let i = 0; i < 200 && !getLocalCaps().h264HwEncode; i++) await turns(1);
    assert.equal(getLocalCaps().h264HwProfile, "42001f", "a sonda achou o H.264 na placa");
    await enterCall(rig, []);
    pluginSettings.set("autoQuality", false);
    pluginSettings.set("requireVerifiedIdentity", false);
    await startStreaming(screenOptions());
});

after(async () => {
    stopStreaming();
    await destroyRig(rig);
});

describe("pedido de VP9 de quem assiste (acao \"codec\")", () => {
    test("parseCodecRequest: so { codec: \"vp9\" }, sem campos a mais", () => {
        assert.deepEqual(parseCodecRequest({ codec: "vp9" }), { codec: "vp9" });
        assert.deepEqual(parseCodecRequest({ codec: "vp9", evil: "x".repeat(10_000) }), { codec: "vp9" });
        for (const bad of [null, undefined, "vp9", 9, [], {}, { codec: "VP9" }, { codec: "av1" }, { codec: "h264" }, [{ codec: "vp9" }]])
            assert.equal(parseCodecRequest(bad), null, JSON.stringify(bad));
    });

    test("codec automatico: sem outro formato pela placa, so quem pediu sai da live (aviso dos dois lados), sem contar como queda do H.264 deste PC", async () => {
        const a = await watcher("pediu");
        const b = await watcher("vizinho");
        const c = await watcher("outro");
        await seconds(rig, 2); // 2 leituras: a captura andou
        rt.lastError = null;
        const since = logMark();
        await asks(a);
        assert.equal(sentCodec(a.sender), undefined, "sem troca para VP9 (o processador)");
        assert.ok(!rt.local?.viewers.has(a.peerId), "saiu da live");
        assert.equal(sendPlanFor(a.peerId)?.codec, null, "nenhum envio para ele");
        assert.equal(removalsFrom(rig.room, a.peerId).length, 1, "o stream foi tirado dele");
        assert.deepEqual(repliesTo(rig.room, a.peerId).at(-1), { op: "denied", reason: "nogpu" });
        assert.deepEqual(about(since(), a), [
            `${a.label} não decodificou nenhum quadro do vídeo em H.264 e pediu VP9. Não conta como queda do H.264 deste PC (pode ser o decodificador dele).`,
            leftLive(a),
            `${a.label} deixou de receber a transmissão (sem formato pela placa de vídeo)`
        ]);
        assert.equal(rt.lastError, "pediu saiu da live: ele não conseguiu abrir o vídeo em H.264. Para ele assistir pelo processador, escolha VP9 em \"Formato de vídeo\".");
        assert.equal(b.sender.encoding.codec, undefined, "o vizinho continua em H.264");
        assert.equal(sendPlanFor(b.peerId)?.codec, "h264");
        assert.ok(rt.local?.viewers.has(b.peerId));

        // um 2o espectador pedindo tambem nao conta: com 2 quedas o H.264 automatico desligaria
        await asks(c);
        assert.ok(!rt.local?.viewers.has(c.peerId), "saiu da live");
        assert.equal(getLocalCaps().h264HwEncode, true, "nenhuma queda contada");
        const next = await watcher("proximo");
        assert.equal(sendPlanFor(next.peerId)?.codec, "h264", "os proximos ainda recebem H.264");

        // repetido (depois do intervalo minimo): ele ja nao recebe a transmissao, ignorado
        await seconds(rig, 6);
        const again = logMark();
        await asks(a);
        assert.deepEqual(about(again(), a), [`${a.label} pediu VP9 (nenhum quadro em H.264 do lado dele), mas não está recebendo a sua transmissão: ignorado`]);
    });

    test("VP9 escolhido na mao: troca so quem pediu para VP9, sem reconectar e sem contar como queda do H.264 deste PC", async () => {
        const a = await watcher("pediumao");
        const b = await watcher("vizinhomao");
        const c = await watcher("outromao");
        await seconds(rig, 2);
        await byHand(async () => {
            const since = logMark();
            await asks(a);
            assert.equal(sentCodec(a.sender), "video/VP9");
            assert.equal(sendPlanFor(a.peerId)?.codec, "vp9", "renegociacoes futuras ja vao com VP9");
            assert.deepEqual(about(since(), a), [
                `${a.label} não decodificou nenhum quadro do vídeo em H.264 e pediu VP9: trocando para VP9 só para ${a.label}. `
                + "Não conta como queda do H.264 deste PC (pode ser o decodificador dele).",
                `${a.label} agora recebe VP9 (trocado sem reconectar)`
            ]);
            assert.equal(b.sender.encoding.codec, undefined, "o vizinho continua em H.264");
            assert.equal(sendPlanFor(b.peerId)?.codec, "h264");

            // um 2o espectador pedindo tambem nao conta: com 2 quedas o H.264 automatico desligaria
            await asks(c);
            assert.equal(sentCodec(c.sender), "video/VP9");
            assert.equal(getLocalCaps().h264HwEncode, true, "nenhuma queda contada");

            // repetido (mesmo depois do intervalo minimo): ja atendido, nada mais
            await seconds(rig, 6);
            const again = logMark();
            await asks(a);
            assert.deepEqual(about(again(), a), []);
        });
        const next = await watcher("proximomao");
        assert.equal(sendPlanFor(next.peerId)?.codec, "h264", "de volta ao automatico, os proximos ainda recebem H.264");
    });

    test("captura parada (janela minimizada) ou sem contador: o 1o pedido e ignorado com uma linha; o 2o, com a captura de volta, troca", async () => {
        const idle = await watcher("parada", true, { fps: 0 });
        const blind = await watcher("semcontador", true, { fps: null });
        const ignored = (v: TestViewer) => `Pedido de VP9 de ${v.label} ignorado: a captura não está entregando quadros (janela minimizada?)`;
        // 1o pedido do espectador, aos 10 s sem quadro
        await seconds(rig, NO_FRAME_HINT_MS / 1000);
        const since = logMark();
        await asks(idle);
        await asks(blind);
        for (const v of [idle, blind]) {
            assert.equal(v.sender.encoding.codec, undefined, v.label);
            assert.equal(sendPlanFor(v.peerId)?.codec, "h264", v.label);
            assert.deepEqual(about(since(), v), [ignored(v)], v.label);
        }

        // a janela e restaurada logo depois; o 2o pedido do espectador (10 s depois) e atendido: o ignorado nao ficou marcado
        idle.capture.fps = 60;
        await seconds(rig, NO_FRAME_HINT_MS / 1000);
        await byHand(async () => {
            await asks(idle);
            await asks(blind);
        });
        assert.equal(sentCodec(idle.sender), "video/VP9");
        assert.equal(getLocalCaps().h264HwEncode, true, "nenhuma queda contada");
        // sem contador continua ignorado, sem outra linha (no maximo uma por minuto)
        assert.equal(blind.sender.encoding.codec, undefined);
        assert.deepEqual(about(since(), blind), [ignored(blind)]);
    });

    test("desktop parado que entrega um quadro a cada 4 s: a captura conta como viva e o pedido troca", async () => {
        const slow = await watcher("lenta", true, { fps: 0.25 });
        // quadros novos aos 4 e 8 s; o pedido aos 11 s vem 3 s depois do ultimo (mais que os 2,5 s do checkStall)
        await seconds(rig, 11);
        assert.ok(CODEC_REQUEST_CAPTURE_MS > 3000);
        await byHand(() => asks(slow));
        assert.equal(sentCodec(slow.sender), "video/VP9");
    });

    test("quem nao esta assistindo, ou ja recebe VP9: ignorado (um aviso no maximo por minuto)", async () => {
        // VP9 desde o inicio: fixado (no automatico, este PC codifica H.264 na placa e manda H.264 ate a quem decodifica por software)
        pluginSettings.set("codec", "vp9");
        let vp9: TestViewer;
        try {
            vp9 = await watcher("vp9", false);
        } finally {
            pluginSettings.set("codec", "auto");
        }
        assert.equal(sendPlanFor(vp9.peerId)?.codec, "vp9");
        const since = logMark();
        await asks(vp9);
        assert.equal(vp9.sender.encoding.codec, undefined, "nada a trocar");
        assert.deepEqual(about(since(), vp9), []);

        const gone = await watcher("saiu");
        rig.room.receive("watch", { op: "stop" }, gone.peerId);
        await turns();
        const after = logMark();
        await asks(gone);
        await seconds(rig, 6);
        await asks(gone);
        assert.deepEqual(about(after(), gone), [`${gone.label} pediu VP9 (nenhum quadro em H.264 do lado dele), mas não está recebendo a sua transmissão: ignorado`]);
        assert.equal(sendPlanFor(gone.peerId)?.codec, null, "nao assiste: so a banda, sem codec");
    });

    test("pedido malformado: ignorado sem log; da mesma conexao, um pedido a cada 5 s no maximo", async () => {
        const v = await watcher("spam");
        await seconds(rig, 2);
        const since = logMark();
        for (const bad of [null, "vp9", { codec: "av1" }, { codec: 9 }]) await asks(v, bad);
        assert.equal(v.sender.encoding.codec, undefined);
        assert.deepEqual(about(since(), v), []);
        await byHand(() => asks(v));
        assert.equal(sentCodec(v.sender), "video/VP9");

        // pede antes de assistir (ignorado), comeca a assistir e pede de novo logo em seguida: cai no intervalo minimo
        seq++;
        const peerId = "cpressa";
        const pc = await connectViewer(rig, peerId, String(820_000_000_000_000_000n + BigInt(seq)), "pressa", { h264HwDecode: true });
        await asks({ peerId });
        rig.room.receive("watch", { op: "start" }, peerId);
        await turns();
        const sender = videoSenderOf(pc)!;
        sender.stats = senderStats(true, { fps: 60 });
        await asks({ peerId });
        assert.equal(sender.encoding.codec, undefined, "a menos de 5 s do anterior: ignorado");
        await seconds(rig, 5);
        await byHand(() => asks({ peerId }));
        assert.equal(sentCodec(sender), "video/VP9");
    });

    test("o video ainda nao saiu do PC: o pedido e ignorado sem tocar no envio; com o video saindo, o proximo pedido troca", async () => {
        const v = await watcher("naosaiu");
        let frames = 0;
        let leaving = false;
        // a captura entrega quadros, mas o encoder nao soltou nada (ainda dentro dos 8 s do checkStall)
        v.sender.stats = () => videoSenderStats({
            mimeType: "video/H264", encoderImplementation: NVENC, powerEfficientEncoder: true, framesEncoded: leaving ? 600 : 0,
            bytesSent: leaving ? 5_000_000 : 0, sourceFrames: (frames += 60), sourceFps: 60
        });
        let getParams = 0;
        const get = v.sender.getParameters.bind(v.sender);
        v.sender.getParameters = () => {
            getParams++;
            return get();
        };
        await seconds(rig, 2);
        const since = logMark();
        await asks(v);
        assert.equal(v.sender.encoding.codec, undefined, "nenhuma troca");
        assert.equal(getParams, 0, "nem getParameters");
        assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
        assert.deepEqual(about(since(), v), [
            `Pedido de VP9 de ${v.label} ignorado: o vídeo para ele ainda não saiu deste PC, e trocar o codec de um encoder que não soltou nada pode travar o Discord `
            + "(se o vídeo não sair, o Telinha avisa)"
        ]);

        // o video comeca a sair (o espectador e quem nao decodifica): o proximo pedido dele troca so o envio dele
        leaving = true;
        await seconds(rig, 6);
        await byHand(() => asks(v));
        assert.equal(sentCodec(v.sender), "video/VP9");
        assert.equal(getLocalCaps().h264HwEncode, true, "nenhuma queda contada");
    });

    test("codec fixado em H.264: o pedido so e logado, o envio continua em H.264", async () => {
        pluginSettings.set("codec", "h264");
        try {
            const v = await watcher("fixado");
            assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
            await seconds(rig, 2);
            const since = logMark();
            await asks(v);
            assert.equal(v.sender.encoding.codec, undefined, "sem troca");
            assert.equal(sendPlanFor(v.peerId)?.codec, "h264");
            assert.deepEqual(about(since(), v), [
                `${v.label} não decodificou nenhum quadro do vídeo em H.264 e pediu VP9: continua em H.264 porque o codec está fixado nas configurações`
            ]);
        } finally {
            pluginSettings.set("codec", "auto");
        }
    });

    test("envio contido (a placa travou nele): quem nao abre o H.264 nunca e desmontado (o removeStream travaria o Discord); so loga", async () => {
        const v = await watcher("contido");
        await seconds(rig, 2);
        // a conexao dele contida por fora do envio (o caso que o checkStall nao ve): o pedido passa pelas guardas do envio
        containPeerConnection(rig.room.peers.get(v.peerId) as unknown as RTCPeerConnection);
        rt.lastError = null;
        const removed = removalsFrom(rig.room, v.peerId).length;
        const since = logMark();
        await asks(v);
        assert.ok(rt.local?.viewers.has(v.peerId), "continua no envio contido");
        assert.equal(removalsFrom(rig.room, v.peerId).length, removed, "nenhum removeStream");
        assert.deepEqual(repliesTo(rig.room, v.peerId).filter(r => r.op === "denied"), [], "nao e avisado de que saiu");
        assert.equal(sentCodec(v.sender), undefined);
        assert.equal(rt.lastError, null);
        assert.deepEqual(about(since(), v).slice(1), [
            `${v.label} ficaria de fora da live (ele não conseguiu abrir o vídeo em H.264), mas o envio para ele está contido (a placa de vídeo travou nele): `
            + "fica como está até o Discord reiniciar"
        ]);
    });
});
