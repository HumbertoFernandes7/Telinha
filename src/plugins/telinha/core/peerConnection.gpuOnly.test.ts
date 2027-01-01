/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A lista curta na RTCPeerConnection do Telinha (core/peerConnection.ts): o que chega no setRemoteDescription do Chromium, a
// marca na oferta que sai pela sinalizacao (e so nela), os dois transmitindo um para o outro na mesma m-section, o codec
// decidido ausente e a renegociacao (renegotiate). E o teste-guarda: nenhuma decisao automatica entrega ao Chromium uma
// lista com VP8, VP9 ou o H.264 do processador na m-section do nosso envio.
// Rodar:  pnpm test:file src/plugins/telinha/core/peerConnection.gpuOnly.test.ts

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { useFakeClock } from "@test/fakes/clock";
import { type FakeRTCPeerConnection, type FakeRTCRtpTransceiver, installWebRtc, videoTrack, type WebRtcEnv } from "@test/fakes/webrtc";
import { answerTo, AUDIO, CHROMIUM_LINES, type CodecLine, type Direction, ON_THE_CPU, payloadsOf, sdpOf, videoCodecsOf, videoSection, without } from "@test/helpers/chromiumSdp";
import { logged, logMark } from "@test/helpers/wpa-session";

import { chooseGpuCodec, type LocalCodecCaps, type ViewerCodecCaps } from "./codec";
import { containPeerConnection, getPeerConnectionClass, type PcHooks, renegotiate, type SendPlan, setPcHooks } from "./peerConnection";

type TestPc = FakeRTCPeerConnection & RTCPeerConnection;

const H265: SendPlan = { codec: "h265", h264Profile: "640032", h264Backup: "42001f", gpuOnly: true, bitrate: null, label: "amigo" };
const AV1: SendPlan = { ...H265, codec: "av1" };
const VP9: SendPlan = { codec: "vp9", bitrate: null, label: "amigo" };
const MARK = "a=x-telinha-gpu:";

let rtc: WebRtcEnv;
let plans: Map<unknown, SendPlan | null>;
let missing: unknown[];
const hooks: PcHooks = { planFor: pc => plans.get(pc) ?? null, codecMissing: pc => void missing.push(pc) };

before(() => {
    rtc = installWebRtc();
});

after(() => {
    setPcHooks(null);
    rtc.restore();
});

beforeEach(() => {
    plans = new Map();
    missing = [];
    setPcHooks(hooks);
});

/** Uma conexao que envia video na m-section 1 (mid null = a faixa ainda sem m-section). */
function sending(plan: SendPlan | null, { mid = "1" as string | null, direction = "sendrecv" as Direction } = {}) {
    const Pc = getPeerConnectionClass();
    const pc = new Pc({}) as unknown as TestPc;
    const t: FakeRTCRtpTransceiver = pc.addSendingTrack(videoTrack(), { direction });
    t.mid = mid;
    plans.set(pc, plan);
    return pc;
}

