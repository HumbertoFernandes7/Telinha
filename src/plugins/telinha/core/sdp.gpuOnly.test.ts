/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A lista curta (core/sdp.ts → RemoteSdpPlan.gpuOnly): numa m-section em que enviamos pela placa so fica o codec decidido e
// os auxiliares dele, e a marca (addGpuMarks/takeGpuMarks) que diz ao outro lado o que enviamos na mesma m-section. SDPs com
// a cara dos do Chromium 152 (test/helpers/chromiumSdp.ts).
// Rodar:  pnpm test:file src/plugins/telinha/core/sdp.gpuOnly.test.ts

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { AUDIO, CHROMIUM_LINES, codecsOf, type Direction, payloadsOf, sdpOf, sectionOf, videoCodecsOf, videoSection, without } from "@test/helpers/chromiumSdp";

import { addGpuMarks, gpuOnlyList, mungeRemoteSdp, type RemoteSdpPlan, setGpuOnlyListForTests, takeGpuMarks, type VideoCodecName, videoMidsOf } from "./sdp";

const plan = (over: Partial<RemoteSdpPlan>): RemoteSdpPlan => ({ videoMids: new Set(["1"]), audioMids: new Set(), codec: null, gpuOnly: true, bitrate: null, ...over });
const H265 = { codec: "h265", h264Profile: "640032", h264Backup: "42001f" } as const;
const AV1 = { codec: "av1", h264Profile: "640032", h264Backup: "42001f" } as const;
const HIGH = { codec: "h264", h264Profile: "640032", h264Backup: "42001f" } as const;
const BASELINE = { codec: "h264", h264Profile: "42001f" } as const;
const marks = (codec: VideoCodecName) => new Map([["1", codec]]);
const AUX = ["red", "rtx→123", "ulpfec"];

