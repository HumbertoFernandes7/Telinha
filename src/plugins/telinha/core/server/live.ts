/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Transmitir pelo servidor (protocol.ts, passo 12): abre o programa (telinha-live.exe), combina a live com o servidor e liga
// um no outro. No ar: o sinal de vida, a oferta de cada amigo e o aviso de quem transmite. Sala, aprovacao, expulsao e som
// continuam na conexao direta (core/streaming.ts).
//
// Nunca metade de uma live: o que falhar no caminho fecha o programa E a live do servidor (ProgramLive.stop). Se um dos dois
// avisos se perder, cada lado encerra sozinho em 15 s: o programa sem quem o leia ou sem servidor, o servidor sem mensagem
// nossa ou sem programa.
//
// Caiu no ar (o servidor reiniciou ou sumiu, ou o programa morreu): reconecta (ProgramLive.reopen). Abre tudo de novo com o
// mesmo `live`; a presenca, o som e a lista de quem assiste ficam como estao.
//
// Com a "Captura pelo programa do Telinha", quem nao cabe no servidor recebe direto deste PC, com a imagem do mesmo programa
// (goDirect). O servidor caiu: um programa so com as imagens atende essas pessoas ate ele voltar (openImages); nao voltou, a live
// segue assim para todos (loseServer).

import { ScreenAudioHelperError, startScreenAudioCapture } from "@plugins/telinha/core/audio/screenAudio";
import { type LocalCapture, peerLabel, publish, rt, setLastError } from "@plugins/telinha/core/context";
import type { EvenTrack } from "@plugins/telinha/core/evenTrack";
import { errorText, log, logThrottled } from "@plugins/telinha/core/log";
import { getNative } from "@plugins/telinha/core/nativeApi";
import { programCaptureProblem, programGpuServes, refuseProgramCapture } from "@plugins/telinha/core/programCapture";
import { startProgramTrack } from "@plugins/telinha/core/programTrack";
import { splitQuality } from "@plugins/telinha/core/quality/choice";
import { onScreenAudioHelperProblem } from "@plugins/telinha/core/screenAudioChromium";
import { repairOptional } from "@plugins/telinha/core/update";
import { type ServerErrorReason, type ServerViewerMessage, STREAM_KIND_AUDIO, type WatchReplyMessage } from "@plugins/telinha/protocol";
import { settings } from "@plugins/telinha/settings";
import type { CaptureSource, PeerId, Quality } from "@plugins/telinha/types";

import { openServerLink, programProblem, SERVER_START_ERRORS, serverSendSupported, serverStartError } from "./availability";
import { PROJECT_SERVER } from "./flags";
import { SERVER_KBPS } from "./rates";
import { LIVE_HELPER, type LiveEvent, ServerError, type ServerLink, type ServerLive, type ServerMotivo, type ServerNotice, type ServerOffer, type ServerReply, type StartLiveOptions } from "./types";
import { setServerHandlers } from "./wire";

/** de abrir o programa ate desistir */
const START_MS = 12_000;
/** do "connect" ate o programa falar com o servidor */
const CONNECT_MS = 5000;
/** o programa conta os numeros dele 1 vez por segundo: a leitura volta antes disto e serve de relogio */
const READ_MS = 1000;
const ALIVE_MS = 2000;
/** o servidor encerra a live de quem ficou este tempo sem falar com ele */
const SILENCE_MS = 15_000;
/** segundos de leitura numa linha do log e no aviso de quadros */
const WINDOW = 10;
/** quadros por segundo da captura abaixo disto: a tela esta parada, e o programa so repete a ultima imagem */
const STILL_FPS = 5;
/** o encoder levando mais que isto por quadro nao chega a 60 por segundo */
const SLOW_ENCODE_MS = 16;
/** reconectando: por quanto tempo insiste, e a espera depois de cada tentativa (a ultima se repete) */
const REOPEN_MS = 120_000;
const REOPEN_WAIT_MS = [1000, 2000, 5000];
/** reconectando: quanto o servidor tem para responder antes de o programa so com as imagens abrir */
const ASK_FIRST_MS = 500;
/** o programa que falha mais que isto em CRASH_WINDOW_MS nao e reaberto */
const MAX_CRASHES = 2;
const CRASH_WINDOW_MS = 60_000;

/** De quem e a culpa: "server" = o servidor sumiu ou esta sem live; "taken" = ele esta com a live de outro. */
type Fault = "server" | "taken" | "program" | "source";

const SERVER_ENDED_TEXT = "O servidor da live parou de responder e a transmissão parou. Transmita de novo e escolha \"Direto do meu PC\".";
const ENDED_TEXT: Record<Fault | "late", string | null> = {
    server: SERVER_ENDED_TEXT,
    taken: SERVER_ENDED_TEXT,
    late: "O servidor da live não voltou em 2 minutos e a transmissão parou. Transmita de novo e escolha \"Direto do meu PC\".",
    program: "O programa da live parou e a transmissão parou. Transmita de novo e escolha \"Direto do meu PC\".",
    source: null
};
const RETRYING_TEXT = "A conexão com o servidor caiu. Tentando de novo…";
const REOPENING_TEXT = "Reconectando ao servidor da live…";

