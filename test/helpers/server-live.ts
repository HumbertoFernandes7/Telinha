/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O telinha-live.exe e o servidor da live de mentira, para os testes que transmitem pelo servidor com o resto do nucleo de
// verdade (core/streaming.server*.test.ts).

import assert from "node:assert/strict";

import type { LiveEvent } from "@plugins/telinha/core/server/types";

type EventOf<E extends LiveEvent["ev"]> = Extract<LiveEvent, { ev: E; }>;

export const TOKEN = "segredo-do-tunel";
export const KEYS = { sobe: "c29iZS1zZWNyZXRh", desce: "ZGVzY2Utc2VjcmV0YQ", salSobe: "c2FsLXNvYmU", salDesce: "c2FsLWRlc2Nl" };
export const ROUTES = "192.168.0.7:50123,203.0.113.9:50123";
export const SERVER_ROUTE = "203.0.113.50:443";

export const ready = (over: Partial<EventOf<"ready">> = {}): LiveEvent => ({
    ev: "ready", gpu: "AMD Radeon RX 7800 XT", encoder: "AMDh265Encoder", encoderRefused: "", srcW: 2560, srcH: 1440, w: 1920, h: 1080,
    fps: 60, kbps: 12_000, monitorHz: 180, borderOff: 1, throttled: 1, gpuClass: "high", ...over
});
export const routes: LiveEvent = { ev: "routes", list: ROUTES };
export const net = (state: EventOf<"net">["state"]): LiveEvent => ({ ev: "net", state });
export const ended = (reason: EventOf<"end">["reason"]): LiveEvent => ({ ev: "end", reason });
export const stats = (over: Partial<EventOf<"stats">> = {}): LiveEvent => ({
    ev: "stats", t: 1, captured: 60, encoded: 60, skipped: 0, msAvg: 5, msP95: 7, arriveMsAvg: 1, encodeMsAvg: 4, gapMsMax: 20, kbps: 11_900, keys: 0,
    w: 1920, h: 1080, loss: 0, rtt: 21, resent: 0, viewers: 1, cap: 12_000, idleMs: 0, gpuClass: "high", ...over
});

/**
 * O telinha-live.exe por tras dos natives: `say` e o que ele escreve. A leitura volta com o que houver, ou vazia no prazo.
 * Um por vez, como em liveMain.ts: cada abertura tem um id (5, 6, 7...), e os de um programa anterior nao valem mais.
 */
export class FakeProgram {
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
            startLive: async (opts: { server?: boolean; }) => {
                this.started.push(opts);
                this.id++;
                this.queue = [];
                this.over = false;
                const result = await this.startImpl();
                // so com as imagens, ele nao fala com servidor nenhum
                if (this.opening) this.say(...this.opening.filter(e => e.ev !== "routes" || opts.server !== false));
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
export class FakeServer {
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
