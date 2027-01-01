/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do codigo do Worker que completa o tamanho dos quadros (core/evenTrackWorker.ts), rodando o texto de verdade num
// contexto vm com VideoFrame, OffscreenCanvas e streams falsos. O canvas falso guarda pixel por pixel quem pintou o que
// (0 = ninguem): da para ver a imagem 1:1 no meio, a sobra preta pintada de fato e nada de imagem velha nos lados. Todo
// quadro criado fica registrado: no fim, nenhum pode ficar aberto, e nenhum fora do multiplo pedido chega ao gerador.
// Rodar:  pnpm test:file src/plugins/telinha/core/evenTrackWorker.test.ts

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";

import type { CaptureCopyEnv } from "@plugins/telinha/core/captureCopy";
import { fakeCopyEnv } from "@test/fakes/captureCopy";
import { videoTrack } from "@test/fakes/webrtc";

import { SIZE_SETTLE_MS, startEvenTrack } from "./evenTrack";
import { EVEN_WORKER_SOURCE } from "./evenTrackWorker";
import { minSide } from "./quality/levels";

/** falhas seguidas ate o Worker desistir (FAIL_LIMIT) */
const FAIL_LIMIT = 30;
const BLACK = 1;

const flush = async (n = 4) => {
    for (let i = 0; i < n; i++) await new Promise<void>(r => setImmediate(r));
};

interface Size { displayWidth: number; displayHeight: number; codedWidth: number; codedHeight: number; }

/**
 * Como o VideoFrame: fechado, o tamanho vira 0, o visibleRect some e copiar da erro.
 * Os pixels (~1 milhao por quadro) ficam num campo privado e os quadros nunca entram num assert.equal/deepEqual: na falha, o
 * assert escreve uma linha por pixel e compara linha a linha, o que ja levou o node a 74 GB. Identidade: assert.ok(a === b)
 */
class Frame {
    static all: Frame[] = [];
    readonly timestamp: number;
    readonly duration: number | null;
    readonly #pixels: Uint8Array | null;
    readonly init: any;
    closed = false;
    readonly size: Size;
    private readonly visible: { x: number; y: number; width: number; height: number; };