const REFUSED_OFFER: Partial<Record<ServerMotivo, ServerErrorReason>> = { cheio: "full", semBanda: "full", codec: "codec", semResposta: "wait", muitosPedidos: "wait" };
const LEFT_OUT = {
    old: "o Telinha de lá é antigo. Reiniciar o Discord atualiza.",
    codec: "a placa de vídeo de lá não abre H.265. Para incluir, transmita \"Direto do meu PC\".",
    full: "o servidor da live está cheio."
};

export interface ServerLiveRequest {
    source: CaptureSource;
    kind: "screen" | "window";
    quality: Quality;
    withAudio: boolean;
    /** desiste no meio da abertura; o motivo do abort e o texto do erro */
    signal: AbortSignal;
}

export type StartedServerLive = Omit<LocalCapture, "access" | "password">;

export interface ServerLiveHooks {
    /** no ar: poe no rt.local na hora, porque o programa pode acabar no instante seguinte. `notice`: aviso para a barra */
    started(local: StartedServerLive, notice: string | null): void;
    /** resposta ao pedido para assistir */
    reply(peerId: PeerId, message: WatchReplyMessage): void;
    /** tira da live quem nao vai conseguir assistir */
    remove(peerId: PeerId, reason: string): void;
    /** a imagem do programa para quem vai receber direto: ligou, ou trocou a que parou; null = ninguem mais precisa dela */
    images(even: EvenTrack | null): void;
    /** manda direto deste PC a quem nao coube no servidor; `images` ja trouxe a imagem */
    direct(peerId: PeerId): void;
    /** a live acabou sozinha; `text` null = a janela ou o monitor sumiu */
    ended(reason: string, text: string | null): void;
}

type EventOf<E extends LiveEvent["ev"]> = Extract<LiveEvent, { ev: E; }>;

/** Erro da abertura que ja e o texto para a tela. */
class StartError extends Error {
    constructor(text: string, readonly fault: Fault = "server") {
        super(text);
    }
}

/** para o "Copiar diagnóstico" */
let lastProgram = "não abriu nesta partida";
let lastReading = "nenhuma";

/** Abre a live pelo servidor e a entrega em hooks.started. Rejeita com a frase pronta em pt-BR, com tudo ja fechado. */
export async function openServerLive(request: ServerLiveRequest, hooks: ServerLiveHooks): Promise<void> {
    const link = openServerLink(settings.store.liveServer, settings.store.liveServerAddress);
    if (!link) throw new Error(SERVER_START_ERRORS.noReply);
    await new ProgramLive(request, hooks, link).open();
}

const mean = (list: EventOf<"stats">[], key: "encoded" | "kbps" | "encodeMsAvg" | "loss") => list.reduce((sum, s) => sum + s[key], 0) / list.length;

class ProgramLive implements ServerLive {
    readonly live = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("");

    private readonly native = getNative();
    private readonly viewers = new Set<PeerId>();
    readonly sound = new MediaStream();
    /** o programa de agora; sem id com `running`, ele ainda esta abrindo. `running`: um objeto novo a cada programa */
    private id: number | undefined;
    private running: object | null = null;
    /** o programa de agora abre, ou abriu, so com as imagens (openImages): um objeto novo a cada vez */
    private spare: object | null = null;
    private stopped = false;
    private onAir = false;
    /** reconectando: performance.now() da ultima resposta do servidor antes da queda */
    private down: number | null = null;
    /** o servidor encerrou ou sumiu, na abertura ou de vez: outro PC pode ter assumido, e o "encerrar" derrubaria a live dele */
    private doubt = false;
    /** o servidor se foi de vez (loseServer): todos recebem direto */
    private alone = false;
    /** performance.now() das ultimas falhas do programa */
    private crashes: number[] = [];

    /** interrompe a abertura */
    private interrupt!: (e: unknown) => void;
    private failed!: Promise<never>;
    private failure: unknown = null;
    private ready: EventOf<"ready"> | null = null;
    private routes: string | null = null;
    private connected = false;
    /** confere de novo o que a abertura espera do programa */
    private check: (() => void) | null = null;

    /** o servidor tem (ou pode ter) a nossa live: falta mandar "encerrar" */
    private hosted: Promise<boolean> = Promise.resolve(false);
    /** performance.now() da ultima resposta do servidor; null = a live ainda nao comecou nele */
    private heardAt: number | null = null;
    private askedAt = 0;
    private asking = false;
    /** expulsos que o servidor ainda nao confirmou ter tirado */
    private readonly leaving = new Set<PeerId>();
    /** mandaram a oferta com a live fora do servidor: ganham outro convite a cada tentativa, para nao desistirem */
    private readonly waiting = new Set<PeerId>();
    /** o som que ainda esta entrando na conexao de cada um */
    private readonly sending = new Map<PeerId, Promise<void>>();

    /** o programa abre podendo entregar as imagens aos envios diretos (programCapture.ts) */
    private images = false;
    /** quem nao coube no servidor e recebe (ou vai receber) direto, com a ultima oferta dele. Os outros de `viewers` recebem do servidor */
    private readonly direct = new Map<PeerId, { live: string; n: number; }>();
    /** os de `direct` que so esperam a imagem */
    private readonly unsent = new Set<PeerId>();
    /** as imagens ligadas, e a vez em que estao ligando: uma so para todos */
    private even: EvenTrack | null = null;
    private turning: Promise<void> | null = null;
    /** o programa que fechou antes de elas ligarem: a leitura pode ainda nao ter dito */
    private closing: number | undefined;
    /** performance.now() de quando elas pararam sozinhas por ultimo */
    private fellAt = -Infinity;

