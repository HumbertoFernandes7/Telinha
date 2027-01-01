/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O servidor da live visto pela tela do dono (core/server/owner.ts), de mentira e sem rede: a lista de quem pode transmitir e
// os canos abertos ate ele. Importe @test/helpers/test-server-build antes: fora do build de teste nenhum cano abre.

import { createHash } from "node:crypto";

import { setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { ServerError, type ServerMotivo, type ServerReply } from "@plugins/telinha/core/server/types";

/** Um endereco valido, um para cada `n`. */
export function serverAddress(n = 1): string {
    const key = Buffer.alloc(32, n);
    const check = createHash("sha256").update("telinha-live-1|endereco").update(key).digest().subarray(0, 4);
    return "TL1-" + Buffer.concat([key, check]).toString("base64url");
}

/** O Telinha so transmite pelo servidor no Windows. Devolve como desfazer. */
export function onWindows(userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0") {
    const real = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
    return () => {
        if (real) Object.defineProperty(navigator, "userAgent", real);
        else delete (navigator as { userAgent?: string; }).userAgent;
    };
}

export class FakeOwnerServer {
    /** ID → nome de quem pode transmitir */
    readonly allowed = new Map<string, string>();
    /** quem usa o Telinha; undefined = um servidor antigo, que nao diz */
    users: { id: string; nome: string; visto: string; }[] | undefined;
    /** quantas pessoas cabem em cada parte da lista */
    perPart = Infinity;
    /** "lista", "lista depois de <id>", "liberar <id>" e "remover <id>", na ordem em que chegaram */
    readonly asked: string[] = [];
    links = 0;
    open = 0;
    /** o maior numero de pedidos esperando resposta ao mesmo tempo */
    atOnce = 0;
    private waiting = 0;
    /** null = aceita */
    private readonly refusals: (ServerMotivo | null)[] = [];
    private gate: Promise<void> | null = null;

    constructor() {
        setServerLinkOpener(() => {
            this.links++;
            this.open++;
            let closed = false;
            return {
                ask: (op, fields) => closed ? Promise.reject(new ServerError("semResposta")) : this.ask(op, fields as { id: string; nome?: string; depois?: string; }),
                onNotice: () => () => { },
                close: () => {
                    if (!closed) this.open--;
                    closed = true;
                }
            };
        });
    }

    /** Os proximos pedidos dao estes erros, um cada. */
    refuse(...motivos: ServerMotivo[]) {
        this.refusals.push(...motivos);
    }

    /** Aceita os `n` proximos pedidos, e os seguintes dao estes erros. */
    refuseAt(n: number, ...motivos: ServerMotivo[]) {
        this.refusals.push(...Array<null>(n).fill(null), ...motivos);
    }

    /** O servidor demora: nada tem resposta ate chamar o que isto devolve. */
    hold(): () => void {
        let release!: () => void;
        this.gate = new Promise(resolve => {
            release = () => {
                this.gate = null;
                resolve();
            };
        });
        return release;
    }

    private async ask(op: string, fields?: { id: string; nome?: string; depois?: string; }): Promise<ServerReply> {
        const after = fields?.depois;
        this.asked.push(op !== "lista" ? `${op} ${fields!.id}` : after ? `lista depois de ${after}` : op);
        this.atOnce = Math.max(this.atOnce, ++this.waiting);
        try {
            await this.gate;
            const motivo = this.refusals.shift();
            if (motivo) throw new ServerError(motivo);
            if (op === "liberar") this.allowed.set(fields!.id, fields!.nome!);
            if (op === "remover") this.allowed.delete(fields!.id);
            const base = { v: 1, n: 1 } as const;
            if (op !== "lista") return { ...base, op: "ok" };
            const liberados = [...this.allowed].map(([id, nome]) => ({ id, nome, desde: "2027-01-01T00:00:00Z" }));
            if (!this.users) return { ...base, op, liberados };
            const rest = this.users.filter(p => !after || BigInt(p.id) > BigInt(after)).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
            return { ...base, op, liberados, pessoas: rest.slice(0, this.perPart), ...(rest.length > this.perPart && { mais: true }) };
        } finally {
            this.waiting--;
        }
    }
}
