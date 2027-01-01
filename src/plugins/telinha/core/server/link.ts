/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O cano ate o servidor da live pelo tunel de teste: cada pedido e um POST pelo processo principal (native.ts →
// liveServerCall), e os avisos do servidor vem dentro das respostas.

import { errorText, logThrottled } from "@plugins/telinha/core/log";
import { getNative } from "@plugins/telinha/core/nativeApi";

import type { ServerAddress } from "./flags";
import { ServerError, type ServerLink, type ServerNotice, type ServerReply } from "./types";

/** Quanto se espera a resposta de um pedido; "entrar" monta a conexao do amigo no servidor. */
export const answerMs = (op: string) => op === "entrar" ? 8000 : 3000;

/** null = o endereco nao e de um tunel (o publicado e do channel.ts). */
export function openTunnelLink(address: ServerAddress): ServerLink | null {
    if (address.kind !== "tunnel") return null;
    const { port, token } = address;
    const listeners = new Set<(n: ServerNotice) => void>();
    let closed = false;
    let lastN = 0;

    const call = async (op: string, fields: object): Promise<ServerReply> => {
        const n = ++lastN;
        let reply: any;
        try {
            const { status, body } = await getNative().liveServerCall(port, token, JSON.stringify({ ...fields, v: 1, n, op }));
            if (status !== 200) throw new Error(`HTTP ${status}`);
            reply = JSON.parse(body);
            if (reply?.v !== 1 || reply.n !== n || typeof reply.op !== "string") throw new Error("resposta inválida");
        } catch (e) {
            logThrottled(`live-server:${op}`, "warn", `Servidor da live: "${op}" sem resposta (${errorText(e)})`);
            throw new ServerError("semResposta");
        }
        // antes de responder, e tambem numa resposta fora do prazo: o servidor manda cada aviso uma vez so
        for (const notice of Array.isArray(reply.avisos) ? reply.avisos : []) {
            if (notice?.op === "aviso") for (const cb of listeners) cb(notice);
        }
        if (reply.op === "erro") throw new ServerError(reply.motivo, reply.quem);
        // o modo de teste nao tem conta: a live que estiver la pode ser de outro PC
        if (reply.op === "estado" && reply.live) reply.quem = "";
        return reply;
    };

    return {
        async ask(op, fields = {}, timeoutMs = answerMs(op)) {
            if (closed) throw new ServerError("semResposta");
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new ServerError("semResposta")), timeoutMs);
            });
            try {
                return await Promise.race([call(op, fields), late]);
            } finally {
                clearTimeout(timer);
            }
        },
        onNotice(cb) {
            listeners.add(cb);
            return () => void listeners.delete(cb);
        },
        close() {
            closed = true;
            listeners.clear();
        }
    };
}
