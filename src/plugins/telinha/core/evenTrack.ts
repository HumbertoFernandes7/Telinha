/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A faixa que so tem quadros de largura e altura multiplas de N (8 ou 12, levels.frameMultiple: escolhido pela altura da
// captura ao ligar e o mesmo ate ela acabar). Com a captura por textura (core/captureBoost.ts → textureCaptureActive) a
// janela chega no tamanho exato dela, e o encoder H.265 da placa recusa largura ou altura impar:
//
//   faixa da captura → MediaStreamTrackProcessor → Worker (core/evenTrackWorker.ts) → MediaStreamTrackGenerator
//
// O quadro que ja e multiplo de N passa intacto (1920x1080 com 12, 2560x1440 com 8: sem copia); os outros sao completados
// com preto ate o proximo multiplo de N (com 12: 1219x800 → 1224x804), sem escala e com a imagem no meio. Uma janela
// minuscula (ou minimizada) e completada ate o menor lado que qualquer escala aguenta (levels.minSide; com 12: 160x31 →
// 432x432): abaixo de 144 o H.265 trava o decodificador de quem assiste para sempre.
//
// Por que N, e nao so par: a reducao de resolucao dos envios e relativa ao tamanho, e a escala nova so vale depois de alguns
// quadros no tamanho novo (medido: ~0,15 s; segurar os quadros ate la nao da, o setParameters espera um quadro para
// terminar). Com os lados multiplos de N e so as escalas da familia dele (levels.scaleFamily), o que chega ao encoder e par
// com qualquer uma delas em qualquer tamanho. Quem usa so pode reduzir com elas (levels.encodingFor com `multiple`).
//
// ATENCAO, quem usa: se esta peca falhar (onFail) ou nao ligar (null), NUNCA devolver a faixa original para um envio que so
// tem H.265 na lista. Com quadros impares esse encoder para o video sem avisar e, em seguida, o Discord de quem transmite
// CAI (o renderer). Tem que parar o envio (replaceTrack(null) ou tirar o espectador). Pelo mesmo motivo a peca entra ANTES
// do primeiro espectador: ligada so quando a janela fica impar, um quadro impar ja chegou ao encoder.
//
// Medido em 31/12 (Electron 44.9.3 / Chromium 152, o do Discord; RTX 3070, WGC com a textura, H.265 no NVENC; AMD e Intel nao):
// - faixa original com tamanhos impares: 15 quedas do renderer (as 12 com arquivo de queda, no mesmo endereco). Com VP9
//   tambem na lista, o envio vai para VP9 em ~0,1 s e nao volta sozinho;
// - com esta faixa desde o comeco (em multiplo de 4): 47 rodadas, 3630 trocas de tamanho so no teste de arraste, 0 quedas, 0
//   quadros impares para fora; ~0,16 ms por quadro pintado (~1 megapixel; 1440p e com jogo pesado nao medidos), 32 a 60 ms
//   sem imagem na troca;
// - em H.265 a largura par que nao e multipla de 4 (1218, 1274) sai esticada 2 px;
// - com reducao de resolucao (1, 1,5 e 2 trocando): multiplo de 4 = 50 a 53 recusas do encoder (1220 ÷ 1,5 = 813, impar);
//   multiplo de 12 = 3 rodadas, 1440 trocas de tamanho, 0 recusas;
// - tela parada: sem o refreshHolder quem entra nunca recebe a imagem; com ele, em ~1,2 s, igual a faixa original.
//
// O resto do Telinha continua lendo a faixa ORIGINAL (tamanho, contador de quadros, "ended", applyConstraints).

import { browserEnv, type CaptureCopyEnv, COPY_FLOW_MIN_FRAMES, COPY_FLOW_POLLS, COPY_LOG_MS, COPY_START_TIMEOUT_MS, COPY_UNANSWERED_POLLS, newWorker, nextMessage, POLL_MS, refreshHolder } from "./captureCopy";
import { EVEN_WORKER_SOURCE } from "./evenTrackWorker";
import { errorMessage, errorText, log } from "./log";
import { frameMultiple, minSide } from "./quality/levels";

export interface FrameSize {
    width: number;
    height: number;
}

/** Contadores acumulados do Worker (evenTrackWorker.ts → st) e o tamanho atual. */
export interface EvenTrackStats {
    /** lidos da captura */
    frames: number;
    /** ja no multiplo certo: seguiram sem copia */
    intact: number;
    painted: number;
    /** que o gerador aceitou: o que de fato chega nos envios */
    written: number;
    /** descartados pela contrapressao (chegou um mais novo antes de o gerador aceitar) */
    dropped: number;
    /** descartados por nao dar para completar o tamanho */
    failed: number;
    /** que o gerador recusou */
    rejected: number;
    /** ms no Worker por quadro pintado (soma e maximo) */
    paintMs: number;
    paintMax: number;
    /** o ultimo quadro lido e o ultimo que saiu; null = nenhum ainda */
    source: FrameSize | null;
    out: FrameSize | null;
}

export interface EvenTrack {
    /** a faixa que os envios (e a previa) usam */
    readonly track: MediaStreamTrack;
    /** os lados do que sai sao sempre multiplos dele, a partir de levels.minSide (ver o topo); o mesmo ate a captura acabar */
    readonly multiple: number;
    /** o tamanho dos quadros que saem; null = nenhum saiu ainda */
    outputSize(): FrameSize | null;
    /** chamado a cada mudanca do tamanho de saida (`source` = o da captura). O de agora: outputSize() */
    onSize(cb: (size: { source: FrameSize; out: FrameSize; }) => void): void;
    /** contadores do Worker; parada: a ultima resposta (null = nenhuma) */
    stats(): Promise<EvenTrackStats | null>;
    /** chamado uma vez se a peca morrer no meio: pare o envio (ver o topo). Se ja morreu, chama na hora */
    onFail(cb: (reason: string) => void): void;
    /**
     * a saida parece parada (a ultima resposta nao viu quadro novo com a captura andando, ou o Worker nao responde): o vigia
     * ainda vai decidir (onFail), mas um envio sem quadro agora nao e o encoder (streaming.ts → checkStall)
     */
    outputFlat(): boolean;
    stop(): void;
}

/** a ultima vez que a peca ligou (ou nao: `unavailable`) nesta partida do Discord, para o diagnostico */
let lastReport: { stats: EvenTrackStats | null; failed: string | null; unavailable?: string; } | null = null;

/**
 * Quanto o tamanho novo de uma janela precisa ficar parado para valer. Ate la a imagem sai encaixada no tamanho de antes. Sem
 * isso, com um encoder novo por tamanho (addon/PAYLOAD.md, KeepEncoderInstanceOnRelease), 2 s arrastando a borda davam 2,4 s
 * sem imagem para quem assiste (medido em 01/01/2027; 8 s com 3 pessoas assistindo: 11,7 s).
 */
export const SIZE_SETTLE_MS = 400;

const ms = (v: number) => v.toFixed(2).replace(".", ",");

/** "1800 quadros · 0 intactos · 1795 pintados · 5 descartados · 0,16 ms por pintura (máx. 1,20) · 1219x800 → 1224x804"; null = nenhum quadro desde `prev`. */
export function evenStatsText(prev: EvenTrackStats | null, cur: EvenTrackStats): string | null {
    const d = (k: "frames" | "intact" | "painted" | "dropped" | "failed" | "rejected" | "paintMs") => cur[k] - (prev?.[k] ?? 0);
    if (d("frames") <= 0) return null;
    const painted = d("painted");
    const parts = [`${d("frames")} quadros`, `${d("intact")} intactos`, `${painted} pintados`, `${d("dropped") + d("failed") + d("rejected")} descartados`];
    if (painted > 0) parts.push(`${ms(d("paintMs") / painted)} ms por pintura (máx. ${ms(cur.paintMax)})`);
    if (cur.source && cur.out) parts.push(`${cur.source.width}x${cur.source.height} → ${cur.out.width}x${cur.out.height}`);
    return parts.join(" · ");
}

/** Para o "Copiar diagnóstico" (core/captureBoost.ts → captureBoostDiagnostics). null = a peca nao rodou nesta partida. */
export function evenTrackDiagnostics(): string | null {
    const r = lastReport;
    if (!r) return null;
    if (r.unavailable) return `acerto do tamanho dos quadros: não ligou na última transmissão (${r.unavailable})`;
    return `acerto do tamanho dos quadros: ${r.failed ? `parou (${r.failed})` : "ligou"}; desde o início: ${(r.stats && evenStatsText(null, r.stats)) ?? "nenhum quadro"}`;
}

/** So para testes. */
export function resetEvenTrackForTests() {
    lastReport = null;
}

/**
 * Quanto o firstFrameSize espera o 1o quadro. Medido em 31/12 com a placa livre: no maximo 125 ms em 93 leituras, com a tela
 * mexendo ou parada. A folga e para o PC carregado e para o quadro que o refreshHolder pede a cada 1 s.
 */
export const FIRST_FRAME_MS = 1500;

/**
 * O tamanho REAL dos quadros da captura que acabou de abrir, pelo 1o deles: ate alguem consumir a faixa, o getSettings()
 * devolve o tamanho PEDIDO (medido em 31/12, Chromium 152: 1280x720 com os quadros em 1275x720). Le UM quadro de um clone; a
 * faixa original nao e tocada, e em todo caminho o quadro fecha, a leitura e cancelada e o clone para. null = sem a API, erro,
 * a captura acabou ou nada em FIRST_FRAME_MS: quem chama fica com o getSettings(). Nunca lanca.
 */
export async function firstFrameSize(source: MediaStreamTrack, env: CaptureCopyEnv = browserEnv()): Promise<FrameSize | null> {
    if (typeof env.MediaStreamTrackProcessor !== "function") return null;
    let clone: MediaStreamTrack | null = null;
    let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
    let holder: ReturnType<typeof refreshHolder> = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        clone = source.clone();
        reader = new env.MediaStreamTrackProcessor({ track: clone, maxBufferSize: 1 }).readable.getReader();
        holder = refreshHolder(env, clone);
        // um quadro que chegue junto com o fim do prazo tambem passa por aqui e fecha
        const first = reader.read().then(({ value: frame }) => {
            if (!frame) throw new Error("a captura acabou");
            const size = { width: frame.displayWidth, height: frame.displayHeight };
            frame.close();
            return size;
        });
        const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`nenhum quadro em ${FIRST_FRAME_MS / 1000} s`)), FIRST_FRAME_MS);
        });
        return await Promise.race([first, late]);
    } catch (e) {
        log.info(`Captura pela placa: não deu para conferir o tamanho da tela pelo primeiro quadro (${errorMessage(e)})`);
        return null;
    } finally {
        clearTimeout(timer);
        reader?.cancel().catch(() => { });
        holder?.close();
        clone?.stop();
    }
}

