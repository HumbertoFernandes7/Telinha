/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Fechar o seletor (ui/SourcePickerModal.tsx) com a live comecando, com o nucleo de verdade por tras: pelo servidor, o comeco
// para na hora e nada vai ao ar depois; direto, a live segue; e a live que ja esta no ar nunca para por causa disso.
// Rodar:  pnpm test:file src/plugins/telinha/ui/SourcePickerModal.cancel.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { clearLastError, stopStreaming } from "@plugins/telinha/actions";
import { setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import type { LiveEvent, ServerLink, ServerReply } from "@plugins/telinha/core/server/types";
import { getState } from "@plugins/telinha/store";
import { act, fireEvent, render, screen, settle } from "@test/fakes/render";
import { caughtErrors, modals, pluginSettings, toasts } from "@test/fakes/vencord";
import { captureStream } from "@test/fakes/webrtc";
import { READY } from "@test/helpers/live-program";
import { onWindows, serverAddress } from "@test/helpers/server-owner";
import { type LiveScene, openLiveScene } from "@test/helpers/wpf-live";
import { openInHost, until } from "@test/helpers/wpf-modal";

import { openSourcePicker } from "./SourcePickerModal";

const SWITCH_LOCK = "Para mudar, pare e transmita de novo.";

/** O programa (natives) e o servidor (cano) de mentira: cada passo da abertura pode ficar parado ate `go()`. */
class FakeServerLive {
    /** os passos pelos quais a abertura passou */
    readonly steps: string[] = [];
    /** a live que esta no servidor */
    live = "";
    private queue: LiveEvent[] = [];
    private wake = () => { };
    private held: Promise<void> | undefined;
    /** solta o passo parado */
    go = () => { };

    /** O programa so chega (baixa), abre ou conecta depois do `go()`. */
    constructor(readonly slow?: "download" | "startLive" | "iniciar") {
        if (slow) {
            this.held = new Promise(resolve => {
                this.go = resolve;
            });
        }
    }

    private async step(name: string) {
        this.steps.push(name);
        if (name === this.slow) await this.held;
    }

    private say(...events: LiveEvent[]) {
        this.queue.push(...events);
        this.wake();
    }

    install({ native }: LiveScene) {
        let missing = this.slow === "download";
        Object.assign(native.addon!, {
            updateStatus: async () => ({ phase: "up-to-date", optionalMissing: missing ? [{ name: "telinha-live.exe", reason: "missing", gaveUp: false }] : [] }),
            updateCheck: async () => {
                await this.step("download");
                missing = false;
            }
        });
        Object.assign(native.telinha, {
            startLive: async () => {
                await this.step("startLive");
                this.say(READY, { ev: "routes", list: "192.0.2.1:1" });
                return { ok: true, id: 1, pid: 1 };
            },
            readLive: async () => {
                if (!this.queue.length) {
                    await new Promise<void>(resolve => {
                        const timer = setTimeout(resolve, 200);
                        this.wake = () => {
                            clearTimeout(timer);
                            resolve();
                        };
                    });
                }
                return { events: this.queue.splice(0), ended: false };
            },
            sendLive: async () => {
                this.say({ ev: "net", state: "connected" });
                return true;
            },
            stopLive: async () => void this.steps.push("stopLive")
        });
        setServerLinkOpener((): ServerLink => ({
            ask: async (op, fields): Promise<ServerReply> => {
                const live = (fields as { live?: string; } | undefined)?.live ?? "";
                if (op === "iniciar") {
                    await this.step(op);
                    this.live = live;
                    return { v: 1, n: 1, op: "pronto", rotas: ["192.0.2.9:1"], sid: 1, sobe: "", desce: "", salSobe: "", salDesce: "", tetoKbps: 20_000, maxAmigos: 5 };
                }
                if (op === "estado") return { v: 1, n: 1, op, live: this.live, max: 5, tetoKbps: 20_000 };
                if (op === "encerrar" && live === this.live) this.live = "";
                return { v: 1, n: 1, op: "ok" };
            },
            onNotice: () => () => { },
            close: () => { }
        }));
    }
}

/** As maneiras de fechar. */
const WAYS = {
    "Cancelar": (modal: ReturnType<typeof openInHost>) => modal.click("Cancelar"),
    "o X": () => void fireEvent.click(screen.getByRole("button", { name: "Fechar janela" })),
    // o Discord tira o modal da tela sem chamar nada dele
    "sumir da tela": () => act(() => modals.close(modals.top()!.key))
};

describe("fechar o seletor com a live comecando", () => {
    let scene: LiveScene;
    let server: FakeServerLive;
    let restoreUserAgent: () => void;

    before(async () => {
        restoreUserAgent = onWindows();
        scene = await openLiveScene();
        scene.native.telinha.listSources = async () => ({
            sources: [{ id: "window:1234:0", name: "Jogo", kind: "window" }, { id: "window:5678:0", name: "Banco", kind: "window" }]
        });
    });

    after(() => {
        scene.close();
        setServerLinkOpener(null);
        restoreUserAgent();
    });

    beforeEach(() => {
        scene.resetUi();
        clearLastError();
        scene.rtc.mediaDevices.getDisplayMediaImpl = c => Promise.resolve(captureStream({ audio: !!c.audio }));
        pluginSettings.load({ codec: "vp9", liveServer: true, liveServerAddress: serverAddress(), liveServerInfo: { via: "server" } });
        use(new FakeServerLive());
    });

    afterEach(async () => {
        assert.deepEqual(caughtErrors, [], "nenhum componente quebrou");
        server.go();
        stopStreaming();
        await settle();
    });

    function use(next: FakeServerLive) {
        server = next;
        server.install(scene);
    }

    async function start(name = "Banco", button = "Transmitir") {
        const modal = openInHost(openSourcePicker);
        await settle();
        fireEvent.click(screen.getByTitle(name));
        modal.click(button);
        await settle();
        return modal;
    }

    /** A captura da live direta so chega quando chamar o que isto devolve. */
    function holdCapture() {
        let release!: () => void;
        scene.rtc.mediaDevices.getDisplayMediaImpl = () => new Promise(resolve => {
            release = () => resolve(captureStream());
        });
        return () => release();
    }

    const onAir = () => getState().local?.source.name ?? null;

    for (const slow of ["download", "startLive", "iniciar"] as const) {
        for (const [way, close] of Object.entries(WAYS)) {
            test(`pelo servidor, parado em "${slow}", ${way}: para na hora, nada vai ao ar depois e o proximo clique funciona`, async () => {
                use(new FakeServerLive(slow));
                const modal = await start();
                await until(() => server.steps.includes(slow));
                assert.ok(modal.maybeButton("Iniciando…"));

                close(modal);
                await settle();
                assert.equal(modals.list().length, 0);
                assert.equal(server.steps.includes("stopLive"), slow !== "download", "o programa que abria foi fechado");
                assert.equal(getState().lastError, null, "quem desistiu nao ve erro na barra");

                // a live direta comeca ja, com a outra ainda parada no meio
                pluginSettings.set("liveServer", false);
                await start("Jogo");
                assert.equal(onAir(), "Jogo");
                stopStreaming();

                server.go();
                await act(() => new Promise(resolve => setTimeout(resolve, 50)));
                assert.equal(onAir(), null);
                assert.equal(server.live, "", "nem no servidor");
                assert.equal(server.steps.filter(s => s === "startLive").length, slow === "download" ? 0 : 1);
                assert.deepEqual(toasts.map(t => t.text), ["Telinha: transmissão iniciada"]);
            });
        }
    }

    test("pelo servidor, deu certo: a tela fecha e a live fica no ar", async () => {
        await start();
        await until(() => modals.list().length === 0);
        await settle();
        assert.equal(onAir(), "Banco");
        assert.ok(server.live);
        assert.equal(server.steps.includes("stopLive"), false);
        assert.deepEqual(toasts, [{ text: "Telinha: transmissão iniciada pelo servidor", variant: "success" }]);

        // e o seletor aberto com ela no ar nao troca nem para nada
        const modal = openInHost(openSourcePicker);
        await settle();
        fireEvent.click(screen.getByTitle("Jogo"));
        assert.ok(modal.text().includes(SWITCH_LOCK));
        modal.click("Cancelar");
        await settle();
        assert.equal(onAir(), "Banco");
        assert.ok(server.live);
    });

    for (const [way, close] of Object.entries(WAYS)) {
        test(`direto, ${way}: como sempre, a live vai ao ar`, async () => {
            pluginSettings.set("liveServerInfo", { via: "direct" });
            const release = holdCapture();
            close(await start());
            await settle();
            await act(async () => release());
            await until(onAir);
            assert.equal(onAir(), "Banco");
        });

        test(`trocando a janela de uma live no ar, ${way}: a live nao para, e a troca ja pedida acontece`, async () => {
            pluginSettings.set("liveServerInfo", { via: "direct" });
            await start("Jogo");
            await until(() => onAir() && modals.list().length === 0);
            pluginSettings.set("liveServerInfo", { via: "server" });

            // sem clicar em Trocar
            const idle = openInHost(openSourcePicker);
            await settle();
            fireEvent.click(screen.getByTitle("Banco"));
            close(idle);
            await settle();
            assert.equal(onAir(), "Jogo");

            const release = holdCapture();
            close(await start("Banco", "Trocar"));
            await settle();
            assert.equal(onAir(), "Jogo");
            await act(async () => release());
            await until(() => onAir() === "Banco");
        });
    }

    test("a live que entrou no ar com o seletor ja aberto nao para ao fechar", async () => {
        const modal = openInHost(openSourcePicker);
        await settle();
        fireEvent.click(screen.getByTitle("Banco"));
        await act(() => scene.goLive({ kind: "window" }));
        const release = holdCapture();
        modal.click("Transmitir");
        await settle();
        modal.click("Cancelar");
        await settle();
        assert.equal(onAir(), "Jogo");
        await act(async () => release());
        await until(() => onAir() === "Banco");
    });

    test("falhou pelo servidor e a live comecou depois por outro caminho: fechar a tela que sobrou nao para nada", async () => {
        scene.native.telinha.startLive = async () => ({ ok: false, problem: "failed", reason: "x" });
        const modal = await start();
        await until(() => modal.notice());
        await act(() => scene.goLive({ kind: "window" }));
        modal.click("Cancelar");
        await settle();
        assert.equal(onAir(), "Jogo");
    });

    test("o Esc: para assim que a tela comeca a sair, sem esperar a animacao; outro modal por cima nao para nada", async () => {
        use(new FakeServerLive("startLive"));
        act(() => openSourcePicker());
        const at = (transitionState: number) => <>{modals.top()!.render({ transitionState, onClose: () => { } })}</>;
        const view = render(at(1));
        await settle();
        fireEvent.click(screen.getByTitle("Banco"));
        fireEvent.click(screen.getByRole("button", { name: "Transmitir" }));
        await until(() => server.steps.includes("startLive"));
        view.rerender(at(4));
        await settle();
        assert.equal(server.steps.includes("stopLive"), false);
        view.rerender(at(2));
        await settle();
        assert.equal(server.steps.includes("stopLive"), true);
        assert.equal(screen.queryByRole("alert"), null, "a tela que esta saindo nao mostra erro");
        server.go();
        await settle();
        assert.equal(onAir(), null);
    });
});