const remote = (type: RTCSdpType, sdp: string) => ({ type, sdp });
/** O que o Chromium recebeu no ultimo setRemoteDescription. */
const applied = (pc: TestPc) => pc.descriptionCalls.filter(c => c.method === "setRemoteDescription").at(-1)!.description!.sdp!;
/** A oferta que o Trystero sinaliza (o localDescription depois do setLocalDescription). */
async function signaled(pc: TestPc, sdp: string, type: RTCSdpType = "offer") {
    await pc.setLocalDescription({ type, sdp } as RTCLocalSessionDescriptionInit);
    return pc.localDescription!.sdp!;
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

describe("a marca na nossa oferta", () => {
    test("só no que é sinalizado, na m-section em que enviamos, com o codec que enviamos; o Chromium nunca a recebe", async () => {
        const offer = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }), videoSection({ mid: "2" }));
        for (const [plan, name] of [[H265, "H265"], [AV1, "AV1"], [{ ...H265, codec: "h264" }, "H264"]] as const) {
            const pc = sending(plan);
            assert.equal(await signaled(pc, offer), offer.replace("a=mid:1\r\n", `a=mid:1\r\n${MARK}${name}\r\n`));
            assert.ok(pc.descriptionCalls.every(c => !c.description?.sdp?.includes(MARK)));
            assert.equal(JSON.parse(JSON.stringify(pc.localDescription)).sdp, pc.localDescription!.sdp, "também no JSON");
        }
    });

    test("sem a marca: VP9 na mão, lista curta desligada, sem plano, só recebendo, e numa resposta", async () => {
        const sdp = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }));
        for (const plan of [VP9, { ...H265, gpuOnly: undefined }, null]) assert.equal(await signaled(sending(plan), sdp), sdp);
        assert.equal(await signaled(sending(H265, { direction: "recvonly" }), sdp), sdp);
        assert.equal(await signaled(sending(H265), sdp, "answer"), sdp);
    });

    test("o plano com erro: a oferta vai sem a marca, com um aviso", async () => {
        const pc = sending(H265);
        const sdp = sdpOf(videoSection());
        await pc.setLocalDescription({ type: "offer", sdp });
        setPcHooks({
            planFor: () => {
                throw new Error("sem plano");
            }
        });
        const mark = logMark();
        assert.equal(pc.localDescription!.sdp, sdp);
        assert.equal(logged(/^Falha ao marcar o codec na oferta \(vai sem a marca\): Error: sem plano$/, mark).length, 1);
    });
});

describe("os dois transmitindo um para o outro na mesma m-section", () => {
    const names = (sdp: string) => [...new Set(videoCodecsOf(sdp).map(c => c.split(" ")[0]))];

    for (const [a, b] of [[H265, H265], [H265, AV1], [AV1, H265], [{ ...H265, codec: "h264" }, H265]] as const) {
        test(`versões novas, ${a.codec} e ${b.codec}: cada um só envia o seu, quem quer que oferte, e um continua podendo enviar o do outro`, async () => {
            for (const [first, second] of [[a, b], [b, a]]) {
                const one = sending(first);
                const two = sending(second);
                // `one` oferta; `two` responde com o que sobrou na oferta que aplicou
                const offer = await signaled(one, sdpOf(AUDIO, videoSection({ direction: "sendrecv" })));
                await two.setRemoteDescription(remote("offer", offer));
                const got = applied(two);
                assert.ok(!got.includes(MARK), "o Chromium não vê a marca");
                const [mine, his] = [first.codec!.toUpperCase(), second.codec!.toUpperCase()];
                assert.deepEqual(names(got), [...new Set([his, mine])], "o dele (que responde) na frente, e o de quem ofertou");
                await one.setRemoteDescription(remote("answer", answerTo(got, { direction: "sendrecv" })));
                assert.deepEqual(names(applied(one)), [mine]);
                assert.deepEqual(missing, []);
            }
        });
    }

    test("ele em versão antiga, ou com o VP9 na mão (sem marca): a oferta dele fica inteira; a resposta dele, só com o nosso", async () => {
        const pc = sending(H265);
        const offer = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }));
        await pc.setRemoteDescription(remote("offer", offer));
        assert.deepEqual(payloadsOf(applied(pc)).sort(), payloadsOf(offer).sort());
        assert.equal(videoCodecsOf(applied(pc))[0], "H265", "o nosso na frente, como hoje");
        await pc.setRemoteDescription(remote("answer", offer));
        assert.deepEqual(names(applied(pc)), ["H265"]);
    });

    test("nós com o VP9 na mão: a oferta marcada dele e a resposta dele ficam inteiras, na ordem de hoje", async () => {
        const pc = sending(VP9);
        const offer = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }));
        for (const sdp of [offer, offer.replace("a=mid:1\r\n", `a=mid:1\r\n${MARK}H265\r\n`)]) {
            for (const type of ["offer", "answer"] as const) {
                await pc.setRemoteDescription(remote(type, sdp));
                assert.deepEqual(payloadsOf(applied(pc)).sort(), payloadsOf(offer).sort());
                assert.ok(!applied(pc).includes(MARK));
            }
        }
    });
});

