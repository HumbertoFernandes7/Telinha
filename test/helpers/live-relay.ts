/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O servidor da live do outro lado dos relays (core/server/channel.ts), de mentira e sem rede: abre o "ligar" com a chave de
// servidor/testdata/envelope.json, pela crypto do Node e nao pelo envelope.ts, e fala no canal que o plugin abriu na conexao
// falsa (precisa do installWebRtc). Atende tambem o "uso" (core/server/usage.ts), que nao abre canal.

import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Rendezvous } from "@plugins/telinha/core/server/channel";
import type { FakeRelays, NostrEvent } from "@test/fakes/relays";
import { createEvent } from "@test/fakes/trystero";
import { type FakeRTCDataChannel, FakeRTCPeerConnection } from "@test/fakes/webrtc";

interface Example { nome: string; fio: string; }

/** Os exemplos da cifra, os mesmos dos testes do servidor; o formato esta no "leiaMe" do arquivo. */
export const envelope: {
    servidor: { endereco: string; privada: string; publica: string; topico: string; };
    enderecosRuins: { nome: string; texto: string; }[];
    pedidos: (Example & { usoUnico: string; nonce: string; claro: string; topicoVolta: string; voltas: (Example & { claro: string; })[]; voltasRuins: Example[]; })[];
} = JSON.parse(readFileSync(join(__dirname, "..", "..", "servidor", "testdata", "envelope.json"), "utf8"));

const MARK = "telinha-live-1";
const hex = (text: string) => Buffer.from(text, "hex");
const derive = (secret: Uint8Array, salt: Uint8Array, use: string, size: number) => Buffer.from(hkdfSync("sha256", secret, salt, `${MARK}|${use}`, size));

/** A chave privada X25519 (hexadecimal) em PKCS8, o unico formato que as duas cryptos leem. */
export const pkcs8 = (privateHex: string) => hex("302e020100300506032b656e04220420" + privateHex);

/** Abre o pedido como o servidor; `seal` fecha a volta dele. */
function openRequest(text: string) {
    const bytes = Buffer.from(text, "base64url");
    const once = bytes.subarray(9, 41);
    const secret = diffieHellman({
        privateKey: createPrivateKey({ key: pkcs8(envelope.servidor.privada), format: "der", type: "pkcs8" }),
        publicKey: createPublicKey({ key: Buffer.concat([hex("302a300506032b656e032100"), once]), format: "der", type: "spki" })
    });
    const salt = Buffer.concat([once, hex(envelope.servidor.publica)]);
    const opener = createDecipheriv("aes-256-gcm", derive(secret, salt, "pedido", 32), bytes.subarray(41, 53)).setAAD(bytes.subarray(0, 41)).setAuthTag(bytes.subarray(-16));
    const message = JSON.parse(Buffer.concat([opener.update(bytes.subarray(53, -16)), opener.final()]).toString());
    const replyTopic = derive(secret, salt, "volta", 20).toString("hex");
    const seal = (reply: object) => {
        const nonce = Buffer.alloc(12, 7);
        const sealer = createCipheriv("aes-256-gcm", derive(secret, salt, "resposta", 32), nonce).setAAD(Buffer.from(`${MARK}|${replyTopic}`));
        return Buffer.concat([nonce, sealer.update(JSON.stringify(reply)), sealer.final(), sealer.getAuthTag()]).toString("base64url");
    };
    return { message, replyTopic, seal };
}

export const HELLO = { v: 1, op: "oi", versao: 1, dono: "111111111111111111", live: "", max: 5, tetoKbps: 20_000 };
export const ANSWER_SDP = "resposta do servidor";

export class FakeLiveRelay {
    /** os "ligar" que chegaram, ja abertos */
    readonly asked: any[] = [];
    /** os "uso", tambem */
    readonly usage: any[] = [];
    readonly signals: AbortSignal[] = [];
    /** os canais que o plugin abriu, com a conexao de cada um */
    readonly channels: FakeRTCDataChannel[] = [];
    readonly pcs: FakeRTCPeerConnection[] = [];
    /** o que volta pelo relay; null = nada volta */
    reply: object | null = { v: 1, op: "ligou", resposta: ANSWER_SDP };
    /** o que volta de um "uso"; null = nada volta */
    usageReply: object | null = { v: 1, op: "anotado" };
    /** o que o servidor diz ao abrir o canal; null = nada */
    hello: object | null = HELLO;
    /** a resposta a um pedido no canal; undefined = nenhuma. Da para responder depois com say() */
    answer: (request: any) => unknown = ({ n }) => ({ v: 1, n, op: "ok" });

    /** Atende um pedido; null = fica calado. */
    private handle(text: string) {
        const { message, replyTopic, seal } = openRequest(text);
        if (message.op === "uso") {
            this.usage.push(message);
            return this.usageReply && { replyTopic, text: seal(this.usageReply) };
        }
        this.asked.push(message);
        if (!this.reply) return null;
        const pc = FakeRTCPeerConnection.instances.findLast(p => p.dataChannels.length)!;
        const [channel] = pc.dataChannels;
        this.pcs.push(pc);
        this.channels.push(channel);
        channel.sendImpl = async text => {
            const answer = await this.answer(JSON.parse(text));
            if (answer) this.say(answer, channel);
        };
        const { hello } = this;
        pc.setRemoteDescriptionImpl = () => {
            if (hello) queueMicrotask(() => channel.receive(JSON.stringify(hello)));
        };
        return { replyTopic, text: seal(this.reply) };
    }

    meet: Rendezvous = (request, signal) => {
        this.signals.push(signal);
        const reply = this.handle(request.text);
        return reply ? Promise.resolve(reply.text) : new Promise(() => { });
    };

    /** Atende pelos relays: cada pedido uma vez so, e a cada copia dele a mesma volta assinada, em todos. */
    serve(relays: FakeRelays) {
        const replies = new Map<string, Promise<NostrEvent | null>>();
        relays.onEvent = async ({ tags, content }) => {
            if (tags[0][1] !== envelope.servidor.topico) return;
            if (!replies.has(content)) {
                const reply = this.handle(content);
                replies.set(content, reply ? createEvent(reply.replyTopic, reply.text).then(event => JSON.parse(event)[1]) : Promise.resolve(null));
            }
            const event = await replies.get(content);
            if (event) for (const relay of relays.all) relay.publish(event);
        };
    }

    /** O servidor fala (no ultimo canal). Num canal fechado, ninguem ouve. */
    say(message: unknown, channel = this.channels.at(-1)!) {
        if (channel.readyState === "open") channel.receive(JSON.stringify(message));
    }
}