    private gpuClass = "";
    private recent: EventOf<"stats">[] = [];
    /** os ultimos segundos com a tela em movimento */
    private moving: EventOf<"stats">[] = [];
    /** o programa nao ouve o servidor */
    private silent = false;
    /** o servidor nao respondeu ao ultimo sinal de vida */
    private unanswered = false;
    private slow: string | null = null;
    private notice: string | null = null;

    constructor(private readonly request: ServerLiveRequest, private readonly hooks: ServerLiveHooks, private readonly link: ServerLink) {
        this.begin();
        link.onNotice(n => this.onNotice(n));
    }

    // #region abrir

    async open() {
        const { source, kind, quality, withAudio, signal } = this.request;
        const cancel = () => this.fail(new StartError(signal.reason));
        signal.addEventListener("abort", cancel);
        try {
            await this.orFail(this.checkProgram());
            const problem = await this.orFail(programCaptureProblem());
            this.images = !problem;
            if (problem && settings.store.programCapture) log.info(`Captura pelo programa: não serve (${problem})`);
            // o som abre junto com o programa: depois dele, atrasaria a live
            const audio = withAudio ? this.openAudio() : null;
            const ready = await this.launch();
            // so falta o som, que tem os prazos dele
            await this.orFail(audio);
            this.assertAlive();

            this.onAir = true;
            this.hooks.started({
                stream: this.sound,
                source: { ...source },
                quality,
                info: { kind, title: source.name.slice(0, 200), hasAudio: this.hasAudio(), width: ready.w, height: ready.h, fps: ready.fps },
                startedAt: Date.now(),
                viewers: this.viewers,
                server: this
            }, this.notice);
        } catch (e) {
            this.stop();
            throw new Error(this.startErrorText(e));
        } finally {
            signal.removeEventListener("abort", cancel);
        }
    }

    /**
     * Quem veio da 0.4.19 recebeu o pacote sem o programa, e o antivirus pode apaga-lo ou mexer nele: espera o loader baixar outro.
     * Sem conserto ele nao abre, nem para voltar de uma queda: pode nao ser o nosso.
     */
    private async checkProgram() {
        const problem = await repairOptional(LIVE_HELPER);
        if (!problem) return;
        log.warn(`Programa da live: ${LIVE_HELPER} fora do lugar (${problem.reason}; atualização: ${problem.phase}${problem.gaveUp ? "; já baixado de novo antes" : ""})`);
        throw new StartError(programProblem(problem), "program");
    }

    private async openProgram(how: Pick<StartLiveOptions, "kbps" | "server" | "images">): Promise<number> {
        const { source, quality } = this.request;
        const { resolution, fps } = splitQuality(quality);
        const mine = this.running = {};
        const started = await this.native.startLive({ source: source.id, maxHeight: resolution, fps, ...how });
        // fechado enquanto abria, e ja pode haver outro
        if (this.running !== mine) throw new StartError("o programa foi fechado enquanto abria", "program");
        if (!started.ok) {
            log.warn(`Programa da live: ${started.reason}`);
            throw started.problem === "source" ? new StartError(this.noSourceText(), "source") : new StartError(SERVER_START_ERRORS[started.problem], "program");
        }
        this.id = started.id;
        void this.read(started.id);
        return started.id;
    }

    /** Abre o programa e liga ele e o servidor um no outro. */
    private async launch(): Promise<EventOf<"ready">> {
        this.assertAlive();
        const timers = [setTimeout(() => this.fail(this.routes === null ? new StartError(SERVER_START_ERRORS.failed, "program") : new StartError(SERVER_START_ERRORS.noReply)), START_MS)];
        // o canal abre junto com o programa. E o "iniciar" so sai com ele aberto: o que ficasse na fila chegaria depois de a live
        // ser parada, e derrubaria a seguinte
        const reached = this.down === null ? this.link.ask("estado") : null;
        reached?.catch(e => this.fail(e));
        try {
            const id = await this.orFail(this.openProgram({ kbps: SERVER_KBPS[this.request.quality], ...(this.images ? { images: true } : {}) }));
            const ready = await this.orFail(this.until(() => this.ready));
            const routes = await this.orFail(this.until(() => this.routes));
            lastProgram = `${ready.encoder} em ${ready.gpu}, prioridade ${ready.gpuClass}, ${ready.srcW}x${ready.srcH} → ${ready.w}x${ready.h} @ ${ready.fps} fps`;
            log.info(`Programa da live: ${lastProgram}`);

            // outro PC pode ter entrado enquanto o programa abria, e o "iniciar" derrubaria a live dele
            await this.orFail<unknown>(reached ?? this.vacate());
            const session = await this.orFail(this.register(ready, routes));
            const sent = await this.orFail(this.native.sendLive(id, {
                cmd: "connect", sid: session.sid, up: session.sobe, down: session.desce, upsalt: session.salSobe, downsalt: session.salDesce, routes: session.rotas.join(",")
            }));
            if (!sent) throw new StartError(SERVER_START_ERRORS.failed, "program");
            timers.push(setTimeout(() => this.fail(new StartError(SERVER_START_ERRORS.noReply)), CONNECT_MS));
            await this.orFail(this.until(() => this.connected || null));
            return ready;
        } finally {
            for (const timer of timers) clearTimeout(timer);
        }
    }

