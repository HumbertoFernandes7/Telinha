/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// The Nostr relays, fake and without network: the global WebSocket talks to one FakeRelay per address. A good relay keeps
// each connection's subscription, checks the event's id and delivers it to whoever listens to that kind and topic.
//
//   const relays = installRelays();                                  // restore() at the end
//   relays.at(0).connect = socket => socket.drop();                  // this one is down
//   relays.at(1).receive = socket => socket.deliver("not json");     // and this one answers garbage
//   relays.onEvent = event => { ... };                               // every event a relay accepted
//
// The live server behind them: FakeLiveRelay.serve() (@test/helpers/live-relay).

import { createHash } from "node:crypto";

import { RELAY_URLS } from "@plugins/telinha/protocol";

export interface NostrEvent {
    id: string;
    pubkey: string;
    created_at: number;
    kind: number;
    tags: string[][];
    content: string;
    sig: string;
}

export class FakeSocket {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    /** 0 connecting, 1 open, 3 closed */
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: unknown; }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    /** what the plugin sent, oldest first */
    readonly sent: string[] = [];

    constructor(readonly relay: FakeRelay) {
        relay.sockets.push(this);
        queueMicrotask(() => relay.connect(this));
    }

    send(data: string) {
        if (this.readyState === 0) throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
        if (this.readyState !== 1) return;
        this.sent.push(data);
        queueMicrotask(() => this.relay.receive(this, data));
    }

    close() {
        this.readyState = 3;
    }

    /** The relay takes the connection. */
    accept() {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
    }

    /** The relay says something. */
    deliver(data: unknown) {
        if (this.readyState === 1) this.onmessage?.({ data });
    }

    /** The relay is down, or hangs up. */
    drop() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onerror?.();
        this.onclose?.();
    }
}

export class FakeRelay {
    /** every connection, oldest first */
    readonly sockets: FakeSocket[] = [];
    private readonly filters = new Map<FakeSocket, { kinds: number[]; "#x": string[]; }>();

    constructor(private readonly all: FakeRelays) { }

    /** what it does with a new connection */
    connect = (socket: FakeSocket) => socket.accept();

    /** what it does with what arrives */
    receive = (socket: FakeSocket, text: string) => {
        const [type, ...rest] = JSON.parse(text);
        if (type === "REQ") {
            this.filters.set(socket, rest[1]);
            socket.deliver(JSON.stringify(["EOSE", rest[0]]));
        } else if (type === "EVENT") {
            const ok = this.publish(rest[0]);
            socket.deliver(JSON.stringify(["OK", rest[0].id, ok, ok ? "" : "invalid: bad event id"]));
        }
    };

    /** Delivers an event to who listens to it; false = refused. */
    publish(event: NostrEvent): boolean {
        const { pubkey, created_at, kind, tags, content } = event;
        if (createHash("sha256").update(JSON.stringify([0, pubkey, created_at, kind, tags, content])).digest("hex") !== event.id) return false;
        for (const [socket, filter] of this.filters) {
            if (filter.kinds.includes(kind) && tags.some(([name, topic]) => name === "x" && filter["#x"].includes(topic))) socket.deliver(JSON.stringify(["EVENT", "sub", event]));
        }
        this.all.onEvent?.(event);
        return true;
    }
}

export class FakeRelays {
    readonly byUrl = new Map(RELAY_URLS.map(url => [url, new FakeRelay(this)]));
    onEvent: ((event: NostrEvent) => void) | null = null;

    constructor(readonly restore: () => void) { }

    get all() {
        return [...this.byUrl.values()];
    }

    at(index: number) {
        return this.all[index];
    }

    /** every connection to any relay */
    get sockets() {
        return this.all.flatMap(relay => relay.sockets);
    }
}

export function installRelays(): FakeRelays {
    const g = globalThis as { WebSocket: unknown; };
    const before = g.WebSocket;
    const relays = new FakeRelays(() => void (g.WebSocket = before));
    g.WebSocket = class extends FakeSocket {
        constructor(url: string) {
            const relay = relays.byUrl.get(url);
            if (!relay) throw new Error(`fake relays: no relay at ${url}`);
            super(relay);
        }
    };
    return relays;
}
