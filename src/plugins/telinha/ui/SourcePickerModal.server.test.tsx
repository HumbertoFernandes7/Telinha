/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// "Enviar por" no seletor (ui/SourcePickerModal.tsx), no pacote normal, com o cano ate o servidor e o startStreaming
// falsos, e a previa da propria live pelo servidor (ui/callView/CallTileStream.tsx).
// Rodar:  pnpm test:file src/plugins/telinha/ui/SourcePickerModal.server.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { rt } from "@plugins/telinha/core/context";
import { resetScreenAudioChromiumForTests } from "@plugins/telinha/core/screenAudioChromium";
import { SERVER_START_ERRORS, setServerLinkOpener } from "@plugins/telinha/core/server/availability";
import { ServerError, type ServerNotice, type ServerReply } from "@plugins/telinha/core/server/types";
import { settings } from "@plugins/telinha/settings";
import { getState, resetState, setState } from "@plugins/telinha/store";
import type { StreamOptions } from "@plugins/telinha/types";
import { useFakeClock } from "@test/fakes/clock";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { act, cleanup, fireEvent, render, screen, settle } from "@test/fakes/render";
import {
    caughtErrors, FRIEND_ID, makeUser, ME_ID, modals, OTHER_ID, pluginSettings, RelationshipStore, resetVencordFakes, SelectedChannelStore, toasts, UserStore,
    VOICE_CHANNEL_ID, VoiceStateStore
} from "@test/fakes/vencord";
import { captureStream, FakeMediaStream } from "@test/fakes/webrtc";
import { serverAddress } from "@test/helpers/server-owner";
import { openInHost } from "@test/helpers/wpf-modal";

// o nucleo fica de fora: so interessa o que o seletor pede a ele (P4 e quem transmite pelo servidor)
const started: StreamOptions[] = [];
let startImpl: () => Promise<unknown> = async () => { };
const actionsPath = require.resolve("@plugins/telinha/actions");
const realActions = require(actionsPath);
require.cache[actionsPath]!.exports = {
    ...realActions,
    startStreaming: (opts: StreamOptions) => {
        started.push(opts);
        return startImpl();
    }
};

const ADDRESS = serverAddress();
const TUNNEL = "http://127.0.0.1:8787#token";
const DIRECT_SUBTITLE = "A imagem vai direto do seu PC para o deles, sem servidor.";
const SERVER_SUBTITLE = "Escolha o que seus amigos na call vão ver. A imagem vai uma vez para o servidor, que repassa a eles.";
const CHECKING = "Conferindo o servidor…";
const CHOSEN = "A imagem sai uma vez do seu PC e passa pelo servidor.";

const DIRECT = " Clique em Transmitir para mandar direto do seu PC.";

const LIVE = "0123456789abcdef";
const state = (live = "", quem?: string): ServerReply => ({ v: 1, n: 1, op: "estado", live, max: 5, tetoKbps: 20000, quem });
const busy = (quem: string) => state(LIVE, quem);

