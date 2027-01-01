/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Transmitir pelo servidor (core/server/live.ts dentro de core/streaming.ts): o programa da live e o servidor sao falsos, o
// resto do nucleo roda de verdade, como em streaming.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/streaming.server.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { approveViewer, changeStreamQuality, kickViewer, startStreaming, stopStreaming } from "@plugins/telinha/actions";
import { rt } from "@plugins/telinha/core/context";
import { getLocalCertificate } from "@plugins/telinha/core/identity/certificate";
import { maskPrivate } from "@plugins/telinha/core/log";
import { resetScreenAudioChromiumForTests } from "@plugins/telinha/core/screenAudioChromium";
import { SERVER_START_ERRORS, setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { openChannelLink, setRendezvous } from "@plugins/telinha/core/server/channel";
import { openTunnelLink } from "@plugins/telinha/core/server/link";
import { serverLiveDiagnostics } from "@plugins/telinha/core/server/live";
import type { LiveEvent } from "@plugins/telinha/core/server/types";
import type { OptionalMissing, UpdatePhase } from "@plugins/telinha/core/update";
import { ACTION_SERVER, buildHello, PROTOCOL_VERSION, STREAM_KIND_AUDIO } from "@plugins/telinha/protocol";
import { getEventLog, getState } from "@plugins/telinha/store";
import type { StreamOptions } from "@plugins/telinha/types";
import { installWebAudio } from "@test/fakes/audio";
import { eventually } from "@test/fakes/clock";
import { dataStoreData, FRIEND_ID, makeUser, ME_ID, OTHER_ID, pluginSettings, UserStore } from "@test/fakes/vencord";
import { FakeRTCPeerConnection } from "@test/fakes/webrtc";
import { cipherDone } from "@test/helpers/cipher";
import { envelope, FakeLiveRelay } from "@test/helpers/live-relay";
import {
    createRig, destroyRig, enterCall, leaveCall, logMark, removalsFrom, repliesTo, screenOptions, seconds, setMembers, type StreamingRig, streamsTo, turns, windowOptions
} from "@test/helpers/wpb-streaming";

type EventOf<E extends LiveEvent["ev"]> = Extract<LiveEvent, { ev: E; }>;

const TOKEN = "segredo-do-tunel";
const KEYS = { sobe: "c29iZS1zZWNyZXRh", desce: "ZGVzY2Utc2VjcmV0YQ", salSobe: "c2FsLXNvYmU", salDesce: "c2FsLWRlc2Nl" };
const ROUTES = "192.168.0.7:50123,203.0.113.9:50123";
const SERVER_ROUTE = "203.0.113.50:443";
const SERVER_ENDED = "O servidor da live parou de responder e a transmissão parou. Transmita de novo e escolha \"Direto do meu PC\".";
const PROGRAM_ENDED = "O programa da live parou e a transmissão parou. Transmita de novo e escolha \"Direto do meu PC\".";
const SOURCE_ENDED = "A transmissão parou: a janela foi fechada ou a captura foi interrompida.";
const LATE_ENDED = "O servidor da live não voltou em 2 minutos e a transmissão parou. Transmita de novo e escolha \"Direto do meu PC\".";
const RETRYING = "A conexão com o servidor caiu. Tentando de novo…";
const REOPENING = "Reconectando ao servidor da live…";
const OTHER_LIVE = "fedcba9876543210";
const DIRECT = " Clique em Transmitir para mandar direto do seu PC.";

const ready = (over: Partial<EventOf<"ready">> = {}): LiveEvent => ({
    ev: "ready", gpu: "AMD Radeon RX 7800 XT", encoder: "AMDh265Encoder", encoderRefused: "", srcW: 2560, srcH: 1440, w: 1920, h: 1080,
    fps: 60, kbps: 12_000, monitorHz: 180, borderOff: 1, throttled: 1, gpuClass: "high", ...over
});
const routes: LiveEvent = { ev: "routes", list: ROUTES };
const net = (state: EventOf<"net">["state"]): LiveEvent => ({ ev: "net", state });
const ended = (reason: EventOf<"end">["reason"]): LiveEvent => ({ ev: "end", reason });
const stats = (over: Partial<EventOf<"stats">> = {}): LiveEvent => ({
    ev: "stats", t: 1, captured: 60, encoded: 60, skipped: 0, msAvg: 5, msP95: 7, arriveMsAvg: 1, encodeMsAvg: 4, gapMsMax: 20, kbps: 11_900, keys: 0,
    w: 1920, h: 1080, loss: 0, rtt: 21, resent: 0, viewers: 1, cap: 12_000, idleMs: 0, gpuClass: "high", ...over
});

/**
 * O telinha-live.exe por tras dos natives: `say` e o que ele escreve. A leitura volta com o que houver, ou vazia no prazo.
 * Um por vez, como em liveMain.ts: cada abertura tem um id (5, 6, 7...), e os de um programa anterior nao valem mais.
 */
class FakeProgram {
    readonly started: any[] = [];
    readonly sent: any[] = [];
    readonly stops: unknown[] = [];
    readonly waits: number[] = [];
    /** o que ele diz ao abrir (null = morre ali mesmo) e ao receber o "connect" */
    opening: LiveEvent[] | null = [ready(), routes];
    connecting: LiveEvent[] = [net("connected")];
    startImpl: () => unknown = () => ({ ok: true, id: this.id, pid: 4321 });
    private id = 4;
    /** o relogio do processo principal: nao atrasa quando um teste atrasa o do plugin */
    private readonly mainTimeout = globalThis.setTimeout;
    private queue: LiveEvent[] = [];
    private over = false;
    private wake: (() => void) | null = null;

    say(...events: LiveEvent[]) {
        this.queue.push(...events);
        this.wake?.();
    }

    die() {
        this.over = true;
        this.wake?.();
    }

    natives() {
        return {
            startLive: async (opts: unknown) => {
                this.started.push(opts);
                this.id++;
                this.queue = [];
                this.over = false;
                const result = await this.startImpl();
                if (this.opening) this.say(...this.opening);
                else this.die();
                return result;
            },
            readLive: async (id: number, maxWaitMs: number) => {
                if (id !== this.id) return { events: [], ended: true };
                if (!this.queue.length && !this.over) {
                    const { mainTimeout } = this;
                    await new Promise<void>(resolve => {
                        const timer = mainTimeout(resolve, maxWaitMs);
                        this.wake = () => {
                            clearTimeout(timer);
                            resolve();
                        };
                    });
                }
                return { events: this.queue.splice(0), ended: this.over };
            },
            waitLive: async (ms: number) => {
                this.waits.push(ms);
                const { mainTimeout } = this;
                await new Promise<void>(resolve => void mainTimeout(resolve, ms));
            },
            sendLive: async (_id: number, command: unknown) => {
                this.sent.push(command);
                this.say(...this.connecting);
                return true;
            },
            stopLive: async (id?: number) => {
                this.stops.push(id);
                if (id === undefined || id === this.id) this.die();
            }
        };
    }
}

/** O servidor atras do tunel. `live`: a que esta nele agora. */
class FakeServer {
    readonly asked: any[] = [];
    live = "";
    /**
     * responde no lugar do normal: um motivo de recusa, "mudo" (nao responde), "fora" (nao ha servidor: falha na hora) ou
     * "perdida" (atende, e a resposta nao chega)
     */
    refuse: Record<string, string | undefined> = {};
    /** o pedido e atendido, mas a resposta vem com este op e mais nada */
    instead: Record<string, string | undefined> = {};
    notices: unknown[] = [];

    async call(port: number, token: string, body: string) {
        assert.deepEqual([port, token], [8787, TOKEN]);
        const request = JSON.parse(body);
        this.asked.push(request);
        const reason = this.refuse[request.op] ?? this.refuse.todos;
        if (reason === "mudo") return new Promise<never>(() => { });
        if (reason === "fora") throw new Error("o servidor da live não respondeu (ECONNREFUSED)");
        const other = this.instead[request.op];
        const reply = (fields: object) => ({ status: 200, body: JSON.stringify({ v: 1, n: request.n, avisos: this.notices.splice(0), ...(other ? { op: other } : fields) }) });
        if (reason && reason !== "perdida") return reply({ op: "erro", motivo: reason });
        // pedido de uma live que nao e a de agora
        if (["entrar", "tirar", "encerrar"].includes(request.op) && request.live !== this.live) return reply({ op: "erro", motivo: "semLive" });
        switch (request.op) {
            case "iniciar":
                this.live = request.live;
                if (reason) return new Promise<never>(() => { });
                return reply({ op: "pronto", rotas: [SERVER_ROUTE], sid: 77, ...KEYS, tetoKbps: 20_000, maxAmigos: 5 });
            case "estado": return reply({ op: "estado", live: this.live, max: 5, tetoKbps: 20_000 });
            case "entrar": return reply({ op: "entrou", amigo: request.amigo, resposta: `resposta de ${request.oferta}` });
            case "encerrar": this.live = ""; // fallthrough
            default: return reply({ op: "ok" });
        }
    }

    ops() {
        return this.asked.map(r => r.op).filter(op => op !== "estado");
    }
}

describe("transmitir pelo servidor", () => {
    let rig: StreamingRig;
    let program: FakeProgram;
    let server: FakeServer;
    let since: () => string[];
    const userAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    const callsOf = (name: string) => rig.native.calls.filter(c => c.name === name);
    const viaServer = (over: Partial<StreamOptions> = {}) => screenOptions({ via: "server", ...over });
    const local = () => getState().local;

    before(() => {
        Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0" });
        setServerLinkOpener(openTunnelLink);
    });

    after(() => {
        setServerLinkOpener(null);
        if (userAgent) Object.defineProperty(navigator, "userAgent", userAgent);
        else delete (navigator as { userAgent?: string; }).userAgent;
    });

    beforeEach(async () => {
        pluginSettings.load({ codec: "vp9", gpuPriorityMode: "high", requireVerifiedIdentity: false, liveServer: true, liveServerAddress: `http://127.0.0.1:8787#${TOKEN}` });
        rig = createRig();
        program = new FakeProgram();
        server = new FakeServer();
        Object.assign(rig.native.telinha, program.natives(), { liveServerCall: (port: number, token: string, body: string) => server.call(port, token, body) });
        since = logMark();
        await enterCall(rig, [FRIEND_ID, OTHER_ID]);
    });

    afterEach(async () => {
        await destroyRig(rig);
        pluginSettings.reset();
        // nenhum teste desta suite pode levar chave, token ou endereco para o log
        const text = getEventLog().map(e => e.msg).join("\n");
        for (const secret of [TOKEN, ...Object.values(KEYS), ...ROUTES.split(","), SERVER_ROUTE]) assert.ok(!text.includes(secret), `"${secret}" no log`);
    });

    /** Um amigo na sala; por padrao, com o Telinha que sabe receber do servidor. */
    async function friend(peerId: string, caps: object = { hwDecode: { v: 1, h265: true }, server: 1 }, discordUserId = FRIEND_ID) {
        const username = discordUserId === FRIEND_ID ? "Bia" : "Caio";
        await rig.room.connectPeer(peerId, { hello: buildHello(discordUserId, username) });
        rig.room.receive("presence", { v: PROTOCOL_VERSION, discordUserId, username, streaming: false, caps: { h264HwDecode: true, ...caps } }, peerId);
    }

    const askToWatch = (peerId: string) => void rig.room.receive("watch", { op: "start" }, peerId);
    const offer = (peerId: string, n = 1) => void rig.room.receive(ACTION_SERVER, { op: "offer", live: rt.local!.server!.live, n, sdp: `oferta ${n}` }, peerId);
    const serverReplies = (peerId: string) => rig.room.sentOn(ACTION_SERVER, peerId).map(m => m.data);

    const invites = (peerId: string) => repliesTo(rig.room, peerId).filter(m => m.op === "server");

    /** No ar, com um programa e um servidor novos. */
    async function onAir() {
        program = new FakeProgram();
        server = new FakeServer();
        Object.assign(rig.native.telinha, program.natives());
        await startStreaming(viaServer());
        return rt.local!;
    }

    /** Passa o tempo ate acontecer; devolve quantos segundos levou. */
    async function secondsUntil(done: () => boolean, limit: number): Promise<number> {
        for (let s = 0; s <= limit; s++) {
            if (done()) return s;
            await seconds(rig);
        }
        return assert.fail(`nada em ${limit} s`);
    }

    /** O servidor sai do ar e a live fica reconectando. */
    async function serverOut() {
        server.refuse = { todos: "fora" };
        return secondsUntil(() => local()!.captureWarning === REOPENING, 20);
    }

    /** O servidor reiniciou: o que responde agora nao sabe de live nenhuma. */
    function restartServer(live = "") {
        server = new FakeServer();
        server.live = live;
    }

    /** Comeca e espera falhar; devolve a frase. */
    async function failedStart(opts = viaServer()): Promise<string> {
        let error: unknown;
        void startStreaming(opts).catch(e => void (error = e));
        await eventually(() => error);
        return (error as Error).message;
    }

    /** O mesmo, com a falha que so vem com o passar do tempo: devolve tambem quantos segundos levou. */
    async function failedAfter(limit: number): Promise<[string, number]> {
        let error: unknown;
        void startStreaming(viaServer()).catch(e => void (error = e));
        for (let s = 0; s <= limit; s++) {
            await turns();
            if (error) return [(error as Error).message, s];
            await seconds(rig);
        }
        return assert.fail(`ainda abrindo depois de ${limit} s`);
    }

    function assertNothingLeft() {
        assert.equal(rt.local, null);
        assert.equal(server.live, "", "o servidor ficou sem live");
        assert.ok(!program.started.length || program.stops.length, "o programa foi fechado");
    }

    // #region comecar

    test("abre o programa, combina com o servidor, liga um no outro e fica no ar sem capturar nada por aqui", async () => {
        await friend("peerA");
        await startStreaming(viaServer({ quality: "1440p60", source: { id: "screen:1:0", name: "Tela 2", kind: "screen" } }));

        assert.deepEqual(program.started, [{ source: "screen:1:0", maxHeight: 1440, fps: 60, kbps: 16_000 }]);
        const begin = server.asked.find(r => r.op === "iniciar");
        assert.match(begin.live, /^[0-9a-f]{16}$/);
        assert.deepEqual(begin, { v: 1, n: 2, op: "iniciar", live: begin.live, largura: 1920, altura: 1080, fps: 60, kbps: 12_000, rotas: ROUTES.split(","), retoma: false, ficam: [] });
        assert.deepEqual(program.sent, [{ cmd: "connect", sid: 77, up: KEYS.sobe, down: KEYS.desce, upsalt: KEYS.salSobe, downsalt: KEYS.salDesce, routes: SERVER_ROUTE }]);
        assert.deepEqual([rig.rtc.mediaDevices.displayMediaCalls.length, callsOf("prepareDisplayMedia").length, callsOf("startScreenAudio").length], [0, 0, 0]);

        await turns();
        assert.deepEqual(rt.local!.info, { kind: "screen", title: "Tela 2", hasAudio: false, width: 1920, height: 1080, fps: 60 });
        const { qualityLock, captureWarning } = local()!;
        assert.deepEqual([qualityLock, captureWarning], ["Para mudar, pare e transmita de novo.", null]);
        assert.equal(getState().lastError, null);
        assert.equal(rig.room.sentOn("presence", "peerA").at(-1)!.data.streaming, true);
        const lines = since();
        assert.ok(lines.includes("Iniciando transmissão: tela \"Tela 2\" em 1440p60 sem áudio, pelo servidor"), lines.join("\n"));
        assert.ok(lines.includes("Transmitindo 1920x1080 @ 60 fps pelo servidor · quem pode assistir: Todos da call"), lines.join("\n"));
    });

    test("o nome da janela nao vai para o diagnostico", async () => {
        await startStreaming({ ...viaServer(), source: { id: "window:1234:0", name: "Conversa com a Ana", kind: "window" } });
        const shared = maskPrivate(since().join("\n"));
        assert.ok(shared.includes("Iniciando transmissão: janela \"[janela]\" em 1080p60 sem áudio, pelo servidor"), shared);
        assert.ok(!shared.includes("Ana"));
    });

    test("no ar, nem a fonte nem a qualidade mudam, e a live segue", async () => {
        await startStreaming(viaServer());
        const { server: live } = rt.local!;
        await assert.rejects(startStreaming(windowOptions()), { message: "Para mudar, pare e transmita de novo." });
        await assert.rejects(changeStreamQuality("720p30"), { message: "Para mudar, pare e transmita de novo." });
        assert.equal(rt.local!.server, live);
        assert.deepEqual(program.stops, []);
    });

    test("com uma live direta no ar, trocar a fonte continua direto", async () => {
        await startStreaming(screenOptions());
        await startStreaming(windowOptions({ via: "server" }));
        assert.equal(rt.local!.server, undefined);
        assert.deepEqual(program.started, []);
    });

    test("parar encerra a live no servidor e fecha o programa, uma vez", async () => {
        await startStreaming(viaServer());
        stopStreaming();
        await turns();
        assert.deepEqual(program.stops, [5]);
        assert.deepEqual(server.ops(), ["iniciar", "encerrar"]);
        assertNothingLeft();
        const asked = server.asked.length;
        await seconds(rig, 5);
        assert.equal(server.asked.length, asked, "mais nada vai ao servidor");
        assert.equal(getState().lastError, null);
    });

    // em tempo real o programa passa na frente do jogo: os piores quadros dele caem de 79 para 67 FPS, e a live nao ganha nada
    test("tempo real na placa nunca e pedido para o programa, nem com a opcao ligada", async () => {
        const g = globalThis as { DiscordNative?: unknown; };
        const boosts: unknown[] = [];
        g.DiscordNative = { nativeModules: { requireModule: async () => ({ setGPUBoostEnabledByPid: (pid: number, on: boolean) => void boosts.push([pid, on]) }) } };
        try {
            pluginSettings.set("gpuPriorityMode", "realtime");
            await startStreaming(viaServer());
            await seconds(rig, 2);
            assert.deepEqual(boosts, []);
            // se outro programa mudar a classe, o log conta
            program.say(stats({ gpuClass: "normal" }));
            await turns();
            assert.ok(since().includes("Programa da live: prioridade na placa de vídeo high → normal"), since().join("\n"));
        } finally {
            delete g.DiscordNative;
        }
    });

    // #endregion
    // #region falhas ao comecar

    test("programa ausente, barrado, sem a tela ou que nao abre: a frase certa na hora, sem comecar nada no servidor", async () => {
        const cases: [string, string, StreamOptions?][] = [
            ["missing", SERVER_START_ERRORS.missing], ["blocked", SERVER_START_ERRORS.blocked], ["failed", SERVER_START_ERRORS.failed],
            ["source", "Não achei a tela escolhida. Abra o seletor de novo."],
            ["source", "Não achei a janela escolhida. Abra o seletor de novo.", windowOptions({ via: "server" })]
        ];
        for (const [problem, text, opts] of cases) {
            program.startImpl = () => ({ ok: false, problem, reason: "motivo para o log" });
            assert.equal(await failedStart(opts), text);
            assert.equal(getState().lastError, text);
        }
        assert.deepEqual(server.ops(), []);
        assertNothingLeft();
        // e o proximo clique, direto, funciona
        await startStreaming(screenOptions());
        assert.equal(rt.local!.server, undefined);
    });

    test("o programa falha depois de abrir: erro, fim ou processo morto", async () => {
        const cases: [LiveEvent | null, string][] = [
            [{ ev: "error", stage: "encoder", hr: "0x80004005", text: "sem encoder" }, SERVER_START_ERRORS.failed], [ended("seconds"), SERVER_START_ERRORS.failed],
            [ended("source-closed"), "Não achei a tela escolhida. Abra o seletor de novo."], [null, SERVER_START_ERRORS.failed]
        ];
        for (const [event, text] of cases) {
            program = new FakeProgram();
            program.opening = event && [event];
            Object.assign(rig.native.telinha, program.natives());
            assert.equal(await failedStart(), text);
            assertNothingLeft();
        }
        assert.deepEqual(server.ops(), []);
        rig.native.telinha.startLive = async () => {
            throw new Error("o processo principal falhou");
        };
        assert.equal(await failedStart(), SERVER_START_ERRORS.failed);
    });

    test("o programa abre e nunca fica pronto: desiste em 12 s", async () => {
        program.opening = [];
        assert.deepEqual(await failedAfter(15), [SERVER_START_ERRORS.failed, 12]);
        assertNothingLeft();
    });

    test("o programa demora, e os 12 s acabam ja esperando o servidor: a culpa e do servidor", async () => {
        program.opening = [ready()];
        setTimeout(() => program.say(routes), 10_000);
        server.refuse = { iniciar: "mudo" };
        assert.deepEqual(await failedAfter(15), [SERVER_START_ERRORS.noReply, 12]);
        assertNothingLeft();
    });

    test("servidor ocupado ou que recusa: nada a encerrar la", async () => {
        for (const [motivo, text] of [["ocupado", SERVER_START_ERRORS.busy], ["versao", "Atualize o Telinha para usar o servidor." + DIRECT]]) {
            server.refuse = { iniciar: motivo };
            assert.equal(await failedStart(), text);
            await turns();
        }
        assert.deepEqual(server.ops(), ["iniciar", "iniciar"]);
        assertNothingLeft();
    });

    test("o servidor responde outra coisa ao \"iniciar\": conta como sem resposta", async () => {
        server.instead = { iniciar: "ok" };
        assert.equal(await failedStart(), SERVER_START_ERRORS.noReply);
        await turns();
        assertNothingLeft();
    });

    test("servidor que nao responde: desiste em 3 s, e manda encerrar porque a live pode ter comecado la", async () => {
        server.refuse = { iniciar: "mudo" };
        assert.deepEqual(await failedAfter(5), [SERVER_START_ERRORS.noReply, 3]);
        await turns();
        assert.deepEqual(server.ops(), ["iniciar", "encerrar"]);
        assertNothingLeft();
    });

    test("sem endereco valido: nem abre o programa", async () => {
        pluginSettings.set("liveServerAddress", "");
        assert.equal(await failedStart(), SERVER_START_ERRORS.noReply);
        assert.deepEqual(program.started, []);
    });

    test("o caminho ate o servidor nao abre: desiste em 5 s e encerra", async () => {
        program.connecting = [];
        assert.deepEqual(await failedAfter(8), [SERVER_START_ERRORS.noReply, 5]);
        await turns();
        assert.deepEqual(server.ops(), ["iniciar", "encerrar"]);
        assertNothingLeft();
    });

    test("o programa recusa o \"connect\" ou nao o recebe", async () => {
        program.connecting = [{ ev: "error", stage: "command", hr: "0x0", text: "connect inválido" }];
        assert.equal(await failedStart(), SERVER_START_ERRORS.failed);
        rig.native.telinha.sendLive = async () => false;
        assert.equal(await failedStart(), SERVER_START_ERRORS.failed);
        await turns();
        assertNothingLeft();
    });

    test("sair da sala com a live abrindo, em cada passo: fecha o programa e a live", async () => {
        const steps: [string, () => void][] = [
            ["abrindo o programa", () => {
                program.startImpl = () => new Promise(() => { });
            }],
            ["esperando o programa", () => {
                program.opening = [];
            }],
            ["combinando com o servidor", () => {
                server.refuse = { iniciar: "mudo" };
            }],
            ["ligando os dois", () => {
                program.connecting = [];
            }],
            ["esperando o som", () => {
                rig.native.telinha.startScreenAudio = () => new Promise(() => { });
            }]
        ];
        for (const [label, arrange] of steps) {
            program = new FakeProgram();
            server = new FakeServer();
            Object.assign(rig.native.telinha, program.natives());
            arrange();
            let error: Error | undefined;
            void startStreaming(viaServer({ withAudio: label === "esperando o som" })).catch(e => void (error = e));
            await turns();
            await leaveCall(rig);
            await eventually(() => error);
            assert.equal(error!.message, "Você saiu do canal de voz enquanto a transmissão começava.", label);
            // o "encerrar" espera o "iniciar" que ainda nao voltou
            await seconds(rig, 3);
            assertNothingLeft();
            assert.deepEqual(program.stops, [label === "abrindo o programa" ? undefined : 5], label);
            await enterCall(rig);
        }
    });

    test("parar com a live abrindo tambem desiste", async () => {
        program.connecting = [];
        let error: Error | undefined;
        void startStreaming(viaServer()).catch(e => void (error = e));
        await turns();
        stopStreaming();
        await eventually(() => error);
        assert.equal(error!.message, "A transmissão foi parada antes de começar.");
        await turns();
        assertNothingLeft();
    });

    test("o programa morre no instante em que a live entraria no ar: nunca fica uma live sem programa", async () => {
        // o fim vem `gap` passos depois do "connected": antes, durante e depois de a live entrar no ar
        const back: boolean[] = [];
        for (let gap = 0; gap < 12; gap++) {
            program = new FakeProgram();
            program.connecting = [];
            Object.assign(rig.native.telinha, program.natives());
            void startStreaming(viaServer()).catch(() => { });
            await turns();
            program.connecting = [net("connected")];
            program.say(net("connected"));
            for (let i = 0; i < gap; i++) await null;
            program.say(ended("server-gone"));
            await turns();
            back.push(!!rt.local);
            if (rt.local) {
                assert.equal(local()!.captureWarning, null, `${gap}: reconectou`);
                assert.deepEqual([program.started.length, program.stops, server.live], [2, [5], rt.local.server!.live], `${gap}`);
                stopStreaming();
                await turns();
            } else assert.equal(getState().lastError, SERVER_START_ERRORS.noReply, `${gap}`);
            assertNothingLeft();
        }
        assert.ok(back.includes(true) && back.includes(false), "os dois lados foram vistos");
    });

    // #endregion
    // #region o programa que falta

    describe("o programa nao esta na pasta do Telinha", () => {
        /** o que o loader diz dele; null = esta no lugar */
        let missing: Omit<OptionalMissing, "name"> | null;
        let phase: UpdatePhase;
        /** a verificacao que o baixa; por padrao, ele volta na hora */
        let repair: () => Promise<unknown>;
        const checks = () => callsOf("updateCheck").length;

        beforeEach(() => {
            missing = { reason: "missing", gaveUp: false };
            phase = "up-to-date";
            repair = async () => void (missing = null);
            Object.assign(rig.native.addon!, {
                updateStatus: async () => ({ phase, optionalMissing: missing ? [{ name: "telinha-live.exe", ...missing }] : [] }),
                updateCheck: () => repair()
            });
        });

        /** O conserto fica andando ate chamar o que isto devolve. */
        function slowRepair() {
            let finish!: () => void;
            repair = () => new Promise<void>(resolve => {
                finish = () => {
                    missing = null;
                    resolve();
                };
            });
            return () => finish();
        }

        test("espera ele ser baixado e a live segue; a espera nao gasta o prazo de abrir, e nada abre antes", async () => {
            const finish = slowRepair();
            let failed: unknown;
            void startStreaming(viaServer({ withAudio: true })).catch(e => void (failed = e));
            await seconds(rig, 20);
            assert.deepEqual([checks(), program.started.length, callsOf("startScreenAudio").length, server.asked.length], [1, 0, 0, 0]);
            finish();
            program.opening = [];
            await turns();
            assert.equal(program.started.length, 1);
            await seconds(rig, 10);
            assert.equal(failed, undefined);
            program.say(ready(), routes);
            await eventually(() => rt.local);
            assert.equal(server.live, rt.local!.server!.live);
        });

        test("nao voltou: o erro de cada motivo, e o programa nunca e aberto", async () => {
            const cases: [OptionalMissing["reason"], boolean, UpdatePhase, string][] = [
                ["missing", false, "up-to-date", SERVER_START_ERRORS.missing], ["blocked", false, "up-to-date", SERVER_START_ERRORS.blocked],
                ["invalid", false, "up-to-date", SERVER_START_ERRORS.invalid], ["missing", true, "up-to-date", SERVER_START_ERRORS.gaveUp],
                ["missing", false, "available", SERVER_START_ERRORS.outdated], ["missing", false, "ready", SERVER_START_ERRORS.restart]
            ];
            for (const [reason, gaveUp, found, text] of cases) {
                missing = { reason, gaveUp: false };
                phase = "up-to-date";
                repair = async () => {
                    missing = { reason, gaveUp };
                    phase = found;
                };
                assert.equal(await failedStart(), text, `${reason} ${gaveUp} ${found}`);
                assert.equal(getState().lastError, text);
            }
            assert.equal(checks(), cases.length);
            assert.deepEqual([program.started, server.asked], [[], []]);
            assertNothingLeft();
            // e o proximo clique, direto, funciona
            await startStreaming(screenOptions());
            assert.equal(rt.local!.server, undefined);
        });

        test("a verificacao nao acaba: desiste em 30 s", async () => {
            slowRepair();
            assert.deepEqual(await failedAfter(35), [SERVER_START_ERRORS.missing, 30]);
            assert.deepEqual(program.started, []);
            assertNothingLeft();
        });

        for (const [name, give, text] of [
            ["sair da call", () => leaveCall(rig), "Você saiu do canal de voz enquanto a transmissão começava."],
            ["parar a live", async () => stopStreaming(), "A transmissão foi parada antes de começar."]
        ] as const) {
            test(`${name} durante a espera: desiste na hora, e o conserto que acaba depois nao abre nada`, async () => {
                const finish = slowRepair();
                let error: Error | undefined;
                void startStreaming(viaServer({ withAudio: true })).catch(e => void (error = e));
                await turns();
                assert.equal(checks(), 1);
                await give();
                await turns();
                assert.equal(error?.message, text);
                finish();
                await seconds(rig, 3);
                assert.deepEqual([program.started, server.asked, callsOf("startScreenAudio").length], [[], [], 0]);
                assertNothingLeft();
            });
        }

        test("sem como saber (loader antigo, sem loader ou erro na pergunta): abre como sempre", async t => {
            t.mock.method(console, "warn", () => { });
            for (const updateStatus of [async () => ({ phase: "up-to-date" }), async () => { throw new Error("IPC caiu"); }, undefined]) {
                if (updateStatus) rig.native.addon!.updateStatus = updateStatus;
                else delete (VencordNative.pluginHelpers as Record<string, unknown>).TelinhaAddon;
                await onAir();
                assert.equal(program.started.length, 1);
                stopStreaming();
                await turns();
            }
            assert.equal(checks(), 0);
        });

        test("a live direta nem pergunta", async () => {
            await startStreaming(screenOptions());
            assert.deepEqual([callsOf("updateStatus").length, checks()], [0, 0]);
        });

        test("o antivirus apaga o programa com a live no ar: ele e baixado e a live volta", async () => {
            missing = null;
            const mine = await onAir();
            missing = { reason: "missing", gaveUp: false };
            program.die();
            await seconds(rig, 2);
            assert.equal(rt.local === mine, true);
            assert.deepEqual([checks(), program.started.length, local()!.captureWarning], [1, 2, null]);
        });

        test("mexido com a live no ar, e sem conserto: nao volta a abrir, e a live para", async () => {
            missing = null;
            await onAir();
            missing = { reason: "invalid", gaveUp: false };
            repair = async () => { };
            program.die();
            await seconds(rig, 10);
            assert.equal(getState().lastError, PROGRAM_ENDED);
            assert.equal(program.started.length, 1);
            assertNothingLeft();
        });
    });

    // #endregion
    // #region no ar

    test("o programa ou o servidor acaba no meio: a janela fechada encerra, e o resto volta sozinho", async () => {
        const cases: [string, () => void, string | null][] = [
            ["janela fechada", () => program.say(ended("source-closed")), SOURCE_ENDED],
            ["servidor sumiu", () => program.say(ended("server-gone")), null],
            ["servidor encerrou", () => program.say(ended("server-bye")), null],
            ["erro da placa", () => program.say({ ev: "error", stage: "encode", hr: "0x887A0005", text: "a placa reiniciou" }), null],
            ["programa morto", () => program.die(), null]
        ];
        await friend("peerA");
        for (const [label, act, text] of cases) {
            const { server: live } = await onAir();
            act();
            await turns();
            assert.equal(getState().lastError, text, label);
            assert.equal(rig.room.sentOn("presence", "peerA").at(-1)!.data.streaming, !text, label);
            if (!text) {
                assert.equal(rt.local?.server === live, true, label);
                assert.equal(local()!.captureWarning, null, label);
                // a nossa live ainda estava la: sai antes de a nova entrar
                assert.deepEqual(server.ops(), ["iniciar", "encerrar", "iniciar"], label);
                assert.deepEqual([program.started.length, program.stops], [2, [5]], label);
                stopStreaming();
                await turns();
            }
            assertNothingLeft();
        }
    });

    test("a leitura do programa falha: abre outro; se nao para de falhar, a live para", async () => {
        await onAir();
        const read = rig.native.telinha.readLive;
        const fail = async () => {
            throw new Error("IPC");
        };
        rig.native.telinha.readLive = async (...args) => {
            rig.native.telinha.readLive = read;
            return fail();
        };
        await seconds(rig, 2);
        assert.deepEqual([program.started.length, program.stops, local()?.captureWarning], [2, [5], null]);

        rig.native.telinha.readLive = fail;
        await seconds(rig, 3);
        assert.equal(getState().lastError, PROGRAM_ENDED);
        assertNothingLeft();
    });

    test("um evento torto do programa: a live nunca fica no ar sem ninguem lendo", async () => {
        await onAir();
        for (const id of [6, 7]) {
            program.say({ ev: "end" } as LiveEvent);
            await turns();
            await seconds(rig, 2);
            assert.equal(callsOf("readLive").at(-1)!.args[0], id, "quem e lido agora e o programa novo");
            assert.equal(local()!.captureWarning, null);
        }
        program.say({ ev: "end" } as LiveEvent);
        await turns();
        assert.equal(getState().lastError, PROGRAM_ENDED);
        assertNothingLeft();
    });

    test("um comando recusado no ar nao derruba a live", async () => {
        await startStreaming(viaServer());
        program.say({ ev: "error", stage: "command", hr: "0x0", text: "bitrate inválido" });
        await turns();
        assert.notEqual(rt.local, null);
    });

    test("sinal de vida a cada 2 s, sem depender de temporizador nosso", async () => {
        await startStreaming(viaServer());
        server.asked.length = 0;
        await seconds(rig, 20);
        const alive = server.asked.filter(r => r.op === "estado").length;
        assert.ok(alive >= 9 && alive <= 10, `${alive} em 20 s`);
        assert.equal(callsOf("readLive").every(c => c.args[0] === 5 && c.args[1] === 1000), true);
    });

    test("a rede do programa cai e volta: o aviso entra e sai", async () => {
        await startStreaming(viaServer());
        program.say(net("silent"));
        await turns();
        assert.equal(local()!.captureWarning, RETRYING);
        program.say(net("back"));
        await turns();
        assert.equal(local()!.captureWarning, null);
    });

    test("o servidor para de responder: avisa logo, volta se ele volta, e reconecta depois de 15 s", async () => {
        await startStreaming(viaServer());
        server.refuse = { todos: "mudo" };
        await seconds(rig, 6);
        assert.equal(local()!.captureWarning, RETRYING);
        server.refuse = {};
        await seconds(rig, 6);
        assert.equal(local()!.captureWarning, null);

        assert.deepEqual(program.stops, [], "uma queda curta nao troca o programa");

        server.refuse = { todos: "mudo" };
        const waited = await secondsUntil(() => local()!.captureWarning === REOPENING, 20);
        assert.ok(waited > 15, `${waited} s`);
        assert.deepEqual([program.started.length, program.stops], [1, [5]], "sem servidor, nao abre outro programa a toa");
        await seconds(rig, 4);
        assert.deepEqual(server.ops(), ["iniciar"], "sem saber de quem e a live de la, nao manda encerrar");
        server.refuse = {};
        await secondsUntil(() => local()!.captureWarning === null, 9);
        assert.deepEqual(server.ops(), ["iniciar", "encerrar", "iniciar"], "a nossa ainda estava la");
    });

    test("o \"estado\" recusado e uma resposta: a live segue, sem aviso", async () => {
        await startStreaming(viaServer());
        server.refuse = { estado: "muitosPedidos" };
        for (let s = 0; s < 20; s++) {
            await seconds(rig);
            assert.equal(local()?.captureWarning, null, `${s} s`);
        }
        assert.deepEqual(program.stops, []);
    });

    test("com o Discord escondido atras do jogo (temporizadores atrasados), a queda e vista e a live volta nos mesmos prazos", async t => {
        await onAir();
        const original = globalThis.setTimeout;
        // o relogio do processo principal (FakeProgram.mainTimeout) continua certo
        globalThis.setTimeout = ((fn: () => void) => original(fn, 60_000)) as typeof setTimeout;
        t.after(() => void (globalThis.setTimeout = original));
        const waited = await serverOut();
        assert.ok(waited > 15 && waited <= 17, `${waited} s`);
        await seconds(rig, 30);
        restartServer();
        const back = await secondsUntil(() => local()!.captureWarning === null, 10);
        assert.ok(back <= 5, `${back} s`);
        assert.equal(program.started.length, 2);

        server.refuse = { todos: "fora" };
        const end = await secondsUntil(() => !rt.local, 130);
        assert.ok(end >= 120 && end <= 122, `${end} s`);
        assert.equal(getState().lastError, LATE_ENDED);
    });

    test("o servidor tem a live de outro: para aqui e nao encerra a do outro", async () => {
        await onAir();
        server.live = OTHER_LIVE;
        server.notices = [{ v: 1, op: "aviso", que: "encerrada", motivo: "assumida" }];
        await seconds(rig, 3);
        assert.equal(rt.local, null);
        assert.equal(getState().lastError, SERVER_ENDED);
        assert.equal(server.live, OTHER_LIVE);
        assert.deepEqual(server.ops(), ["iniciar"]);
        assert.deepEqual([program.started.length, program.stops], [1, [5]]);
        assert.ok(since().includes("Servidor da live: live encerrada (assumida)"));
    });

    for (const reason of ["server-bye", "server-gone"] as const) for (const phase of ["antes do connected", "esperando o som"]) {
        test(`outro PC assume o servidor com a nossa live abrindo (${reason}, ${phase}): nao encerra a dele`, async () => {
            if (phase === "esperando o som") rig.native.telinha.startScreenAudio = () => new Promise(() => { });
            else program.connecting = [];
            let error = "";
            void startStreaming(viaServer({ withAudio: phase === "esperando o som" })).catch(e => void (error = e.message));
            await turns();
            assert.deepEqual(server.ops(), ["iniciar"]);
            // o "iniciar" do outro encerra a nossa (o programa recebe o fim) e o servidor fica com a dele
            server.live = "fedcba9876543210";
            program.say({ ev: "net", state: "bye" } as LiveEvent, ended(reason));
            await turns();
            await seconds(rig, 2);
            assert.equal(error, SERVER_START_ERRORS.noReply);
            assert.equal(server.live, "fedcba9876543210", "a live do outro foi encerrada");
        });
    }

    test("outro PC assumiu o servidor, e o programa soube antes do \"estado\": nao encerra a do outro", async () => {
        for (const reason of ["server-bye", "server-gone"] as const) {
            await onAir();
            server.live = OTHER_LIVE;
            program.say(ended(reason));
            await turns();
            assert.equal(rt.local, null);
            assert.equal(getState().lastError, SERVER_ENDED);
            assert.deepEqual(server.ops(), ["iniciar"], reason);
            assert.deepEqual(program.stops, [5]);
        }
    });

    test("quadros abaixo de 75% do pedido por 10 s: avisa com a placa cheia, e some quando melhora", async () => {
        await startStreaming(viaServer());
        // a captura cai junto com a placa cheia: comparar com ela esconderia o problema
        for (let i = 0; i < 9; i++) program.say(stats({ captured: 39, encoded: 38, encodeMsAvg: 24 }));
        await turns();
        assert.equal(local()!.captureWarning, null, "9 s ainda nao");
        program.say(stats({ captured: 39, encoded: 38, encodeMsAvg: 24 }));
        await turns();
        assert.equal(local()!.captureWarning, "A live está saindo a 38 de 60 quadros por segundo: a placa de vídeo está cheia.");
        for (let i = 0; i < 10; i++) program.say(stats());
        await turns();
        assert.equal(local()!.captureWarning, null);
        for (let i = 0; i < 10; i++) program.say(stats({ captured: 40, encoded: 40, encodeMsAvg: 5 }));
        await turns();
        assert.equal(local()!.captureWarning, "A live está saindo a 40 de 60 quadros por segundo.");
    });

    test("tela parada nao e aviso de quadros, e a rede caida vem antes dele", async () => {
        await startStreaming(viaServer());
        for (let i = 0; i < 30; i++) program.say(stats({ captured: 0, encoded: 2, encodeMsAvg: 30 }));
        await turns();
        assert.equal(local()!.captureWarning, null);
        for (let i = 0; i < 10; i++) program.say(stats({ captured: 20, encoded: 20 }));
        program.say(net("silent"));
        for (let i = 0; i < 10; i++) program.say(stats({ captured: 20, encoded: 0 }));
        await turns();
        assert.equal(local()!.captureWarning, RETRYING);
        program.say(net("back"), stats({ captured: 20, encoded: 20 }));
        await turns();
        assert.equal(local()!.captureWarning, null, "a conta recomeca na volta");
    });

    test("uma linha de numeros a cada 10 s no log, e a ultima vai para o diagnostico", async () => {
        await startStreaming(viaServer());
        for (let i = 0; i < 20; i++) program.say(stats({ encoded: 58, loss: 0.5 }));
        await turns();
        const line = "58 fps, 11900 kbps, 4.0 ms por quadro, rede 21 ms, perda 0.5%, 1 recebendo";
        assert.equal(since().filter(l => l === `Live pelo servidor: ${line}`).length, 2);
        const diag = serverLiveDiagnostics();
        assert.match(diag, /^\nlive pelo servidor: opção ligada; endereço preenchido: sim; programa: AMDh265Encoder em AMD Radeon RX 7800 XT, prioridade high, 2560x1440 → 1920x1080 @ 60 fps; última leitura: /);
        assert.ok(diag.endsWith(line) && !diag.includes("127.0.0.1"));
        Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (X11; Linux x86_64)" });
        assert.equal(serverLiveDiagnostics(), "", "fora do Windows a linha nao existe");
        Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0" });
    });

    // #endregion
    // #region reconectar

    test("o servidor reinicia vazio: a live volta sozinha, com o mesmo id, um programa novo e um convite novo a cada amigo", async () => {
        await friend("peerA");
        await friend("peerB", undefined, OTHER_ID);
        const mine = await onAir();
        const { live } = mine.server!;
        for (const peerId of ["peerA", "peerB"]) {
            askToWatch(peerId);
            offer(peerId);
        }
        await turns();
        const presences = rig.room.sentOn("presence", "peerA").length;

        restartServer();
        await seconds(rig, 3);
        assert.equal(rt.local === mine, true, "a mesma transmissao");
        assert.equal(mine.server!.live, live);
        assert.equal(server.live, live);
        assert.deepEqual(server.ops(), ["iniciar"]);
        const begin = server.asked.find(r => r.op === "iniciar");
        assert.deepEqual([begin.live, begin.retoma], [live, false]);
        assert.deepEqual([program.started.length, program.stops, program.sent.length], [2, [5], 2]);
        assert.deepEqual(program.started[1], program.started[0]);
        for (const peerId of ["peerA", "peerB"]) {
            assert.deepEqual(invites(peerId), [{ op: "server", live, audio: false }, { op: "server", live, audio: false }], peerId);
            assert.equal(mine.viewers.has(peerId), true);
        }
        assert.ok(rig.room.sentOn("presence", "peerA").slice(presences).every(m => m.data.streaming), "a presenca nunca disse que acabou");
        assert.deepEqual([local()!.captureWarning, getState().lastError], [null, null]);
        const lines = since();
        assert.ok(lines.some(l => /^Live pelo servidor: voltou depois de [1-4] s$/.test(l)), lines.join("\n"));
        assert.ok(!lines.some(l => l.startsWith("Transmissão encerrada")));

        offer("peerA", 2);
        await turns();
        assert.deepEqual(serverReplies("peerA").at(-1), { op: "answer", live, n: 2, sdp: "resposta de oferta 2" });
        await seconds(rig, 20);
        assert.equal(server.ops().join(), "iniciar,entrar", "e segue no ar, sem reabrir de novo");
        assert.ok(server.asked.filter(r => r.op === "estado").length >= 9, "com o sinal de vida");
    });

    test("o servidor fica 30 s fora: a live espera por ele com o aviso, sem abrir programa nenhum, e volta", async () => {
        await friend("peerA");
        const mine = await onAir();
        askToWatch("peerA");
        const fell = await serverOut();
        await seconds(rig, 30 - fell);
        assert.equal(local()!.captureWarning, REOPENING);
        assert.deepEqual([program.started.length, program.stops], [1, [5]]);
        assert.deepEqual(program.waits.slice(0, 4), [1000, 2000, 5000, 5000]);

        restartServer();
        const back = await secondsUntil(() => local()!.captureWarning === null, 10);
        assert.ok(back <= 5, `${back} s depois de o servidor voltar`);
        assert.equal(rt.local === mine, true);
        assert.equal(server.live, mine.server!.live);
        assert.equal(invites("peerA").length, 2);
        assert.ok(since().some(l => /^Live pelo servidor: voltou depois de 3\d s$/.test(l)), since().join("\n"));
    });

    test("o servidor nao volta em 120 s: encerra com o texto proprio, e nada mais sai daqui", async () => {
        await friend("peerA");
        await onAir();
        server.refuse = { todos: "fora" };
        const waited = await secondsUntil(() => !rt.local, 140);
        assert.ok(waited >= 120 && waited <= 122, `${waited} s`);
        assert.equal(getState().lastError, LATE_ENDED);
        assert.equal(rig.room.sentOn("presence", "peerA").at(-1)!.data.streaming, false);
        assert.ok(since().includes("Transmissão encerrada (o servidor da live não voltou em 120 s)"));
        assert.deepEqual([program.started.length, program.stops], [1, [5]]);
        const asked = server.asked.length;
        restartServer();
        await seconds(rig, 20);
        assert.deepEqual(server.asked, []);
        assert.ok(asked < 80, `${asked} pedidos`);
    });

    test("a nossa live ficou presa no servidor: encerra a velha antes, tambem quando so o \"ocupado\" conta", async () => {
        const { server: mine } = await onAir();
        await serverOut();
        restartServer(mine!.live);
        await secondsUntil(() => local()!.captureWarning === null, 10);
        assert.deepEqual(server.ops(), ["encerrar", "iniciar"]);

        // o servidor novo diz "livre", mas a nossa aparece la antes do "iniciar"
        restartServer();
        server.refuse = { iniciar: "ocupado" };
        await secondsUntil(() => server.ops().length > 0, 5);
        server.live = mine!.live;
        server.refuse = {};
        await secondsUntil(() => local()!.captureWarning === null, 10);
        assert.deepEqual(server.ops(), ["iniciar", "encerrar", "iniciar"]);
        assert.equal(server.live, mine!.live);
    });

    test("o servidor volta com a live de outro: encerra aqui e nao mexe na dele", async () => {
        await onAir();
        await serverOut();
        restartServer(OTHER_LIVE);
        await secondsUntil(() => !rt.local, 10);
        await seconds(rig, 5);
        assert.equal(getState().lastError, SERVER_ENDED);
        assert.deepEqual([server.live, server.ops()], [OTHER_LIVE, []]);
        assert.deepEqual([program.started.length, program.stops], [1, [5]]);

        // o outro entrou enquanto o nosso programa abria
        await onAir();
        program.opening = [];
        restartServer();
        await secondsUntil(() => program.started.length === 2, 5);
        server.live = OTHER_LIVE;
        program.say(ready(), routes);
        await turns();
        assert.equal(rt.local, null);
        assert.equal(getState().lastError, SERVER_ENDED);
        assert.deepEqual([server.live, server.ops()], [OTHER_LIVE, []]);
        assert.deepEqual(program.stops, [5, 6]);
    });

    test("a tentativa que falha no meio nao deixa programa nem live para tras", async () => {
        await onAir();
        restartServer();
        program.connecting = [];
        await secondsUntil(() => program.started.length === 2, 5);
        assert.deepEqual(server.ops(), ["iniciar"]);
        // 5 s para ligar os dois, como na abertura
        await seconds(rig, 5);
        assert.deepEqual([program.stops, server.live, server.ops()], [[5, 6], "", ["iniciar", "encerrar"]]);
        assert.equal(local()!.captureWarning, REOPENING);

        // a resposta do "iniciar" se perde, e a live fica la
        program.connecting = [net("connected")];
        server.refuse = { iniciar: "perdida" };
        await secondsUntil(() => program.started.length === 3, 5);
        await seconds(rig, 3);
        assert.deepEqual([program.stops, server.live], [[5, 6, 7], ""]);
        server.refuse = {};
        await secondsUntil(() => local()!.captureWarning === null, 5);
        assert.deepEqual([program.started.length, program.stops], [4, [5, 6, 7]]);
    });

    test("parar, ou sair da call, em cada passo da reconexao: acaba na hora e nao reabre depois", async () => {
        const steps: [string, () => void, unknown[]][] = [
            ["esperando a proxima tentativa", () => void (server.refuse = { todos: "fora" }), [5]],
            ["perguntando ao servidor", () => void (server.refuse = { todos: "mudo" }), [5]],
            ["abrindo o programa", () => void (program.startImpl = () => new Promise(() => { })), [5, undefined]],
            ["esperando o programa", () => void (program.opening = []), [5, 6]],
            ["combinando com o servidor", () => void (server.refuse = { iniciar: "perdida" }), [5, 6]],
            ["ligando os dois", () => void (program.connecting = []), [5, 6]]
        ];
        for (const [step, arrange, stops] of steps) for (const way of ["parar", "sair da call"]) {
            const label = `${step}: ${way}`;
            await onAir();
            restartServer();
            arrange();
            program.say(ended("server-gone"));
            await turns();
            assert.equal(local()!.captureWarning, REOPENING, label);
            if (way === "parar") stopStreaming();
            else await leaveCall(rig);
            await turns();
            assert.equal(rt.local, null, label);
            assert.deepEqual(program.stops, stops, label);
            const started = program.started.length;
            // o "encerrar" ainda espera o "iniciar" que nao respondeu
            await seconds(rig, 4);
            server.refuse = {};
            program.startImpl = () => ({ ok: true, id: 99, pid: 1 });
            await seconds(rig, 130);
            assertNothingLeft();
            assert.deepEqual([program.started.length, program.stops], [started, stops], label);
            assert.equal(getState().lastError, way === "parar" ? null : "A transmissão foi encerrada porque você saiu do canal de voz.", label);
            if (!rt.room) await enterCall(rig);
        }
    });

    test("parar entre um passo e outro da reabertura: nenhum programa nem live sobra", async () => {
        for (let gap = 0; gap < 40; gap++) {
            await onAir();
            program.say(ended("server-gone"));
            for (let i = 0; i < gap; i++) await null;
            stopStreaming();
            await turns();
            assertNothingLeft();
            // cada programa aberto foi fechado
            assert.equal(program.stops.length, program.started.length, `${gap}: ${program.started.length} abertos, ${program.stops.length} fechados`);
        }
    });

    test("a janela escolhida sumiu na reabertura: encerra como hoje", async () => {
        const cases: [string, () => void][] = [
            ["nao achou", () => void (program.startImpl = () => ({ ok: false, problem: "source", reason: "motivo para o log" }))],
            ["fechou ao abrir", () => void (program.opening = [ended("source-closed")])],
            ["fechou ligando", () => void (program.connecting = [ended("source-closed")])]
        ];
        for (const [label, arrange] of cases) {
            await onAir();
            arrange();
            restartServer();
            await secondsUntil(() => !rt.local, 5);
            assert.equal(getState().lastError, SOURCE_ENDED, label);
            await turns();
            assertNothingLeft();
            assert.equal(program.started.length, 2, label);
        }
    });

    test("o programa morre 1, 2 e 3 vezes em 60 s: reabre duas, e a terceira encerra; espacadas, nao contam", async () => {
        const { server: mine } = await onAir();
        for (const opened of [2, 3]) {
            program.die();
            await turns();
            assert.deepEqual([program.started.length, local()!.captureWarning, server.live], [opened, null, mine!.live]);
            await seconds(rig, 10);
        }
        program.die();
        await turns();
        assert.equal(getState().lastError, PROGRAM_ENDED);
        assert.equal(program.started.length, 3);
        assertNothingLeft();

        await onAir();
        for (let i = 2; i < 6; i++) {
            program.die();
            await turns();
            assert.equal(program.started.length, i);
            await seconds(rig, 31);
            assert.equal(local()!.captureWarning, null, `${i}`);
        }
    });

    test("o programa nao reabre: as falhas contam juntas, e a live para com o texto dele em vez de insistir 2 minutos", async () => {
        const refused = () => ({ ok: false, problem: "blocked", reason: "motivo para o log" });
        const broken = () => {
            throw new Error("o processo principal falhou");
        };
        for (const startImpl of [refused, broken]) {
            await onAir();
            program.startImpl = startImpl;
            program.die();
            const waited = await secondsUntil(() => !rt.local, 10);
            assert.ok(waited <= 2, `${waited} s`);
            assert.equal(getState().lastError, PROGRAM_ENDED);
            assert.equal(program.started.length, 3);
            await turns();
            assertNothingLeft();
        }
    });

    test("o amigo que pede durante a queda espera convidado, sem chegar ao servidor, e entra quando a live volta", async () => {
        await onAir();
        await friend("peerA");
        await friend("peerB", undefined, OTHER_ID);
        await serverOut();
        for (const peerId of ["peerA", "peerB"]) askToWatch(peerId);
        const { live } = rt.local!.server!;
        assert.deepEqual(invites("peerA"), [{ op: "server", live, audio: false }]);
        // o Telinha dele manda uma oferta a cada convite, e desistiria depois de 20 s sem resposta nenhuma
        let n = 0;
        let quiet = 0;
        for (let s = 0; s < 60; s++) {
            if (invites("peerA").length > n) {
                offer("peerA", ++n);
                quiet = 0;
            }
            assert.ok(quiet++ < 15, `${quiet} s sem convite`);
            await seconds(rig);
        }
        offer("peerB");
        rig.room.receive("watch", { op: "stop" }, "peerB");
        assert.equal(rt.local!.viewers.has("peerA"), true);
        assert.deepEqual([serverReplies("peerA"), server.ops().filter(op => op === "entrar")], [[], []]);

        restartServer();
        await secondsUntil(() => local()!.captureWarning === null, 10);
        assert.ok(invites("peerA").length > n);
        offer("peerA", ++n);
        await turns();
        assert.deepEqual(serverReplies("peerA"), [{ op: "answer", live, n, sdp: `resposta de oferta ${n}` }]);
        assert.equal(invites("peerB").length, 1, "quem desistiu nao e chamado");
    });

    test("o servidor novo nao tem ninguem dentro: a expulsao que faltava confirmar acaba ali", async () => {
        await friend("peerA");
        await onAir();
        askToWatch("peerA");
        server.refuse = { tirar: "mudo" };
        kickViewer("peerA");
        await turns();
        restartServer();
        server.refuse = { tirar: "mudo" };
        await secondsUntil(() => server.ops().includes("iniciar"), 5);
        const removals = () => server.asked.filter(r => r.op === "tirar").length;
        const before = removals();
        await seconds(rig, 10);
        assert.equal(removals(), before);
        assert.equal(invites("peerA").length, 1, "nem e convidado");
    });

    test("a resposta de antes da queda chega depois dela: nao derruba a live que voltou", async () => {
        await onAir();
        const call = server.call.bind(server);
        let late!: () => void;
        server.call = async (port, token, body) => {
            server.call = call;
            await new Promise<void>(resolve => void (late = resolve));
            const { n } = JSON.parse(body);
            return { status: 200, body: JSON.stringify({ v: 1, n, op: "estado", live: "", max: 5, tetoKbps: 20_000 }) };
        };
        await secondsUntil(() => !!late, 3);
        program.die();
        await turns();
        assert.equal(program.started.length, 2);
        late();
        await turns();
        await seconds(rig, 5);
        assert.deepEqual([program.started.length, program.stops, local()!.captureWarning], [2, [5], null]);
    });

    test("a leitura do programa velho falha depois de ele fechar: nao conta contra o novo", async () => {
        await onAir();
        const read = rig.native.telinha.readLive;
        rig.native.telinha.readLive = async (id: number, ms: number) => {
            const result = await read(id, ms);
            if (id === 5 && program.stops.length) throw new Error("IPC");
            return result;
        };
        restartServer();
        await seconds(rig, 5);
        assert.deepEqual([program.started.length, program.stops, local()!.captureWarning], [2, [5], null]);
        assert.ok(!since().some(l => l.includes("falha ao ler")));
    });

    test("o servidor volta respondendo outra coisa ao \"estado\": conta como fora", async () => {
        await onAir();
        await serverOut();
        restartServer();
        server.instead = { estado: "ok" };
        await seconds(rig, 10);
        assert.deepEqual([local()!.captureWarning, server.ops(), program.started.length], [REOPENING, [], 1]);
        server.instead = {};
        await secondsUntil(() => local()!.captureWarning === null, 10);
    });

    test("a conta dos quadros recomeca com o programa novo", async () => {
        await onAir();
        for (let i = 0; i < 9; i++) program.say(stats({ captured: 39, encoded: 38 }));
        program.die();
        await turns();
        program.say(stats({ captured: 39, encoded: 38 }));
        await turns();
        assert.equal(local()!.captureWarning, null);
    });

    test("a propria reconexao falha: a live para, e uma que ja foi parada nao derruba a seguinte", async () => {
        await onAir();
        let fail!: (e: Error) => void;
        rig.native.telinha.waitLive = () => new Promise((_, reject) => void (fail = reject));
        await serverOut();
        await turns();
        fail(new Error("IPC"));
        await turns();
        assert.equal(rt.local, null);
        assert.equal(getState().lastError, SERVER_ENDED);

        await onAir();
        rig.native.telinha.waitLive = () => new Promise((_, reject) => void (fail = reject));
        await serverOut();
        await turns();
        stopStreaming();
        server.refuse = {};
        const next = await onAir();
        fail(new Error("IPC"));
        await turns();
        assert.equal(rt.local === next, true);
    });

    // #endregion
    // #region amigos

    test("o amigo pede, recebe o caminho, manda a oferta e recebe a resposta; nada vai pela conexao direta", async () => {
        await startStreaming(viaServer());
        await friend("peerA");
        askToWatch("peerA");
        const { live } = rt.local!.server!;
        assert.deepEqual(repliesTo(rig.room, "peerA"), [{ op: "server", live, audio: false }]);
        offer("peerA");
        await turns();
        assert.deepEqual(server.asked.filter(r => r.op === "entrar").map(({ amigo, quem, oferta }) => [amigo, quem, oferta]), [["peerA", FRIEND_ID, "oferta 1"]]);
        assert.deepEqual(serverReplies("peerA"), [{ op: "answer", live, n: 1, sdp: "resposta de oferta 1" }]);
        await turns();
        assert.equal(getState().local!.viewers.length, 1);
        assert.deepEqual(rig.room.streamsAdded, []);

        rig.room.receive("watch", { op: "stop" }, "peerA");
        await turns();
        assert.equal(server.asked.filter(r => r.op === "tirar" && r.amigo === "peerA").length, 1);
        askToWatch("peerA");
        stopStreaming();
        assert.deepEqual(removalsFrom(rig.room, "peerA"), [], "sem som, nao ha nada a tirar da conexao direta");
    });

    test("aprovacao e senha valem como na live direta: antes de liberado, o amigo nao sabe do servidor", async () => {
        await startStreaming(viaServer({ access: "approval" }));
        await friend("peerA");
        askToWatch("peerA");
        assert.deepEqual(repliesTo(rig.room, "peerA"), [{ op: "pending" }]);
        offer("peerA");
        approveViewer("peerA");
        assert.equal(repliesTo(rig.room, "peerA").at(-1).op, "server");
        await turns();
        assert.deepEqual(server.ops(), ["iniciar"], "a oferta de antes da aprovacao nao chega ao servidor");
    });

    test("expulsar, sair da sala e sair da call tiram o amigo do servidor", async () => {
        await startStreaming(viaServer());
        for (const [i, leave] of [
            () => void kickViewer("peer0"),
            () => rig.room.disconnectPeer("peer1"),
            () => setMembers(rig, [FRIEND_ID])
        ].entries()) {
            await friend(`peer${i}`, undefined, i ? OTHER_ID : FRIEND_ID);
            askToWatch(`peer${i}`);
            assert.equal(rt.local!.viewers.has(`peer${i}`), true, `peer${i} entrou`);
            leave();
            await turns();
            await seconds(rig);
            assert.equal(rt.local!.viewers.has(`peer${i}`), false);
            assert.equal(server.asked.filter(r => r.op === "tirar" && r.amigo === `peer${i}`).length, 1, `peer${i}`);
        }
        assert.notEqual(rt.local, null, "a live segue");
    });

    test("o servidor nao confirma a expulsao: pede de novo ate confirmar", async () => {
        await startStreaming(viaServer());
        await friend("peerA");
        askToWatch("peerA");
        server.refuse = { tirar: "mudo" };
        kickViewer("peerA");
        // bem mais que o prazo de um pedido (3 s): os dois primeiros sairiam mesmo sem a repeticao
        await seconds(rig, 13);
        const removals = () => server.asked.filter(r => r.op === "tirar").length;
        assert.ok(removals() >= 5, `${removals()} pedidos`);
        server.refuse = {};
        await seconds(rig, 4);
        const total = removals();
        await seconds(rig, 6);
        assert.equal(removals(), total, "confirmado, para de pedir");

        // uma recusa tambem encerra o assunto: ele nao esta la
        server.refuse = { tirar: "semLive" };
        await friend("peerB", undefined, OTHER_ID);
        askToWatch("peerB");
        kickViewer("peerB");
        await turns();
        await seconds(rig, 6);
        assert.equal(removals(), total + 1);
    });

    test("o amigo volta antes de o servidor confirmar a saida: o pedido para tirar nao se repete", async () => {
        await startStreaming(viaServer());
        await friend("peerA");
        askToWatch("peerA");
        server.refuse = { tirar: "mudo" };
        rig.room.receive("watch", { op: "stop" }, "peerA");
        await seconds(rig);
        askToWatch("peerA");
        await seconds(rig, 9);
        assert.equal(server.asked.filter(r => r.op === "tirar").length, 1);
        assert.equal(rt.local!.viewers.has("peerA"), true);
    });

    test("Telinha antigo e placa sem H.265 ficam de fora, com o nome e o motivo na barra", async () => {
        await startStreaming(viaServer());
        const noH265 = "Bia ficou de fora: a placa de vídeo de lá não abre H.265. Para incluir, transmita \"Direto do meu PC\".";
        const cases: [object, string, string][] = [
            [{ hwDecode: { v: 1, h265: true } }, "nogpu", "Bia ficou de fora: o Telinha de lá é antigo. Reiniciar o Discord atualiza."],
            [{ server: 1 }, "noh265", noH265],
            // sem H.265, nem o Telinha novo anuncia caps.server, e o antigo nao conhece o "noh265"
            [{}, "nogpu", noH265]
        ];
        for (const [i, [caps, reason, text]] of cases.entries()) {
            const peerId = `peer${i}`;
            await friend(peerId, caps);
            askToWatch(peerId);
            assert.deepEqual(repliesTo(rig.room, peerId), [{ op: "denied", reason }]);
            assert.equal(rt.lastError, text);
            rig.room.disconnectPeer(peerId);
        }
        assert.equal(rt.local!.viewers.size, 0);
        assert.deepEqual(server.ops(), ["iniciar"]);
    });

    test("o servidor recusa a oferta: o amigo sabe se adianta tentar de novo, e quem transmite sabe quem ficou de fora", async () => {
        await startStreaming(viaServer());
        const cases: [string, string, string | null][] = [
            ["muitosPedidos", "wait", null], ["oferta", "server", null], ["semLive", "server", null],
            ["cheio", "full", "Bia ficou de fora: o servidor da live está cheio."],
            ["codec", "codec", "Bia ficou de fora: a placa de vídeo de lá não abre H.265. Para incluir, transmita \"Direto do meu PC\"."]
        ];
        for (const [i, [motivo, reason, text]] of cases.entries()) {
            const peerId = `peer${i}`;
            rt.lastError = null;
            server.refuse = { entrar: motivo };
            await friend(peerId);
            askToWatch(peerId);
            offer(peerId);
            await turns();
            assert.deepEqual(serverReplies(peerId), [{ op: "error", live: rt.local!.server!.live, n: 1, reason }], motivo);
            assert.equal(rt.lastError, text, motivo);
            assert.equal(rt.local!.viewers.has(peerId), !text, `${motivo}: na lista so quem ainda pode entrar`);
            rig.room.disconnectPeer(peerId);
        }

        server.refuse = {};
        server.instead = { entrar: "ok" };
        await friend("estranho");
        askToWatch("estranho");
        offer("estranho");
        await turns();
        assert.deepEqual(serverReplies("estranho"), [{ op: "error", live: rt.local!.server!.live, n: 1, reason: "wait" }]);
        rig.room.disconnectPeer("estranho");

        server.refuse = { entrar: "mudo" };
        await friend("lento");
        askToWatch("lento");
        offer("lento");
        await seconds(rig, 8);
        assert.equal(serverReplies("lento").at(-1).reason, "wait");
        assert.notEqual(rt.local, null);
    });

    test("expulso enquanto o servidor respondia: sai de la tambem, e nao recebe a resposta", async () => {
        await startStreaming(viaServer());
        await friend("peerA");
        askToWatch("peerA");
        let answer!: () => void;
        const call = server.call.bind(server);
        server.call = async (port, token, body) => {
            if (JSON.parse(body).op === "entrar") await new Promise<void>(resolve => {
                answer = resolve;
            });
            return call(port, token, body);
        };
        offer("peerA");
        kickViewer("peerA");
        await turns();
        answer();
        await turns();
        assert.deepEqual(server.ops(), ["iniciar", "tirar", "entrar", "tirar"]);
        assert.deepEqual(serverReplies("peerA"), []);

        // e com a live ja parada, nada mais sai
        await friend("peerB", undefined, OTHER_ID);
        askToWatch("peerB");
        offer("peerB");
        stopStreaming();
        answer();
        await turns();
        assert.deepEqual(serverReplies("peerB"), []);
        assert.equal(server.ops().at(-1) === "tirar", false);
    });

    test("quem entrou e quem caiu do servidor ficam no log", async () => {
        await startStreaming(viaServer());
        await friend("peerA");
        askToWatch("peerA");
        server.notices = [{ v: 1, op: "aviso", que: "amigoEntrou", amigo: "peerA" }, { v: 1, op: "aviso", que: "amigoSaiu", amigo: "peerA", motivo: "caiu" }];
        await seconds(rig, 3);
        const lines = since().filter(l => l.includes("receb") && l.includes("Bia"));
        assert.ok(lines.some(l => l.endsWith("está recebendo a live pelo servidor")), lines.join("\n"));
        assert.ok(lines.some(l => l.endsWith("parou de receber a live pelo servidor (caiu)")), lines.join("\n"));
    });


    test("o canal de voz pisca: sai da lista calado; com o pedido para assistir de novo, volta e recebe \"a live vai pelo servidor\"", async () => {
        await friend("peerA");
        const mine = await onAir();
        askToWatch("peerA");
        await turns();
        const invites = () => repliesTo(rig.room, "peerA").filter(m => (m as { op: string; }).op === "server").length;
        assert.equal(invites(), 1);
        // repetido por quem ainda esta na lista: nada muda
        askToWatch("peerA");
        await turns();
        assert.equal(invites(), 1);

        setMembers(rig, [OTHER_ID]);
        await seconds(rig, 1);
        assert.equal(mine.viewers.has("peerA"), false);
        setMembers(rig, [FRIEND_ID, OTHER_ID]);
        await seconds(rig, 1);
        askToWatch("peerA");
        await turns();
        assert.equal(mine.viewers.has("peerA"), true);
        assert.equal(invites(), 2);
        offer("peerA", 2);
        await turns();
        assert.equal((serverReplies("peerA").at(-1) as { op: string; }).op, "answer");
    });
    // #endregion
    // #region som

    describe("com som", () => {
        let audio: ReturnType<typeof installWebAudio>;
        let endAudio: (r: unknown) => void;

        beforeEach(() => {
            audio = installWebAudio();
            resetScreenAudioChromiumForTests();
            rig.native.telinha.startScreenAudio = async () => ({ ok: true, id: 8, sampleRate: 48000, channels: 2 });
            rig.native.telinha.readScreenAudio = () => new Promise(resolve => {
                endAudio = resolve;
            });
        });

        afterEach(() => audio.restore());

        test("o som da janela vai pela conexao direta, e a imagem nunca", async () => {
            await startStreaming(windowOptions({ via: "server", withAudio: true }));
            assert.deepEqual(callsOf("startScreenAudio").map(c => c.args), [["window:1234:0"]]);
            await turns();
            assert.equal(local()!.hasAudio, true);
            await friend("peerA");
            askToWatch("peerA");
            assert.equal(repliesTo(rig.room, "peerA")[0].audio, true);
            const [sent, ...more] = streamsTo(rig.room, "peerA");
            assert.deepEqual(more, []);
            assert.deepEqual(sent.metadata, { kind: STREAM_KIND_AUDIO });
            assert.deepEqual(sent.stream.getTracks().map(t => t.kind), ["audio"]);

            kickViewer("peerA");
            assert.equal(removalsFrom(rig.room, "peerA").length, 1);
            stopStreaming();
            assert.deepEqual(callsOf("stopScreenAudio").map(c => c.args), [[8]]);
        });

        test("o servidor reinicia: o som segue pela conexao direta, sem ser mandado de novo", async () => {
            await friend("peerA");
            await startStreaming(viaServer({ withAudio: true }));
            askToWatch("peerA");
            restartServer();
            await seconds(rig, 3);
            const { live } = rt.local!.server!;
            assert.equal(server.live, live);
            assert.deepEqual(invites("peerA"), [{ op: "server", live, audio: true }, { op: "server", live, audio: true }]);
            assert.equal(streamsTo(rig.room, "peerA").length, 1);
            assert.deepEqual([callsOf("startScreenAudio").length, callsOf("stopScreenAudio").length, removalsFrom(rig.room, "peerA").length], [1, 0, 0]);
        });

        test("o amigo sai enquanto o som era preparado: o som e tirado; falha so vai para o log", async () => {
            await startStreaming(viaServer({ withAudio: true }));
            await friend("peerA");
            rig.room.addStreamMode = "manual";
            askToWatch("peerA");
            rig.room.receive("watch", { op: "stop" }, "peerA");
            const before = removalsFrom(rig.room, "peerA").length;
            rig.room.settleStreams();
            await turns();
            assert.equal(removalsFrom(rig.room, "peerA").length, before + 1);

            rig.room.addStreamMode = "reject";
            askToWatch("peerA");
            await turns();
            assert.equal(rt.local!.viewers.has("peerA"), true, "a imagem segue");
            assert.ok(since().some(l => l.startsWith("Falha ao mandar o som para ")));
        });

        test("o som nao comeca: a live segue sem ele, com o aviso de hoje", async () => {
            rig.native.telinha.startScreenAudio = async () => ({ ok: false, reason: "o antivírus bloqueou o ajudante de áudio (telinha-audio.exe)", helperProblem: "blocked" });
            await startStreaming(viaServer({ withAudio: true }));
            await turns();
            assert.equal(local()!.hasAudio, false);
            assert.ok(since().some(l => l.endsWith("Transmitindo sem áudio.")));
            await friend("peerA");
            askToWatch("peerA");
            assert.equal(repliesTo(rig.room, "peerA")[0].audio, false);
            assert.deepEqual(rig.room.streamsAdded, []);
        });

        test("o som demora mais que os prazos da live: ela espera por ele, sem culpar o servidor", async () => {
            let opened!: (r: unknown) => void;
            rig.native.telinha.startScreenAudio = () => new Promise(resolve => {
                opened = resolve;
            });
            const starting = startStreaming(viaServer({ withAudio: true }));
            await seconds(rig, 13);
            opened({ ok: true, id: 9, sampleRate: 48000, channels: 2 });
            await starting;
            assert.equal(rt.local!.info.hasAudio, true);
        });

        test("o som para no meio, ou com a live ainda abrindo: avisa e segue", async () => {
            const text = "A transmissão continua, mas sem áudio: o ajudante fechou.";
            await startStreaming(viaServer({ withAudio: true }));
            assert.equal(rt.lastError, null);
            endAudio({ pcm: null, ended: true, reason: "o ajudante fechou" });
            await turns();
            assert.equal(rt.lastError, text);
            assert.notEqual(rt.local, null);
            await friend("peerA");
            askToWatch("peerA");
            assert.equal(repliesTo(rig.room, "peerA")[0].audio, false, "quem chega depois nao recebe o som morto");
            stopStreaming();
            await turns();

            program = new FakeProgram();
            program.connecting = [];
            Object.assign(rig.native.telinha, program.natives());
            const starting = startStreaming(viaServer({ withAudio: true }));
            await turns();
            endAudio({ pcm: null, ended: true, reason: "o ajudante fechou" });
            await turns();
            program.say(net("connected"));
            await starting;
            await turns();
            assert.equal(rt.lastError, text);
            assert.equal(local()!.hasAudio, false);
            await friend("peerB", undefined, OTHER_ID);
            askToWatch("peerB");
            assert.equal(repliesTo(rig.room, "peerB")[0].audio, false);
            assert.deepEqual(rig.room.streamsAdded, []);
        });

        test("a live falha com o som ja aberto, ou abrindo: o som fecha junto", async () => {
            server.refuse = { iniciar: "ocupado" };
            await failedStart(viaServer({ withAudio: true }));
            await turns();
            assert.equal(callsOf("stopScreenAudio").length, 1);

            let opened!: (r: unknown) => void;
            rig.native.telinha.startScreenAudio = () => new Promise(resolve => {
                opened = resolve;
            });
            await failedStart(viaServer({ withAudio: true }));
            opened({ ok: true, id: 9, sampleRate: 48000, channels: 2 });
            await turns();
            assert.deepEqual(callsOf("stopScreenAudio").at(-1)!.args, [9]);
        });
    });

    // #endregion
    // #region pelo canal de dados

    // a mesma live, com o servidor atras dos relays (core/server/channel.ts) em vez do tunel
    describe("pelo endereco publicado", () => {
        const TOKENS_KEY = "telinha-identity-tokens-v1";
        let relay: FakeLiveRelay;
        /** as conexoes que o plugin abriu com o servidor */
        const pcs = () => FakeRTCPeerConnection.instances.filter(pc => pc.dataChannels.length);

        beforeEach(async () => {
            dataStoreData.set(TOKENS_KEY, { [ME_ID]: { idToken: "prova", expiresAt: Date.now() + 3_600_000, fingerprint: (await getLocalCertificate()).fingerprint } });
            pluginSettings.set("liveServerAddress", envelope.servidor.endereco);
            relay = new FakeLiveRelay();
            relay.answer = async request => {
                const { body } = await server.call(8787, TOKEN, JSON.stringify(request));
                const { avisos, ...reply } = JSON.parse(body);
                return reply;
            };
            setRendezvous((request, signal) => relay.meet(request, signal));
            setServerLinkOpener(openChannelLink);
        });

        afterEach(() => {
            setServerLinkOpener(openTunnelLink);
            setRendezvous(null);
            dataStoreData.delete(TOKENS_KEY);
        });

        /** Passa o tempo ate o plugin abrir a conexao `n`, e espera o canal: a cifra corre no tempo real. */
        async function channelOpens(n: number) {
            await secondsUntil(() => pcs().length >= n, 20);
            await eventually(() => relay.channels.length >= n);
            await cipherDone();
        }

        /** O aparelho reiniciou: o canal emudece sem fechar. */
        function serverSilent() {
            relay.channels.at(-1)!.sendImpl = null;
            pcs().at(-1)!.setConnectionState("disconnected");
        }

        test("um canal do comeco ao fim: comeca, recebe o amigo, encerra, e so entao fecha", async () => {
            await friend("peerA");
            await startStreaming(viaServer());
            assert.deepEqual([relay.asked.length, pcs().length], [1, 1]);
            askToWatch("peerA");
            offer("peerA");
            await turns();
            assert.deepEqual(serverReplies("peerA"), [{ op: "answer", live: rt.local!.server!.live, n: 1, sdp: "resposta de oferta 1" }]);
            await seconds(rig, 30);
            assert.ok(server.asked.length > 12, "com o sinal de vida");
            stopStreaming();
            await turns();
            assert.deepEqual(server.ops(), ["iniciar", "entrar", "encerrar"]);
            assert.deepEqual([relay.asked.length, pcs()[0].connectionState], [1, "closed"]);
            assertNothingLeft();
        });

        test("o servidor recusa a pessoa: nao comeca, e nao ha live a encerrar la", async () => {
            relay.reply = { v: 1, op: "erro", motivo: "naoLiberado" };
            assert.equal(await failedStart(), "Você não está liberado neste servidor." + DIRECT);
            await turns();
            assert.deepEqual([relay.asked.length, pcs()[0].connectionState], [1, "closed"]);
            assertNothingLeft();
        });

        test("sem autorizar o Telinha no Discord: nao comeca, e nada vai ao servidor", async () => {
            dataStoreData.delete(TOKENS_KEY);
            assert.equal(await failedStart(), "Autorize o Telinha no Discord para usar o servidor." + DIRECT);
            await turns();
            assert.deepEqual([relay.asked.length, pcs().length, server.asked.length], [0, 0, 0]);
            assertNothingLeft();
        });

        test("outra pessoa entrou entre a resposta e o clique: o erro diz quem e, e a live dela fica la", async () => {
            UserStore.addUsers(makeUser(OTHER_ID, "caio", { globalName: "Caio" }));
            relay.answer = ({ n }) => ({ v: 1, n, op: "erro", motivo: "ocupado", quem: OTHER_ID });
            assert.equal(await failedStart(), "Servidor ocupado: Caio está transmitindo." + DIRECT);
            await turns();
            assert.deepEqual(server.ops(), [], "nada a encerrar");
            assertNothingLeft();
        });

        test("so o canal cai: outro abre, e a live segue com o mesmo programa", async () => {
            await friend("peerA");
            await startStreaming(viaServer());
            askToWatch("peerA");
            relay.channels[0].close();
            await channelOpens(2);
            await seconds(rig, 20);
            assert.equal(local()!.captureWarning, null);
            assert.deepEqual([program.started.length, program.stops, relay.asked.length, invites("peerA").length], [1, [], 2, 1]);
            assert.deepEqual(server.ops(), ["iniciar"]);
        });

        test("expulso com o canal caido e o servidor recusando abrir outro: sai de la quando o canal volta", async () => {
            await friend("peerA");
            await startStreaming(viaServer());
            askToWatch("peerA");
            relay.channels[0].close();
            const accept = relay.reply;
            relay.reply = { v: 1, op: "erro", motivo: "muitosPedidos" };
            kickViewer("peerA");
            await channelOpens(2);
            await eventually(() => pcs().at(-1)!.connectionState === "closed");
            assert.deepEqual(server.ops(), ["iniciar"]);
            relay.reply = accept;
            await channelOpens(3);
            await seconds(rig, 4);
            assert.deepEqual(server.ops(), ["iniciar", "tirar"]);
        });

        /** A conexao seguinte leva 6 s no relay. O que volta espera o pedido dela sair do plugin. */
        function slowRelay() {
            const before = pcs().length;
            let sent = false;
            const { meet } = relay;
            relay.meet = async (request, signal) => {
                relay.meet = meet;
                const pc = pcs().at(-1)!;
                sent = true;
                await new Promise(resolve => setTimeout(resolve, 6000));
                // o servidor falso atende a ultima conexao: a deste pedido
                const all = FakeRTCPeerConnection.instances;
                all.push(...all.splice(all.indexOf(pc), 1));
                return meet(request, signal);
            };
            return async () => {
                await secondsUntil(() => pcs().length > before, 5);
                await eventually(() => sent);
            };
        }

        /** O que o servidor recebeu, fora o sinal de vida: o pedido e a live dele. */
        const received = () => server.asked.filter(r => r.op !== "estado").map(r => [r.op, r.live]);

        test("parada com o canal caido e transmitida de novo: o \"encerrar\" que chega depois nao derruba a live nova", async () => {
            await startStreaming(viaServer());
            const { live } = rt.local!.server!;
            const sent = slowRelay();
            relay.channels[0].close();
            await sent();
            stopStreaming();
            await startStreaming(viaServer());
            const next = rt.local!.server!.live;
            await secondsUntil(() => relay.channels.length === 3, 10);
            await eventually(() => received().length > 2);
            await seconds(rig, 4);
            assert.deepEqual(received(), [["iniciar", live], ["iniciar", next], ["encerrar", live]]);
            assert.deepEqual([server.live, program.started.length, local()!.captureWarning], [next, 2, null]);
        });

        test("parada com o canal ainda abrindo e transmitida de novo: o \"iniciar\" da primeira nunca sai", async () => {
            const sent = slowRelay();
            const first = failedStart();
            await sent();
            stopStreaming();
            await first;
            await startStreaming(viaServer());
            const { live } = rt.local!.server!;
            await secondsUntil(() => relay.channels.length === 2, 10);
            await seconds(rig, 4);
            assert.deepEqual(received(), [["iniciar", live]]);
            assert.deepEqual([server.live, local()!.captureWarning], [live, null]);
        });

        test("o servidor reinicia sem fechar o canal: a live volta sozinha, com o mesmo id", async () => {
            await friend("peerA");
            const mine = await onAir();
            askToWatch("peerA");
            serverSilent();
            restartServer();
            await channelOpens(2);
            await secondsUntil(() => server.live === mine.server!.live && local()!.captureWarning === null, 10);
            assert.equal(rt.local === mine, true);
            assert.deepEqual([program.started.length, program.stops, invites("peerA").length], [2, [5], 2]);
            assert.equal(relay.asked.length, 2, "a volta usa o canal que ja abriu");
        });

        test("os relays nao levam mais nada: insiste por 120 s, encerra, e nenhuma conexao sobra", async () => {
            await onAir();
            relay.reply = null;
            serverSilent();
            const waited = await secondsUntil(() => !rt.local, 150);
            assert.ok(waited >= 120, `${waited} s`);
            assert.equal(getState().lastError, LATE_ENDED);
            await secondsUntil(() => pcs().every(pc => pc.connectionState === "closed"), 60);
            const asked = pcs().length;
            await seconds(rig, 60);
            assert.equal(pcs().length, asked, "parou de tentar");
            assert.ok(relay.signals.every(signal => signal.aborted));
        });
    });

    // #endregion
});
