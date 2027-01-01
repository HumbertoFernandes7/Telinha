/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Leva um pedido (envelope.ts) ao servidor da live pelos mesmos relays Nostr da sala: publica no topico do servidor, escuta o
// da volta e para na primeira que abre na cifra. So passa por aqui o "ligar" de quem vai transmitir pelo servidor (channel.ts)
// e, uma vez por dia, o uso do Telinha (usage.ts).
//
// Os WebSockets sao proprios, e so existem durante o pedido: um relay que recusa algo num socket do Trystero sai tambem da
// sala. Um relay fora do ar, lento ou que manda lixo nao conta: basta um dos 8 levar e trazer.

import { RELAY_URLS } from "@plugins/telinha/protocol";
import { createEvent } from "trystero";

import type { Rendezvous } from "./channel";

/** o pedido ou a volta podem se perder; a quem repete, o servidor manda a mesma volta */
const REPEAT_MS = [1000, 2500];
/** uma volta tem poucos KB */
const MAX_MESSAGE_CHARS = 32_768;

/** O tipo do evento, pela conta do createEvent. */
const kindOf = (topic: string) => 20_000 + [...topic].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 10_000;

/** O texto do evento que o relay entregou; null = recusa, aviso, lixo ou grande demais. */
function eventContent(data: unknown): string | null {
    if (typeof data !== "string" || data.length > MAX_MESSAGE_CHARS) return null;
    try {
        const [type, , event] = JSON.parse(data);
        return type === "EVENT" && typeof event.content === "string" ? event.content : null;
    } catch {
        return null;
    }
}

export const meetByRelays: Rendezvous = async (request, signal) => {
    // assina uma vez so: repetir e mandar os mesmos bytes
    const event = await createEvent(request.topic, request.text);
    // desistiram durante a assinatura: nenhum relay chega a abrir
    signal.throwIfAborted();
    // sem `since`: com o relogio de alguem errado, ele esconderia a volta
    const listen = JSON.stringify(["REQ", "volta", { kinds: [kindOf(request.replyTopic)], "#x": [request.replyTopic] }]);
    const sockets = RELAY_URLS.map(url => new WebSocket(url));
    const repeat = () => {
        for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(event);
    };
    const timers = REPEAT_MS.map(ms => setTimeout(repeat, ms));
    try {
        return await new Promise<string>((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
            for (const socket of sockets) {
                socket.onopen = () => {
                    // escuta antes de pedir: o relay so repassa, e a volta nao fica guardada nele
                    socket.send(listen);
                    socket.send(event);
                };
                socket.onclose = () => {
                    // sem internet, todos fecham na hora: quem espera tenta de novo mais cedo
                    if (sockets.every(s => s.readyState === WebSocket.CLOSED)) reject(new Error("nenhum relay atendeu"));
                };
                socket.onmessage = async ({ data }) => {
                    const reply = eventContent(data);
                    // qualquer um pode escrever no topico da volta
                    if (reply !== null && await request.open(reply) !== null) resolve(reply);
                };
            }
        });
    } finally {
        timers.forEach(clearTimeout);
        for (const socket of sockets) socket.close();
    }
};