describe("a oferta dele antes de a nossa faixa ter m-section", () => {
    test("a mesma regra em todas as de vídeo: só recebe = só o nosso; marcada = os dois; sem marca = inteira", async () => {
        const offer = sdpOf(AUDIO, videoSection({ direction: "recvonly" }), videoSection({ mid: "2", direction: "sendrecv" }), videoSection({ mid: "3", direction: "sendrecv" }))
            .replace("a=mid:2\r\n", `a=mid:2\r\n${MARK}AV1\r\n`);
        const noTrack = new (getPeerConnectionClass())({}) as unknown as TestPc;
        plans.set(noTrack, H265);
        for (const pc of [sending(H265, { mid: null }), noTrack]) {
            await pc.setRemoteDescription(remote("offer", offer));
            assert.deepEqual(videoCodecsOf(applied(pc), "1"), ["H265"]);
            assert.deepEqual(videoCodecsOf(applied(pc), "2"), ["H265", "AV1"]);
            assert.deepEqual(payloadsOf(applied(pc), "3").sort(), payloadsOf(offer, "3").sort());
        }
    });

    test("colisão de ofertas, ele com áudio e nós sem: o nosso mid é o da oferta que o rollback desfaz (na dele, o áudio); vale a m-section de vídeo dele", async () => {
        const offer = sdpOf(AUDIO.map(l => (l === "a=mid:0" ? "a=mid:1" : l)), videoSection({ mid: "2", direction: "recvonly" }));
        for (const lines of [CHROMIUM_LINES, without("H265", "AV1", "H264")]) {
            missing = [];
            const pc = sending(H265, { mid: "1" });
            pc.signalingState = "have-local-offer";
            const sdp = lines === CHROMIUM_LINES ? offer : sdpOf(AUDIO.map(l => (l === "a=mid:0" ? "a=mid:1" : l)), videoSection({ mid: "2", direction: "recvonly", lines }));
            // assincrono, como no Chromium
            pc.setLocalDescriptionImpl = async () => {
                await settle();
                pc.signalingState = "stable";
                pc.transceivers.forEach(t => (t.mid = null));
            };
            // juntos, como o Trystero faz: o setRemoteDescription e chamado antes de o rollback terminar
            await Promise.all([pc.setLocalDescription({ type: "rollback" } as RTCLocalSessionDescriptionInit), pc.setRemoteDescription(remote("offer", sdp))]);
            if (lines === CHROMIUM_LINES) assert.deepEqual([videoCodecsOf(applied(pc), "2"), missing.length], [["H265"], 0]);
            else assert.equal(missing.length, 1, "e o codec decidido ausente também é visto");
        }
    });

    test("numa resposta, ou com o VP9 na mão, uma faixa sem m-section continua sem mexer em nada", async () => {
        const sdp = sdpOf(AUDIO, videoSection());
        const pc = sending(H265, { mid: null });
        await pc.setRemoteDescription(remote("answer", sdp));
        assert.equal(applied(pc), sdp);
        const byHand = sending(VP9, { mid: null });
        await byHand.setRemoteDescription(remote("offer", sdp));
        assert.equal(applied(byHand), sdp);
    });
});

