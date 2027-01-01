/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do seletor "Transmitir com Telinha" (ui/SourcePickerModal.tsx), aberto de verdade pelo openSourcePicker():
// carregando a lista de telas e janelas (natives), escolher a fonte, a qualidade, o som (janela x tela inteira, com e
// sem o ajudante de audio) e "Quem pode assistir". Os botoes Transmitir e Trocar, com o nucleo de verdade por tras,
// estao em SourcePickerModal.start.test.tsx.
// Rodar:  pnpm test:file src/plugins/telinha/ui/SourcePickerModal.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { probeLocalCaps } from "@plugins/telinha/core/codec";
import { resetScreenAudioChromiumForTests } from "@plugins/telinha/core/screenAudioChromium";
import { getState, resetState, setState } from "@plugins/telinha/store";
import type { CaptureSource } from "@plugins/telinha/types";
import { installWebAudio, type WebAudioEnv } from "@test/fakes/audio";
import { installNative } from "@test/fakes/native";
import { act, fireEvent, screen, settle, within } from "@test/fakes/render";
import { caughtErrors, modals, pluginSettings, resetVencordFakes, SelectedChannelStore, toasts, VOICE_CHANNEL_ID } from "@test/fakes/vencord";
import { installWebRtc, type WebRtcEnv } from "@test/fakes/webrtc";
import { openInHost } from "@test/helpers/wpf-modal";

import { openSourcePicker } from "./SourcePickerModal";

const SCREEN: CaptureSource = { id: "screen:0:0", name: "Tela inteira", kind: "screen" };
const GAME: CaptureSource = { id: "window:1234:0", name: "Jogo", kind: "window" };
const CHAT: CaptureSource = { id: "window:77:0", name: "Navegador", kind: "window" };
/** Linux/Wayland: a fonte unica do PipeWire, ja escolhida no seletor do sistema */
const PORTAL: CaptureSource = { id: "window:1:0:s", name: "Escolhida na janela do sistema", kind: "window" };

const sources = (...list: CaptureSource[]) => async () => ({ sources: list });
const tab = (name: RegExp) => screen.getByRole("tab", { name });
const card = (name: string) => screen.getByTitle(name) as HTMLButtonElement;
const audioSwitch = () => screen.getByRole("switch") as HTMLInputElement;
const resolutionSelect = () => screen.getAllByRole("combobox")[0] as HTMLSelectElement;
const fpsSelect = () => screen.getAllByRole("combobox")[1] as HTMLSelectElement;
const accessSelect = () => screen.getAllByRole("combobox")[2] as HTMLSelectElement;

describe("openSourcePicker: antes de abrir", () => {
    beforeEach(() => {
        resetVencordFakes();
        resetState();
    });

    afterEach(() => assert.deepEqual(caughtErrors, [], "nenhum componente quebrou"));

    test("fora de um canal de voz e sem transmitir: avisa e nao abre nada", () => {
        openSourcePicker();
        assert.deepEqual(toasts, [{ text: "Telinha: entre num canal de voz para transmitir.", variant: "critical" }]);
        assert.equal(modals.list().length, 0);
    });
});

