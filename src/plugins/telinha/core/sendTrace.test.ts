/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes dos registros de uma imagem que para (core/sendTrace.ts), so com as leituras e o relogio falso: quando a imagem nova
// sai depois de cada troca, o aviso de que nao saiu, a caixa-preta e, em quem assiste, a parada e a volta. A ligacao com o
// envio de verdade fica em core/streaming.trace.test.ts; com a recepcao, em core/viewing.stats.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/sendTrace.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { beforeEach, describe, test, type TestContext } from "node:test";

import { DIAG_MAX_LINE_CHARS } from "@plugins/telinha/protocol";
import { getEventLog } from "@plugins/telinha/store";
import { type FakeClock, useFakeClock } from "@test/fakes/clock";

import { ArrivalTrace, BOX_SAMPLES, GAP_QUIET_MAX_MS, GAP_QUIET_MS, NEW_IMAGE_MS, type SendParams, SendTrace, STOPPED_MS, TRACE_LINE_RE } from "./sendTrace";
import { emptyReceiverCounters, type ReceiverSample, STATS_LINE_RE } from "./statsLog";

const HEVC = "MediaFoundationVideoEncodeAccelerator (NVIDIA HEVC Encoder MFT)";
const P1080: SendParams = { text: "1080p 60 fps, até 20000 kbps", level: "1080p 60 fps", why: null, size: "1920x1080", capture: "1920x1080", fps: 60, scale: 1 };
const P720: SendParams = { text: "720p 60 fps, até 12000 kbps", level: "720p 60 fps", why: "banda: RTT", size: "1280x720", capture: "1920x1080", fps: 60, scale: 1.5 };

/** As linhas desde aqui (com o nivel na frente se nao for info). */
function mark() {
    const start = getEventLog().length;
    return () => getEventLog().slice(start).map(e => (e.level === "info" ? "" : `${e.level}: `) + e.msg);
}

let seq = 0;
let clock: FakeClock;
let lines: () => string[];
beforeEach(t => {
    clock = useFakeClock(t as TestContext);
    lines = mark();
});

/** Um envio cujos contadores o teste anda. Cada um com um nome so dele (o limite das linhas e por envio). */
function sender(around = () => "em volta") {
    const name = `s${++seq}`;
    const trace = new SendTrace(() => name, around);
    const out: Record<string, unknown> = {
        framesEncoded: 0, keyFramesEncoded: 1, bytesSent: 0, packetsSent: 0, totalPacketSendDelay: 0, targetBitrate: 12_000_400, frameWidth: 1920, frameHeight: 1080,
        encoderImplementation: HEVC, qualityLimitationReason: "none"
    };
    const s = {
        name, trace, out, captured: 0 as number | null, mime: "video/H265" as string | undefined, pair: { availableOutgoingBitrate: 18_360_000, currentRoundTripTime: 0.032 } as object | undefined,
        /** passa 1 s: a captura entrega `captured` quadros, o encoder solta `encoded`, e o tick le */
        second(encoded = 57, captured = 57) {
            clock.tick(1000);
            if (s.captured != null) s.captured += captured;
            out.framesEncoded = (out.framesEncoded as number) + encoded;
            out.bytesSent = (out.bytesSent as number) + encoded * 1000;
            out.packetsSent = (out.packetsSent as number) + encoded;
            out.totalPacketSendDelay = (out.totalPacketSendDelay as number) + encoded * 0.002;
            trace.ask();
            s.read();
        },
        read: () => trace.read({ captured: s.captured, out, pair: s.pair, mime: s.mime, state: "connected" }),
        size(width: number, height: number) {
            Object.assign(out, { frameWidth: width, frameHeight: height });
        },
        /** um setParameters que leva `ms` */
        set(p: SendParams, ok = true, ms = 55) {
            const done = trace.params(p);
            clock.tick(ms);
            done?.(ok);
        }
    };
    return s;
}