describe("lista curta: numa resposta", () => {
    for (const [what, over, kept] of [
        ["H.265", H265, ["H265", "rtx→49"]],
        ["AV1", AV1, ["AV1", "rtx→45"]],
        ["H.264 High com o Baseline da placa de reserva", HIGH, ["H264 1 640032", "H264 1 42001f", "rtx→103", "rtx→119"]],
        ["H.264 Baseline da placa", BASELINE, ["H264 1 42001f", "rtx→103"]]
    ] as const) {
        test(`${what}: só ele, o rtx dele e os auxiliares; nenhuma linha do resto sobra`, () => {
            const sdp = sdpOf(AUDIO, videoSection());
            const res = mungeRemoteSdp(sdp, plan(over));
            assert.deepEqual(codecsOf(res.sdp).sort(), [...kept, ...AUX].sort());
            assert.equal(codecsOf(res.sdp)[0], kept[0], "o decidido na frente");
            // toda linha de payload e de um que ficou, e cada um que ficou tem as linhas que tinha
            const pts = payloadsOf(res.sdp);
            const own = (lines: string[]) => lines.filter(l => pts.includes(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+) /.exec(l)?.[1] ?? ""));
            const after = sectionOf(res.sdp, "1");
            assert.deepEqual(after.filter(l => /^a=(rtpmap|fmtp|rtcp-fb):/.test(l)), own(sectionOf(sdp, "1")));
            // o resto do SDP (audio, ICE, extmaps) nao muda
            assert.deepEqual(after.slice(1).filter(l => !/^a=(rtpmap|fmtp|rtcp-fb):/.test(l)), sectionOf(sdp, "1").slice(1).filter(l => !/^a=(rtpmap|fmtp|rtcp-fb):/.test(l)));
            assert.deepEqual(sectionOf(res.sdp, "0"), sectionOf(sdp, "0"));
            assert.ok(res.sdp.endsWith("\r\n") && !/[^\r]\n/.test(res.sdp), "mantém o CRLF");
            assert.equal(res.missing, undefined);
            assert.deepEqual(mungeRemoteSdp(res.sdp, plan(over)), { sdp: res.sdp, changes: [], notes: [] }, "de novo: intacto");
        });
    }

    test("o log diz o que ficou e o que saiu", () => {
        assert.deepEqual(mungeRemoteSdp(sdpOf(videoSection()), plan(H265)).changes, ["mid 1: só H265 na lista (fora: VP8/H264/AV1/VP9)"]);
        // so outra variante do mesmo codec, ou so a ordem: tambem muda
        const h265Only = mungeRemoteSdp(sdpOf(videoSection({ lines: CHROMIUM_LINES.filter(([, , name]) => name === "H265") })), plan(H265));
        assert.deepEqual([h265Only.changes, videoCodecsOf(h265Only.sdp), payloadsOf(h265Only.sdp)[0]], [["mid 1: só H265 na lista"], ["H265"], "49"]);
        const both = sdpOf(videoSection({ direction: "sendrecv", lines: CHROMIUM_LINES.filter(([pt]) => pt === 45 || pt === 49) }));
        assert.deepEqual(videoCodecsOf(mungeRemoteSdp(both, plan({ ...H265, offerMarks: marks("av1") })).sdp), ["H265", "AV1"]);
    });

    test("ele transmite para nós na mesma m-section (sendrecv): a resposta dele também fica só com o nosso codec (só muda o que nós enviamos)", () => {
        assert.deepEqual(videoCodecsOf(mungeRemoteSdp(sdpOf(videoSection({ direction: "sendrecv" })), plan(H265)).sdp), ["H265"]);
    });

    test("só na m-section em que enviamos: as outras de vídeo ficam inteiras, com a banda de sempre", () => {
        const sdp = sdpOf(AUDIO, videoSection(), videoSection({ mid: "2", direction: "sendonly" }));
        const res = mungeRemoteSdp(sdp, plan(H265));
        assert.deepEqual(sectionOf(res.sdp, "2"), sectionOf(sdp, "2"));
        const withRate = mungeRemoteSdp(sdp, plan({ ...H265, bitrate: { startKbps: 4000, maxKbps: 20_000 } }));
        assert.deepEqual(videoCodecsOf(withRate.sdp), ["H265"]);
        assert.match(sectionOf(withRate.sdp, "1").join("\n"), /a=fmtp:49 .*x-google-start-bitrate=4000;x-google-max-bitrate=20000/);
        assert.deepEqual(codecsOf(withRate.sdp, "2"), codecsOf(sdp, "2"));
    });

    test("sem gpuOnly (o VP9 escolhido na mão): a lista inteira, só na ordem de sempre", () => {
        const sdp = sdpOf(AUDIO, videoSection());
        const res = mungeRemoteSdp(sdp, plan({ codec: "vp9", gpuOnly: false }));
        assert.deepEqual(payloadsOf(res.sdp).slice(0, 2), ["98", "100"]);
        assert.deepEqual(payloadsOf(res.sdp).sort(), payloadsOf(sdp).sort(), "ninguém sai");
        assert.equal(res.sdp.replace(/^m=video.*$/m, ""), sdp.replace(/^m=video.*$/m, ""), "só a linha m= muda");
    });
});