    /** Uma abertura nova: nada do que o programa anterior disse vale para ela. */
    private begin() {
        this.failed = new Promise<never>((_, reject) => {
            this.interrupt = reject;
        });
        this.failed.catch(() => { });
        this.failure = this.check = this.heardAt = null;
        this.connected = this.silent = this.unanswered = this.asking = false;
        this.forgetFps();
    }

    /** Falhou (ou parou) entre a ultima espera e aqui. */
    private assertAlive() {
        if (this.failure) throw this.failure;
    }

    private fail(e: unknown) {
        this.failure ??= e;
        this.interrupt(e);
    }

    private orFail<T>(work: Promise<T> | T): Promise<T> {
        return Promise.race([this.failed, work]);
    }

    private until<T>(get: () => T | null): Promise<T> {
        return new Promise(resolve => {
            this.check = () => {
                const value = get();
                if (value !== null) resolve(value);
            };
            this.check();
        });
    }

    private noSourceText() {
        return `Não achei a ${this.request.kind === "screen" ? "tela" : "janela"} escolhida. Abra o seletor de novo.`;
    }

    private startErrorText(e: unknown): string {
        if (e instanceof StartError) return e.message;
        log.warn(`A live pelo servidor não abriu: ${errorText(e)}`);
        if (e instanceof ServerError) return serverStartError(e);
        return SERVER_START_ERRORS.failed;
    }

    /** "iniciar". Sem resposta, a live pode ter comecado la: so uma recusa dispensa o "encerrar". */
    private async register(ready: EventOf<"ready">, routes: string): Promise<Extract<ServerReply, { op: "pronto"; }>> {
        this.assertAlive();
        const asked = this.link.ask("iniciar", {
            live: this.live, largura: ready.w, altura: ready.h, fps: ready.fps, kbps: ready.kbps, rotas: routes.split(",").filter(Boolean), retoma: false, ficam: []
        });
        this.hosted = asked.then(() => true, e => !(e instanceof ServerError) || e.motivo === "semResposta");
        const reply = await asked;
        if (reply.op !== "pronto") throw new ServerError("semResposta");
        this.heardAt = this.askedAt = performance.now();
        // live nova: nao ha ninguem dentro para tirar
        this.leaving.clear();
        return reply;
    }

    /** Sem som a live segue, com o aviso no log e na barra, como na tela inteira da live direta. */
    private async openAudio() {
        try {
            const { track } = await startScreenAudioCapture({
                sourceId: this.request.source.id,
                onEnded: reason => {
                    this.notice = `A transmissão continua, mas sem áudio: ${reason}.`;
                    if (this.onAir) setLastError(this.notice);
                }
            });
            if (this.stopped) track.stop();
            else this.sound.addTrack(track);
        } catch (e) {
            log.warn(`${e instanceof Error ? e.message : String(e)} Transmitindo sem áudio.`);
            if (e instanceof ScreenAudioHelperError) void onScreenAudioHelperProblem(e.helperProblem);
        }
    }

    /** O som que parou (aviso) deixa a faixa no stream, muda. */
    private hasAudio() {
        return !this.notice && this.sound.getAudioTracks().length > 0;
    }

    // #endregion

    // #region reconectar

    /** A live caiu no ar: tenta ate ela voltar, ate REOPEN_MS passar ou ate nao adiantar mais. */
    private async reopen() {
        const since = this.down!;
        for (let tries = 0; ; tries++) {
            // um programa so aceita um "connect", entao cada tentativa abre outro
            this.endTry();
            this.warn();
            let vacated = false;
            try {
                const free = this.vacate();
                // se ele responde logo, um programa a mais no meio so atrasaria a volta; senao, quem recebe direto nao espera por ele
                if (this.direct.size && !this.spare) {
                    const slow = await this.orFail(Promise.race([free.then(() => false), this.native.waitLive(ASK_FIRST_MS).then(() => true)]));
                    if (slow) void this.openImages();
                }
                await this.orFail(free);
                vacated = true;
                await this.orFail(this.checkProgram());
                this.closeProgram();
                await this.launch();
                this.assertAlive();
                break;
            } catch (e) {
                if (this.stopped) return;
                const fault = e instanceof StartError ? e.fault : e instanceof ServerError ? "server" : "program";
                // so o comeco: o resto da frase da abertura manda clicar em Transmitir
                const [text] = errorText(e).split(". ");
                logThrottled("live-reopen", "warn", `Live pelo servidor: tentativa ${tries + 1} de voltar falhou: ${text}`, 30_000);
                if (fault === "taken") return this.loseServer(text, ENDED_TEXT.taken);
                if (this.isFinal(fault)) return this.hooks.ended(text, ENDED_TEXT[fault]);
                if (performance.now() - since >= REOPEN_MS) return this.loseServer(`o servidor da live não voltou em ${REOPEN_MS / 1000} s`, ENDED_TEXT.late);
            }
            this.endTry();
            if (this.direct.size && !this.spare) void this.openImages();
            this.invite(this.waiting);
            this.waiting.clear();
            if (vacated) await this.release().catch(() => { });
            // no processo principal: o Chromium atrasa os temporizadores daqui com a janela escondida atras do jogo
            await this.native.waitLive(Math.min(REOPEN_WAIT_MS[Math.min(tries, REOPEN_WAIT_MS.length - 1)], since + REOPEN_MS - performance.now()));
            if (this.stopped) return;
        }
        this.down = null;
        this.waiting.clear();
        this.invite(this.served());
        this.warn();
        log.info(`Live pelo servidor: voltou depois de ${Math.round((performance.now() - since) / 1000)} s`);
    }