/** Um envio no ar em 1080p, com os parametros ja aceitos e 3 leituras. */
function onAir() {
    const s = sender();
    s.set(P1080);
    for (let i = 0; i < 3; i++) s.second();
    return s;
}

describe("a imagem nova depois de uma troca", () => {
    test("tamanho: so conta com o tamanho novo nas estatisticas; a linha diz em quanto tempo, o motivo e os quadros", () => {
        const s = onAir();
        assert.deepEqual(lines(), [], "a 1a aplicacao nao e uma troca");
        s.set(P720);
        s.size(1280, 720);
        s.out.keyFramesEncoded = 2;
        s.second(47);
        assert.deepEqual(lines(), [
            `Imagem p/ ${s.name}: nova em até 1055 ms depois da troca (tamanho 1920x1080 → 1280x720; nível 1080p 60 fps → 720p 60 fps, banda: RTT): `
            + "57 quadros da captura, 47 codificados, kf 1, 47 kB"
        ]);
        s.second();
        assert.equal(lines().length, 1, "uma linha por troca");
        // de novo o mesmo: nada mudou
        s.set(P720);
        s.second();
        assert.equal(lines().length, 1);
    });

    test("o tamanho novo nao sai com a captura andando: um aviso so, com o que estava acontecendo; quando sai, a linha sempre", () => {
        const s = onAir();
        s.set(P720);
        s.second(3);
        assert.deepEqual(lines(), [], "1 s: os 3 quadros ainda eram do tamanho antigo");
        s.second(0);
        s.second(0);
        const why = "tamanho 1920x1080 → 1280x720; nível 1080p 60 fps → 720p 60 fps, banda: RTT";
        assert.deepEqual(lines(), [
            `warn: Imagem p/ ${s.name}: nada novo 2,1 s depois da troca (${why}): 114 quadros da captura, 3 codificados, kf 0, 3 kB · alvo 12000 est 18360 kbps · rtt 32 ms · `
            + "H265 NVIDIA HEVC Encoder MFT · 1920x1080 · ÷1.5 · lim none · connected"
        ]);
        s.size(1280, 720);
        s.second(50);
        assert.equal(lines()[1], `Imagem p/ ${s.name}: nova em até 4055 ms depois da troca (${why}): 228 quadros da captura, 53 codificados, kf 0, 53 kB`);
        assert.equal(lines().length, 2);
    });

    test("outra troca sem a imagem da 1a ter saido: conta desde a 1a, sem repetir o aviso", () => {
        const s = onAir();
        s.set(P720);
        s.second(0);
        s.second(0);
        assert.equal(lines().length, 1);
        s.set({ ...P1080, size: "960x540", level: "540p 60 fps" });
        s.second(0);
        s.second(0);
        assert.equal(lines().length, 1, "ja avisado");
        s.size(960, 540);
        s.second(40);
        assert.match(lines()[1], /nova em até 5110 ms depois da troca \(tamanho 1280x720 → 960x540; nível 720p 60 fps → 540p 60 fps; \+1 antes, também sem imagem nova\)/);
    });

    test("o tamanho das estatisticas nao muda, mas os quadros seguem saindo: nada parou, e a linha diz o tamanho; a troca seguinte avisa de novo", () => {
        const s = onAir();
        s.set(P720);
        s.second();
        s.second();
        assert.equal(lines().length, 1);
        assert.match(lines()[0], /nova em até 2055 ms depois da troca .*, ainda em 1920x1080$/);
        s.set({ ...P1080, size: "960x540", level: "540p 60 fps" });
        s.second(0);
        s.second(0);
        assert.match(lines()[1], /^warn: .*: nada novo 2,1 s depois da troca/);

        const blind = onAir();
        delete blind.out.frameWidth;
        blind.set(P720);
        blind.second();
        blind.second();
        assert.match(lines()[2], /nova em até 2055 ms depois da troca/);
    });

    test("a captura parada (tela parada, janela minimizada) ou a janela que mudou de tamanho: sem aviso; sem o contador da captura, avisa", () => {
        const s = onAir();
        s.set({ ...P1080, size: "1728x1080", capture: "1920x1200" });
        for (let i = 0; i < 5; i++) s.second(0, 0);
        assert.deepEqual(lines(), []);
        s.size(1728, 1080);
        s.second(5, 5);
        assert.match(lines()[0], /\(tamanho 1920x1080 → 1728x1080; a captura mudou de 1920x1080 para 1920x1200\)/);

        const blind = onAir();
        blind.captured = null;
        // um Chromium sem o resto: a linha sai com o que ha
        blind.pair = undefined;
        for (const field of ["targetBitrate", "keyFramesEncoded", "bytesSent", "encoderImplementation", "qualityLimitationReason", "frameWidth"]) delete blind.out[field];
        blind.mime = undefined;
        blind.read();
        blind.set(P720);
        clock.tick(NEW_IMAGE_MS);
        blind.read();
        assert.equal(lines()[1], `warn: Imagem p/ ${blind.name}: nada novo 2,0 s depois da troca (tamanho 1920x1080 → 1280x720; nível 1080p 60 fps → 720p 60 fps, banda: RTT): `
            + "0 codificados · alvo ? est ? kbps · ÷1.5 · connected");
    });

    test("so os quadros por segundo: nada diz qual quadro e novo, entao conta os que nao cabiam antes da troca, ou os da leitura seguinte", () => {
        const s = onAir();
        s.set({ ...P1080, fps: 30, level: "1080p 30 fps" });
        s.second(32);
        assert.match(lines()[0], /nova em até 1055 ms depois da troca \(60 → 30 fps; nível 1080p 60 fps → 1080p 30 fps\)/);

        // 4 quadros por segundo (jogo carregando): cabiam antes da troca; os da leitura seguinte, nao
        const slow = onAir();
        clock.tick(500);
        slow.set({ ...P1080, fps: 30, level: "1080p 30 fps" });
        slow.second(4, 4);
        assert.equal(lines().length, 1);
        slow.second(4, 4);
        assert.match(lines()[1], /nova em até 2055 ms/);
    });

    test("codec e faixa: o codec novo no ar com o contador recomecado; a faixa, pelos quadros", () => {
        const s = onAir();
        s.trace.changed("codec H.265 → H.264; a reserva", "video/H264", true);
        s.second(20);
        assert.deepEqual(lines(), [], "as estatisticas ainda sao do H.265");
        s.mime = "video/H264";
        s.out.framesEncoded = 0;
        s.second(40);
        assert.match(lines()[0], /nova em até 2000 ms depois da troca \(codec H\.265 → H\.264; a reserva\): 114 quadros da captura, 40 codificados/);

        const track = onAir();
        track.trace.changed("faixa: cópia na hora → captura direta");
        track.second(57);
        assert.match(lines()[1], /nova em até 1000 ms depois da troca \(faixa: cópia na hora → captura direta\)/);
        track.trace.stop("caiu");
        assert.match(lines()[2], /último setParameters há 4 s \(1080p 60 fps, até 20000 kbps; levou 55 ms\) · última troca há 1 s \(faixa: .*; imagem nova em até 1000 ms\) · em volta$/, "a faixa nao e um setParameters");
        s.trace.stop("caiu");
        assert.match(lines()[4], /último setParameters há \d+ s \(codec H\.265 → H\.264; a reserva; aceito\)/);
    });

    test("antes do 1o quadro do envio, e um setParameters recusado: nao sao trocas", () => {
        const s = sender();
        s.set(P1080);
        s.second(0);
        s.set(P720);
        for (let i = 0; i < 4; i++) s.second(0);
        assert.deepEqual(lines(), [], "o video ainda nao saiu: quem cuida e o checkStall");

        const refused = onAir();
        refused.set(P720, false);
        for (let i = 0; i < 3; i++) refused.second();
        assert.deepEqual(lines(), []);
        refused.trace.stop("caiu");
        assert.match(lines()[0], /\(720p 60 fps, até 12000 kbps; recusado\) · nenhuma troca · em volta$/);
    });

    test("o setParameters que nunca volta aparece no aviso e na parada", () => {
        const s = onAir();
        s.trace.params(P720);
        s.second(0);
        s.second(0);
        assert.match(lines()[0], /, 0 kB · setParameters sem resposta · alvo /);
        s.trace.stop("contido");
        assert.match(lines()[1], /\(720p 60 fps, até 12000 kbps; sem resposta\) · última troca há 2 s \(tamanho .*; a imagem nova não foi vista\)/);
    });

    test("varias trocas seguidas que dao certo (arrastando a borda da janela): uma linha a cada 10 s", () => {
        const s = onAir();
        for (let i = 1; i <= 8; i++) {
            s.set({ ...P1080, size: `${1000 + i * 8}x720`, capture: `${1000 + i * 8}x720` });
            s.size(1000 + i * 8, 720);
            s.second();
        }
        assert.equal(lines().length, 1);
    });
});