describe("lista curta: o codec decidido ausente do outro lado", () => {
    test("nada da placa: `missing`, e a m-section fica inteira (quem chama não envia); nunca vazia", () => {
        for (const [over, lines] of [
            [{ codec: "h265" }, without("H265")], [{ codec: "av1" }, without("AV1")], [H265, without("H265", "H264")], [HIGH, without("H264")],
            // so o Constrained Baseline (o OpenH264) ou packetization-mode=0: tambem e o processador
            [BASELINE, CHROMIUM_LINES.filter(([pt]) => ![103, 117, 119].includes(pt))]
        ] as const) {
            const sdp = sdpOf(videoSection({ lines: [...lines] }));
            const res = mungeRemoteSdp(sdp, plan(over));
            assert.equal(res.missing, true, JSON.stringify(over));
            assert.deepEqual(payloadsOf(res.sdp).sort(), payloadsOf(sdp).sort());
        }
    });

    test("H.265/AV1 com a reserva H.264 da placa e sem ele do outro lado: fica a reserva, sem o OpenH264 nem o VP8", () => {
        for (const over of [H265, AV1]) {
            const res = mungeRemoteSdp(sdpOf(videoSection({ lines: without("H265", "AV1") })), plan(over));
            assert.equal(res.missing, undefined);
            assert.deepEqual(videoCodecsOf(res.sdp), ["H264 1 640032", "H264 1 42001f"]);
        }
    });

    test("só outra variante: o H.265 Main 10 ou o AV1 profile=1 vai; no H.264, outro perfil da placa, nunca o 42e01f", () => {
        const only = (...pts: number[]) => sdpOf(videoSection({ lines: CHROMIUM_LINES.filter(([pt, , name]) => name === "VP8" || pts.includes(pt)) }));
        assert.deepEqual(payloadsOf(mungeRemoteSdp(only(51), plan(H265)).sdp).slice(0, 1), ["51"]);
        assert.deepEqual(payloadsOf(mungeRemoteSdp(only(47), plan(AV1)).sdp).slice(0, 1), ["47"]);
        assert.deepEqual(videoCodecsOf(mungeRemoteSdp(only(109, 117, 107), plan(BASELINE)).sdp), ["H264 1 4d001f"]);
    });
});

describe("lista curta: numa oferta", () => {
    const offer = (direction: Direction | null, extra: string[] = []) => sdpOf(AUDIO, videoSection({ direction, extra }));
    const munge = (sdp: string, over: Partial<RemoteSdpPlan>, offerMarks: RemoteSdpPlan["offerMarks"] = new Map()) => mungeRemoteSdp(sdp, plan({ ...over, offerMarks }));

    test("ele só recebe (ou a direção é inactive): só o nosso codec, com ou sem marca", () => {
        for (const direction of ["recvonly", "inactive"] as const) {
            assert.deepEqual(videoCodecsOf(munge(offer(direction), H265).sdp), ["H265"]);
            assert.deepEqual(videoCodecsOf(munge(offer(direction), H265, marks("av1")).sdp), ["H265"]);
        }
    });

    for (const direction of ["sendrecv", "sendonly", null] as const) {
        test(`ele manda vídeo (${direction ?? "sem direção escrita"}) sem marca (versão antiga, VP9 na mão): a oferta fica inteira, na ordem de hoje`, () => {
            const sdp = offer(direction);
            const res = munge(sdp, H265);
            assert.equal(res.sdp, mungeRemoteSdp(sdp, { ...plan(H265), gpuOnly: false }).sdp, "igual à de hoje");
            assert.deepEqual(payloadsOf(res.sdp).sort(), payloadsOf(sdp).sort());
            assert.equal(res.missing, undefined);
        });
    }

    for (const [ours, his, want] of [
        [H265, "h265", ["H265"]],
        [H265, "av1", ["H265", "AV1"]],
        [AV1, "h265", ["AV1", "H265"]],
        [HIGH, "h265", ["H264 1 640032", "H264 1 42001f", "H265"]],
        // o H.264 dele: todo perfil que a placa dele pode estar usando, sem os do processador
        [H265, "h264", ["H265", "H264 1 42001f", "H264 1 4d001f", "H264 1 640032"]]
    ] as const) {
        test(`ele manda vídeo com a marca: nós ${ours.codec}, ele ${his} → só os dois, o nosso na frente`, () => {
            const res = munge(offer("sendrecv"), ours, marks(his));
            assert.deepEqual(videoCodecsOf(res.sdp), want);
            assert.equal(codecsOf(res.sdp).filter(c => c.startsWith("rtx")).length, want.length + 1, "o rtx de cada um e o do red");
        });
    }

    test("sem o nosso codec na oferta: `missing`, também sem marca", () => {
        const sdp = sdpOf(videoSection({ direction: "sendrecv", lines: without("H265", "H264") }));
        assert.equal(munge(sdp, H265, marks("av1")).missing, true);
        assert.equal(munge(sdp, H265).missing, true);
    });

    test("o codec da marca nem está na oferta: fica só o nosso", () => {
        assert.deepEqual(videoCodecsOf(munge(sdpOf(videoSection({ direction: "sendrecv", lines: without("AV1") })), H265, marks("av1")).sdp), ["H265"]);
    });
});

