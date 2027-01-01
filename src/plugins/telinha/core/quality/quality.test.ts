/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes das partes PURAS da qualidade automatica (core/quality/levels.ts): a carencia de banda do espectador novo, a
// reducao de resolucao em tamanho par (H.264 na placa de video) e os degraus.
// O controller tem os testes dele (controller*.test.ts). Nao entra no build (nada importa este arquivo).
// Rodar:  pnpm test:file src/plugins/telinha/core/quality/quality.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { h264HwAcceptsSize } from "@plugins/telinha/core/codec";
import type { Quality, QualityLevel } from "@plugins/telinha/types";

import {
    BW_GRACE_MS, encodingFor, evenScale, fitToSource, frameMultiple, inBandwidthGrace, isAtMost, LEVELS, levelText, meet, minSide, paddedSide, pixelRate, rank, scaledSide, scaledSize,
    scaleFamily, SOURCE_SLACK, stepDown, stepUp
} from "./levels";

describe("carencia de banda do espectador novo", () => {
    test("sao 20 s", () => {
        assert.equal(BW_GRACE_MS, 20_000);
    });

    test("antes de ficar pronto (readyAt = Infinity): em carencia", () => {
        assert.equal(inBandwidthGrace(Infinity, 0), true);
        assert.equal(inBandwidthGrace(Infinity, 1_000_000), true);
    });

    test("relogio antes do readyAt: em carencia", () => {
        assert.equal(inBandwidthGrace(5_000, 4_000), true);
    });

    test("no instante em que fica pronto (0 s): em carencia", () => {
        assert.equal(inBandwidthGrace(5_000, 5_000), true);
    });

    test("aos 10 s (a queda de banda vista nos logs): em carencia", () => {
        assert.equal(inBandwidthGrace(5_000, 15_000), true);
    });

    test("aos 19,9 s: em carencia", () => {
        assert.equal(inBandwidthGrace(5_000, 5_000 + 19_900), true);
    });

    test("aos 20 s: acabou", () => {
        assert.equal(inBandwidthGrace(5_000, 5_000 + 20_000), false);
    });

    test("depois dos 20 s: acabou", () => {
        assert.equal(inBandwidthGrace(5_000, 5_000 + 20_001), false);
        assert.equal(inBandwidthGrace(5_000, 5_000 + 120_000), false);
    });

    test("avaliacoes de ~2 s: as janelas ate 18 s ficam na carencia, a de 20 s em diante ja conta", () => {
        const readyAt = 1_234;
        const inGrace: boolean[] = [];
        for (let t = 2_000; t <= 22_000; t += 2_000) inGrace.push(inBandwidthGrace(readyAt, readyAt + t));
        assert.deepEqual(inGrace, [true, true, true, true, true, true, true, true, true, false, false]);
    });
});

// Medido em 29/10/2026 no Electron 44.9.3 (Chromium 152), RTX 3070, H.264 42001f: tamanho que o encoder recebeu
// (outbound-rtp frameWidth/frameHeight) com cada scaleResolutionDownBy. Janelas capturadas como o Telinha captura; as
// de 1920x1080 sao do teste anterior (canvas).
const MEASURED: [width: number, height: number, scale: number, sentWidth: number, sentHeight: number][] = [
    [1798, 1080, 1.5, 1199, 720],
    [1798, 1080, 1.501, 1198, 720],
    [1904, 1040, 1.501, 1268, 693],
    [1904, 1040, 1.445, 1318, 720],
    [1920, 1080, 2.25, 853, 480],
    [1920, 1080, 1.69, 1136, 639],
    [1920, 1080, 2.4, 800, 450],
    [1920, 1080, 2.5, 768, 432]
];

describe("tamanho que o WebRTC codifica com scaleResolutionDownBy", () => {
    test("arredonda para o inteiro mais proximo (bate com o medido)", () => {
        for (const [w, h, s, sw, sh] of MEASURED)
            assert.deepEqual(scaledSize(w, h, s), { width: sw, height: sh }, `${w}x${h} ÷${s}`);
    });

    test("escala 1 (ou menor) nao muda nada", () => {
        assert.equal(scaledSide(1001, 1), 1001);
        assert.equal(scaledSide(1080, 0.5), 1080);
    });
});

