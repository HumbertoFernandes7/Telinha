/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// "Enviar por" no seletor (ui/SourcePickerModal.tsx), no build de teste, com o cano ate o servidor e o startStreaming
// falsos, e a previa da propria live pelo servidor (ui/callView/CallTileStream.tsx).
// Rodar:  pnpm test:file src/plugins/telinha/ui/SourcePickerModal.server.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";
import "@test/helpers/test-server-build";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { rt } from "@plugins/telinha/core/context";
import { resetScreenAudioChromiumForTests } from "@plugins/telinha/core/screenAudioChromium";
import { SERVER_START_ERRORS, setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { ServerError, type ServerReply } from "@plugins/telinha/core/server/types";
import { settings } from "@plugins/telinha/settings";
import { getState, resetState, setState } from "@plugins/telinha/store";
import type { StreamOptions } from "@plugins/telinha/types";
import { useFakeClock } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { act, cleanup, fireEvent, render, screen, settle } from "@test/fakes/render";
import { caughtErrors, ME_ID, modals, pluginSettings, resetVencordFakes, SelectedChannelStore, toasts, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { captureStream, FakeMediaStream } from "@test/fakes/webrtc";
import { openInHost } from "@test/helpers/wpf-modal";

// o nucleo fica de fora: so interessa o que o seletor pede a ele (P4 e quem transmite pelo servidor)
const started: StreamOptions[] = [];
let startImpl: () => Promise<void> = async () => { };
const actionsPath = require.resolve("@plugins/telinha/actions");
const realActions = require(actionsPath);
require.cache[actionsPath]!.exports = {
    ...realActions,
    startStreaming: (opts: StreamOptions) => {
        started.push(opts);
        return startImpl();
    }
};

const ADDRESS = "http://127.0.0.1:8787#token";
const DIRECT_SUBTITLE = "A imagem vai direto do seu PC para o deles, sem servidor.";
const SERVER_SUBTITLE = "Escolha o que seus amigos na call vão ver. A imagem vai uma vez para o servidor, que repassa a eles.";
const CHECKING = "Conferindo o servidor…";
const CHOSEN = "A imagem sai uma vez do seu PC e passa pelo servidor.";

const state = (live = ""): ServerReply => ({ v: 1, n: 1, op: "estado", live, max: 5, tetoKbps: 20000 });

describe("Enviar por", () => {
    let native: NativeEnv;
    let opened: number;
    let closed: number;
    let reply: (r: ServerReply) => void;
    let fail: (e: Error) => void;
    let open: typeof import("./SourcePickerModal").openSourcePicker;
    const userAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    const setUserAgent = (value: string) => Object.defineProperty(navigator, "userAgent", { configurable: true, value });

    before(async () => {
        open = (await import("./SourcePickerModal")).openSourcePicker;
    });

    after(() => {
        if (userAgent) Object.defineProperty(navigator, "userAgent", userAgent);
        else delete (navigator as { userAgent?: string; }).userAgent;
        require.cache[actionsPath]!.exports = realActions;
    });

    beforeEach(() => {
        setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) discord/1.0");
        resetVencordFakes();
        pluginSettings.reset();
        resetScreenAudioChromiumForTests();
        resetState();
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
        pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
        started.length = 0;
        startImpl = async () => { };
        opened = closed = 0;
        setServerLinkOpener(() => {
            opened++;
            const answer = new Promise<ServerReply>((resolve, reject) => {
                reply = resolve;
                fail = reject;
            });
            return { ask: () => answer, onNotice: () => () => { }, close: () => void closed++ };
        });
        native = installNative({ listSources: async () => ({ sources: [{ id: "window:1234:0", name: "Jogo", kind: "window" }] }) });
    });

    afterEach(() => {
        setServerLinkOpener(null);
        native.restore();
        assert.deepEqual(caughtErrors, [], "nenhum componente quebrou");
    });

    const selects = () => screen.getAllByRole("combobox") as HTMLSelectElement[];
    const viaSelect = () => selects().find(s => s.querySelector("option[value=server]"));
    const serverOption = () => viaSelect()!.querySelector("option[value=server]") as HTMLOptionElement;
    const choose = (value: "direct" | "server") => act(() => void fireEvent.change(viaSelect()!, { target: { value } }));

    async function openPicker() {
        const modal = openInHost(open);
        await settle();
        fireEvent.click(screen.getByTitle("Jogo"));
        return modal;
    }

    async function answer(r: ServerReply | Error) {
        await act(async () => r instanceof Error ? fail(r) : reply(r));
        await settle();
    }

    const transmit = async (modal: Awaited<ReturnType<typeof openPicker>>) => {
        modal.click("Transmitir");
        await settle();
    };

    /** a tela inteira do modal, sem os ids que mudam a cada abertura */
    async function snapshot() {
        const modal = await openPicker();
        const html = modal.dialog().innerHTML.replace(/(id|for|aria-labelledby|aria-describedby)="[^"]*"/g, "");
        cleanup();
        modals.reset();
        return html;
    }

    test("opcao desligada, sem endereco, endereco ruim ou fora do Windows: a tela e identica a de hoje e nada e perguntado", async () => {
        setServerLinkOpener(null);
        pluginSettings.load({});
        const today = await snapshot();
        assert.ok(!today.includes("Enviar por"));
        assert.ok(!today.includes("quality-three"), "Resolução e FPS lado a lado, como hoje");
        assert.equal(today.match(/<select/g)?.length, 3, "Resolução, FPS e o acesso");

        setServerLinkOpener(() => {
            opened++;
            return null;
        });
        for (const values of [{ liveServerAddress: ADDRESS }, { liveServer: true }, { liveServer: true, liveServerAddress: "http://10.0.0.1:8787#x" }]) {
            pluginSettings.load(values);
            assert.ok(await snapshot() === today, JSON.stringify(Object.keys(values)));
        }
        pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
        setUserAgent("Mozilla/5.0 (X11; Linux x86_64)");
        assert.ok(await snapshot() === today, "Linux");
        assert.equal(opened, 0);
    });

    test("servidor mudo: a tela abre na hora e \"Direto\" transmite no proprio clique", async () => {
        const modal = await openPicker();
        assert.equal(viaSelect()!.value, "direct");
        assert.deepEqual([...viaSelect()!.options].map(o => o.textContent), ["Direto do meu PC", "Pelo servidor"]);
        assert.equal(selects().indexOf(viaSelect()!), 2, "depois de Resolução e FPS");

        modal.click("Transmitir");
        assert.equal(started.length, 1, "sem nenhuma espera entre o clique e a captura");
        assert.equal(started[0].via, undefined);
        await settle();
    });

    test("cada estado: o texto exato, o que da para escolher e o subtitulo", async () => {
        const modal = await openPicker();
        assert.match(modal.text(), new RegExp(CHECKING));
        assert.equal(serverOption().disabled, false, "conferindo: pode escolher");
        await answer(state());
        assert.ok(!modal.text().includes(CHECKING) && !modal.text().includes(CHOSEN));
        assert.ok(modal.text().includes(DIRECT_SUBTITLE));
        choose("server");
        assert.ok(modal.text().includes(CHOSEN));
        assert.ok(modal.text().includes(SERVER_SUBTITLE));
        assert.equal(opened, 1);
        assert.equal(closed, 1, "o cano fecha depois da resposta");
    });

    for (const [name, result, hint] of [
        ["ocupado", state("0123456789abcdef"), "Servidor ocupado."],
        ["sem resposta", new ServerError("semResposta"), "O servidor não respondeu."]
    ] as const) {
        test(`${name}: "Pelo servidor" desligado, o campo mostra "Direto" e a escolha salva fica`, async () => {
            settings.store.liveServerInfo = { via: "server" };
            const modal = await openPicker();
            await answer(result);
            assert.ok(modal.text().includes(hint));
            assert.equal(serverOption().disabled, true);
            assert.equal(viaSelect()!.value, "direct");
            assert.ok(modal.text().includes(DIRECT_SUBTITLE));

            await transmit(modal);
            assert.equal(started[0].via, undefined);
            assert.equal(settings.store.liveServerInfo.via, "server", "nao foi escolha: nao apaga a preferencia");
        });
    }

    test("cano mudo: aos 8 s o seletor diz que o servidor nao respondeu", async t => {
        const clock = useFakeClock(t);
        const modal = openInHost(open);
        await act(async () => void await clock.tickAsync(8000));
        assert.ok(modal.text().includes("O servidor não respondeu."));
        clock.restore();
    });

    test("\"Pelo servidor\" antes da resposta: Iniciando…, depois transmite pelo servidor e lembra a escolha", async () => {
        const modal = await openPicker();
        choose("server");
        await transmit(modal);
        assert.equal(modal.button("Iniciando…").disabled, true);
        assert.equal(viaSelect()!.disabled, true, "o caminho ja foi decidido no clique");
        assert.equal(started.length, 0);

        await answer(state());
        assert.equal(started.length, 1);
        assert.equal(started[0].via, "server");
        assert.deepEqual(toasts, [{ text: "Telinha: transmissão iniciada pelo servidor", variant: "success" }]);
        assert.equal(settings.store.liveServerInfo.via, "server");
        assert.equal(modals.list().length, 0);

        await openPicker();
        assert.equal(viaSelect()!.value, "server", "a proxima abertura comeca na ultima escolha");
    });

    test("\"Direto\" com o servidor livre e lembrado", async () => {
        settings.store.liveServerInfo = { via: "server" };
        const modal = await openPicker();
        await answer(state());
        choose("direct");
        await transmit(modal);
        assert.equal(settings.store.liveServerInfo.via, "direct");
    });

    test("duplo clique no cartao respeita o campo", async () => {
        await openPicker();
        await answer(state());
        choose("server");
        await act(async () => void fireEvent.doubleClick(screen.getByTitle("Jogo")));
        await settle();
        assert.deepEqual(started.map(o => o.via), ["server"]);
    });

    for (const [name, result, text] of [
        ["ocupado", state("0123456789abcdef"), SERVER_START_ERRORS.busy],
        ["sem resposta", new ServerError("semResposta"), SERVER_START_ERRORS.noReply]
    ] as const) {
        test(`clicou esperando e veio ${name}: avisa, nao cai para o direto sozinha e o segundo clique vai direto`, async () => {
            const modal = await openPicker();
            choose("server");
            await transmit(modal);
            await answer(result);
            assert.equal(started.length, 0);
            assert.equal(modal.notice(), "Não foi possível começar a transmissão: " + text);
            assert.equal(viaSelect()!.value, "direct");

            await transmit(modal);
            assert.deepEqual(started.map(o => o.via), [undefined]);
        });
    }

    for (const key of ["blocked", "missing", "failed", "noReply", "busy"] as const) {
        test(`o nucleo falha pelo servidor (${key}): o texto de 7.3, o campo volta para "Direto" e o segundo clique vai direto`, async () => {
            startImpl = () => Promise.reject(new Error(SERVER_START_ERRORS[key]));
            const modal = await openPicker();
            await answer(state());
            choose("server");
            await transmit(modal);
            assert.equal(modal.notice(), "Não foi possível começar a transmissão: " + SERVER_START_ERRORS[key]);
            assert.equal(viaSelect()!.value, "direct");
            assert.equal(settings.store.liveServerInfo.via, "direct", "nao lembra o que nao comecou");

            startImpl = async () => { };
            await transmit(modal);
            assert.deepEqual(started.map(o => o.via), ["server", undefined]);
        });
    }

    test("Cancelar enquanto espera o servidor: nao comeca nada depois", async () => {
        const modal = await openPicker();
        choose("server");
        await transmit(modal);
        modal.click("Cancelar");
        await answer(state());
        assert.equal(started.length, 0);
    });

    for (const button of ["Cancelar", "Fechar janela"]) {
        test(`${button} com a tela ainda montada (animacao de fechar do Discord): nao comeca nada depois`, async () => {
            // como no Discord, pedir para fechar nao desmonta na hora
            act(() => open());
            render(<>{modals.top()!.render({ transitionState: 1, onClose: () => { } })}</>);
            await settle();
            fireEvent.click(screen.getByTitle("Jogo"));
            choose("server");
            await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Transmitir" })));
            fireEvent.click(screen.getByRole("button", { name: button }));
            await answer(state());
            assert.equal(started.length, 0);
        });
    }

    test("fechar a tela antes da resposta fecha o cano", async () => {
        const modal = await openPicker();
        assert.equal(closed, 0);
        modal.click("Cancelar");
        await settle();
        assert.equal(closed, 1);
    });

    for (const [name, result] of [["ocupado", state("0123456789abcdef")], ["sem resposta", new ServerError("semResposta")]] as const) {
        test(`${name}: "Atualizar lista" pergunta de novo`, async () => {
            settings.store.liveServerInfo = { via: "server" };
            const modal = await openPicker();
            await answer(result);
            modal.click("Atualizar lista");
            await settle();
            assert.equal(opened, 2);
            assert.ok(modal.text().includes(CHECKING));
            await answer(state());
            assert.equal(serverOption().disabled, false);
            assert.equal(viaSelect()!.value, "server", "volta a ultima escolha");
        });
    }

    test("com o servidor livre \"Atualizar lista\" nao pergunta de novo", async () => {
        const modal = await openPicker();
        await answer(state());
        modal.click("Atualizar lista");
        await settle();
        assert.equal(opened, 1);
    });

    test("trocar o campo apaga o aviso de erro", async () => {
        startImpl = () => Promise.reject(new Error(SERVER_START_ERRORS.failed));
        const modal = await openPicker();
        await answer(state());
        choose("server");
        await transmit(modal);
        assert.ok(modal.notice());
        choose("server");
        assert.equal(modal.notice(), null);
    });

    test("as tres colunas nunca passam da largura da area", () => {
        // o happy-dom nao calcula layout: confere a regra
        const css = readFileSync("src/plugins/telinha/ui/styles.css", "utf8");
        assert.ok(css.includes("repeat(auto-fit, minmax(min(180px, 100%), 1fr))"));
    });

    test("com a live no ar o campo nao aparece e nada e perguntado", async () => {
        setState({
            ...getState(), local: { source: { id: "window:1234:0", name: "Jogo", kind: "window" }, quality: "1080p60", hasAudio: false, startedAt: 0, viewers: [], access: "all" }
        });
        const modal = openInHost(open);
        await settle();
        assert.equal(viaSelect(), undefined);
        assert.equal(opened, 0);
        assert.ok(!modal.text().includes(CHECKING));
    });

    test("na pagina do plugin: as opcoes aparecem no Windows e o endereco errado e recusado com o texto certo", () => {
        assert.equal(settings.def.liveServer.hidden(), false);
        assert.equal(settings.def.liveServerAddress.hidden(), false);
        const { isValid } = settings.def.liveServerAddress;
        assert.equal(isValid(""), true);
        assert.equal(isValid(ADDRESS), true);
        assert.equal(isValid("TL1-cortado"), "Este endereço não é válido. Copie de novo, inteiro.");
        setUserAgent("Mozilla/5.0 (X11; Linux x86_64)");
        assert.equal(settings.def.liveServer.hidden(), true);
        assert.equal(settings.def.liveServerAddress.hidden(), true);
    });

    describe("previa da propria live pelo servidor", () => {
        async function preview(stream: MediaStream) {
            const { CallTileStream } = await import("./callView/CallTileStream");
            rt.local = { stream } as unknown as typeof rt.local;
            setState({
                ...getState(), inRoom: true,
                local: { source: { id: "window:1234:0", name: "Jogo", kind: "window" }, quality: "1080p60", hasAudio: false, startedAt: 0, viewers: ["a", "b"], access: "all" }
            });
            const view = render(<CallTileStream userId={ME_ID} />);
            await settle();
            return view;
        }

        afterEach(async () => {
            cleanup();
            const { setLocalPreviewHidden } = await import("./callView/tileState");
            act(() => setLocalPreviewHidden(false));
            rt.local = null;
        });

        for (const hidden of [false, true]) {
            test(`so a etiqueta, sem video, sem quadro preto e sem botao de previa${hidden ? " (mesmo com a previa oculta antes)" : ""}`, async () => {
                const { setLocalPreviewHidden } = await import("./callView/tileState");
                act(() => setLocalPreviewHidden(hidden));
                const { container } = await preview(new FakeMediaStream([]) as unknown as MediaStream);
                assert.ok(screen.getByText("Sua transmissão · 2 pessoas assistindo"));
                assert.equal(container.querySelector("video"), null);
                assert.equal(screen.queryAllByRole("button").length, 0);
                assert.equal((container.firstElementChild as HTMLElement).style.background, "");
            });
        }

        test("a direta continua com o video", async () => {
            const { container } = await preview(captureStream() as unknown as MediaStream);
            assert.ok(container.querySelector("video"));
        });
    });
});