describe("a marca do codec que enviamos", () => {
    const sdp = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }), videoSection({ mid: "2" }));

    test("vai logo depois do mid, só nas m-sections de vídeo pedidas; quem recebe lê e o SDP volta igual", () => {
        for (const [codec, name] of [["h265", "H265"], ["av1", "AV1"], ["h264", "H264"]] as const) {
            const marked = addGpuMarks(sdp, new Set(["1", "0"]), codec);
            assert.equal(marked, sdp.replace("a=mid:1\r\n", `a=mid:1\r\na=x-telinha-gpu:${name}\r\n`));
            assert.deepEqual(takeGpuMarks(marked), { sdp, marks: marks(codec) });
        }
    });

    test("VP8, VP9 ou nenhum codec: sem marca; sem marca no SDP: o mesmo texto", () => {
        for (const codec of ["vp8", "vp9", null] as const) assert.equal(addGpuMarks(sdp, new Set(["1"]), codec), sdp);
        assert.deepEqual(takeGpuMarks(sdp), { sdp, marks: new Map() });
    });

    test("valor fora da lista, repetido ou no lugar errado: a linha sai do SDP e não vale; só \\n também serve", () => {
        for (const value of ["VP9", "h265", "H265 x", "", "H265;a=b", "__proto__"]) {
            const bad = sdp.replace("a=mid:1\r\n", `a=mid:1\r\na=x-telinha-gpu:${value}\r\n`);
            assert.deepEqual(takeGpuMarks(bad), { sdp, marks: new Map() }, value);
        }
        // no cabecalho e no audio
        const misplaced = sdp.replace("s=-\r\n", "s=-\r\na=x-telinha-gpu:H265\r\n").replace("a=mid:0\r\n", "a=mid:0\r\na=x-telinha-gpu:AV1\r\n");
        assert.deepEqual(takeGpuMarks(misplaced), { sdp, marks: new Map() });
        // a primeira vale
        const twice = sdp.replace("a=mid:1\r\n", "a=mid:1\r\na=x-telinha-gpu:AV1\r\na=x-telinha-gpu:H265\r\n");
        assert.deepEqual(takeGpuMarks(twice), { sdp, marks: marks("av1") });
        const lf = sdp.replaceAll("\r\n", "\n");
        assert.deepEqual(takeGpuMarks(addGpuMarks(lf, new Set(["1"]), "h265")), { sdp: lf, marks: marks("h265") });
    });

    test("videoMidsOf: os mids de vídeo; sem mid, nada", () => {
        assert.deepEqual([...videoMidsOf(sdp)], ["1", "2"]);
        assert.deepEqual([...videoMidsOf("v=0\r\nm=video 9 X 96\r\na=rtpmap:96 VP8/90000\r\n")], []);
    });
});

test("a chave da lista curta: ligada por padrão; os testes podem trocar e voltar", () => {
    assert.equal(gpuOnlyList(), true);
    setGpuOnlyListForTests(false);
    assert.equal(gpuOnlyList(), false);
    setGpuOnlyListForTests(null);
    assert.equal(gpuOnlyList(), true);
});

test("uma versão antiga recebe a oferta com a marca: o ajuste dela (sem lista curta) é o mesmo de uma sem marca, e a linha passa crua", () => {
    const sdp = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }));
    const marked = addGpuMarks(sdp, new Set(["1"]), "h265");
    for (const over of [HIGH, H265, { codec: "vp9" as const }]) {
        const old = { ...plan(over), gpuOnly: undefined, audioMids: new Set(["0"]), bitrate: { startKbps: 4000, maxKbps: 20_000 } };
        const a = mungeRemoteSdp(marked, old);
        const b = mungeRemoteSdp(sdp, old);
        assert.deepEqual([a.changes, a.notes], [b.changes, b.notes]);
        assert.equal(a.sdp, addGpuMarks(b.sdp, new Set(["1"]), "h265"));
    }
});