    /** Nada da tentativa anterior fica, fora o programa so com as imagens, enquanto alguem recebe direto. */
    private endTry() {
        if (this.spare && this.direct.size) return;
        this.closeProgram();
        this.begin();
    }

    /** Sem o servidor: o programa so com as imagens, para quem recebe direto continuar vendo. Ele morreu: `end` abre outro. */
    private async openImages() {
        // parou entre a ultima espera e aqui
        if (this.stopped) return;
        this.closeProgram();
        const mine = this.spare = {};
        try {
            await this.checkProgram();
            if (this.spare !== mine) return;
            await this.openProgram({ server: false, images: true });
            log.info("Programa da live: aberto só com as imagens, para quem recebe direto deste PC");
        } catch (e) {
            if (this.spare === mine) this.end(errorText(e), e instanceof StartError ? e.fault : "program");
        }
    }

    /** O servidor nao volta para esta live. Com a captura pelo programa ela segue, e todos recebem direto deste PC; sem, acaba aqui. */
    private loseServer(why: string, text: string | null) {
        if (!this.images) return this.hooks.ended(why, text);
        log.warn(`Live pelo servidor: ${why}; a live segue direto deste PC para todos`);
        const served = this.served();
        this.alone = this.doubt = true;
        this.down = null;
        this.leaveServer();
        if (!this.spare) {
            this.begin();
            void this.openImages();
        }
        for (const peerId of served) void this.goDirect(peerId);
        this.warn();
    }

    /** Quem recebe a imagem do servidor. */
    private served() {
        return [...this.viewers].filter(peerId => !this.direct.has(peerId));
    }

    /**
     * O servidor esta la e sem live? So entao o programa abre: abrir um a cada tentativa pesaria no jogo a toa. A nossa live
     * que ficou presa nele sai antes; a de outro encerra a nossa.
     */
    private async vacate() {
        const reply = await this.link.ask("estado");
        if (reply.op !== "estado") throw new ServerError("semResposta");
        if (reply.live === this.live) await this.link.ask("encerrar", { live: this.live });
        this.hosted = Promise.resolve(false);
        if (reply.live && reply.live !== this.live) throw new StartError("o servidor está com outra live", "taken");
    }

    /** Conta a falha do programa, se foi dele. true = nao adianta (ou nao pode) reabrir. */
    private isFinal(fault: Fault): boolean {
        if (fault !== "program") return fault === "source";
        const now = performance.now();
        this.crashes = [...this.crashes.filter(at => now - at < CRASH_WINDOW_MS), now];
        return this.crashes.length > MAX_CRASHES;
    }

    // #endregion

    // #region programa

    /** Cada leitura chama a proxima sem temporizador, que o Chromium atrasa com a janela escondida (15 s sem ler encerram o programa). */
    private async read(id: number) {
        try {
            while (this.id === id) {
                const { events, ended } = await this.native.readLive(id, READ_MS);
                for (const event of events) {
                    // este programa ja foi fechado, e o que ele diz nao e do proximo
                    if (this.id !== id) return;
                    this.onEvent(event);
                }
                if (this.id !== id) return;
                this.check?.();
                if (ended) return this.end("o programa fechou sozinho", "program");
                this.beat();
            }
        } catch (e) {
            if (this.id !== id) return;
            // tambem um evento torto: sem este laco, ninguem mais veria o fim do programa nem o do servidor
            log.warn(`Programa da live: falha ao ler (${errorText(e)})`);
            this.end("falha ao ler o programa", "program");
        }
    }

    private onEvent(e: LiveEvent) {
        switch (e.ev) {
            case "ready":
                this.ready = e;
                this.gpuClass = e.gpuClass;
                this.images &&= programGpuServes(e.gpu);
                // sem esperar o servidor: a imagem de quem recebe direto esta parada desde o programa anterior
                if (this.direct.size) void this.feedDirect();
                break;
            case "routes":
                this.routes = e.list;
                break;
            case "net":
                if (e.state === "connected") this.connected = true;
                this.silent = e.state !== "connected" && e.state !== "back";
                log.info(`Programa da live: rede ${e.state}`);
                this.forgetFps();
                this.warn();
                break;
            case "stats":
                this.onStats(e);
                break;
            case "error":
                log.warn(`Programa da live: erro em ${e.stage} (${e.hr}): ${e.text}`);
                // "command": uma linha nossa recusada, e ele segue. Ao abrir, essa linha e o "connect", ou o pedido das imagens, que
                // ja responde a quem o fez
                if (e.stage !== "command" || !(this.connected || e.text.startsWith("images"))) this.end(`erro do programa em ${e.stage}`, "program");
                break;
            case "end":
                this.end(`o programa encerrou: ${e.reason}`, e.reason === "source-closed" ? "source" : e.reason.startsWith("server-") ? "server" : "program");
                break;
        }
    }