describe("reducao de resolucao em tamanho par (evenScale / encodingFor)", () => {
    test("1798x1080 no 720p: ÷1,5 dava 1199x720 (OpenH264, medido); sai ÷1,501 = 1198x720 (placa, medido)", () => {
        assert.equal(evenScale(1798, 1080, 720), 1.501);
        assert.deepEqual(scaledSize(1798, 1080, 1.501), { width: 1198, height: 720 });
        assert.equal(encodingFor("720p60", 1798, 1080).scaleResolutionDownBy, 1.501);
    });

    test("janela redimensionada para 1904x1040: a escala nova da par (medido 1318x720 na placa)", () => {
        assert.equal(evenScale(1904, 1040, 720), 1.445);
        assert.deepEqual(scaledSize(1904, 1040, 1.445), { width: 1318, height: 720 });
    });

    test("quando a escala simples ja da par, continua a mesma de antes", () => {
        assert.equal(evenScale(1920, 1080, 720), 1.5);
        assert.equal(evenScale(1366, 768, 720), 1.067);
        assert.equal(evenScale(1500, 1000, 720), 1.389);
        assert.equal(evenScale(1200, 800, 720), 1.111);
    });

    test("so desce um pouco a altura quando nao ha largura par em 720 (1280x1078 → 854x720)", () => {
        const s = evenScale(1280, 1078, 720);
        assert.deepEqual(scaledSize(1280, 1078, s), { width: 854, height: 720 });
    });

    test("sem reducao ate 2% acima do degrau, e nada muda nos degraus de 1080p", () => {
        assert.equal(encodingFor("720p60", 1306, 734).scaleResolutionDownBy, 1);
        assert.equal(encodingFor("720p30", 1280, 720).scaleResolutionDownBy, 1);
        assert.equal(encodingFor("1080p60", 1798, 1080).scaleResolutionDownBy, 1);
        assert.equal(encodingFor("1080p30", 1920, 1080).scaleResolutionDownBy, 1);
    });

    test("bitrate e fps continuam os do degrau", () => {
        for (const level of ["1080p60", "720p60", "1080p30", "720p30"] as const) {
            const e = encodingFor(level, 1798, 1080);
            assert.equal(e.maxBitrate, LEVELS[level].maxKbps * 1000);
            assert.equal(e.maxFramerate, LEVELS[level].fps);
        }
    });

    test("toda captura par de 360-1920 x 736-1080 no 720p sai par, a partir de 360p (a placa aceita), quase no mesmo tamanho", () => {
        let changed = 0;
        for (let h = 736; h <= 1080; h += 2) {
            for (let w = 360; w <= 1920; w += 2) {
                const s = encodingFor("720p60", w, h).scaleResolutionDownBy;
                const out = scaledSize(w, h, s);
                const plain = Math.round((h / 720) * 1000) / 1000;
                if (s !== plain) changed++;
                if (!h264HwAcceptsSize(out.width, out.height) || out.height < 704 || out.height > 720)
                    assert.fail(`${w}x${h} ÷${s} = ${out.width}x${out.height}`);
                // proporcao e escala: no maximo 1% diferentes da escala simples
                if (Math.abs(out.width / out.height - w / h) / (w / h) > 0.01 || Math.abs(s - plain) / plain > 0.01)
                    assert.fail(`${w}x${h} ÷${s} (simples ÷${plain}) = ${out.width}x${out.height}`);
            }
        }
        // a escala simples dava impar em ~metade desses tamanhos
        assert.ok(changed > 60_000, `${changed} escalas ajustadas`);
    });

    test("pixelRate usa a escala par", () => {
        assert.equal(pixelRate("720p60", 1798, 1080), (1798 / 1.501) * (1080 / 1.501) * 60);
        assert.equal(pixelRate("1080p60", 1920, 1080), 1920 * 1080 * 60);
    });

    test("sem largura par possivel (janela de 2 px de largura): fica a escala simples", () => {
        assert.equal(evenScale(2, 1080, 720), 1.5);
    });

    test("tamanho absurdo, sem escala de 3 a 6 casas na faixa: usa o meio da faixa, ainda par", () => {
        const s = evenScale(20_000_002, 20_000_002, 9_999_960);
        assert.ok(String(s).split(".")[1].length > 6, `escala ${s}`);
        const out = scaledSize(20_000_002, 20_000_002, s);
        assert.equal(out.width % 2, 0);
        assert.equal(out.height % 2, 0);
    });
});