describe("SourcePickerModal: a lista e as opcoes", () => {
    beforeEach(() => {
        resetVencordFakes();
        resetScreenAudioChromiumForTests();
        resetState();
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
    });

    afterEach(() => assert.deepEqual(caughtErrors, [], "nenhum componente quebrou"));

    function openWith(t: { after(fn: () => void): void; }, list: () => Promise<{ sources: CaptureSource[]; error?: string; }>, extra: Record<string, (...a: any[]) => any> = {}) {
        const native = installNative({ listSources: list, ...extra });
        t.after(() => native.restore());
        return { native, modal: openInHost(openSourcePicker) };
    }

    test("carregando: avisa que esta buscando, ainda sem contagem nas abas e sem poder transmitir", async t => {
        let resolve!: (v: { sources: CaptureSource[]; }) => void;
        const { modal } = openWith(t, () => new Promise(r => (resolve = r)));
        await settle();

        assert.equal(modal.title(), "Transmitir com Telinha");
        assert.match(modal.text(), /Escolha o que seus amigos na call vão ver\. A imagem vai direto do seu PC para o deles, sem servidor\./);
        screen.getByText("Carregando telas e janelas…");
        assert.equal((screen.getByRole("button", { name: "Atualizando…" }) as HTMLButtonElement).disabled, true);
        assert.equal(tab(/^Telas$/).textContent, "Telas", "sem contagem enquanto carrega");
        assert.equal(modal.button("Transmitir").disabled, true);

        await act(async () => resolve({ sources: [SCREEN, GAME] }));
        screen.getByRole("button", { name: "Atualizar lista" });
        assert.ok(!screen.queryByText("Carregando telas e janelas…"), "nao deveria existir: texto 'Carregando telas e janelas…'");
    });

    test("com janelas abertas, comeca na aba Janelas com a contagem de cada aba; nada vem escolhido", async t => {
        const { modal } = openWith(t, sources(SCREEN, GAME, CHAT));
        await settle();

        assert.equal(tab(/^Janelas/).getAttribute("aria-selected"), "true");
        assert.equal(tab(/^Janelas/).textContent, "Janelas2");
        assert.equal(tab(/^Telas/).getAttribute("aria-selected"), "false");
        assert.equal(tab(/^Telas/).textContent, "Telas1");
        assert.equal(card("Jogo").getAttribute("aria-pressed"), "false");
        assert.equal(card("Navegador").getAttribute("aria-pressed"), "false");
        assert.ok(!screen.queryByTitle("Tela inteira"), "a tela esta na outra aba");
        assert.equal(modal.button("Transmitir").disabled, true, "falta escolher");
    });

    test("so telas (sem janela aberta): ja abre na aba Telas; a aba Janelas diz que nao ha nenhuma", async t => {
        openWith(t, sources(SCREEN));
        await settle();

        assert.equal(tab(/^Telas/).getAttribute("aria-selected"), "true");
        card("Tela inteira");
        fireEvent.click(tab(/^Janelas/));
        screen.getByText("Nenhuma janela aberta encontrada.");
        assert.ok(!screen.queryByTitle("Tela inteira"), "nao deveria existir: elemento com titulo 'Tela inteira'");
    });

    test("so janelas: a aba Telas diz que nao ha nenhuma", async t => {
        openWith(t, sources(GAME));
        await settle();
        fireEvent.click(tab(/^Telas/));
        screen.getByText("Nenhuma tela encontrada.");
    });

    test("escolher uma fonte marca o cartao, libera o Transmitir e trocar de escolha desmarca a anterior", async t => {
        const { modal } = openWith(t, sources(GAME, CHAT));
        await settle();

        fireEvent.click(card("Jogo"));
        assert.equal(card("Jogo").getAttribute("aria-pressed"), "true");
        assert.equal(modal.button("Transmitir").disabled, false);
        fireEvent.click(card("Navegador"));
        assert.equal(card("Jogo").getAttribute("aria-pressed"), "false");
        assert.equal(card("Navegador").getAttribute("aria-pressed"), "true");
    });

    test("Atualizar lista: busca de novo, mantem a escolha se a fonte continua la e desmarca se ela sumiu", async t => {
        let current = [GAME, CHAT];
        const { native, modal } = openWith(t, async () => ({ sources: current }));
        await settle();
        fireEvent.click(card("Jogo"));

        await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Atualizar lista" })));
        assert.equal(card("Jogo").getAttribute("aria-pressed"), "true", "continua escolhida");
        assert.equal(native.calls.filter(c => c.name === "listSources").length, 2);
        assert.deepEqual(native.calls[0].args, [320, 180], "pede miniaturas pequenas");

        current = [CHAT, SCREEN];
        await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Atualizar lista" })));
        assert.ok(!screen.queryByTitle("Jogo"), "o jogo foi fechado");
        assert.equal(tab(/^Janelas/).textContent, "Janelas1");
        assert.equal(tab(/^Telas/).textContent, "Telas1");
        assert.equal(modal.button("Transmitir").disabled, true, "a escolha sumiu junto");
    });

    test("cartao com miniatura mostra a imagem; sem miniatura diz Sem previa; sem nome usa um nome padrao", async t => {
        openWith(t, sources(
            { ...GAME, thumbnail: "data:image/jpeg;base64,AAAA" },
            { id: "window:9:0", name: "", kind: "window" },
            { id: "window:10:0", name: "Bloco", kind: "window" }
        ));
        await settle();

        assert.equal(card("Jogo").querySelector("img")?.getAttribute("src"), "data:image/jpeg;base64,AAAA");
        assert.equal(within(card("Bloco")).getByText("Sem prévia").tagName, "SPAN");
        screen.getByText("Janela sem título");
    });

    test("uma tela sem nome aparece como Tela", async t => {
        openWith(t, sources({ id: "screen:1:0", name: "", kind: "screen" }));
        await settle();
        screen.getByText("Tela");
    });

    test("sem a parte nativa: a lista vem vazia e o motivo aparece embaixo", async () => {
        openInHost(openSourcePicker);
        await settle();
        // sem nenhuma janela na lista, o seletor abre na aba Telas
        const empty = screen.getByText(/Nenhuma tela encontrada\./);
        assert.match(empty.textContent!, /A parte nativa do Telinha não está carregada/);
        assert.equal(tab(/^Telas/).getAttribute("aria-selected"), "true");
        assert.match(getState().lastError ?? "", /nativa/);
    });

    describe("qualidade: Resolução e FPS lado a lado", () => {
        const labels = () => [...document.querySelectorAll(".vc-telinha-quality-field")].map(f => f.querySelector(".vc-telinha-option-label")?.textContent);

        test("os dois seletores, na mesma linha, com os padroes das configuracoes; da para trocar cada um", async t => {
            pluginSettings.set("defaultResolution", 720);
            pluginSettings.set("defaultFps", 30);
            openWith(t, sources(GAME));
            await settle();

            assert.deepEqual(labels(), ["Resolução", "FPS"]);
            assert.equal(document.querySelectorAll(".vc-telinha-quality").length, 1, "uma linha so");
            assert.deepEqual([...resolutionSelect().options].map(o => o.textContent), ["720p", "1080p", "2K"]);
            assert.deepEqual([...fpsSelect().options].map(o => o.textContent), ["30", "60"]);
            assert.deepEqual([resolutionSelect().value, fpsSelect().value], ["720", "30"], "720p30 agora e escolhivel");

            fireEvent.change(resolutionSelect(), { target: { value: "1080" } });
            fireEvent.change(fpsSelect(), { target: { value: "60" } });
            assert.deepEqual([resolutionSelect().value, fpsSelect().value], ["1080", "60"]);
        });

        test("2K: a dica de que precisa de uma tela 2K aparece so com ele marcado", async t => {
            openWith(t, sources(GAME));
            await settle();
            assert.deepEqual([resolutionSelect().value, fpsSelect().value], ["1080", "60"], "padrao: 1080p a 60 fps");
            assert.ok(!screen.queryByText(/precisa de uma tela 2K/), "nao deveria existir: texto /precisa de uma tela 2K/");

            fireEvent.change(resolutionSelect(), { target: { value: "1440" } });
            screen.getByText("2K (1440p) precisa de uma tela 2K: numa tela ou janela menor, vai no tamanho dela.");
            fireEvent.change(resolutionSelect(), { target: { value: "720" } });
            assert.ok(!screen.queryByText(/precisa de uma tela 2K/), "nao deveria existir: texto /precisa de uma tela 2K/");
        });
    });

    describe("som", () => {
        // o ajudante de som da tela inteira precisa de Web Audio (AudioWorklet): sem isso o nucleo diz que este Discord nao tem
        let webAudio: WebAudioEnv;
        beforeEach(() => void (webAudio = installWebAudio()));
        afterEach(() => webAudio.restore());

        test("janela: o som do aplicativo da janela, ligado por padrao", async t => {
            openWith(t, sources(GAME));
            await settle();
            assert.equal(audioSwitch().checked, true);
            assert.equal(audioSwitch().disabled, false);
            screen.getByText("Envia junto o som do aplicativo dessa janela.");
        });

        test("o padrao das configuracoes desligado: vem desligado, e da para ligar", async t => {
            pluginSettings.set("shareAudioByDefault", false);
            openWith(t, sources(GAME));
            await settle();
            assert.equal(audioSwitch().checked, false);
            fireEvent.click(audioSwitch());
            assert.equal(audioSwitch().checked, true);
        });

        test("tela inteira sem o ajudante de audio: desligado, bloqueado e com o motivo", async t => {
            openWith(t, sources(SCREEN));
            await settle();
            assert.equal(audioSwitch().checked, false);
            assert.equal(audioSwitch().disabled, true);
            screen.getByText("Sem som na tela inteira: o ajudante de áudio (telinha-audio.exe) não foi instalado. A tela vai só com imagem.");
        });

        test("tela inteira sem motivo informado: usa a frase padrao", async t => {
            openWith(t, sources(SCREEN), { screenAudioStatus: async () => ({ available: false }) });
            await settle();
            screen.getByText("Sem som na tela inteira: o ajudante de áudio não está disponível. A tela vai só com imagem.");
        });

        test("tela inteira enquanto o PC ainda e verificado: diz que esta verificando", async t => {
            let resolve!: (v: { available: boolean; }) => void;
            openWith(t, sources(SCREEN), { screenAudioStatus: () => new Promise(r => (resolve = r)) });
            await settle();
            screen.getByText("Verificando se este PC consegue compartilhar o som da tela inteira…");
            assert.equal(audioSwitch().disabled, true);

            await act(async () => resolve({ available: true }));
            screen.getByText("Vai todo o som do PC, menos o do Discord (seus amigos não ouvem a própria voz).");
            assert.equal(audioSwitch().disabled, false);
            assert.equal(audioSwitch().checked, true);
        });

        test("tela inteira com o ajudante: o som do PC sem o do Discord, e o aviso muda ao trocar de aba", async t => {
            openWith(t, sources(SCREEN, GAME), { screenAudioStatus: async () => ({ available: true }) });
            await settle();

            // aba Janelas (a inicial): o som e o da janela
            screen.getByText("Envia junto o som do aplicativo dessa janela.");
            fireEvent.click(tab(/^Telas/));
            screen.getByText("Vai todo o som do PC, menos o do Discord (seus amigos não ouvem a própria voz).");
            assert.equal(audioSwitch().disabled, false);

            // a fonte escolhida manda: escolhendo a janela, o som volta a ser o da janela
            fireEvent.click(tab(/^Janelas/));
            fireEvent.click(card("Jogo"));
            fireEvent.click(tab(/^Telas/));
            screen.getByText("Envia junto o som do aplicativo dessa janela.");
        });

        test("Linux (fonte do PipeWire): o som do PC sem o Discord, mesmo sendo uma janela, antes e depois de escolher", async t => {
            openWith(t, sources(PORTAL), { screenAudioStatus: async () => ({ available: true, reason: "áudio do PC sem o Discord (PipeWire)" }) });
            await settle();
            const note = "Vai todo o som do PC, menos o do Discord (seus amigos não ouvem a própria voz), mesmo escolhendo uma janela.";
            screen.getByText(note);
            assert.equal(audioSwitch().disabled, false);
            fireEvent.click(card("Escolhida na janela do sistema"));
            screen.getByText(note);
            assert.equal(audioSwitch().checked, true);
        });

        test("Linux sem o PipeWire: o som fica bloqueado com o motivo (nao vira o som da janela)", async t => {
            openWith(t, sources(PORTAL), { screenAudioStatus: async () => ({ available: false, reason: "o PipeWire não respondeu" }) });
            await settle();
            assert.equal(audioSwitch().disabled, true);
            assert.equal(audioSwitch().checked, false);
            screen.getByText("Sem som na tela inteira: o PipeWire não respondeu. A tela vai só com imagem.");
        });

        test("o ajudante falha ao responder: a tela inteira fica sem som e o motivo aparece", async t => {
            openWith(t, sources(SCREEN), {
                screenAudioStatus: async () => {
                    throw new Error("helper travou");
                }
            });
            await settle();
            screen.getByText(/Sem som na tela inteira: falha ao consultar o ajudante de áudio: .*helper travou\. A tela vai só com imagem\./);
            assert.equal(audioSwitch().disabled, true);
        });
    });

    describe("som da tela inteira pelo Chromium do Discord", () => {
        let webAudio: WebAudioEnv;
        beforeEach(() => void (webAudio = installWebAudio()));
        afterEach(() => webAudio.restore());
        const flag = (patch: Record<string, unknown> = {}) => async () => ({ loader: true, saved: false, userOff: false, build: 26300, requested: false, applied: null, disableFeatures: null, loaderReason: null, saveError: null, ...patch });

        test("Chromium disponivel com o ajudante indisponivel: a opcao fica liberada", async t => {
            openWith(t, sources(SCREEN), { screenAudioChromiumStatus: async () => ({ available: true, reason: "ok" }), screenAudioFlagStatus: flag({ saved: true, requested: true, applied: true }) });
            await settle();
            screen.getByText("Vai todo o som do PC, menos o do Discord (seus amigos não ouvem a própria voz). O som sai pelo próprio Discord.");
            assert.equal(audioSwitch().disabled, false);
            assert.equal(audioSwitch().checked, true);
        });

        test("nenhum dos dois, pedido salvo: mostra o motivo do Chromium (reabra o Discord)", async t => {
            openWith(t, sources(SCREEN), {
                screenAudioChromiumStatus: async () => ({ available: false, reason: "o som da tela pelo Chromium foi pedido para a próxima partida: reabra o Discord para ativar" }),
                screenAudioFlagStatus: flag({ saved: true })
            });
            await settle();
            screen.getByText("Sem som na tela inteira: o som da tela pelo Chromium foi pedido para a próxima partida: reabra o Discord para ativar. A tela vai só com imagem.");
            assert.equal(audioSwitch().disabled, true);
        });

        test("nenhum dos dois e sem pedido: o motivo do ajudante, como antes", async t => {
            openWith(t, sources(SCREEN));
            await settle();
            screen.getByText("Sem som na tela inteira: o ajudante de áudio (telinha-audio.exe) não foi instalado. A tela vai só com imagem.");
        });

        test("sonda do ajudante bloqueado com o interruptor desligado pelo usuario: nao religa", async t => {
            const { native } = openWith(t, sources(SCREEN), { screenAudioStatus: async () => ({ available: false, reason: "bloqueado", helperProblem: "blocked" }), screenAudioFlagStatus: flag({ userOff: true }) });
            await settle();
            assert.equal(native.calls.filter(c => c.name === "setScreenAudioFlag").length, 0);
            assert.equal(toasts.length, 0);
        });

        test("sonda do ajudante bloqueado: liga o pedido uma vez e avisa", async t => {
            const { native } = openWith(t, sources(SCREEN), { screenAudioStatus: async () => ({ available: false, reason: "bloqueado", helperProblem: "blocked" }) });
            await settle();
            assert.deepEqual(native.calls.filter(c => c.name === "setScreenAudioFlag").map(c => c.args), [[true]]);
            assert.ok(toasts.some(x => x.text.startsWith("O Windows bloqueou o ajudante de áudio do Telinha")));
        });
    });

    describe("Quem pode assistir", () => {
        test("vem o padrao das configuracoes e da para trocar; Com senha pede a senha antes de transmitir", async t => {
            pluginSettings.set("defaultAccess", "approval");
            const { modal } = openWith(t, sources(GAME));
            await settle();

            assert.equal(accessSelect().value, "approval");
            fireEvent.click(card("Jogo"));
            assert.equal(modal.button("Transmitir").disabled, false);

            fireEvent.change(accessSelect(), { target: { value: "password" } });
            assert.equal(modal.button("Transmitir").disabled, true, "Com senha sem senha digitada");
            assert.equal(modal.notice(), null);

            // duplo clique no cartao tenta transmitir assim mesmo: explica o que falta, sem chamar o nucleo
            fireEvent.doubleClick(card("Jogo"));
            assert.equal(modal.notice(), "Não foi possível começar a transmissão: Digite ou gere uma senha para esta transmissão.");

            fireEvent.change(screen.getByLabelText("Senha desta transmissão"), { target: { value: "pipoca-42" } });
            assert.equal(modal.notice(), null, "mexer na senha limpa o aviso");
            assert.equal(modal.button("Transmitir").disabled, false);

            fireEvent.change(accessSelect(), { target: { value: "friends" } });
            fireEvent.change(accessSelect(), { target: { value: "all" } });
            assert.equal(modal.button("Transmitir").disabled, false);
        });

        test("a senha nunca vem preenchida: digitada ou gerada a cada transmissao", async t => {
            openWith(t, sources(GAME));
            await settle();
            fireEvent.change(accessSelect(), { target: { value: "password" } });
            assert.equal((screen.getByLabelText("Senha desta transmissão") as HTMLInputElement).value, "");
        });
    });

    test("Cancelar fecha o seletor sem transmitir", async t => {
        const { modal } = openWith(t, sources(GAME));
        await settle();
        modal.click("Cancelar");
        assert.equal(modals.list().length, 0);
        assert.deepEqual(toasts, []);
    });
});