    private onStats(s: EventOf<"stats">) {
        if (s.gpuClass !== this.gpuClass) {
            log.info(`Programa da live: prioridade na placa de vídeo ${this.gpuClass} → ${s.gpuClass}`);
            this.gpuClass = s.gpuClass;
        }
        // sem falar com o servidor ele nao codifica
        if (!this.connected || this.silent) return;
        this.recent.push(s);
        if (this.recent.length === WINDOW) {
            lastReading = `${Math.round(mean(this.recent, "encoded"))} fps, ${Math.round(mean(this.recent, "kbps"))} kbps, ${mean(this.recent, "encodeMsAvg").toFixed(1)} ms por quadro, `
                + `rede ${s.rtt} ms, perda ${mean(this.recent, "loss").toFixed(1)}%, ${s.viewers} recebendo`;
            log.info(`Live pelo servidor: ${lastReading}`);
            this.recent = [];
        }
        if (s.captured < STILL_FPS) return;
        this.moving.push(s);
        if (this.moving.length > WINDOW) this.moving.shift();
        this.slow = this.moving.length === WINDOW ? this.slowText(this.ready!.fps) : null;
        this.warn();
    }

    /** Contra os quadros PEDIDOS: com a placa cheia a captura tambem cai, e comparar com ela esconderia o problema. */
    private slowText(wanted: number): string | null {
        const fps = mean(this.moving, "encoded");
        if (fps >= wanted * 0.75) return null;
        const text = `A live está saindo a ${Math.round(fps)} de ${wanted} quadros por segundo`;
        return mean(this.moving, "encodeMsAvg") > SLOW_ENCODE_MS ? `${text}: a placa de vídeo está cheia.` : `${text}.`;
    }

    private forgetFps() {
        this.recent = [];
        this.moving = [];
        this.slow = null;
    }

    // #endregion

    // #region servidor

    /** O sinal de vida, no ritmo das leituras do programa. A resposta diz se a live ainda e nossa. */
    private beat() {
        if (this.heardAt === null) return;
        const now = performance.now();
        if (now - this.heardAt > SILENCE_MS) return this.end(`o servidor não respondeu por ${SILENCE_MS / 1000} s`, "server");
        if (this.asking || now - this.askedAt < ALIVE_MS) return;
        this.asking = true;
        this.askedAt = now;
        for (const peerId of this.leaving) void this.take(peerId);
        const { id } = this;
        void this.link.ask("estado").then(reply => {
            if (this.id !== id || reply.op !== "estado" || reply.live === this.live) return true;
            // nao ha mais o que encerrar la: a live que estiver nele e de outro
            this.hosted = Promise.resolve(false);
            if (reply.live) this.end("o servidor está com outra live", "taken");
            else this.end("o servidor não tem mais esta live", "server");
            return true;
        }, e => e instanceof ServerError && e.motivo !== "semResposta").then(answered => {
            // resposta de antes da queda: nao diz nada da live de agora
            if (this.id !== id) return;
            this.asking = false;
            this.unanswered = !answered;
            if (answered) this.heardAt = performance.now();
            this.warn();
        });
    }

    /** So para o log: se a live acabou, o "estado" diz, na mesma resposta. */
    private onNotice(n: ServerNotice) {
        if (n.que === "encerrada") log.warn(`Servidor da live: live encerrada (${n.motivo})`);
        else if (n.que === "amigoEntrou") log.info(`${peerLabel(n.amigo)} está recebendo a live pelo servidor`);
        else if (n.que === "amigoSaiu") log.info(`${peerLabel(n.amigo)} parou de receber a live pelo servidor (${n.motivo})`);
    }

    private warn() {
        const text = this.down !== null ? REOPENING_TEXT : this.silent || this.unanswered ? RETRYING_TEXT : this.slow;
        const { local } = rt;
        if (local?.server !== this || (local.captureWarning ?? null) === text) return;
        local.captureWarning = text;
        publish();
    }

    /** O programa ou o servidor acabou. Abrindo (ou reabrindo), e a abertura que falhou. O so com as imagens reabre sozinho. */
    private end(reason: string, fault: Fault) {
        if (this.stopped) return;
        if (!this.spare && (!this.onAir || this.down !== null)) {
            if (fault === "server") this.doubt = true;
            log.warn(`A live pelo servidor não abriu: ${reason}`);
            this.fail(new StartError({ server: SERVER_START_ERRORS.noReply, taken: SERVER_START_ERRORS.noReply, program: SERVER_START_ERRORS.failed, source: this.noSourceText() }[fault], fault));
            return;
        }
        if (fault === "taken") return this.loseServer(reason, ENDED_TEXT.taken);
        if (this.isFinal(fault)) return this.hooks.ended(reason, ENDED_TEXT[fault]);
        if (this.spare) {
            log.warn(`Programa da live, só com as imagens: ${reason}; abrindo outro`);
            void this.openImages();
            return;
        }
        log.warn(`Live pelo servidor: ${reason}; reconectando`);
        this.down = this.heardAt!;
        this.reopen().catch(e => {
            if (this.stopped) return;
            // sem este laco, a live ficaria no ar sem ninguem cuidando dela
            log.warn(`Live pelo servidor: falha ao reconectar (${errorText(e)})`);
            this.hooks.ended("falha ao reconectar", ENDED_TEXT.server);
        });
    }