describe("Enviar por", () => {
    let native: NativeEnv;
    let opened: number;
    let closed: number;
    let asked: number;
    let reply: (r: ServerReply) => void;
    let fail: (e: Error) => void;
    let notify: (n: ServerNotice) => void;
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
        // ligada (o padrao), o servidor cheio nao trava a live: "cheio, com a captura pelo programa ligada", abaixo
        pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS, captureByProgram: false });
        started.length = 0;
        startImpl = async () => { };
        opened = closed = asked = 0;
        setServerLinkOpener(() => {
            opened++;
            return {
                ask: () => {
                    asked++;
                    return new Promise<ServerReply>((resolve, reject) => {
                        reply = resolve;
                        fail = reject;
                    });
                },
                onNotice: cb => {
                    notify = cb;
                    return () => { };
                },
                close: () => void closed++
            };
        });
        UserStore.addUsers(makeUser(FRIEND_ID, "ana.b", { globalName: "Ana" }), makeUser(OTHER_ID, "caio"));
        RelationshipStore.setFriends(FRIEND_ID);
        VoiceStateStore.setUsersInChannel(VOICE_CHANNEL_ID, [ME_ID, OTHER_ID]);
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

    /** O servidor avisa que a live dele mudou. */
    const changed = (live: string) => act(async () => notify({ v: 1, op: "aviso", que: "mudou", live }));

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

    test("opcao desligada (o padrao), sem endereco, endereco ruim ou fora do Windows: a tela e identica a de hoje e nada e perguntado", async () => {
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
        for (const values of [{ liveServerAddress: ADDRESS }, { liveServer: true }, { liveServer: true, liveServerAddress: "http://10.0.0.1:8787#x" }, { liveServer: true, liveServerAddress: TUNNEL }]) {
            pluginSettings.load(values);
            assert.ok(await snapshot() === today, JSON.stringify(values));
        }
        pluginSettings.load({ liveServer: true, liveServerAddress: ADDRESS });
        setUserAgent("Mozilla/5.0 (X11; Linux x86_64)");
        assert.ok(await snapshot() === today, "Linux");
        assert.equal(opened, 0);
    });

    test("opcao desligada, com o \"Pelo servidor\" de antes lembrado: transmite direto, no proprio clique", async () => {
        pluginSettings.load({ liveServerAddress: ADDRESS, liveServerInfo: { via: "server" } });
        const modal = await openPicker();
        modal.click("Transmitir");
        assert.equal(started.length, 1, "sem nenhuma espera entre o clique e a captura");
        assert.equal(started[0].via, undefined);
        await settle();
        assert.deepEqual(toasts, [{ text: "Telinha: transmissão iniciada", variant: "success" }]);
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
    });

    test("com o nome de quem entregou o endereco, a dica diz de quem e o servidor", async () => {
        settings.store.liveServerInfo = { via: "server", dono: { id: FRIEND_ID, nome: "Humberto", para: ME_ID } };
        const modal = await openPicker();
        await answer(state());
        assert.ok(modal.text().includes("A imagem sai uma vez do seu PC e passa pelo servidor de Humberto."));
        await transmit(modal);
        assert.deepEqual(settings.store.liveServerInfo, { via: "server", dono: { id: FRIEND_ID, nome: "Humberto", para: ME_ID } }, "lembrar a escolha nao apaga o dono");
    });

    for (const [name, result, hint] of [
        ["ocupado por um amigo", busy(FRIEND_ID), "Servidor ocupado: Ana está transmitindo."],
        ["ocupado por alguem da call", busy(OTHER_ID), "Servidor ocupado: caio está transmitindo."],
        ["ocupado por um desconhecido", busy("999999999999999999"), "Servidor ocupado: outra pessoa está transmitindo."],
        ["ocupado por voce em outro PC", busy(ME_ID), "Servidor ocupado: você já transmite por ele em outro PC."],
        ["sem resposta", new ServerError("semResposta"), "O servidor não respondeu."],
        ["saiu da lista", new ServerError("naoLiberado"), "Você não está liberado neste servidor."],
        ["sem autorizacao", new ServerError("semProva"), "Autorize o Telinha no Discord para usar o servidor."],
        ["autorizacao vencida", new ServerError("provaVencida"), "Autorize o Telinha no Discord para usar o servidor."],
        ["servidor sem as chaves do Discord", new ServerError("semChaves"), "O servidor não conseguiu conferir você agora."],
        ["relogio errado", new ServerError("relogio"), "O servidor não conseguiu conferir você agora."],
        ["pedidos demais", new ServerError("muitosPedidos"), "O servidor não conseguiu conferir você agora."],
        ["prova recusada", new ServerError("provaErrada"), "O servidor não conseguiu conferir você agora."],
        ["Telinha antigo", new ServerError("versao"), "Atualize o Telinha para usar o servidor."]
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

    describe("a ultima escolha volta na proxima transmissao", () => {
        const selectOf = (value: string) => selects().find(s => s.querySelector(`option[value="${value}"]`))!;
        const pick = (value: string) => act(() => void fireEvent.change(selectOf(value), { target: { value } }));
        const sound = () => screen.getByRole("switch") as HTMLInputElement;
        const shown = () => [selectOf("1440").value, selectOf("30").value, sound().checked, selectOf("friends").value];
        const noAudio = () => act(() => void fireEvent.click(sound()));

        async function chooseAll() {
            const modal = await openPicker();
            pick("720");
            pick("30");
            pick("friends");
            noAudio();
            return modal;
        }

        test("resolucao, fps, som e quem pode assistir", async () => {
            await transmit(await chooseAll());
            await openPicker();
            assert.deepEqual(shown(), ["720", "30", false, "friends"]);
        });

        test("fechar sem transmitir, ou a live que nao comecou, nao muda nada", async () => {
            const before = ["1080", "60", true, "all"];
            (await chooseAll()).click("Cancelar");
            await openPicker();
            assert.deepEqual(shown(), before);
            cleanup();
            modals.reset();

            startImpl = () => Promise.reject(new Error("falhou"));
            await transmit(await chooseAll());
            cleanup();
            modals.reset();
            await openPicker();
            assert.deepEqual(shown(), before);
        });

        test("a senha nao e lembrada, so o modo", async () => {
            const modal = await openPicker();
            pick("password");
            act(() => void fireEvent.change(screen.getByLabelText("Senha desta transmissão"), { target: { value: "pipoca-42" } }));
            await transmit(modal);
            assert.ok(!JSON.stringify(settings.plain).includes("pipoca-42"));
            await openPicker();
            assert.equal((screen.getByLabelText("Senha desta transmissão") as HTMLInputElement).value, "");
        });

        test("trocar a fonte no ar lembra a qualidade, nunca quem pode assistir", async () => {
            pluginSettings.set("defaultAccess", "friends");
            setState({
                ...getState(),
                local: { source: { id: "window:1:0", name: "Outro", kind: "window" }, quality: "1080p60", hasAudio: true, startedAt: 0, viewers: [], access: "all" }
            });
            const modal = await openPicker();
            pick("720");
            modal.click("Trocar");
            await settle();
            assert.equal(started.length, 1);
            assert.deepEqual([settings.store.defaultResolution, settings.store.defaultAccess], [720, "friends"]);
        });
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
        ["ocupado por um desconhecido", busy("999999999999999999"), SERVER_START_ERRORS.busy],
        ["ocupado por um amigo", busy(FRIEND_ID), "Servidor ocupado: Ana está transmitindo." + DIRECT],
        ["sem autorizacao", new ServerError("semProva"), "Autorize o Telinha no Discord para usar o servidor." + DIRECT],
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

    for (const key of ["blocked", "missing", "outdated", "restart", "invalid", "gaveUp", "failed", "noReply", "busy"] as const) {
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

    for (const when of ["antes", "depois"]) {
        test(`fechar a tela ${when} da resposta fecha o cano; ate ai ele fica aberto`, async () => {
            const modal = await openPicker();
            if (when === "depois") await answer(state());
            assert.equal(closed, 0);
            modal.click("Cancelar");
            await settle();
            assert.deepEqual([opened, closed], [1, 1]);
        });
    }

    test("livre, ocupado e livre de novo com a tela aberta: acompanha sozinha, no mesmo cano, e volta a escolha", async () => {
        const modal = await openPicker();
        await answer(state());
        choose("server");

        await changed(LIVE);
        assert.ok(modal.text().includes(CHOSEN), "a resposta de antes fica ate a nova chegar");
        await answer(busy(FRIEND_ID));
        assert.ok(modal.text().includes("Servidor ocupado: Ana está transmitindo."));
        assert.deepEqual([serverOption().disabled, viaSelect()!.value], [true, "direct"]);

        await changed("");
        await answer(state());
        assert.ok(modal.text().includes(CHOSEN));
        assert.deepEqual([serverOption().disabled, viaSelect()!.value], [false, "server"]);
        assert.deepEqual([opened, asked], [1, 3]);
        await transmit(modal);
        assert.equal(started[0].via, "server");
    });

    describe("cheio, com a captura pelo programa ligada", () => {
        const FULL = "Servidor cheio: esta live vai direto do seu PC.";

        beforeEach(() => {
            settings.store.captureByProgram = true;
            settings.store.liveServerInfo = { via: "server" };
        });

        test("\"Pelo servidor\" continua escolhido, com a dica, e transmite no proprio clique, direto", async () => {
            const modal = await openPicker();
            await answer(busy(FRIEND_ID));
            assert.ok(modal.text().includes(FULL) && !modal.text().includes("Servidor ocupado"));
            assert.deepEqual([serverOption().disabled, viaSelect()!.value], [false, "server"]);
            assert.ok(modal.text().includes(DIRECT_SUBTITLE));
            modal.click("Transmitir");
            assert.deepEqual(started.map(o => o.via), ["full"], "sem nenhuma espera entre o clique e a captura");
            await settle();
            assert.deepEqual(toasts, [{ text: "Telinha: transmissão iniciada", variant: "success" }]);
            assert.equal(settings.store.liveServerInfo.via, "server");
        });

        test("\"Direto\" tambem e escolha: sem dica, e fica lembrado", async () => {
            const modal = await openPicker();
            await answer(busy(FRIEND_ID));
            choose("direct");
            assert.ok(!modal.text().includes(FULL));
            await transmit(modal);
            assert.deepEqual([started[0].via, settings.store.liveServerInfo.via], [undefined, "direct"]);
        });

        test("clicou esperando a resposta, ou ele encheu so ao comecar: vai direto, sem erro, e o aviso nao diz que foi pelo servidor", async () => {
            const waiting = await openPicker();
            await transmit(waiting);
            await answer(busy(FRIEND_ID));
            assert.deepEqual(started.map(o => o.via), ["full"]);

            startImpl = async () => "direct";
            const late = await openPicker();
            await answer(state());
            await transmit(late);
            assert.deepEqual(started.map(o => o.via), ["full", "server"]);
            assert.deepEqual(toasts.map(t => t.text), ["Telinha: transmissão iniciada", "Telinha: transmissão iniciada"]);
            assert.equal(settings.store.liveServerInfo.via, "server");
        });

        test("a espera pela resposta conta no prazo do programa: a hora que vai e a do clique", async t => {
            const modal = await openPicker();
            let now = 50_000;
            t.mock.method(performance, "now", () => now);
            await transmit(modal);
            now += 2500;
            await answer(busy(FRIEND_ID));
            assert.deepEqual(started.map(o => o.clickedAt), [50_000]);
        });

        test("esvaziou com a tela aberta: volta a ser pelo servidor; \"Atualizar lista\" tambem pergunta", async () => {
            const modal = await openPicker();
            await answer(busy(FRIEND_ID));
            modal.click("Atualizar lista");
            await settle();
            assert.equal(asked, 2);
            await answer(state());
            assert.ok(modal.text().includes(CHOSEN) && modal.text().includes(SERVER_SUBTITLE));
            await transmit(modal);
            assert.equal(started[0].via, "server");
        });

        test("o que nao e servidor cheio continua como hoje", async () => {
            const modal = await openPicker();
            await answer(new ServerError("naoLiberado"));
            assert.ok(modal.text().includes("Você não está liberado neste servidor."));
            assert.deepEqual([serverOption().disabled, viaSelect()!.value], [true, "direct"]);
        });
    });

    test("dois avisos seguidos com as respostas trocadas: vale a do ultimo", async () => {
        const modal = await openPicker();
        await answer(state());
        await changed(LIVE);
        const first = reply;
        await changed("");
        await answer(state());
        await act(async () => first(busy(FRIEND_ID)));
        await settle();
        assert.ok(!modal.text().includes("ocupado"));
    });

    test("outro aviso do servidor nao pergunta nada", async () => {
        await openPicker();
        await answer(state());
        await act(async () => notify({ v: 1, op: "aviso", que: "amigoEntrou", amigo: "peerA" }));
        assert.equal(asked, 1);
    });

    test("ficou ocupado e o clique veio antes da resposta: diz quem ocupa, sem chegar a comecar", async () => {
        const modal = await openPicker();
        await answer(state());
        choose("server");
        await changed(LIVE);
        await transmit(modal);
        assert.equal(started.length, 0, "espera a resposta nova");
        await answer(busy(FRIEND_ID));
        assert.equal(modal.notice(), "Não foi possível começar a transmissão: Servidor ocupado: Ana está transmitindo." + DIRECT);
        assert.equal(started.length, 0);
        assert.equal(viaSelect()!.value, "direct");
    });

    test("a propria live comecando tambem muda o servidor: a tela nao diz que ele esta ocupado", async () => {
        let begin!: () => void;
        startImpl = () => new Promise<void>(resolve => {
            begin = resolve;
        });
        const modal = await openPicker();
        await answer(state());
        choose("server");
        await transmit(modal);
        await changed(LIVE);
        await answer(state(LIVE));
        assert.ok(modal.text().includes(CHOSEN));
        assert.equal(viaSelect()!.value, "server");
        await act(async () => begin());
        await settle();
        assert.equal(modals.list().length, 0);
    });

    for (const [name, result] of [["ocupado", busy(FRIEND_ID)], ["sem resposta", new ServerError("semResposta")]] as const) {
        test(`${name}: "Atualizar lista" pergunta de novo`, async () => {
            settings.store.liveServerInfo = { via: "server" };
            const modal = await openPicker();
            await answer(result);
            modal.click("Atualizar lista");
            await settle();
            assert.deepEqual([opened, asked], [1, 2], "no mesmo cano: outro gastaria a cota de pedidos da pessoa no servidor");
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
        assert.equal(asked, 1);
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
        for (const bad of ["TL1-cortado", TUNNEL]) assert.equal(isValid(bad), "Este endereço não é válido. Copie de novo, inteiro.");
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