/**
 * Liga a peca sobre `source` (a faixa de video da captura). `known`: o N, quando quem chama ja sabe o tamanho real dela
 * (firstFrameSize); sem ele, pela altura do getSettings(). null = indisponivel (ja logou uma linha; ver o topo). Nunca lanca.
 */
export async function startEvenTrack(source: MediaStreamTrack, env: CaptureCopyEnv = browserEnv(), known?: number): Promise<EvenTrack | null> {
    const unavailable = (why: string) => {
        lastReport = { stats: null, failed: null, unavailable: why };
        log.warn(`Captura pela placa: não deu para ligar o acerto do tamanho dos quadros (${why})`);
        return null;
    };
    if (typeof env.Worker !== "function") return unavailable("sem Worker");
    if (typeof env.MediaStreamTrackProcessor !== "function" || typeof env.MediaStreamTrackGenerator !== "function")
        return unavailable("sem MediaStreamTrackProcessor/Generator");

    let made: ReturnType<typeof newWorker>;
    try {
        made = newWorker(env, EVEN_WORKER_SOURCE);
    } catch (e) {
        return unavailable(`o Discord recusou o Worker: ${errorText(e)}`);
    }
    const { worker, release } = made;
    const terminate = () => {
        worker.terminate();
        release();
    };

    const multiple = known ?? frameMultiple(source.getSettings().height ?? 0);
    let generator: (MediaStreamTrack & { writable: WritableStream; }) | null = null;
    try {
        await nextMessage(worker, ["hello"], COPY_START_TIMEOUT_MS);
        const processor = new env.MediaStreamTrackProcessor({ track: source, maxBufferSize: 1 });
        generator = new env.MediaStreamTrackGenerator({ kind: "video" });
        worker.postMessage({ op: "run", readable: processor.readable, writable: generator.writable, multiple, min: minSide(multiple), settle: SIZE_SETTLE_MS },
            [processor.readable as any, generator.writable as any]);
        // Ate o Worker assumir, a leitura e da janela. Com ela ocupada nesse instante (a troca de qualidade: uns 20 ms), um quadro
        // se perde sem close() e so a coleta de lixo o devolve; com 2 perdidos da mesma tela o Chromium nao entrega mais nenhum e
        // a live parava (01/01/2027; corrigido no Chromium 160, commit 232308d93185). Por isso ninguem segue antes do "running".
        await nextMessage(worker, ["running"], COPY_START_TIMEOUT_MS);
    } catch (e) {
        terminate();
        generator?.stop();
        return unavailable(errorMessage(e));
    }
    const track = generator;
    const holder = refreshHolder(env, source);
    log.info(`Captura pela placa: acerto do tamanho dos quadros ligado (completa com preto até múltiplo de ${multiple})`);

    let stopped = false;
    let failed: string | null = null;
    let failCb: ((reason: string) => void) | null = null;
    let sizeCb: Parameters<EvenTrack["onSize"]>[0] | null = null;
    let out: FrameSize | null = null;
    let last: EvenTrackStats | null = null;
    const report: NonNullable<typeof lastReport> = lastReport = { stats: null, failed: null };
    /** a ultima linha dos contadores no log (uma a cada COPY_LOG_MS) */
    let logged: { stats: EvenTrackStats | null; at: number; } = { stats: null, at: performance.now() };
    const pending: ((s: EvenTrackStats | null) => void)[] = [];
    /** pedidos de contadores do vigia ainda sem resposta (COPY_UNANSWERED_POLLS) */
    let unanswered = 0;
    /**
     * fluxo: o contador da captura na ultima vez que o gerador aceitou um quadro; respostas sem andar desde ela; `idle` = a
     * captura ja andou desde ela e o gerador nao (outputFlat: com a janela a 1 quadro/s, `flat` demora mais que os vigias do
     * envio, que culpariam o encoder)
     */
    let flow: { written: number; src: number; read: number; flat: number; idle: boolean; } | null = null;

    /** quadros que a captura entregou: os da faixa (Chromium), sem eles os lidos pelo Worker */
    const sourceFrames = (s: EvenTrackStats): number => {
        let total: unknown;
        try {
            total = (source as any).stats?.totalFrames;
        } catch { }
        return typeof total === "number" ? total : s.frames;
    };
    /** a captura anda e nada chega ao gerador (as regras do vigia do fluxo de captureCopy.ts) */
    const watchFlow = (s: EvenTrackStats) => {
        const src = sourceFrames(s);
        if (!flow || s.written > flow.written) {
            flow = { written: s.written, src, read: s.frames, flat: 0, idle: false };
            return;
        }
        if (src > flow.src) flow.idle = true;
        if (src - flow.src >= COPY_FLOW_MIN_FRAMES && ++flow.flat >= COPY_FLOW_POLLS)
            fail(`${src - flow.src} quadros da captura sem nenhum chegar aos envios; o Worker leu ${s.frames - flow.read}`);
    };

    const fail = (reason: string) => {
        if (stopped) return;
        failed = report.failed = reason;
        log.warn(`Captura pela placa: o acerto do tamanho dos quadros parou (${reason})`);
        cleanup();
        failCb?.(reason);
    };
    worker.addEventListener("message", (e: MessageEvent) => {
        if (stopped) return;
        const d = e.data ?? {};
        if (d.type === "stats") {
            // uma resposta do vigia por rodada: as de stats() no meio nao contam como tempo parado
            const watched = unanswered > 0;
            unanswered = 0;
            last = report.stats = d as EvenTrackStats;
            for (const r of pending.splice(0)) r(last);
            const now = performance.now();
            if (now - logged.at >= COPY_LOG_MS) {
                const text = evenStatsText(logged.stats, last);
                if (text) log.info(`Tamanho dos quadros, últimos ${Math.round((now - logged.at) / 1000)} s: ${text}`);
                logged = { stats: last, at: now };
            }
            if (watched) watchFlow(last);
        } else if (d.type === "size") {
            out = d.out;
            sizeCb?.({ source: d.source, out: d.out });
        } else if (d.type === "failed") {
            fail(String(d.error));
        } else if (d.type === "ended" && source.readyState === "live") {
            fail(`a leitura da captura acabou${d.error ? `: ${d.error}` : ""}`);
        }
    });
    worker.addEventListener("error", (e: Event) => fail(`o Worker caiu: ${(e as ErrorEvent).message || "erro"}`));

    const poll = setInterval(() => {
        if (source.readyState !== "live") return;
        if (unanswered >= COPY_UNANSWERED_POLLS) {
            fail(`o Worker não respondeu a ${unanswered} pedidos seguidos`);
            return;
        }
        unanswered++;
        worker.postMessage({ op: "stats" });
    }, POLL_MS);

    function cleanup() {
        if (stopped) return;
        stopped = true;
        clearInterval(poll);
        holder?.close();
        for (const r of pending.splice(0)) r(last);
        worker.postMessage({ op: "stop" });
        // o Worker fecha os quadros e o gerador; depois disso, termina de vez
        setTimeout(terminate, 1000);
    }

    return {
        track,
        multiple,
        outputSize: () => out,
        onSize(cb) {
            sizeCb = cb;
        },
        stats: () => new Promise(resolve => {
            if (stopped) return resolve(last);
            pending.push(resolve);
            worker.postMessage({ op: "stats" });
        }),
        onFail(cb) {
            if (failed) cb(failed);
            else failCb = cb;
        },
        outputFlat: () => !stopped && (unanswered > 1 || !!flow?.idle),
        stop() {
            cleanup();
            track.stop();
        }
    };
}