    constructor(source: any, init: any = {}) {
        if (source.closed) throw new Error("InvalidStateError: closed");
        const canvas = source.width != null;
        this.size = {
            displayWidth: source.width ?? source.displayWidth, displayHeight: source.height ?? source.displayHeight,
            codedWidth: source.width ?? source.codedWidth, codedHeight: source.height ?? source.codedHeight
        };
        this.visible = canvas ? { x: 0, y: 0, width: source.width, height: source.height } : { ...source.visibleRect };
        this.#pixels = canvas ? source.pixels.slice() : source.pixels ?? null;
        this.timestamp = init.timestamp ?? source.timestamp;
        this.duration = init.duration ?? source.duration ?? null;
        this.init = init;
        Frame.all.push(this);
    }
    get pixels() { return this.#pixels; }
    get displayWidth() { return this.closed ? 0 : this.size.displayWidth; }
    get displayHeight() { return this.closed ? 0 : this.size.displayHeight; }
    get codedWidth() { return this.closed ? 0 : this.size.codedWidth; }
    get codedHeight() { return this.closed ? 0 : this.size.codedHeight; }
    get visibleRect() { return this.closed ? null : this.visible; }
    close() { this.closed = true; }
}

/** Um quadro da captura, com a "cor" `id` (2 ou mais) em todos os pixels. */
const captured = (w: number, h: number, timestamp = 1000, over: Partial<Size & { visibleRect: unknown; duration: number | null; }> = {}) =>
    new Frame({ displayWidth: w, displayHeight: h, codedWidth: w, codedHeight: h, visibleRect: { x: 0, y: 0, width: w, height: h }, timestamp, duration: 16_667, ...over });

interface Out { w: number; h: number; coded: string; timestamp: number; duration: number | null; frame: Frame; init: any; }

interface Break {
    draw?: boolean;
    lost?: boolean;
    context?: boolean;
    canvas?: boolean;
    /** o new VideoFrame(canvas) da erro */
    frame?: boolean;
    /** o new VideoFrame(canvas) devolve um quadro 1 px menor */
    size?: boolean;
}

function rig(broken: Break = {}, now: () => number = () => performance.now()) {
    Frame.all = [];
    const posted: any[] = [];
    const queue: Frame[] = [];
    let wake: ((v: { value?: Frame; done: boolean; }) => void) | null = null;
    let readError: ((e: Error) => void) | null = null;
    let ended = false;
    const acks: { ok(): void; refuse(e: Error): void; }[] = [];
    const draws: { id: number; args: number[]; smoothing: boolean; }[] = [];
    const contexts: unknown[] = [];
    const ids = new Map<Frame, number>();
    let nextId = 2;
    const readable = {
        getReader: () => ({
            read: () => new Promise((res, rej) => {
                readError = rej;
                if (queue.length) res({ value: queue.shift(), done: false });
                else if (ended) res({ done: true });
                else wake = res;
            }),
            // o cancel joga fora o que a captura ainda nao tinha entregado
            cancel: async () => {
                r.readerCancelled++;
                for (const f of queue.splice(0)) f.close();
                r.end();
            }
        })
    };
    const writable = {
        getWriter: () => ({
            write(f: Frame) {
                assert.equal(f.closed, false, "escreveu um quadro fechado");
                r.written.push({ w: f.displayWidth, h: f.displayHeight, coded: `${f.codedWidth}x${f.codedHeight}`, timestamp: f.timestamp, duration: f.duration, frame: f, init: f.init });
                return r.autoAck ? Promise.resolve() : new Promise<void>((ok, refuse) => acks.push({ ok, refuse }));
            },
            close: async () => { r.writerClosed++; }
        })
    };
    const r = {
        posted, draws, contexts, broken, readable, writable,
        onPost: null as ((m: any) => void) | null,
        canvases: 0,
        written: [] as Out[],
        autoAck: true,
        writerClosed: 0,
        readerCancelled: 0,
        send: (data: unknown) => (ctx as any).onmessage({ data }),
        push(f: Frame) {
            ids.set(f, nextId++);
            if (wake) { const w = wake; wake = null; w({ value: f, done: false }); } else queue.push(f);
            return f;
        },
        idOf: (f: Frame) => ids.get(f),
        end() {
            ended = true;
            wake?.({ done: true });
            wake = null;
        },
        readFails: (message: string) => readError?.(new Error(message)),
        ack: () => acks.shift()?.ok(),
        refuse: () => acks.shift()?.refuse(new Error("errored")),
        async stats() {
            r.send({ op: "stats" });
            await flush();
            return posted.filter(m => m.type === "stats").at(-1);
        },
        of: (type: string) => posted.filter(m => m.type === type).map(({ type: _, ...m }) => m),
        /** os quadros ainda abertos, em texto */
        open: () => Frame.all.filter(f => !f.closed).map(f => `${f.displayWidth}x${f.displayHeight} em ${f.timestamp}`),
        /** a porta de saida do Worker, direto (as funcoes dele sao globais do contexto) */
        emit: (f: Frame): boolean => (ctx as any).emit(f, { width: f.displayWidth, height: f.displayHeight }),
        /** liga com o multiplo de uma captura acima de 1200 de altura (levels.frameMultiple) e o minimo dele */
        run(multiple = 8, min = minSide(multiple), settle?: number) {
            r.send({ op: "run", readable, writable, multiple, min, settle });
            return r;
        }
    };
    class OffscreenCanvas {
        private w: number;
        private h: number;
        pixels: Uint8Array;
        constructor(w: number, h: number) {
            if (broken.canvas) throw new Error("sem memória");
            r.canvases++;
            this.w = w;
            this.h = h;
            this.pixels = new Uint8Array(w * h);
        }
        get width() { return this.w; }
        get height() { return this.h; }
        // mudar o tamanho limpa o canvas e volta o contexto ao padrao
        set width(v: number) { this.w = v; this.pixels = new Uint8Array(this.w * this.h); this.ctx.imageSmoothingEnabled = true; }
        set height(v: number) { this.h = v; this.pixels = new Uint8Array(this.w * this.h); this.ctx.imageSmoothingEnabled = true; }
        private fill(value: number, x: number, y: number, w: number, h: number) {
            for (let row = y; row < Math.min(y + h, this.h); row++) this.pixels.fill(value, row * this.w + x, row * this.w + Math.min(x + w, this.w));
        }
        readonly ctx = {
            fillStyle: "",
            imageSmoothingEnabled: true,
            isContextLost: () => !!broken.lost,
            fillRect: (x: number, y: number, w: number, h: number) => {
                assert.equal(this.ctx.fillStyle, "#000");
                this.fill(BLACK, x, y, w, h);
            },
            drawImage: (f: Frame, ...args: number[]) => {
                if (broken.draw) throw new Error("boom");
                assert.equal(f.closed, false, "desenhou um quadro fechado");
                draws.push({ id: ids.get(f)!, args, smoothing: this.ctx.imageSmoothingEnabled });
                if (!broken.lost) this.fill(ids.get(f)!, args[0], args[1], args[2], args[3]);
            }
        };
        getContext(type: string, opts: unknown) {
            contexts.push([type, { ...(opts as object) }]);
            return broken.context ? null : this.ctx;
        }
    }
    const ctx: Record<string, unknown> = {
        VideoFrame: class extends Frame {
            constructor(source: any, init: any) {
                const painted = source instanceof OffscreenCanvas;
                if (painted && broken.frame) throw new Error("sem quadro");
                super(painted && broken.size ? { width: source.width - 1, height: source.height, pixels: source.pixels } : source, init);
            }
        },
        OffscreenCanvas,
        performance: { now },
        // como o postMessage de verdade: uma copia
        postMessage: (m: unknown) => {
            const copy = JSON.parse(JSON.stringify(m));
            posted.push(copy);
            r.onPost?.(copy);
        }
    };
    ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext(EVEN_WORKER_SOURCE, ctx);
    return r;
}
type Rig = ReturnType<typeof rig>;

async function pushAll(r: Rig, ...frames: Frame[]) {
    for (const f of frames) {
        r.push(f);
        await flush(1);
    }
    await flush();
}

/** O preto antes da imagem (a esquerda ou em cima): metade da sobra, para baixo ate par. */
function before(left: number) {
    const half = Math.floor(left / 2);
    return half - half % 2;
}

/** O quadro que saiu: `id` em todos os pixels de w x h no meio e PRETO (pintado) em todo o resto, os quatro lados. */
function assertPicture(out: Out, id: number, w: number, h: number) {
    const pixels = out.frame.pixels!;
    const x0 = before(out.w - w), y0 = before(out.h - h);
    for (let y = 0; y < out.h; y++) {
        for (let x = 0; x < out.w; x++) {
            const want = x >= x0 && x < x0 + w && y >= y0 && y < y0 + h ? id : BLACK;
            const got = pixels[y * out.w + x];
            if (got !== want) assert.fail(`pixel ${x},${y} de ${out.w}x${out.h}: ${got}, devia ser ${want}`);
        }
    }
}

describe("Worker do tamanho dos quadros: o que sai", () => {
    test("diz hello ao carregar, com o canvas 2D opaco; sem canvas 2D, failed com o motivo", () => {
        const r = rig();
        assert.deepEqual(r.posted, [{ type: "hello" }]);
        assert.deepEqual(r.contexts, [["2d", { alpha: false }]]);
        assert.deepEqual(rig({ context: true }).of("failed"), [{ error: "canvas 2D: Error: sem contexto 2d" }]);
        assert.deepEqual(rig({ canvas: true }).of("failed"), [{ error: "canvas 2D: Error: sem memória" }]);
    });

    test("avisa que assumiu a leitura logo no run, antes de qualquer outra mensagem (o main só segue depois dela)", async () => {
        const r = rig().run();
        assert.deepEqual(r.posted, [{ type: "hello" }, { type: "running" }]);
        await pushAll(r, captured(1219, 800));
        assert.deepEqual(r.posted.map(m => m.type), ["hello", "running", "size"]);
    });

    for (const [multiple, w, h] of [[12, 1920, 1080], [12, 1920, 1032], [8, 2560, 1440], [8, 3440, 1440], [8, 1920, 1080]]) {
        test(`${w}x${h} já é múltiplo de ${multiple}: o MESMO quadro segue, sem canvas`, async () => {
            const r = rig().run(multiple);
            const f = captured(w, h);
            await pushAll(r, f);
            assert.equal(r.written.length, 1);
            assert.ok(r.written[0].frame === f);
            assert.equal(r.draws.length, 0);
            const s = await r.stats();
            assert.deepEqual([s.frames, s.intact, s.painted, s.written], [1, 1, 0, 1]);
        });
    }

    for (const [multiple, w, h, W, H] of [
        [12, 1219, 800, 1224, 804], [12, 1274, 819, 1284, 828], [12, 1218, 804, 1224, 804], [12, 1280, 720, 1284, 720], [12, 1201, 1069, 1212, 1080],
        [8, 2561, 1433, 2568, 1440], [8, 1219, 800, 1224, 800], [8, 1280, 719, 1280, 720],
        // abaixo do minimo (levels.minSide), tambem ja no multiplo: janela minimizada, baixa, estreita
        [12, 160, 31, 432, 432], [12, 480, 270, 480, 432], [12, 400, 900, 432, 900], [12, 240, 120, 432, 432], [12, 1, 1, 432, 432], [8, 1280, 280, 1280, 288], [8, 1, 1, 288, 288]
    ]) {
        test(`múltiplo de ${multiple}: ${w}x${h} sai ${W}x${H}, a imagem 1:1 no meio e a sobra preta`, async () => {
            assert.ok((W - w < multiple || W === minSide(multiple)) && (H - h < multiple || H === minSide(multiple)));
            const r = rig().run(multiple);
            const f = captured(w, h, 1_234_567);
            await pushAll(r, f);
            assert.equal(r.written.length, 1);
            const [out] = r.written;
            assert.deepEqual([out.w, out.h, out.coded], [W, H, `${W}x${H}`]);
            assert.deepEqual(r.draws, [{ id: 2, args: [before(W - w), before(H - h), w, h], smoothing: false }], "sem escala nem suavização");
            assertPicture(out, 2, w, h);
            assert.equal(out.timestamp, 1_234_567);
            assert.equal(out.duration, 16_667);
            assert.equal(out.init.alpha, "discard");
            assert.equal(f.closed, true, "o original fecha na hora");
        });
    }

    // a sobra de cada medida e quanto dela fica antes da imagem
    test("a sobra é dividida entre os lados, e a imagem começa sempre em posição par", async () => {
        const r = rig().run(12);
        const starts = [[1, 0], [2, 0], [3, 0], [4, 2], [5, 2], [6, 2], [7, 2], [8, 4], [9, 4], [10, 4], [11, 4]];
        for (const [left, start] of starts) {
            await pushAll(r, captured(1224 - left, 804, left), captured(1224, 804 - left, left));
            assert.deepEqual(r.draws.splice(0).map(d => d.args.slice(0, 2)), [[start, 0], [0, start]], `sobra de ${left}`);
        }
        // o exemplo do comentario, e uma janela minimizada
        await pushAll(r, captured(1219, 800), captured(160, 31));
        assert.deepEqual(r.draws.map(d => d.args), [[2, 2, 1219, 800], [136, 200, 160, 31]]);
    });

    test("o tamanho mínimo exato passa intacto; um múltiplo abaixo dele, em qualquer das medidas, não sai sem ser completado", async () => {
        const r = rig().run(12);
        const f = captured(432, 432);
        await pushAll(r, f);
        assert.ok(r.written[0].frame === f);
        for (const over of [{ displayHeight: 420 }, { displayWidth: 420 }, { codedHeight: 420 }, { codedWidth: 420 }, { visibleRect: { x: 0, y: 0, width: 432, height: 420 } }]) {
            assert.equal(r.emit(captured(432, 432, 2, over)), false, JSON.stringify(over));
        }
        assert.equal(r.written.length, 1);
    });

    test("quadro sem duration: a cópia também não inventa uma", async () => {
        const r = rig().run();
        await pushAll(r, captured(1219, 800, 5, { duration: null }));
        assert.equal("duration" in r.written[0].init, false);
    });

    test("o tamanho da textura ou da parte visível fora do múltiplo também é pintado, mesmo com o de exibição certo", async () => {
        const r = rig().run();
        await pushAll(r,
            captured(1224, 800, 1, { codedWidth: 1225 }),
            captured(1224, 800, 2, { codedHeight: 801 }),
            captured(1224, 800, 3, { visibleRect: { x: 0, y: 0, width: 1223, height: 800 } }));
        assert.deepEqual(r.written.map(o => `${o.w}x${o.h} ${o.coded}`), Array(3).fill("1224x800 1224x800"));
        assert.equal((await r.stats()).painted, 3);
    });

    test("janela maior que o máximo pedido (só o tamanho de exibição diminui): reduz com suavização; 1:1, sem; a troca vale na hora", async () => {
        const r = rig().run();
        const big = (vw: number, vh: number) => ({ codedWidth: vw, codedHeight: vh, visibleRect: { x: 0, y: 0, width: vw, height: vh } });
        const frames = [
            captured(1914, 1077, 1, big(2552, 1436)), captured(1914, 1077, 2), captured(1914, 1077, 3, big(2552, 1436)), captured(1914, 1077, 4),
            // so a largura ou so a altura menor que a visivel tambem e reducao
            captured(1914, 1077, 5, big(1916, 1077)), captured(1914, 1077, 6, big(1914, 1080)),
            // o tamanho de exibicao certo com a textura impar: pintado, e reduzindo
            captured(1920, 1080, 7, big(2561, 1441))
        ];
        await pushAll(r, ...frames);
        assert.deepEqual(r.draws.map(d => d.smoothing), [true, false, true, false, true, true, true]);
        assert.deepEqual(r.written.map(o => `${o.w}x${o.h}`), Array(7).fill("1920x1080"));
        for (const [i, f] of frames.entries()) assertPicture(r.written[i], r.idOf(f)!, f.size.displayWidth, f.size.displayHeight);
        // reduzida, mas tudo ja no multiplo: intacta, quem reduz continua sendo o encoder
        const same = captured(1920, 1080, 8, big(2560, 1440));
        await pushAll(r, same);
        assert.ok(r.written.at(-1)!.frame === same);
    });

    test("encolher depois de crescer: nada da imagem velha nos quatro lados, com o canvas do mesmo tamanho ou de outro", async () => {
        const r = rig().run(12);
        // todos menos o 1875x991 dao o mesmo canvas de 1224x804. O 1223x803 o enche quase todo, e o 1213x793 deixa preto nos
        // quatro lados (4 e 7 px): e onde a imagem velha apareceria
        const sizes = [[1213, 793], [1223, 803], [1213, 793], [1218, 800], [1223, 803], [1219, 797], [1875, 991], [1213, 793]];
        for (const [i, [w, h]] of sizes.entries()) {
            const f = captured(w, h, i);
            await pushAll(r, f);
            assertPicture(r.written[i], r.idOf(f)!, w, h);
            if (w === 1213) assert.ok(before(r.written[i].w - w) === 4 && before(r.written[i].h - h) === 4);
        }
        assert.equal(r.canvases, 1, "o canvas é reaproveitado");
    });

    test("avisa o tamanho de saída uma vez por mudança, antes de o quadro sair", async () => {
        const r = rig();
        const at: number[] = [];
        r.onPost = m => { if (m.type === "size") at.push(r.written.length); };
        r.run();
        const sizes = [[1280, 720], [1280, 720], [1219, 800], [1219, 800], [1217, 799], [1220, 800], [1280, 720]];
        await pushAll(r, ...sizes.map(([w, h], i) => captured(w, h, i)));
        assert.deepEqual(r.of("size"), [
            { source: { width: 1280, height: 720 }, out: { width: 1280, height: 720 } },
            // 1217x799 e 1220x800 tambem saem em 1224x800: o tamanho de saida nao mudou
            { source: { width: 1219, height: 800 }, out: { width: 1224, height: 800 } },
            { source: { width: 1280, height: 720 }, out: { width: 1280, height: 720 } }
        ]);
        assert.deepEqual(at, [0, 2, 6]);
        const s = await r.stats();
        assert.deepEqual([s.source, s.out], [{ width: 1280, height: 720 }, { width: 1280, height: 720 }]);
    });

    test("arrastando a borda: o tamanho fica o de antes, com a imagem dentro (1:1, ou reduzida se cresceu); assentou, troca uma vez", async () => {
        let t = 0;
        const r = rig({}, () => t).run(12, 432, SIZE_SETTLE_MS);
        const at = async (ms: number, w: number, h: number) => {
            t += ms;
            const f = captured(w, h, t);
            await pushAll(r, f);
            return { f, out: r.written.at(-1)! };
        };
        const size = (o: Out) => `${o.w}x${o.h}`;
        const first = await at(0, 1200, 804);
        assert.ok(first.out.frame === first.f, "o 1o tamanho vale na hora");

        // encolhendo: 1:1 no meio, mesmo num tamanho que ja serviria intacto
        for (const [w, h] of [[1180, 790], [1140, 770], [1080, 720]]) {
            const { f, out } = await at(33, w, h);
            assert.equal(size(out), "1200x804");
            assertPicture(out, r.idOf(f)!, w, h);
        }
        // crescendo: cabe inteira, sem esticar (1800x900 em 1200x804 = 1200x600), com suavizacao
        const big = await at(33, 1800, 900);
        assert.equal(size(big.out), "1200x804");
        assertPicture(big.out, r.idOf(big.f)!, 1200, 600);
        assert.equal(r.draws.at(-1)!.smoothing, true);
        assert.equal(r.of("size").length, 1);

        // parou em 1800x900 (o mesmo multiplo, com 1 ou 2 px de diferenca, nao recomeca a espera)
        assert.equal(size((await at(SIZE_SETTLE_MS - 1, 1799, 900)).out), "1200x804");
        const done = await at(1, 1800, 900);
        assert.ok(done.out.frame === done.f, "assentou: o quadro certo volta a passar intacto");
        assert.deepEqual(r.of("size").map(m => m.out), [{ width: 1200, height: 804 }, { width: 1800, height: 900 }]);
    });

    test("mexeu e voltou ao tamanho de antes: nenhuma troca, e a espera seguinte começa do zero", async () => {
        let t = 0;
        const r = rig({}, () => t).run(12, 432, SIZE_SETTLE_MS);
        const at = (ms: number, w: number, h: number) => pushAll(r, captured(w, h, t += ms));
        await at(0, 1200, 804);
        await at(33, 1224, 804);
        await at(SIZE_SETTLE_MS - 50, 1200, 804);
        await at(100, 1224, 804);
        assert.equal(r.of("size").length, 1);
        await at(SIZE_SETTLE_MS, 1224, 804);
        assert.deepEqual(r.of("size").at(-1)!.out, { width: 1224, height: 804 });
    });

    test("conta o tempo de cada pintura (soma e máximo)", async () => {
        let t = 0;
        const r = rig({}, () => (t += 2)).run();
        await pushAll(r, captured(1219, 800), captured(1280, 720), captured(1219, 800));
        const s = await r.stats();
        assert.deepEqual([s.painted, s.paintMs, s.paintMax], [2, 4, 2]);
    });
});

describe("Worker do tamanho dos quadros: nada errado sai", () => {
    for (const [name, broken, why] of [
        ["o drawImage dá erro", { draw: true }, /Error: boom/],
        ["o contexto se perdeu (o drawImage não desenha e não avisa)", { lost: true }, /o canvas perdeu a placa de vídeo/],
        ["o quadro novo não sai do canvas", { frame: true }, /Error: sem quadro/],
        ["o quadro pintado sai com o tamanho errado", { size: true }, /tamanho errado/]
    ] as const) {
        test(`${name}: descarta e conta; ${FAIL_LIMIT} seguidas: avisa uma vez e para de emitir`, async () => {
            const r = rig({ ...broken }).run();
            const odd = captured(1219, 800);
            await pushAll(r, odd);
            assert.equal(r.written.length, 0);
            assert.equal(odd.closed, true);
            assert.equal((await r.stats()).failed, 1);
            await pushAll(r, ...Array.from({ length: FAIL_LIMIT - 2 }, (_, i) => captured(1219, 800, i)));
            assert.equal(r.of("failed").length, 0, "ainda não");
            await pushAll(r, captured(1219, 800));
            assert.equal(r.of("failed").length, 1);
            assert.match(r.of("failed")[0].error, new RegExp(`^${FAIL_LIMIT} quadros seguidos .*${why.source}`));
            assert.deepEqual([r.readerCancelled, r.writerClosed], [1, 1]);
            // dali em diante nada sai, nem um quadro bom
            Object.assign(r.broken, { draw: false, lost: false, frame: false, size: false });
            await pushAll(r, captured(1219, 800), captured(1280, 720));
            assert.equal(r.written.length, 0);
            assert.equal(r.of("failed").length, 1);
            assert.equal(r.of("ended").length, 0, "o motivo já foi");
        });
    }

    // a regra mais importante, na porta de saida (emit) e sem depender de quem chama: mesmo que um caminho mande para la o
    // quadro da captura ainda aberto (como faz a copia na hora quando falha), ele nao chega ao gerador
    test("a saída recusa e fecha todo quadro fora do múltiplo, venha de onde vier: livre ou com escrita em andamento", async () => {
        const bad = () => [
            // 1220x800 e 1224x804: pares e multiplos de 4, mas com ÷4/3 dariam 915 e 603
            captured(1219, 800), captured(1224, 801), captured(1218, 802), captured(1219, 819), captured(1220, 800), captured(1224, 804),
            captured(1224, 800, 1, { codedWidth: 1223 }), captured(1224, 800, 1, { codedHeight: 801 }),
            captured(1224, 800, 1, { visibleRect: { x: 0, y: 0, width: 1223, height: 800 } }), captured(1224, 800, 1, { visibleRect: { x: 0, y: 0, width: 1224, height: 799 } })
        ];
        const r = rig();
        r.autoAck = false;
        r.run();
        for (const f of bad()) {
            assert.equal(r.emit(f), false);
            assert.equal(f.closed, true);
        }
        assert.equal(r.written.length, 0);
        assert.equal(r.of("size").length, 0);
        // com uma escrita em andamento e um quadro bom esperando: o ruim nao toma o lugar dele
        assert.equal(r.emit(captured(1280, 720, 10)), true);
        assert.equal(r.emit(captured(1280, 720, 20)), true);
        for (const f of bad()) assert.equal(r.emit(f), false);
        r.ack();
        await flush();
        r.ack();
        await flush();
        assert.deepEqual(r.written.map(o => `${o.w}x${o.h} em ${o.timestamp}`), ["1280x720 em 10", "1280x720 em 20"]);
        r.send({ op: "stop" });
        assert.deepEqual(r.open(), []);
        assert.equal(r.emit(captured(1280, 720)), false, "parado, nem um quadro bom");
    });

    test("sem o múltiplo (antes do run, ou um run sem ele) nada passa: nem um quadro que serviria para os dois", async () => {
        const r = rig();
        assert.equal(r.emit(captured(1920, 1080)), false);
        r.send({ op: "run", readable: r.readable, writable: r.writable });
        await pushAll(r, captured(1920, 1080));
        assert.equal(r.emit(captured(1920, 1080)), false);
        assert.equal(r.written.length, 0);
        assert.equal((await r.stats()).failed, 1);
        assert.deepEqual(r.open(), []);
    });

    test("depois de uma falha, o próximo quadro começa com um canvas novo (e a borda pintada); não conseguir abrir outro também é falha", async () => {
        const r = rig({ lost: true }).run();
        await pushAll(r, captured(1219, 800));
        Object.assign(r.broken, { lost: false, context: true });
        await pushAll(r, captured(1219, 800));
        assert.equal(r.written.length, 0);
        r.broken.context = false;
        const f = captured(1219, 800);
        await pushAll(r, f);
        assert.equal(r.canvases, 3);
        assertPicture(r.written[0], r.idOf(f)!, 1219, 800);
        assert.equal((await r.stats()).failed, 2);
    });

    test("um quadro bom no meio (pintado ou intacto) recomeça a conta das falhas seguidas", async () => {
        for (const good of [[1219, 800], [1280, 720]]) {
            const r = rig().run();
            for (let round = 0; round < 3; round++) {
                r.broken.draw = true;
                await pushAll(r, ...Array.from({ length: FAIL_LIMIT - 1 }, () => captured(1219, 800)));
                r.broken.draw = false;
                await pushAll(r, captured(good[0], good[1]));
            }
            assert.equal(r.of("failed").length, 0);
            assert.equal(r.written.length, 3);
        }
    });

    test("contrapressão: uma escrita em andamento e um quadro esperando, o mais novo; todos fecham", async () => {
        const r = rig();
        r.autoAck = false;
        r.run();
        await pushAll(r, ...[1, 2, 3, 4].map(i => captured(i % 2 ? 1219 : 1280, 800, i)));
        assert.deepEqual(r.written.map(o => o.timestamp), [1]);
        r.ack();
        await flush();
        assert.deepEqual(r.written.map(o => o.timestamp), [1, 4]);
        assert.deepEqual(r.of("size").map(m => m.out), [{ width: 1224, height: 800 }, { width: 1280, height: 800 }]);
        r.ack();
        await flush();
        const s = await r.stats();
        assert.deepEqual([s.frames, s.written, s.dropped], [4, 2, 2]);
        assert.deepEqual(r.open(), [], "o Worker não guarda nenhum quadro");
    });

    test("o gerador recusa a escrita: o quadro fecha, conta, e o próximo segue", async () => {
        const r = rig();
        r.autoAck = false;
        r.run();
        await pushAll(r, captured(1219, 800, 1), captured(1219, 800, 2));
        r.refuse();
        await flush();
        assert.equal(r.written[0].frame.closed, true);
        assert.deepEqual(r.written.map(o => o.timestamp), [1, 2]);
        r.ack();
        await flush();
        const s = await r.stats();
        assert.deepEqual([s.rejected, s.written], [1, 1]);
    });

    test("stop no meio: cancela a leitura, fecha o gerador uma vez, fecha tudo e nada mais sai", async () => {
        const r = rig();
        r.autoAck = false;
        r.run();
        await pushAll(r, captured(1219, 800, 1), captured(1219, 800, 2));
        r.send({ op: "stop" });
        r.send({ op: "stop" });
        await flush();
        r.ack();
        await flush();
        assert.deepEqual(r.written.map(o => o.timestamp), [1], "o que esperava não sai");
        assert.deepEqual([r.readerCancelled, r.writerClosed], [1, 1]);
        assert.deepEqual(r.open(), []);
        assert.equal(r.of("ended").length, 0, "o main pediu: não é aviso");
        assert.equal((await r.stats()).written, 1, "os contadores ainda respondem");
    });

    test("stop com um quadro já lido na mesma volta: ele fecha e não sai", async () => {
        const r = rig().run();
        await flush();
        const f = r.push(captured(1219, 800));
        r.send({ op: "stop" });
        await flush();
        assert.equal(f.closed, true);
        assert.equal(r.written.length, 0);
    });

    test("a captura acabou ou a leitura falhou: avisa e fecha o gerador", async () => {
        const a = rig().run();
        await pushAll(a, captured(1219, 800));
        a.end();
        await flush();
        assert.deepEqual(a.of("ended"), [{}]);
        assert.equal(a.writerClosed, 1);
        assert.deepEqual(a.open(), []);

        const b = rig().run();
        await flush();
        b.readFails("sumiu");
        await flush();
        assert.deepEqual(b.of("ended"), [{ error: "Error: sumiu" }]);
        assert.equal(b.writerClosed, 1);
    });

    test("tamanhos, erros, gerador lento e parada misturados: só múltiplo de 8 (ou de 12) sai e nenhum quadro fica aberto", async () => {
        // sorteio fixo: a mesma sequencia em toda rodada
        let seed = 7;
        const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
        for (let round = 0; round < 25; round++) {
            const r = rig();
            const multiple = round % 2 ? 12 : 8;
            r.autoAck = false;
            // um minimo pequeno, para o sorteio passar pelos dois lados dele
            const min = 2 * multiple;
            r.run(multiple, min, rnd(2) ? 3 : 0);
            const steps = 40 + rnd(40);
            for (let i = 0; i < steps; i++) {
                for (const k of ["draw", "lost", "context", "canvas", "frame", "size"] as const) r.broken[k] = rnd(12) === 0;
                const w = 1 + rnd(60), h = 1 + rnd(60);
                r.push(captured(w, h, i, rnd(8) ? {} : { codedWidth: w + rnd(4), codedHeight: h + rnd(4) }));
                if (rnd(2)) await flush(1);
                if (rnd(2)) r.ack(); else if (rnd(5) === 0) r.refuse();
            }
            if (rnd(2)) await flush();
            r.send({ op: "stop" });
            await flush();
            for (let i = 0; i < 3; i++) { r.ack(); await flush(1); }
            assert.ok(r.written.length > 0);
            for (const o of r.written) assert.match(`${o.w % multiple} ${o.h % multiple} ${o.coded.split("x").map(v => +v % multiple).join(" ")}`, /^0 0 0 0$/, `${o.w}x${o.h} (textura ${o.coded})`);
            assert.ok(r.written.every(o => Math.min(o.w, o.h, ...o.coded.split("x").map(Number)) >= min));
            assert.deepEqual(r.open(), [], `rodada ${round}: quadro aberto`);
        }
    });
});

describe("main e Worker de verdade juntos", () => {
    // a janela comeca com `height` de altura e o 1o quadro ja vem em 1219x800: o multiplo e o do comeco
    for (const [height, multiple, out] of [[800, 12, { width: 1224, height: 804 }], [1440, 8, { width: 1224, height: 800 }]] as const) {
        test(`as mensagens dos dois lados combinam (começou com ${height} de altura: múltiplo de ${multiple}): liga, tamanho, contadores, falha e parada`, async t => {
            t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
            const fake = fakeCopyEnv({ hello: false });
            const r = rig();
            const env: CaptureCopyEnv = {
                ...fake.env,
                MediaStreamTrackProcessor: class { readonly readable = r.readable; } as never,
                MediaStreamTrackGenerator: class extends (fake.env.MediaStreamTrackGenerator as any) { readonly writable = r.writable; } as never
            };
            // o Worker falso so leva as mensagens: quem responde e o codigo de verdade
            fake.script = (_w, d) => r.send(d);
            r.onPost = m => queueMicrotask(() => fake.worker.emit(m));
            const starting = startEvenTrack(videoTrack({ width: 1900, height }) as unknown as MediaStreamTrack, env);
            fake.worker.emit(r.posted[0]);
            const even = (await starting)!;
            assert.ok(even);
            const sizes: unknown[] = [];
            const reasons: string[] = [];
            even.onSize(s => sizes.push(s));
            even.onFail(why => reasons.push(why));
            assert.equal(even.outputSize(), null);
            await pushAll(r, captured(1219, 800));
            assert.equal(even.multiple, multiple);
            assert.deepEqual(even.outputSize(), out);
            assert.deepEqual(sizes, [{ source: { width: 1219, height: 800 }, out }]);
            const s = (await even.stats())!;
            assert.deepEqual([s.frames, s.painted, s.written, s.failed], [1, 1, 1, 0]);
            // a espera pelo tamanho assentar vai no run: outro tamanho nao vale na hora
            await pushAll(r, captured(1300, 900));
            assert.equal(sizes.length, 1);
            r.broken.draw = true;
            await pushAll(r, ...Array.from({ length: FAIL_LIMIT }, () => captured(1219, 800)));
            assert.equal(reasons.length, 1);
            assert.match(reasons[0], /^30 quadros seguidos sem dar para completar o tamanho \(Error: boom\)$/);
            assert.equal(r.writerClosed, 1);
            even.stop();
            assert.deepEqual(r.open(), []);
        });
    }
});