describe("a caixa-preta", () => {
    test("escrita so na parada: o que estava acontecendo e um segundo por entrada, o que e fixo so quando muda", () => {
        const s = onAir();
        s.set(P720);
        s.size(1280, 720);
        s.out.keyFramesEncoded = 2;
        s.second();
        s.second(0);
        const before = lines().length;
        s.trace.stop("contido");
        assert.deepEqual(lines().slice(before), [
            `warn: Imagem p/ ${s.name}: contido · último setParameters há 2 s (720p 60 fps, até 12000 kbps; levou 55 ms) · `
            + "última troca há 2 s (tamanho 1920x1080 → 1280x720; nível 1080p 60 fps → 720p 60 fps, banda: RTT; imagem nova em até 1055 ms) · em volta",
            `Caixa-preta p/ ${s.name} 1/1 (captura>codificados, kf, enviado/alvo/estimado em kbps, r = rtt e f = fila em ms; o resto só quando muda): `
            + "-3s 57>57 456/12000/18360 r32 f2 H265 NVIDIA HEVC Encoder MFT 1920x1080 ÷1 lim none connected | -2s 57>57 456/12000/18360 r32 f2 | "
            + "-1s 57>57 kf1 432/12000/18360 r32 f2 1280x720 ÷1.5 | 0s 57>0 0/12000/18360 r32"
        ]);
        // a mesma parada vista por outra checagem: cada segundo e escrito uma vez so
        s.trace.stop("saiu da live");
        assert.equal(lines().length, before + 2);
        s.second(0);
        s.trace.stop("saiu da live");
        assert.match(lines().at(-1)!, /: 0s 57>0 0\/12000\/18360 r32 H265 /);
    });

    test(`guarda ${BOX_SAMPLES} s, em linhas que cabem no registro em arquivo`, () => {
        const s = onAir();
        for (let i = 0; i < BOX_SAMPLES * 2; i++) s.second();
        s.trace.stop("caiu");
        const box = lines().slice(1);
        assert.ok(box.length > 1 && box.length <= 3, box.join("\n"));
        assert.ok(lines().every(l => l.length <= DIAG_MAX_LINE_CHARS && TRACE_LINE_RE.test(l.replace("warn: ", "")) && !STATS_LINE_RE.test(l)));
        assert.equal(box.join(" | ").match(/\ds \d/g)?.length, BOX_SAMPLES);
        assert.match(box[0], new RegExp(`: -${BOX_SAMPLES - 1}s `));
    });

    test("parado com a captura andando e sem ninguem conter: escrita uma vez, e uma linha quando volta", () => {
        const s = onAir();
        s.captured! += 1;
        for (let i = 0; i < STOPPED_MS / 1000 - 1; i++) s.second(0);
        assert.deepEqual(lines(), []);
        s.second(0);
        assert.match(lines()[0], new RegExp(`^warn: Imagem p/ ${s.name}: parado há 8 s com a captura andando, sem ser contido · `));
        for (let i = 0; i < 10; i++) s.second(0);
        assert.equal(lines().length, 2, "uma vez por parada");
        s.second(30);
        assert.equal(lines()[2], `Imagem p/ ${s.name}: voltou a sair depois de 19 s parado (57 quadros da captura, 30 codificados, kf 0, 30 kB)`);
        s.second();
        assert.equal(lines().length, 3);
    });

    test("a captura que para no meio recomeca a conta; sem o contador dela, nada", () => {
        const s = onAir();
        for (let i = 0; i < 6; i++) s.second(0);
        s.second(0, 0);
        for (let i = 0; i < 6; i++) s.second(0);
        assert.deepEqual(lines(), []);
        for (let i = 0; i < 20; i++) s.second(0, 0);
        assert.deepEqual(lines(), [], "tela parada");
        s.captured = null;
        for (let i = 0; i < 20; i++) s.second(0);
        assert.deepEqual(lines(), []);
    });

    test("o WebRTC pausou o envio (alvo 0): nao e uma parada do encoder", () => {
        const s = onAir();
        s.out.targetBitrate = 0;
        for (let i = 0; i < 20; i++) s.second(0);
        assert.deepEqual(lines(), []);
        s.out.targetBitrate = 12_000_000;
        for (let i = 0; i < STOPPED_MS / 1000 + 1; i++) s.second(0);
        assert.equal(lines().filter(l => l.includes("parado há 8 s")).length, 1);
    });

    test("parado depois de uma troca: quando volta, so a linha da troca", () => {
        const s = onAir();
        s.set(P720);
        for (let i = 0; i < 9; i++) s.second(0);
        assert.equal(lines().filter(l => l.includes("parado há 8 s")).length, 1);
        s.size(1280, 720);
        const before = lines().length;
        s.second(10);
        assert.equal(lines().length, before + 1);
        assert.match(lines()[before], /nova em até 10055 ms depois da troca/);
    });

    test("as estatisticas param de responder (a thread do WebRTC presa): avisa uma vez, mesmo sem nenhuma leitura antes", () => {
        const s = onAir();
        for (let i = 0; i < 3; i++) {
            clock.tick(1000);
            s.trace.ask();
        }
        assert.deepEqual(lines(), []);
        for (let i = 0; i < 5; i++) {
            clock.tick(1000);
            s.trace.ask();
        }
        assert.match(lines()[0], /: as estatísticas não respondem há uns 3 s · /);
        assert.equal(lines().length, 2);

        const never = sender();
        for (let i = 0; i < 6; i++) never.trace.ask();
        assert.deepEqual(lines().slice(2), [`warn: Imagem p/ ${never.name}: as estatísticas não respondem há uns 3 s · nenhuma troca · em volta`]);
        never.trace.stop("saiu da live");
        assert.equal(lines().length, 3, "sem leitura nenhuma, as outras nao escrevem");
    });

    test("o getStats responde, mas ainda sem o video deste envio (negociando): nao e falta de resposta", () => {
        const s = sender();
        for (let i = 0; i < 10; i++) {
            clock.tick(1000);
            s.trace.ask();
            s.trace.read(null);
        }
        assert.deepEqual(lines(), []);
    });

    test("flow: como este envio aparece na parada de outro", () => {
        const s = sender();
        assert.equal(s.trace.flow(), "sem leitura agora");
        s.second(0);
        assert.equal(s.trace.flow(), "sem quadro novo ainda");
        s.second();
        assert.equal(s.trace.flow(), "saindo");
        for (let i = 0; i < 5; i++) s.second(0);
        assert.equal(s.trace.flow(), "parado há 5 s");
        clock.tick(10_000);
        assert.equal(s.trace.flow(), "sem leitura agora");
    });

    test("um erro daqui nunca sai: o envio segue", () => {
        const s = sender(() => {
            throw new Error("falha de teste");
        });
        s.second();
        s.second();
        assert.doesNotThrow(() => s.trace.stop("caiu"));
        assert.doesNotThrow(() => s.trace.read({ captured: 1, out: null, pair: null }));
        assert.ok(lines().every(l => l.startsWith("warn: O log de estatísticas falhou")), lines().join("\n"));
    });
});