describe("quando não dá", () => {
    test("o codec decidido ausente do outro lado: avisa ANTES de o Chromium aplicar a descrição", async () => {
        const pc = sending({ ...H265, h264Profile: null, h264Backup: null });
        pc.setRemoteDescriptionImpl = () => assert.deepEqual(missing.length, 1, "já avisado");
        await pc.setRemoteDescription(remote("answer", sdpOf(AUDIO, videoSection({ lines: without("H265") }))));
        assert.ok(missing[0] === pc);
        // sem quem escute (hooks sem o codecMissing): so aplica
        setPcHooks({ planFor: hooks.planFor });
        pc.setRemoteDescriptionImpl = null;
        await pc.setRemoteDescription(remote("answer", sdpOf(AUDIO, videoSection({ lines: without("H265") }))));
    });

    test("ajuste recusado pelo Chromium, ou com erro: o original inteiro, sem a marca, com um aviso", async () => {
        const original = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }));
        const marked = original.replace("a=mid:1\r\n", `a=mid:1\r\n${MARK}AV1\r\n`);
        const pc = sending(H265);
        pc.setRemoteDescriptionImpl = d => {
            if (payloadsOf(d.sdp!).length < 20) throw new DOMException("recusado", "OperationError");
        };
        const mark = logMark();
        await pc.setRemoteDescription(remote("offer", marked));
        assert.equal(applied(pc), original);
        assert.equal(logged(/^O Chromium recusou o SDP ajustado; aplicando o original/, mark).length, 1);

        setPcHooks({
            planFor: () => {
                throw new Error("sem plano");
            }
        });
        await pc.setRemoteDescription(remote("offer", marked));
        assert.equal(applied(pc), original);
    });

    test("sem plano (só assistimos) ou sem ganchos: a marca também sai", async () => {
        const original = sdpOf(AUDIO, videoSection({ direction: "sendrecv" }));
        const marked = original.replace("a=mid:1\r\n", `a=mid:1\r\n${MARK}H265\r\n`);
        const pc = sending(null);
        await pc.setRemoteDescription(remote("offer", marked));
        assert.equal(applied(pc), original);
        setPcHooks(null);
        await pc.setRemoteDescription(remote("offer", marked));
        assert.equal(applied(pc), original);
    });
});