    /** Tira a nossa live do servidor. Se outro PC pode ter assumido (reconectando, ou o servidor encerrou na abertura), so a nossa. */
    private async release() {
        if (!await this.hosted) return;
        if (this.down !== null || this.doubt) {
            const reply = await this.link.ask("estado");
            if (reply.op !== "estado" || reply.live !== this.live) return;
        }
        await this.link.ask("encerrar", { live: this.live });
    }

    private leaveServer() {
        void this.release().catch(() => { }).then(() => this.link.close());
    }

    private closeProgram() {
        this.spare = null;
        if (!this.running) return;
        this.running = null;
        this.ready = this.routes = null;
        // as imagens eram dele
        this.even?.stop();
        this.even = null;
        // sem id ele ainda esta abrindo: para o que houver
        this.native.stopLive(this.id).catch(() => { });
        this.id = undefined;
    }

    stop() {
        if (this.stopped) return;
        this.stopped = true;
        // a reabertura em andamento para aqui
        this.fail(new StartError("a live foi parada"));
        this.leaveServer();
        this.closeProgram();
        for (const t of this.sound.getTracks()) t.stop();
    }

    // #endregion

    // #region amigos

    addViewer(peerId: PeerId) {
        if (this.alone) {
            this.viewers.add(peerId);
            void this.goDirect(peerId);
            publish();
            return;
        }
        const caps = rt.peers.get(peerId)?.presence?.caps;
        if (caps?.hwDecode?.h265 !== true) {
            // so quem tem caps.server conhece o "noh265"
            this.hooks.reply(peerId, { op: "denied", reason: caps?.server ? "noh265" : "nogpu" });
            return this.leftOut(peerId, LEFT_OUT.codec);
        }
        if (!caps.server) {
            this.hooks.reply(peerId, { op: "denied", reason: "nogpu" });
            return this.leftOut(peerId, LEFT_OUT.old);
        }
        this.leaving.delete(peerId);
        this.viewers.add(peerId);
        log.info(`Mandando ${peerLabel(peerId)} para o servidor da live`);
        this.invite([peerId]);
        if (this.hasAudio()) this.sendAudio(peerId);
        publish();
    }

    /** "A live vai pelo servidor". Repetido, cada um manda uma oferta nova na hora (watch.ts → again). */
    private invite(peers: Iterable<PeerId>) {
        for (const peerId of peers) this.hooks.reply(peerId, { op: "server", live: this.live, audio: this.hasAudio() });
    }

    private sendAudio(peerId: PeerId) {
        const { room } = rt;
        const sending: Promise<void> = Promise.all(room!.addStream(this.sound, { target: peerId, metadata: { kind: STREAM_KIND_AUDIO } })).then(() => {
            // saiu enquanto o som era preparado: o removeStream da saida veio antes dele
            if (!this.viewers.has(peerId)) room!.removeStream(this.sound, { target: peerId });
        }).catch(e => log.warn(`Falha ao mandar o som para ${peerLabel(peerId)}: ${errorText(e)}`)).then(() => {
            // saiu e voltou: a entrada ja e do som seguinte
            if (this.sending.get(peerId) === sending) this.sending.delete(peerId);
        });
        this.sending.set(peerId, sending);
    }

    private leftOut(peerId: PeerId, why: string) {
        const p = rt.peers.get(peerId);
        log.warn(`${peerLabel(peerId)} ficou de fora da live pelo servidor: ${why}`);
        setLastError(`${p?.presence?.username ?? p?.hello?.username ?? "Um amigo"} ficou de fora: ${why}`);
    }

    dropViewer(peerId: PeerId) {
        this.waiting.delete(peerId);
        this.unsent.delete(peerId);
        this.leaving.add(peerId);
        void this.take(peerId);
        if (!this.direct.delete(peerId) || this.direct.size) return;
        this.even?.stop();
        this.even = null;
        this.hooks.images(null);
    }

    /** Sem resposta, o sinal de vida pede de novo: um expulso nao pode continuar vendo. */
    private async take(peerId: PeerId) {
        try {
            await this.link.ask("tirar", { live: this.live, amigo: peerId });
        } catch (e) {
            if (e instanceof ServerError && e.motivo === "semResposta") return;
        }
        this.leaving.delete(peerId);
    }

    onOffer(peerId: PeerId, offer: ServerOffer) {
        const direct = this.direct.get(peerId);
        // ele ja vai direto: a oferta nao vai a lugar nenhum
        if (direct) direct.n = offer.n;
        else if (this.down !== null) this.waiting.add(peerId);
        else void this.join(peerId, offer);
    }