describe("a chegada em quem assiste", () => {
    /** Leituras a cada 2 s; `frames` = quadros decodificados no intervalo. */
    function viewer() {
        const trace = new ArrivalTrace(() => "leo");
        const c = { ...emptyReceiverCounters(), framesReceived: 0 as number | null, packetsReceived: 0 as number | null, freezeSeconds: 0 as number | null };
        const s = { at: 0, framesDecoded: 0, width: 1920, height: 1080, bytes: 0, codec: null, decoder: null, powerEfficient: null, log: c, cushionMs: null } satisfies ReceiverSample;
        return {
            s, c,
            next(frames: number, { received = frames, froze = 0 } = {}) {
                clock.tick(2000);
                s.at = clock.now();
                s.framesDecoded += frames;
                if (c.framesReceived != null) c.framesReceived += received;
                if (c.packetsReceived != null) c.packetsReceived += received * 10;
                if (c.freezeSeconds != null) c.freezeSeconds += froze;
                trace.read({ ...s, log: { ...c } });
            }
        };
    }

    test("para e volta: uma linha cada, com a duracao medida pelo WebRTC e o tamanho antes e depois", () => {
        const v = viewer();
        v.next(0);
        v.next(0);
        assert.deepEqual(lines(), [], "antes do 1o quadro, nada");
        v.next(60);
        v.next(60);
        v.next(0);
        v.next(0);
        assert.deepEqual(lines(), ["Imagem de leo: parou de chegar há pelo menos 2 s (estava em 1920x1080): nenhum quadro chegou, 0 pacotes de vídeo"]);
        Object.assign(v.s, { width: 1280, height: 720 });
        v.next(20, { froze: 5.32 });
        assert.equal(lines()[1], "Imagem de leo: voltou depois de 5,3 s (antes 1920x1080, agora 1280x720)");
        v.next(60);
        assert.equal(lines().length, 2);
    });

    test("chega e nao abre (o decodificador); sem os contadores do Chromium, o que as leituras dizem", () => {
        const v = viewer();
        v.next(60);
        v.next(0, { received: 58 });
        assert.match(lines()[0], /: chegaram 58 quadros e nenhum foi decodificado, 580 pacotes de vídeo$/);
        v.c.freezeSeconds = null;
        v.next(10);
        assert.equal(lines()[1], "Imagem de leo: voltou depois de 2 a 4 s (antes 1920x1080, agora 1920x1080)");

        const old = viewer();
        Object.assign(old.c, { framesReceived: null, packetsReceived: null });
        old.next(60);
        old.next(0);
        assert.equal(lines()[2], "Imagem de leo: parou de chegar há pelo menos 2 s (estava em 1920x1080): nenhum quadro chegou");
    });

    test("internet ruim: depois de uma registrada, as curtas so contam por 30 s; uma comprida sai", () => {
        const v = viewer();
        v.next(60);
        v.next(0);
        v.next(60);
        assert.equal(lines().length, 2);
        for (let i = 0; i < 3; i++) {
            v.next(0);
            v.next(60);
        }
        assert.equal(lines().length, 2);
        for (let i = 0; i < GAP_QUIET_MS / 2000; i++) v.next(0);
        assert.match(lines()[2], /parou de chegar há pelo menos \d+ s .* \(\+3 paradas curtas antes, não registradas\)$/);
        assert.equal(lines().length, 3);
    });

    test("tela parada por horas: o tempo sem registrar dobra a cada parada, ate 8 min", () => {
        const v = viewer();
        v.next(60);
        for (let i = 0; i < 3600 / 4; i++) {
            v.next(0);
            v.next(1);
        }
        // 30, 60, 120, 240 e depois de 8 em 8 min: 11 em 1 h, e nao 100
        assert.ok(lines().length <= 24, String(lines().length));
        assert.ok(lines().length >= 2 * (3600_000 / GAP_QUIET_MAX_MS), String(lines().length));
    });
});