describe("renegotiate: a oferta nova depois de trocar o plano", () => {
    /** As vezes em que o handler do Trystero foi chamado, com o estado e o codec do plano naquele momento. */
    function watched(plan: SendPlan) {
        const pc = sending(plan);
        const calls: string[] = [];
        pc.onnegotiationneeded = ev => void calls.push(`${ev.type} em ${pc.signalingState}, ${plans.get(pc)?.codec}`);
        return { pc, calls };
    }

    test("parada: chama o handler do Trystero uma vez, fora da tarefa atual; sem handler, nada", t => {
        const clock = useFakeClock(t);
        const { pc, calls } = watched(H265);
        renegotiate(pc);
        assert.deepEqual(calls, []);
        clock.tick(0);
        assert.deepEqual(calls, ["negotiationneeded em stable, h265"]);
        const bare = sending(H265);
        bare.onnegotiationneeded = null;
        renegotiate(bare);
        clock.tick(0);
    });

    test("outra negociação nossa começou nesse meio tempo: não oferta (a marca dela já é a nova)", async t => {
        const clock = useFakeClock(t);
        const { pc, calls } = watched(H265);
        renegotiate(pc);
        pc.signalingState = "have-local-offer";
        clock.tick(0);
        assert.deepEqual(calls, []);
        pc.setRemoteDescriptionImpl = () => void (pc.signalingState = "stable");
        await pc.setRemoteDescription(remote("answer", sdpOf(AUDIO, videoSection())));
        clock.tick(0);
        assert.deepEqual(calls, [], "nem depois dela");
    });

    test("uma oferta dele entrou nesse meio tempo (pode ser com o plano de antes): a nossa vai depois da resposta", async t => {
        const clock = useFakeClock(t);
        const { pc, calls } = watched(H265);
        renegotiate(pc);
        pc.signalingState = "have-remote-offer";
        clock.tick(0);
        assert.deepEqual(calls, []);
        pc.setLocalDescriptionImpl = () => void (pc.signalingState = "stable");
        await pc.setLocalDescription();
        clock.tick(0);
        assert.deepEqual(calls, ["negotiationneeded em stable, h265"]);

        // contida nesse meio tempo: nunca
        const held = watched(H265);
        renegotiate(held.pc);
        held.pc.signalingState = "have-remote-offer";
        containPeerConnection(held.pc);
        clock.tick(0);
        assert.deepEqual(held.calls, []);
    });

    test("o pedido chega com a última descrição já sendo aplicada: não se perde, e quem chamou recebe a mesma promessa (o erro também)", async t => {
        const clock = useFakeClock(t);
        const { pc, calls } = watched(H265);
        pc.signalingState = "have-local-offer";
        let finish = () => { };
        pc.setRemoteDescriptionImpl = () => new Promise<void>(resolve => {
            finish = () => {
                pc.signalingState = "stable";
                resolve();
            };
        });
        const applying = pc.setRemoteDescription(remote("answer", sdpOf(AUDIO, videoSection())));
        plans.set(pc, AV1);
        renegotiate(pc);
        finish();
        await applying;
        await settle();
        clock.tick(0);
        assert.deepEqual(calls, ["negotiationneeded em stable, av1"]);

        const refused = sending(null);
        refused.setRemoteDescriptionImpl = () => Promise.reject(new DOMException("recusado", "OperationError"));
        await assert.rejects(refused.setRemoteDescription(remote("offer", sdpOf(AUDIO))), { name: "OperationError" });
    });

    test("com a nossa oferta no ar (marcada com o codec de antes): a resposta dela não tira ninguém, e a oferta nova vai depois", async t => {
        const clock = useFakeClock(t);
        const { pc, calls } = watched({ ...H265, h264Profile: null, h264Backup: null });
        pc.signalingState = "have-local-offer";
        plans.set(pc, AV1);
        renegotiate(pc);
        pc.setRemoteDescriptionImpl = () => void (pc.signalingState = "stable");
        // ele respondeu com o que a marca antiga deixou: so o H.265
        await pc.setRemoteDescription(remote("answer", sdpOf(AUDIO, videoSection({ lines: without("AV1", "H264", "VP8", "VP9") }))));
        assert.deepEqual(missing, [], "quem decide é a próxima negociação");
        assert.deepEqual(calls, []);
        clock.tick(0);
        assert.deepEqual(calls, ["negotiationneeded em stable, av1"]);
        // e na proxima, sem o AV1: ai sim
        await pc.setRemoteDescription(remote("answer", sdpOf(AUDIO, videoSection({ lines: without("AV1", "H264") }))));
        assert.equal(missing.length, 1);
        clock.tick(0);
        assert.equal(calls.length, 1, "uma vez só");
    });

    test("respondendo a oferta dele: depois da nossa resposta; o rollback no meio não conta como fim", async t => {
        const clock = useFakeClock(t);
        const { pc, calls } = watched(H265);
        pc.signalingState = "have-local-offer";
        renegotiate(pc);
        pc.setLocalDescriptionImpl = () => void (pc.signalingState = "stable");
        await pc.setLocalDescription({ type: "rollback" } as RTCLocalSessionDescriptionInit);
        pc.setRemoteDescriptionImpl = () => void (pc.signalingState = "have-remote-offer");
        await pc.setRemoteDescription(remote("offer", sdpOf(AUDIO, videoSection())));
        clock.tick(0);
        assert.deepEqual(calls, [], "no meio da negociação dele");
        await pc.setLocalDescription();
        clock.tick(0);
        assert.deepEqual(calls, ["negotiationneeded em stable, h265"]);
    });

    test("conexão contida: nunca, nem a que já estava pedida", t => {
        const clock = useFakeClock(t);
        const { pc, calls } = watched(H265);
        renegotiate(pc);
        containPeerConnection(pc);
        renegotiate(pc);
        clock.tick(0);
        assert.deepEqual(calls, []);
    });
});