    private async join(peerId: PeerId, { live, n, sdp }: ServerOffer) {
        let answer: ServerViewerMessage;
        let reason: ServerErrorReason | null = null;
        try {
            const reply = await this.link.ask("entrar", { live, amigo: peerId, quem: rt.peers.get(peerId)?.hello?.discordUserId, oferta: sdp });
            if (reply.op !== "entrou") throw new ServerError("semResposta");
            answer = { op: "answer", live, n, sdp: reply.resposta };
        } catch (e) {
            reason = e instanceof ServerError && REFUSED_OFFER[e.motivo] || "server";
            answer = { op: "error", live, n, reason };
        }
        if (this.stopped) return;
        // saiu ou foi expulso enquanto entrava
        if (!this.viewers.has(peerId)) return this.dropViewer(peerId);
        if (this.direct.has(peerId)) {
            if (reason) return;
            // a resposta de uma oferta de antes de ele ir direto: o lugar que ela pegou la fica livre
            this.leaving.add(peerId);
            return this.take(peerId);
        }
        if (reason === "full" && this.images) return this.goDirect(peerId, { live, n });
        this.answer(peerId, answer);
        if (!reason) return;
        log.warn(`O servidor da live não aceitou ${peerLabel(peerId)} (${reason})`);
        if (reason === "full" || reason === "codec") this.turnAway(peerId, reason);
    }

    private answer(peerId: PeerId, message: ServerViewerMessage) {
        rt.serverAction?.send(message, { target: peerId }).catch(e => log.warn(`Falha ao responder ${peerLabel(peerId)}: ${errorText(e)}`));
    }

    /** Ele nao tenta de novo sozinho. */
    private turnAway(peerId: PeerId, reason: "full" | "codec") {
        this.hooks.remove(peerId, "o servidor da live não aceitou");
        this.leftOut(peerId, LEFT_OUT[reason]);
    }

    /**
     * O servidor lotou, ou se foi: este amigo recebe direto deste PC ate sair, mesmo que abra vaga. Nenhum dos dois lados precisa
     * saber. `offer`: a ultima oferta dele ao servidor.
     */
    private async goDirect(peerId: PeerId, offer = { live: this.live, n: 0 }) {
        this.direct.set(peerId, offer);
        this.waiting.delete(peerId);
        log.info(`${this.alone ? "Sem o servidor da live" : "O servidor da live está cheio"}: ${peerLabel(peerId)} vai receber direto deste PC`);
        // ele desiste 20 s depois da oferta (watch.ts), e ligar as imagens pode levar 8: o convite repetido recomeca a conta
        if (!this.even) this.invite([peerId]);
        // o som que ainda esta entrando escaparia de quem o tira (hooks.direct)
        await this.sending.get(peerId);
        if (this.direct.get(peerId) !== offer) return;
        this.unsent.add(peerId);
        await this.feedDirect();
    }

    /** As imagens para quem recebe direto. Nao ligam neste PC: o "cheio" de sempre para todos ou, sem o servidor, o fim da live. */
    private async feedDirect() {
        // de novo se o programa fechou enquanto ligavam, e ja ha outro
        while (this.id !== undefined && this.id !== this.closing && this.ready && this.images && !this.even && this.direct.size) {
            this.turning ??= this.startImages(this.id).finally(() => {
                this.turning = null;
            });
            await this.turning;
        }
        if (this.stopped) return;
        if (this.even) {
            for (const peerId of this.unsent) {
                this.unsent.delete(peerId);
                this.hooks.direct(peerId);
            }
            return;
        }
        // elas vem com o programa, que ainda abre, ou com o proximo
        if (this.images) return;
        if (this.alone) return this.hooks.ended("as imagens do programa pararam", ENDED_TEXT.program);
        for (const [peerId, { live, n }] of [...this.direct]) {
            this.answer(peerId, { op: "error", live, n, reason: "full" });
            this.turnAway(peerId, "full");
        }
    }

    private async startImages(id: number) {
        const even = await startProgramTrack(id);
        // o programa fechou enquanto ligava, o que nao diz nada deste PC: elas ligam no proximo
        if (even === "closed") return void (this.closing = id);
        if (this.id !== id) return even?.stop();
        if (!even) {
            this.images = false;
            refuseProgramCapture("as imagens do programa não ligaram");
        } else if (!this.direct.size) even.stop();
        else {
            this.even = even;
            this.hooks.images(even);
            even.onFail(() => this.onImagesEnd());
        }
    }

    /** As imagens pararam com o programa no ar: liga de novo uma vez. Parar outra vez logo em seguida e nao ter voltado. */
    private onImagesEnd() {
        const now = performance.now();
        if (now - this.fellAt < CRASH_WINDOW_MS) this.images = false;
        this.fellAt = now;
        this.even = null;
        void this.feedDirect();
    }

    // #endregion
}

setServerHandlers({ host: (peerId, offer) => rt.local?.server?.onOffer(peerId, offer) });

/** Para o "Copiar diagnóstico"; vazio onde a live pelo servidor nao existe. */
export function serverLiveDiagnostics(): string {
    if (!serverSendSupported()) return "";
    const { liveServer, liveServerAddress } = settings.store;
    return `\nlive pelo servidor: opção ${liveServer ? "ligada" : "desligada"}; endereço preenchido: ${liveServerAddress ? "sim" : PROJECT_SERVER ? "não (vale o do Telinha)" : "não"}; programa: ${lastProgram}; última leitura: ${lastReading}`;
}