describe("SourcePickerModal: aceleracao de hardware do Discord", () => {
    const g = globalThis as { DiscordNative?: unknown; };
    const gpu = (on: boolean) => ({ gpuSettings: { getEnableHardwareAcceleration: () => on, setEnableHardwareAcceleration: () => undefined } });

    beforeEach(() => {
        resetVencordFakes();
        resetScreenAudioChromiumForTests();
        resetState();
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
    });

    afterEach(() => {
        delete g.DiscordNative;
        assert.deepEqual(caughtErrors, [], "nenhum componente quebrou");
    });

    function open(t: { after(fn: () => void): void; }) {
        const native = installNative({ listSources: sources(SCREEN, GAME) });
        t.after(() => native.restore());
        return openInHost(openSourcePicker);
    }

    test("desligada: mostra o aviso e o botao de ligar, no lugar da grade", async t => {
        g.DiscordNative = gpu(false);
        open(t);
        await settle();
        screen.getByText(/A aceleração de hardware do Discord está desligada/);
        screen.getByRole("button", { name: "Ligar aceleração e reiniciar o Discord" });
        assert.ok(!screen.queryByTitle("Jogo"), "nao deveria existir: cartao 'Jogo'");
    });

    for (const [name, native] of [["ligada", gpu(true)], ["desconhecida", undefined]] as const) {
        test(`${name}: o seletor mostra a grade como sempre`, async t => {
            if (native) g.DiscordNative = native;
            open(t);
            await settle();
            card("Jogo");
            assert.ok(!screen.queryByRole("button", { name: "Ligar aceleração e reiniciar o Discord" }), "nao deveria existir: botao de ligar");
        });
    }
});