// O teste-guarda: as decisoes que o automatico e os formatos da placa podem tomar, com todo tipo de PC e de espectador, em
// toda descricao que pode chegar. O unico caso aberto e a oferta SEM marca de quem tambem transmite (versao antiga)
test("guarda: nenhuma descrição entregue ao Chromium tem VP8, VP9 ou o H.264 do processador na m-section do nosso envio", async () => {
    const bools = [false, true];
    const locals: LocalCodecCaps[] = [];
    for (const high of bools) for (const h265 of bools) for (const av1 of bools) for (const noH264 of bools) for (const baseline of bools) {
        locals.push({
            h264HwDecode: true, h264HwEncode: !noH264 && baseline, h264HwProfile: !noH264 && baseline ? "42001f" : null, h264HighHwProfile: high && !noH264 ? "640032" : null, h264HighProbeOk: high,
            h265HwFmtp: h265 ? "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" : null, h265ProbeOk: h265, av1HwFmtp: av1 ? "level-idx=5;profile=0;tier=0" : null, av1ProbeOk: av1, av1HwFeature: true,
            sendable: new Set(["vp8", "vp9", "av1", ...(noH264 ? [] : ["h264"]), ...(h265 ? ["h265"] : [])])
        } as unknown as LocalCodecCaps);
    }
    const viewers: (ViewerCodecCaps | undefined)[] = [undefined, { h264HwDecode: false }, { h264HwDecode: true }];
    for (const h264High of bools) for (const h265 of bools) for (const av1 of bools) for (const h264HwDecode of bools) viewers.push({ h264HwDecode, hwDecode: { v: 1, h264High, h265, av1 } });
    const lists: CodecLine[][] = [without(), without("H265"), without("AV1"), without("H264"), without("H265", "AV1"), without("H265", "AV1", "H264")];

    const seen = new Set<string>();
    let delivered = 0;
    let refused = 0;
    for (const local of locals) for (const viewer of viewers) for (const setting of ["auto", "h264", "h265", "av1"] as const) {
        const { decision } = chooseGpuCodec(viewer, setting, local);
        if (!decision) continue;
        const key = JSON.stringify([decision.codec, decision.h264Profile, decision.h264Backup]);
        if (seen.has(key)) continue;
        seen.add(key);
        const plan: SendPlan = { codec: decision.codec, h264Profile: decision.h264Profile, h264Backup: decision.h264Backup, gpuOnly: true, bitrate: { startKbps: 4000, maxKbps: 20_000 }, label: key };
        for (const lines of lists) {
            for (const [type, direction, his] of [
                ["answer", "recvonly", null], ["answer", "sendrecv", null], ["pranswer", "recvonly", null], ["offer", "recvonly", null], ["offer", "inactive", null],
                ["offer", "sendrecv", "H264"], ["offer", "sendrecv", "H265"], ["offer", "sendrecv", "AV1"]
            ] as const) {
                const pc = sending(plan);
                missing = [];
                await pc.setRemoteDescription(remote(type, sdpOf(AUDIO, videoSection({ direction, lines, extra: his ? [MARK + his] : [] }))));
                const got = videoCodecsOf(applied(pc));
                const what = `${key}, ${type} ${direction} ${his ?? ""}: ${got.join(", ")}`;
                assert.ok(got.length, `${what}: a lista nunca fica vazia`);
                if (missing.length) {
                    refused++;
                    continue; // o envio sai antes de esta descricao valer (streaming.ts → onCodecMissing)
                }
                assert.deepEqual(got.filter(c => ON_THE_CPU.test(c)), [], what);
                delivered++;
            }
        }
    }
    await settle();
    // as decisoes que existem hoje: uma nova aqui pede um olhar nesta lista
    assert.deepEqual([...seen].map(k => JSON.parse(k).filter(Boolean).join(" ")).sort(), [
        "av1 42001f", "av1 640032 42001f", "h264 42001f", "h264 640032 42001f", "h265", "h265 42001f", "h265 640032 42001f"
    ]);
    assert.ok(delivered > 200 && refused > 20, `${delivered} entregues, ${refused} recusadas`);
});