describe("degraus da qualidade automatica", () => {
    test("descer: de 1080p60 mantem 60 fps com movimento (720p60) ou a nitidez parado (1080p30); o piso e 720p30", () => {
        assert.equal(stepDown("1080p60", true), "720p60");
        assert.equal(stepDown("1080p60", false), "1080p30");
        assert.equal(stepDown("720p60", true), "720p30");
        assert.equal(stepDown("1080p30", false), "720p30");
        assert.equal(stepDown("720p30", true), null);
    });

    test("descer de 2K: 1440p60 vai a 1080p60 com movimento ou a 1440p30 parado; 1440p30 vai a 1080p30", () => {
        assert.equal(stepDown("1440p60", true), "1080p60");
        assert.equal(stepDown("1440p60", false), "1440p30");
        assert.equal(stepDown("1440p30", true), "1080p30");
        assert.equal(stepDown("1440p30", false), "1080p30");
    });

    // Para cada qualidade escolhida (o teto) e cada tipo de conteudo: o caminho todo para baixo ate o piso e de volta ate
    // o teto, um degrau por vez, sem nunca passar dele
    const LADDERS: [ceiling: Quality, motion: QualityLevel[], still: QualityLevel[]][] = [
        ["1440p60", ["1440p60", "1080p60", "720p60", "720p30"], ["1440p60", "1440p30", "1080p30", "720p30"]],
        ["1440p30", ["1440p30", "1080p30", "720p30"], ["1440p30", "1080p30", "720p30"]],
        ["1080p60", ["1080p60", "720p60", "720p30"], ["1080p60", "1080p30", "720p30"]],
        ["1080p30", ["1080p30", "720p30"], ["1080p30", "720p30"]],
        ["720p60", ["720p60", "720p30"], ["720p60", "720p30"]],
        ["720p30", ["720p30"], ["720p30"]]
    ];
    for (const [ceiling, motion, still] of LADDERS) {
        for (const [what, preferMotion, expected] of [["movimento", true, motion], ["parado", false, still]] as const) {
            test(`teto ${ceiling}, ${what}: ${expected.join(" → ")} e de volta`, () => {
                const down: QualityLevel[] = [ceiling];
                for (let l = stepDown(ceiling, preferMotion); l; l = stepDown(l, preferMotion)) down.push(l);
                assert.deepEqual(down, expected);

                const up: QualityLevel[] = ["720p30"];
                for (let l = stepUp("720p30", ceiling, preferMotion); l; l = stepUp(l, ceiling, preferMotion)) up.push(l);
                assert.deepEqual(up, [...expected].reverse(), "subir e o mesmo caminho ao contrario");
                for (const l of [...down, ...up]) assert.ok(isAtMost(l, ceiling), `${l} passa do teto ${ceiling}`);
            });
        }
    }

    test("subir com o conteudo mudando no meio: de 1080p30 movimento sobe o fps (1080p60), parado a resolucao (1440p30)", () => {
        assert.equal(stepUp("1080p30", "1440p60", true), "1080p60");
        assert.equal(stepUp("1080p30", "1440p60", false), "1440p30");
        assert.equal(stepUp("1080p60", "1440p60", false), "1440p60");
        assert.equal(stepUp("1440p30", "1440p60", true), "1440p60");
        assert.equal(stepUp("1440p60", "1440p60", true), null, "ja no teto");
        assert.equal(stepUp("1080p60", "1080p60", true), null, "o 2K nunca passa de um teto de 1080p");
        assert.equal(stepUp("1080p30", "1080p60", false), "1080p60", "parado, com teto de 1080p, sobe o fps");
    });

    test("subir: um degrau por vez, sem passar da qualidade escolhida", () => {
        assert.equal(stepUp("720p30", "1080p60", true), "720p60");
        assert.equal(stepUp("720p30", "1080p60", false), "1080p30");
        assert.equal(stepUp("720p30", "720p60", false), "720p60", "1080p30 passaria do teto de 720p60");
        assert.equal(stepUp("720p30", "1080p30", true), "1080p30");
        assert.equal(stepUp("720p60", "1080p60", true), "1080p60");
        assert.equal(stepUp("1080p30", "1080p60", false), "1080p60");
        assert.equal(stepUp("720p60", "720p60", true), null, "ja no teto");
        assert.equal(stepUp("1080p60", "1080p60", true), null);
    });

    test("meet, isAtMost, rank e o texto de cada degrau", () => {
        assert.equal(meet("720p60", "1080p30"), "720p30");
        assert.equal(meet("1080p60", "1080p30"), "1080p30");
        assert.equal(meet("1080p60", "720p60"), "720p60");
        assert.equal(meet("1080p60", "1080p60"), "1080p60");
        assert.equal(isAtMost("720p30", "1080p60"), true);
        assert.equal(isAtMost("1080p30", "720p60"), false);
        assert.deepEqual((["1080p60", "720p30", "1080p30", "720p60"] as const).slice().sort((a, b) => rank(a) - rank(b)), ["720p30", "720p60", "1080p30", "1080p60"]);
        assert.deepEqual((["1080p60", "720p60", "1080p30", "720p30"] as const).map(levelText), ["1080p 60 fps", "720p 60 fps", "1080p 30 fps", "720p 30 fps"]);
    });

    test("meet, isAtMost, rank e texto com o 2K", () => {
        assert.equal(meet("1440p60", "1440p60"), "1440p60");
        assert.equal(meet("1440p60", "1440p30"), "1440p30");
        assert.equal(meet("1440p30", "1080p60"), "1080p30");
        assert.equal(meet("1440p60", "720p60"), "720p60");
        assert.equal(isAtMost("1080p60", "1440p60"), true);
        assert.equal(isAtMost("1080p60", "1440p30"), false, "60 fps passa de um teto de 30");
        assert.equal(isAtMost("1440p30", "1080p60"), false, "2K passa de um teto de 1080p");
        // pior primeiro (menor taxa de pixels): 2K a 30 fps fica entre o 1080p30 e o 1080p60
        const all: QualityLevel[] = ["1440p60", "1080p60", "1440p30", "720p60", "720p30", "1080p30"];
        assert.deepEqual(all.sort((a, b) => rank(a) - rank(b)), ["720p30", "720p60", "1080p30", "1440p30", "1080p60", "1440p60"]);
        assert.deepEqual((["1440p60", "1440p30"] as const).map(levelText), ["2K 60 fps", "2K 30 fps"]);
    });
});