describe("SourcePickerModal: Trocar com a captura bloqueada (streaming.ts → recaptureLock)", () => {
    const STARTING = "A qualidade pode mudar assim que o vídeo começar a sair para todos (alguns segundos)";
    const STUCK = "Um envio ficou parado na placa de vídeo: a qualidade só pode mudar depois de reiniciar o Discord";

    beforeEach(() => {
        resetVencordFakes();
        resetState();
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
    });

    afterEach(() => assert.deepEqual(caughtErrors, [], "nenhum componente quebrou"));

    function live(t: { after(fn: () => void): void; }, qualityLock: string) {
        setState({ ...getState(), local: { source: GAME, quality: "1080p60", hasAudio: false, startedAt: 0, viewers: ["p1"], access: "all", qualityLock } });
        const native = installNative({ listSources: sources(GAME, CHAT) });
        t.after(() => native.restore());
        return openInHost(openSourcePicker);
    }

    test("envio H.264 da placa comecando: Trocar desligado, com o motivo, para a mesma fonte e para outra", async t => {
        const modal = live(t, STARTING);
        await settle();
        for (const name of ["Jogo", "Navegador"]) {
            fireEvent.click(card(name));
            await settle();
            assert.equal(modal.button("Trocar").disabled, true, name);
            screen.getByText(STARTING);
        }
    });

    test("envio travado: so mudar a qualidade da mesma fonte fica bloqueado; outra fonte troca (o travado fica contido)", async t => {
        const modal = live(t, STUCK);
        await settle();
        fireEvent.click(card("Jogo"));
        await settle();
        assert.equal(modal.button("Trocar").disabled, true);
        screen.getByText(STUCK);
        fireEvent.click(card("Navegador"));
        await settle();
        assert.equal(modal.button("Trocar").disabled, false);
        assert.ok(!screen.queryByText(STUCK), "nao deveria existir: texto STUCK");
    });
    test("duplo clique no cartao com a captura bloqueada: nao troca e mostra o motivo", async t => {
        const modal = live(t, STARTING);
        await settle();
        fireEvent.doubleClick(card("Navegador"));
        await settle();
        assert.ok(screen.getAllByText(STARTING).length >= 1);
        assert.equal(modal.button("Trocar").disabled, true);
        assert.deepEqual(toasts, []);
    });
});