describe("tabela de banda (LEVELS) e o 2K", () => {
    test("os 6 degraus: os quatro de antes sem mudar; 2K com teto de 20 Mbps e piso pela taxa de pixels", () => {
        assert.deepEqual(LEVELS, {
            "1440p60": { height: 1440, fps: 60, maxKbps: 20000, minKbps: 8000 },
            "1440p30": { height: 1440, fps: 30, maxKbps: 20000, minKbps: 4500 },
            "1080p60": { height: 1080, fps: 60, maxKbps: 20000, minKbps: 4500 },
            "720p60": { height: 720, fps: 60, maxKbps: 12000, minKbps: 2500 },
            "1080p30": { height: 1080, fps: 30, maxKbps: 12000, minKbps: 2500 },
            "720p30": { height: 720, fps: 30, maxKbps: 6000, minKbps: 0 }
        });
    });

    test("nada passa de 20 Mbps; mais pixels por segundo nunca pede menos banda; descer sempre pede menos ou igual", () => {
        const levels = Object.keys(LEVELS) as QualityLevel[];
        for (const a of levels) {
            assert.ok(LEVELS[a].maxKbps <= 20000, a);
            assert.ok(LEVELS[a].minKbps < LEVELS[a].maxKbps, a);
            for (const b of levels) {
                if (rank(a) > rank(b)) assert.ok(LEVELS[a].minKbps >= LEVELS[b].minKbps && LEVELS[a].maxKbps >= LEVELS[b].maxKbps, `${a} x ${b}`);
            }
            for (const motion of [true, false]) {
                const down = stepDown(a, motion);
                if (down) assert.ok(LEVELS[down].minKbps <= LEVELS[a].minKbps && LEVELS[down].maxKbps <= LEVELS[a].maxKbps, `${a} → ${down}`);
            }
        }
    });

    test("captura 2560x1440: o 2K vai inteiro, o 1080p reduz para 1920x1080 e o 720p para 1280x720", () => {
        assert.deepEqual(encodingFor("1440p60", 2560, 1440), { maxBitrate: 20_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 });
        assert.deepEqual(encodingFor("1440p30", 2560, 1440), { maxBitrate: 20_000_000, maxFramerate: 30, scaleResolutionDownBy: 1 });
        const e1080 = encodingFor("1080p60", 2560, 1440);
        assert.deepEqual(scaledSize(2560, 1440, e1080.scaleResolutionDownBy), { width: 1920, height: 1080 });
        const e720 = encodingFor("720p60", 2560, 1440);
        assert.deepEqual(scaledSize(2560, 1440, e720.scaleResolutionDownBy), { width: 1280, height: 720 });
        assert.equal(pixelRate("1440p60", 2560, 1440), 2560 * 1440 * 60);
    });

    test("2K numa captura de 1080p (tela ou janela menor): nada amplia, vai no tamanho dela", () => {
        for (const [w, h] of [[1920, 1080], [1798, 1080], [1280, 720]]) {
            assert.equal(encodingFor("1440p60", w, h).scaleResolutionDownBy, 1, `${w}x${h}`);
            assert.equal(pixelRate("1440p60", w, h), pixelRate("1080p60", w, h), `${w}x${h}: o mesmo que o 1080p60`);
        }
    });

    test("fitToSource: 2K numa captura de ate 1080p (2% de folga) vira o 1080p no mesmo fps; o resto fica", () => {
        assert.equal(SOURCE_SLACK, 1.02);
        assert.equal(fitToSource("1440p60", 1080), "1080p60");
        assert.equal(fitToSource("1440p30", 1080), "1080p30");
        assert.equal(fitToSource("1440p60", 720), "1080p60");
        assert.equal(fitToSource("1440p60", 1101), "1080p60", "ate 2% acima de 1080");
        assert.equal(fitToSource("1440p60", 1102), "1440p60", "acima disso o 2K reduz menos que o 1080p");
        assert.equal(fitToSource("1440p60", 1440), "1440p60");
        assert.equal(fitToSource("1440p60", 0), "1440p60", "tamanho desconhecido: fica");
        for (const level of ["1080p60", "1080p30", "720p60", "720p30"] as const) assert.equal(fitToSource(level, 480), level, `${level} nunca muda`);
    });
});

describe("familia fixa de escalas (acerto do tamanho dos quadros: largura e altura sempre multiplas de N)", () => {
    const ALL = Object.keys(LEVELS) as QualityLevel[];
    const FAMILIES = [8, 12];
    /** maior lado conferido */
    const MAX = 4096;

    test("as escalas: N/(2k) até 3, sem arredondar", () => {
        assert.deepEqual(scaleFamily(8), [1, 4 / 3, 2]);
        assert.deepEqual(scaleFamily(12), [1, 1.2, 1.5, 2, 3]);
    });

    test("o menor lado: 144 (o mínimo seguro do H.265) na maior escala, já no múltiplo", () => {
        assert.deepEqual(FAMILIES.map(minSide), [288, 432]);
        for (const n of FAMILIES) assert.equal(minSide(n) % n, 0);
        const padded = (w: number, h: number, n: number) => `${paddedSide(w, n)}x${paddedSide(h, n)}`;
        assert.equal(padded(160, 31, 12), "432x432", "janela minimizada");
        assert.equal(padded(160, 31, 8), "288x288");
        assert.equal(padded(480, 270, 12), "480x432");
        assert.equal(padded(400, 900, 12), "432x900");
        assert.equal(padded(1219, 800, 12), "1224x804", "acima do mínimo, só o múltiplo");
        assert.equal(padded(432, 433, 12), "432x444");
    });

    test("o multiplo pela altura da captura quando ela comeca: 8 so perto de 1440p (entre 1200 e 1800); fora, 12", () => {
        assert.deepEqual([0, 720, 1080, 1200, 1201, 1440, 1799, 1800, 2160].map(frameMultiple), [12, 12, 12, 12, 8, 8, 8, 12, 12]);
    });

    test("os tamanhos de tela comuns ja sao multiplos na familia deles: passam sem copia", () => {
        for (const [w, h] of [[1920, 1080], [1920, 1032], [2560, 1440], [3440, 1440], [3840, 2160], [3840, 2112]]) {
            const n = frameMultiple(h);
            assert.deepEqual([w % n, h % n], [0, 0], `${w}x${h} com ${n}`);
        }
    });

    // e a regra de ouro: qualquer escala da familia em qualquer tamanho, nao so a que foi escolhida para ele
    test("todo lado de captura de 1 a 4096, completado, ÷ toda escala da familia = lado par e de 144 ou mais", () => {
        for (const n of FAMILIES) {
            for (const scale of scaleFamily(n)) {
                for (let side = 1; side <= MAX; side++) {
                    const out = paddedSide(side, n);
                    const sent = scaledSide(out, scale);
                    if (out < side || out % n || sent % 2 || sent < 144) assert.fail(`${side} → ${out} ÷${scale} = ${sent} (multiplo de ${n})`);
                }
            }
        }
    });

    test("com o multiplo, encodingFor so devolve escala da familia, na menor que chega perto da altura do degrau; bitrate e fps iguais aos de sempre", () => {
        for (const n of FAMILIES) {
            const family = scaleFamily(n);
            for (const level of ALL) {
                const { height, fps, maxKbps } = LEVELS[level];
                for (let h = n; h <= MAX; h += n) {
                    const e = encodingFor(level, 2 * h, h, n);
                    const s = e.scaleResolutionDownBy;
                    const at = family.indexOf(s);
                    if (at < 0 || e.maxBitrate !== maxKbps * 1000 || e.maxFramerate !== fps) assert.fail(`${h} em ${level}: ${JSON.stringify(e)}`);
                    // so reduz onde hoje reduz
                    if (h <= height * SOURCE_SLACK && s !== 1) assert.fail(`${h} em ${level}: ÷${s} sem precisar`);
                    if (h > height * SOURCE_SLACK && h / s > height * 1.15 && at < family.length - 1) assert.fail(`${h} em ${level}: ÷${s} = ${h / s}, alto demais`);
                    if (at > 0 && h / family[at - 1] <= height * 1.15) assert.fail(`${h} em ${level}: ÷${family[at - 1]} ja bastava`);
                }
            }
        }
    });

    test("a escala de um tamanho aplicada em qualquer outro da mesma captura (a nova ainda nao valeu): par", () => {
        for (const n of FAMILIES) {
            const used = new Set<number>();
            for (const level of ALL) for (let h = n; h <= MAX; h += n) used.add(encodingFor(level, h, h, n).scaleResolutionDownBy);
            for (const old of used) {
                for (let side = n; side <= MAX; side += n)
                    if (scaledSide(side, old) % 2 !== 0) assert.fail(`${side} com a escala antiga ÷${old} = ${scaledSide(side, old)}`);
            }
        }
    });

    test("o que cada degrau envia", () => {
        const sent = (level: QualityLevel, w: number, h: number, n = frameMultiple(h)) => {
            const { width, height } = scaledSize(w, h, encodingFor(level, w, h, n).scaleResolutionDownBy);
            return `${width}x${height}`;
        };
        assert.equal(sent("720p60", 1920, 1080), "1280x720");
        assert.equal(sent("720p60", 1920, 1032), "1280x688");
        assert.equal(sent("720p60", 1608, 900), "1340x750");
        assert.equal(sent("720p60", 1284, 804), "1284x804", "perto do degrau: inteiro");
        assert.equal(sent("1080p60", 1920, 1080), "1920x1080");
        assert.equal(sent("1080p60", 2560, 1440), "1920x1080");
        assert.equal(sent("720p60", 2560, 1440), "1280x720");
        assert.equal(sent("1440p60", 2560, 1440), "2560x1440");
        assert.equal(sent("1080p60", 3840, 2160), "1920x1080");
        assert.equal(sent("1440p60", 3840, 2160), "2560x1440");
        assert.equal(sent("720p60", 3840, 2160), "1280x720");
        // comecou em 1440p e cresceu para 4K: continua na familia 8, sem ÷1,5 nem ÷3
        assert.equal(sent("1440p60", 3840, 2160, 8), "2880x1620");
        assert.equal(sent("720p60", 3840, 2160, 8), "1920x1080", "a maior escala da família 8 é 2");
        // abaixo da altura do degrau: 996 ÷1,2 = 830 passaria da folga
        assert.equal(sent("720p60", 1776, 996), "1184x664");
        // a janela comecou pequena e cresceu: continua na familia 12
        assert.equal(sent("1080p60", 2568, 1440, 12), "2140x1200");
        assert.equal(sent("720p60", 2568, 1440, 12), "1284x720");
        // mais alta do que a maior escala alcanca
        assert.equal(sent("720p60", 7680, 4320, 8), "3840x2160");
    });

    test("pixelRate conta com a mesma escala; sem o multiplo, os numeros de sempre", () => {
        assert.equal(pixelRate("1080p60", 2568, 1440, 12), 2140 * 1200 * 60);
        assert.equal(pixelRate("720p30", 3840, 2160, 8), 1920 * 1080 * 30);
        for (const level of ALL) {
            for (const [w, h] of [[1920, 1080], [1798, 1080], [1904, 1040], [1366, 768], [2560, 1440], [3840, 2160], [1219, 800]]) {
                const target = LEVELS[level].height;
                const s = h > target * SOURCE_SLACK ? evenScale(w, h, target) : 1;
                assert.equal(encodingFor(level, w, h).scaleResolutionDownBy, s, `${w}x${h} em ${level}`);
                assert.equal(pixelRate(level, w, h), (w / s) * (h / s) * LEVELS[level].fps, `${w}x${h} em ${level}`);
            }
        }
    });
});