describe("SourcePickerModal: sem nenhum encoder pela placa neste PC (core/codec.ts → whyNoGpuSendHere)", () => {
    const NO_GPU = "O Telinha só transmite pela placa de vídeo, e este PC não tem codificador de vídeo pela placa de vídeo (H.264, H.265 ou AV1) que o Discord ofereça. "
        + "Para transmitir pelo processador, escolha VP9 em \"Formato de vídeo\" nas configurações do Telinha (pesa no jogo e a qualidade cai).";
    const g = globalThis as { DiscordNative?: unknown; };
    let rtc: WebRtcEnv;

    // a medicao acontece uma vez por processo: este bloco e o ultimo do arquivo
    before(async () => {
        rtc = installWebRtc();
        await probeLocalCaps();
    });
    after(() => rtc.restore());

    beforeEach(() => {
        resetVencordFakes();
        resetScreenAudioChromiumForTests();
        resetState();
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
    });

    afterEach(() => {
        delete g.DiscordNative;
        assert.deepEqual(caughtErrors, [], "nenhum componente quebrou");
    });

    function open(t: { after(fn: () => void): void; }) {
        const native = installNative({ listSources: sources(SCREEN, GAME) });
        t.after(() => native.restore());
        return openInHost(openSourcePicker);
    }

    test("no automatico: mostra o aviso no lugar da grade", async t => {
        pluginSettings.set("codec", "auto");
        open(t);
        await settle();
        screen.getByText(NO_GPU);
        assert.ok(!screen.queryByTitle("Jogo"), "nao deveria existir: cartao 'Jogo'");
    });

    for (const codec of ["vp9", "vp8"]) {
        test(`com o ${codec.toUpperCase()} escolhido na mao (vp8 antigo vale como VP9): mostra a grade`, async t => {
            pluginSettings.set("codec", codec);
            open(t);
            await settle();
            card("Jogo");
            assert.ok(!screen.queryByText(NO_GPU), "nao deveria existir: aviso");
        });
    }

    test("com a aceleracao desligada e sem placa: o aviso da aceleracao vem primeiro", async t => {
        pluginSettings.set("codec", "auto");
        g.DiscordNative = { gpuSettings: { getEnableHardwareAcceleration: () => false, setEnableHardwareAcceleration: () => undefined } };
        open(t);
        await settle();
        screen.getByText(/A aceleração de hardware do Discord está desligada/);
        assert.ok(!screen.queryByText(NO_GPU), "nao deveria existir: aviso da placa");
    });
});
