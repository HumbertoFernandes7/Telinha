/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes da definicao do plugin (index.tsx), o que o Vencord le: nome, configuracoes, os patches do Discord (cada regex roda
// contra o trecho minificado que o comentario dela cita, e o codigo resultante e executado), a pagina do plugin com o botao
// "Copiar diagnostico" e o liga/desliga (start/stop liga as notificacoes, os sons, os avisos de atualizacao, as verificacoes e
// a sessao; stop desliga tudo). Se os regex ainda casam com o bundle ATUAL do Discord so da para saber com o cliente de verdade.
// Nao entra no build (nada importa este arquivo).
// Rodar:  pnpm test:file src/plugins/telinha/index.test.tsx  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { getState, resetState, setState } from "@plugins/telinha/store";
import type { RemotePeer, TelinhaState } from "@plugins/telinha/types";
import { flushPromises, useFakeClock } from "@test/fakes/clock";
import { installNative, type NativeEnv, updateStatus as statusOf } from "@test/fakes/native";
import { act, fireEvent, render, screen, waitFor } from "@test/fakes/render";
import {
    caughtErrors, clipboard, clipboardImpl, contextMenu, FluxDispatcher, FRIEND_ID, loggerLines, modals, notifications, pluginSettings, PopoutActions, resetVencordFakes,
    SelectedChannelStore, toasts, VOICE_CHANNEL_ID, webpackModules
} from "@test/fakes/vencord";
import { installWebRtc, type WebRtcEnv } from "@test/fakes/webrtc";
import { applyPatch, evalExpression, type PatchLike, SELF } from "@test/helpers/wpc-patches";
import type { ReactElement } from "react";

import plugin from "./index";
import { settings } from "./settings";
import { callViewPatches, renderCallTileStream } from "./ui/callView";
import { panelJsx, settingsCogJsx, voiceUserIconsJsx } from "./ui/jsxShims";
import { renderToolboxActions, userContextMenuPatch } from "./ui/menus";
import { openViewer } from "./ui/viewerWindows";

const patches = plugin.patches as unknown as PatchLike[];
const EMPTY: TelinhaState = { inRoom: true, channelId: VOICE_CHANNEL_ID, peers: [], local: null, viewing: {}, lastError: null, blocked: [], identityAlerts: [] };
const streamer: RemotePeer = {
    peerId: "peerA", discordUserId: FRIEND_ID, username: "amigo", streaming: true, admitted: true, inVoice: true, identity: "verified",
    stream: { kind: "screen", title: "Tela", hasAudio: true, width: 1920, height: 1080, fps: 60, access: "all" }
};

beforeEach(() => {
    resetVencordFakes();
    resetState();
});

describe("o que o Vencord le do plugin", () => {
    test("nome, descricao, autor e as configuracoes", () => {
        assert.equal(plugin.name, "Telinha");
        assert.match(plugin.description, /^Telinha: transmita a tela entre amigos na call, direto de PC para PC por padrão\.$/);
        assert.equal(plugin.authors.length, 1);
        assert.equal(plugin.authors[0].name, "Telinha");
        assert.equal(plugin.settings, settings);
    });

    test("os ganchos apontam para os modulos certos (o Vencord chama estes objetos)", () => {
        assert.equal(plugin.panelJsx, panelJsx);
        assert.equal(plugin.voiceUserIconsJsx, voiceUserIconsJsx);
        assert.equal(plugin.settingsCogJsx, settingsCogJsx);
        assert.equal(plugin.renderCallTileStream, renderCallTileStream);
        assert.equal(plugin.toolboxActions, renderToolboxActions);
        assert.deepEqual(Object.keys(plugin.contextMenus!), ["user-context"]);
        assert.equal(plugin.contextMenus!["user-context"], userContextMenuPatch);
        assert.equal(typeof plugin.start, "function");
        assert.equal(typeof plugin.stop, "function");
    });

    test("cinco patches: painel da conta, etiqueta na lista de voz, a tela da call, o volume da barra e a engrenagem", () => {
        assert.equal(patches.length, 5);
        for (const p of patches) {
            assert.ok(typeof p.find === "string" && p.find.length > 8, "cada patch diz em qual modulo do Discord age");
            assert.ok(p.replacement.match instanceof RegExp);
        }
        assert.match(patches[0].find as string, /USER_PROFILE_ACCOUNT_POPOUT_BUTTON_A11Y_LABEL/);
        assert.match(patches[1].find as string, /GUEST_NAME_SUFFIX/);
        assert.equal(patches[2], callViewPatches[0], "o patch da tela da call vem de ui/callView/patches.ts");
        assert.equal(patches[4].find, patches[0].find, "a engrenagem fica no mesmo modulo do painel da conta");
    });
});

describe("patch do painel da conta (a barra do Telinha logo abaixo do painel de voz)", () => {
    const panel = patches[0];
    const props = "{currentUser:u,className:s.panel,userTag:d,occluded:f}";

    for (const fn of ["jsx", "jsxs"]) {
        test(`${fn}: troca so a funcao jsx da chamada do painel da conta e deixa os argumentos como estao`, () => {
            const before = `a,(0,r.${fn})(P,${props}),b`;
            assert.equal(applyPatch(panel, before), `a,(0,${SELF}.panelJsx.${fn})(P,${props}),b`);
        });
    }

    test("depois do SpotifyControls (que troca o componente pelo PanelWrapper dele) ainda casa", () => {
        const spotify = "(0,r.jsx)(Vencord.Plugins.plugins[\"SpotifyControls\"].PanelWrapper," + props + ")";
        assert.equal(applyPatch(panel, spotify), `(0,${SELF}.panelJsx.jsx)(Vencord.Plugins.plugins["SpotifyControls"].PanelWrapper,${props})`);
    });

    test("outras chamadas jsx do mesmo modulo (sem userTag/occluded) nao sao tocadas", () => {
        const code = `(0,r.jsx)("div",{className:x}),(0,r.jsxs)(P,{currentUser:u,children:[]}),(0,r.jsx)(P,${props})`;
        assert.equal(applyPatch(panel, code), `(0,r.jsx)("div",{className:x}),(0,r.jsxs)(P,{currentUser:u,children:[]}),(0,${SELF}.panelJsx.jsx)(P,${props})`);
    });

    test("o codigo que sai chama o shim com o componente e as props originais, e a barra vem antes do painel", () => {
        const Account = () => null;
        const code = applyPatch(panel, `(0,r.jsx)(P,${props})`);
        const element = evalExpression(code, {
            Vencord: { Plugins: { plugins: { Telinha: plugin } } },
            r: { jsx: () => "original nao deve ser chamado" },
            P: Account, u: 1, s: { panel: "painel" }, d: 2, f: 3
        }) as ReactElement<{ children: ReactElement[]; }>;
        const [bar, original] = element.props.children;
        assert.equal(original.type, Account);
        assert.deepEqual(original.props, { currentUser: 1, className: "painel", userTag: 2, occluded: 3 });
        assert.notEqual(bar.type, Account);
    });
});

describe("patch da lista de voz (a etiqueta TELINHA antes dos icones da linha)", () => {
    const row = patches[1];
    const icons = "{disabled:a,...o,isHovered:c}";

    for (const fn of ["jsx", "jsxs"]) {
        test(`${fn}: casa na chamada que recebe isHovered e troca so a funcao`, () => {
            assert.equal(applyPatch(row, `(0,r.${fn})(f,${icons})`), `(0,${SELF}.voiceUserIconsJsx.${fn})(f,${icons})`);
        });
    }

    test("o <span> do sufixo de convidado, que vem antes, nao e tocado (so as chamadas com isHovered)", () => {
        const code = `(0,r.jsx)("span",{className:s.guest,children:g}),(0,r.jsx)(f,${icons})`;
        assert.equal(applyPatch(row, code), `(0,r.jsx)("span",{className:s.guest,children:g}),(0,${SELF}.voiceUserIconsJsx.jsx)(f,${icons})`);
    });

    test("uma chamada sem isHovered, ou com isHovered longe demais, fica como estava", () => {
        const noHover = "(0,r.jsx)(f,{disabled:a,...o})";
        assert.equal(applyPatch(row, noHover), noHover);
        const far = `(0,r.jsx)(f,{${"x:1,".repeat(40)}isHovered:c})`;
        assert.equal(applyPatch(row, far), far);
    });

    test("o codigo que sai desenha a etiqueta antes do componente de icones original", () => {
        const Icons = () => null;
        const code = applyPatch(row, `(0,r.jsx)(f,${icons})`);
        const element = evalExpression(code, {
            Vencord: { Plugins: { plugins: { Telinha: plugin } } },
            r: { jsx: () => "original nao deve ser chamado" },
            f: Icons, a: false, o: { user: { id: FRIEND_ID }, collapsed: false }, c: false
        }) as ReactElement<{ children: ReactElement[]; }>;
        const [tag, original] = element.props.children;
        assert.equal(original.type, Icons);
        assert.equal((original.props as { user: { id: string; }; }).user.id, FRIEND_ID);
        assert.deepEqual((tag.props as { userId: string; collapsed: boolean; }), { userId: FRIEND_ID, collapsed: false });
    });
});

describe("patch da engrenagem do painel da conta (o clique abre o menu das configuracoes)", () => {
    const cog = patches[4];
    // trecho real do Discord (stable, build 700817): o botao da engrenagem e o que vem antes e depois dele
    const call = "(rk.A,{ref:_,tooltipText:t,tooltipPositionKey:n,onClick:h,onContextMenu:l,\"aria-label\":eq.intl.string(eq.t.cduTBL),icon:(0,i.jsx)(p,{size:\"refresh_sm\",color:\"currentColor\",className:d}),...m.events,plated:null!=c})";
    const real = (jsx: string) => "else t=eq.intl.string(eq.t.cduTBL);let p=tm.SettingsIcon,m=(0,r2.w)();return p=null!=a?r3.SettingsInfoIcon:m.Component,"
        + `(0,i.jsxs)(i.Fragment,{children:[(0,${jsx})${call},(0,i.jsx)(aC,{targetElementRef:_,shouldShow:E,onDismiss:()=>f(!1)})]})`;
    const mic = "(0,i.jsx)(rk.A,{tooltipText:g,onClick:l,onContextMenu:r,onMouseEnter:h,role:\"switch\",icon:x})";

    test("no trecho real troca so a funcao jsx da engrenagem; o resto, com o botao direito, fica como esta", () => {
        assert.equal(applyPatch(cog, real("i.jsx")), real(`${SELF}.settingsCogJsx.jsx`));
        assert.equal(applyPatch(cog, real("i.jsxs")), real(`${SELF}.settingsCogJsx.jsxs`));
    });

    test("o microfone e o fone, que usam o mesmo botao, nao sao tocados", () => {
        assert.equal(applyPatch(cog, mic), mic);
        assert.equal(applyPatch(cog, `${mic},${real("i.jsx")}`), `${mic},${real(`${SELF}.settingsCogJsx.jsx`)}`);
    });

    test("os dois patches do modulo casam juntos, em qualquer ordem", () => {
        const panel = "(0,i.jsx)(aB,{currentUser:e,userTag:A,occluded:L})";
        const both = `(0,${SELF}.panelJsx.jsx)(aB,{currentUser:e,userTag:A,occluded:L}),${real(`${SELF}.settingsCogJsx.jsx`)}`;
        assert.equal(applyPatch(cog, applyPatch(patches[0], `${panel},${real("i.jsx")}`)), both);
        assert.equal(applyPatch(patches[0], applyPatch(cog, `${panel},${real("i.jsx")}`)), both);
    });

    test("outro plugin que embrulhe o onClick antes nao atrapalha", () => {
        const wrapped = real("i.jsx").replace("onClick:h", "onClick:$.wrap(h)");
        assert.ok(applyPatch(cog, wrapped).includes(`(0,${SELF}.settingsCogJsx.jsx)(rk.A,{ref:_`));
    });

    test("o codigo que sai desenha o botao do Discord; com o plugin parado o clique e o de sempre", () => {
        const Button = ({ onClick, onContextMenu, "aria-label": label }: Record<string, any>) => <button aria-label={label} onClick={onClick} onContextMenu={onContextMenu} />;
        const onClick = mock.fn();
        const onContextMenu = mock.fn();
        render(evalExpression(applyPatch(cog, `(0,i.jsx)${call}`), {
            Vencord: { Plugins: { plugins: { Telinha: plugin } } },
            i: { jsx: () => null }, rk: { A: Button }, eq: { intl: { string: (key: string) => key }, t: { cduTBL: "Configurações de usuário" } },
            _: null, t: "", n: "", h: onClick, l: onContextMenu, p: "svg", d: "", m: { events: {} }, c: null
        }) as ReactElement);

        const button = screen.getByRole("button", { name: "Configurações de usuário" });
        fireEvent.click(button);
        assert.equal(onClick.mock.callCount(), 1);
        assert.equal(contextMenu.current, null);
        fireEvent.contextMenu(button);
        assert.equal(onContextMenu.mock.callCount(), 1);
    });
});

describe("pagina do plugin e 'Copiar diagnostico'", () => {
    let native: NativeEnv | null = null;

    afterEach(() => {
        native?.restore();
        native = null;
        mock.restoreAll();
        assert.deepEqual(caughtErrors, [], "nenhum componente quebrou");
    });

    const About = () => <>{plugin.settingsAboutComponent!({})}</>;
    const copy = () => fireEvent.click(screen.getByRole("button", { name: "Copiar diagnóstico" }));

    test("explica como transmitir e mostra o botao e as secoes de identidade e de atualizacao", async () => {
        native = installNative();
        render(<About />);
        assert.ok(screen.getByText(/Numa call de voz, use "Transmitir com Telinha" logo abaixo do painel da conexão de voz/));
        assert.ok(screen.getByText(/Todos na call precisam ter o Telinha\./));
        assert.ok(screen.getByRole("button", { name: "Copiar diagnóstico" }));
        await waitFor(() => assert.ok(screen.getByText("Versão instalada:", { exact: false })), { timeout: 2000 });
        assert.ok(screen.getByRole("button", { name: "Procurar atualização" }));
    });

    test("copia o diagnostico inteiro (estado, versao fresca, identidade e etiqueta) e avisa", async () => {
        native = installNative({}, { addon: { updateStatus: async () => statusOf({ installed: { version: "0.9.9", commit: "c0ffee00" } }) } });
        render(<About />);
        copy();
        await waitFor(() => assert.equal(toasts.length, 1));
        assert.deepEqual(toasts, [{ text: "Diagnóstico do Telinha copiado", variant: "success" }]);

        assert.equal(clipboard.length, 1);
        const text = clipboard[0];
        assert.match(text, /^Telinha — diagnóstico\n/);
        const version = text.indexOf("versão: 0.9.9 (c0ffee00); atualização automática: ligada; atualização: Em dia.");
        const identity = text.indexOf("identidade: configurada (app ");
        const peers = text.indexOf("identidade dos peers: nenhum");
        const tag = text.lastIndexOf("\n\netiqueta TELINHA (lista de voz): linhas desenhadas ");
        assert.ok(version > 0 && identity > version && peers > identity && tag > peers, "as quatro partes, nessa ordem");
        assert.ok(text.endsWith(text.slice(tag)) && !text.slice(tag + 2).includes("\n"), "a etiqueta e a ultima linha");
        assert.doesNotMatch(text, /\b(?:\d{1,3}\.){3}\d{1,3}\b/, "nenhum IP no diagnostico");
        assert.ok(native.calls.some(c => c.name === "updateStatus"), "a versao foi lida de novo no main antes de copiar");
        assert.match(text, /\nSom da tela pelo Chromium \(loopbackWithoutChrome\): nesta partida não pedido; salvo para a próxima: desligado; indisponível \(.+\)\n/, "a linha do som da tela pelo Chromium");
    });

    test("uma versao que nao entrou: o motivo e as ultimas linhas 'update' do main.log vao junto, antes da identidade", async () => {
        const log = ["2026-10-31T05:53:12.000Z [5678] update: staged update waits, another Discord is running from this add-on {\"pids\":[1234],\"exes\":[\"DiscordPTB.exe\"]}"];
        native = installNative({}, {
            addon: {
                updateStatus: async () => statusOf({ phase: "ready", ready: "0.2.8", waiting: { reason: "others", detail: { pids: [1234], exes: ["DiscordPTB.exe"] }, at: "2026-10-31T05:53:12.000Z", starts: 1 } }),
                updateLog: async () => log
            }
        });
        render(<About />);
        copy();
        await waitFor(() => assert.equal(toasts.length, 1));
        const text = clipboard[0];
        assert.ok(native.calls.some(c => c.name === "updateLog"), "o main.log foi lido antes de copiar");
        assert.match(text, /atualização: Versão 0\.2\.8 pronta, mas não entrou ao reiniciar: outro Discord estava aberto quando este abriu \(Discord PTB\)\./);
        assert.match(text, /\natualização esperando: others; 1 início\(s\) seguido\(s\); último 2026-10-31T05:53:12\.000Z; \{"pids":\[1234\],"exes":\["DiscordPTB\.exe"\]\}\n/);
        const lines = text.indexOf(`main.log (últimas linhas de atualização):\n  ${log[0]}\n`);
        assert.ok(lines > 0 && lines < text.indexOf("\nidentidade: configurada"), "as linhas do main.log vem antes da identidade");
    });

    test("sem o loader do add-on, a versao sai como desconhecida", async () => {
        render(<About />);
        copy();
        await waitFor(() => assert.equal(toasts.length, 1));
        assert.match(clipboard[0], /versão: \? \(sem o loader do add-on: atualização automática indisponível\)/);
    });

    test("a identidade que falha ao montar o texto vira uma linha de aviso, o resto copia", async t => {
        t.mock.getter(settings, "store", () => {
            throw new Error("configuracoes indisponiveis");
        });
        render(<About />);
        copy();
        await waitFor(() => assert.equal(toasts.length, 1));
        assert.equal(toasts[0].variant, "success");
        assert.match(clipboard[0], /identidade: diagnóstico indisponível \(configuracoes indisponiveis\)/);
    });

    test("identidade que lanca algo que nao e Error: o texto vem como esta", async t => {
        t.mock.getter(settings, "store", () => {
            throw "texto solto";
        });
        render(<About />);
        copy();
        await waitFor(() => assert.equal(toasts.length, 1));
        assert.match(clipboard[0], /identidade: diagnóstico indisponível \(texto solto\)/);
    });

    test("a area de transferencia recusa: avisa em vermelho e nao quebra", async t => {
        t.mock.method(clipboardImpl, "copy", () => Promise.reject(new Error("negado")));
        render(<About />);
        copy();
        await waitFor(() => assert.equal(toasts.length, 1));
        assert.deepEqual(toasts, [{ text: "Não consegui copiar o diagnóstico", variant: "critical" }]);
        assert.deepEqual(clipboard, []);
    });
});

describe("start e stop do plugin", () => {
    let native: NativeEnv;
    let rtc: WebRtcEnv;
    const playSound = mock.fn((_name: string, _volume?: number): unknown => undefined);

    beforeEach(() => {
        native = installNative({}, { addon: { updateStatus: async () => statusOf({ phase: "ready", ready: "0.9.0" }) } });
        rtc = installWebRtc();
        mock.method(document, "hasFocus", () => true);
        playSound.mock.resetCalls();
        webpackModules.provideByCode("Unable to find sound for pack name", playSound);
    });

    afterEach(() => {
        plugin.stop();
        native.restore();
        rtc.restore();
        mock.restoreAll();
    });

    test("ligado, a engrenagem abre o menu e 'Configurações do Telinha' leva a pagina deste plugin; parado, volta ao clique normal", () => {
        const openDiscord = mock.fn();
        render(settingsCogJsx.jsx("button", { onClick: openDiscord, children: "engrenagem" }));
        const cog = screen.getByRole("button", { name: "engrenagem" });
        plugin.start();
        fireEvent.click(cog);
        assert.equal(openDiscord.mock.callCount(), 0);
        render(<>{contextMenu.current!.render()}</>);
        fireEvent.click(screen.getByRole("menuitem", { name: "Configurações do Telinha" }));
        render(<>{modals.element()}</>);
        assert.ok(screen.getByRole("heading", { name: "Telinha" }));

        plugin.stop();
        fireEvent.click(cog);
        assert.equal(openDiscord.mock.callCount(), 1);
    });

    test("start migra a opcao antiga e liga a sessao, os avisos, os sons, os avisos de atualizacao e as verificacoes; stop desliga tudo", async t => {
        const clock = useFakeClock(t);
        // so as opcoes antigas estao em disco: "Aprovar quem vai assistir" (v0.1.0) e "Qualidade padrão" (ate a v0.3.x)
        pluginSettings.load({ approveViewers: true, defaultQuality: "1080p30" }, { lazy: true });

        plugin.start();
        await clock.tickAsync(0);

        // v0.1.0 -> v0.2.0
        assert.equal(settings.plain.defaultAccess, "approval");
        assert.equal("approveViewers" in settings.plain, false);
        // "Qualidade padrão" 1080p30 -> "Resolução padrão" 1080p + "FPS padrão" 30
        assert.deepEqual([settings.plain.defaultResolution, settings.plain.defaultFps], [1080, 30]);
        assert.equal("defaultQuality" in settings.plain, false);
        // a sessao assina o Discord
        assert.equal(FluxDispatcher.listenerCount("VOICE_CHANNEL_SELECT"), 1);
        // avisos de pedidos para assistir
        const pending = { peerId: "peerA", discordUserId: FRIEND_ID, username: "amigo", expiresAt: Date.now() + 60_000 };
        const local = { source: { id: "screen:0:0", name: "Tela", kind: "screen" as const }, quality: "1080p60" as const, hasAudio: false, startedAt: 0, viewers: [] as string[], access: "approval" as const, pendingViewers: [pending] };
        act(() => setState({ ...EMPTY, peers: [streamer], local }));
        assert.ok(notifications.some(n => n.title === "Telinha: pedido para assistir"), "notices ligado");
        // sons: alguem comecou a assistir
        act(() => setState({ ...EMPTY, peers: [streamer], local: { ...local, viewers: ["peerA"], pendingViewers: [] } }));
        assert.deepEqual(playSound.mock.calls.map(c => c.arguments[0]), ["stream_user_joined"]);
        // aviso de atualizacao pronta (o status foi lido ao ligar as verificacoes)
        await clock.tickAsync(0);
        assert.ok(notifications.some(n => n.title === "Telinha 0.9.0 pronto"), "avisos de atualizacao ligados");
        // verificacao silenciosa 15 s depois
        await clock.tickAsync(16_000);
        assert.equal(native.calls.filter(c => c.name === "updateCheck").length, 1);

        // um visualizador aberto

        openViewer("peerA");
        assert.equal(PopoutActions.opened.length, 1);

        plugin.stop();
        assert.equal(FluxDispatcher.listenerCount("VOICE_CHANNEL_SELECT"), 0, "sessao parada");
        assert.equal(PopoutActions.closed.length, 1, "visualizadores fechados");
        const shown = notifications.length;
        const played = playSound.mock.callCount();
        act(() => setState({ ...EMPTY, local: { ...local, viewers: [], pendingViewers: [{ ...pending, peerId: "peerZ" }] } }));
        act(() => setState({ ...EMPTY, peers: [streamer], local: { ...local, viewers: ["peerA"], pendingViewers: [] } }));
        assert.equal(notifications.length, shown, "notices desligado");
        assert.equal(playSound.mock.callCount(), played, "sons desligados");
        const calls = native.calls.length;
        await clock.tickAsync(13 * 60 * 60_000, 60 * 60_000);
        assert.equal(native.calls.filter(c => c.name === "updateCheck").length, 1, "verificacoes paradas");
        assert.equal(native.calls.length, calls);
        assert.equal(getState().inRoom, false, "a sessao limpou o estado");
    });

    test("start liga a captura pela placa de video (padrao novo), grava o arquivo do loader e vira Tempo real o que estava em Alta; uma escolha depois fica", async t => {
        const clock = useFakeClock(t);
        native.restore();
        let saved = false;
        const status = () => ({ loader: true, build: 26300, supported: true, saved, requested: false, applied: null, loaderNote: null, enableFeatures: null, saveError: null });
        native = installNative({
            gpuCaptureStatus: async () => status(),
            setGpuCapture: async (on: boolean) => {
                saved = on;
                return status();
            }
        }, { addon: { updateStatus: async () => statusOf({ phase: "ready", ready: "0.9.0" }) } });
        // em disco: o padrao antigo ficou salvo (captura desligada) e a prioridade estava em Alta
        pluginSettings.load({ gpuCapture: false, gpuPriorityMode: "high" }, { lazy: true });

        plugin.start();
        await clock.tickAsync(0);

        assert.equal(settings.plain.gpuCapture, true);
        assert.equal(settings.plain.gpuPriorityMode, "realtime");
        assert.equal((settings.plain as Record<string, unknown>).gpuCaptureDefaultOn, true);
        assert.equal((settings.plain as Record<string, unknown>).gpuPriorityRealtimeDefault, true);
        assert.equal(saved, true, "o capture-flags.json diz ligada para a proxima partida");
        assert.deepEqual(native.calls.filter(c => c.name === "setGpuCapture").map(c => c.args[0]).at(-1), true);

        // o usuario desliga e reabre o Discord: a escolha fica (o marcador ja existe)
        plugin.stop();
        pluginSettings.load({ gpuCapture: false, gpuPriorityMode: "high", gpuCaptureDefaultOn: true, gpuPriorityRealtimeDefault: true }, { lazy: true });
        plugin.start();
        await clock.tickAsync(0);
        assert.equal(settings.plain.gpuCapture, false);
        assert.equal(settings.plain.gpuPriorityMode, "high");
        assert.equal(saved, false, "o arquivo volta a dizer desligada");
    });

    test("falha ao ligar ou desligar a sessao: so um erro no log do plugin, o Vencord nao ve excecao", t => {
        t.mock.method(FluxDispatcher, "subscribe", () => {
            throw new Error("flux caiu");
        });
        assert.doesNotThrow(() => plugin.start());
        assert.equal(loggerLines.find(l => l.level === "error")?.args[0], "startSession falhou");
        t.mock.restoreAll();

        resetVencordFakes();
        t.mock.method(FluxDispatcher, "unsubscribe", () => {
            throw new Error("flux caiu de novo");
        });
        assert.doesNotThrow(() => plugin.stop());
        assert.ok(loggerLines.some(l => l.level === "error" && l.args[0] === "stopSession falhou"));
    });

    test("entrar numa call depois de ligar: a sessao segue a sala (o plugin esta de fato ligado)", async () => {
        plugin.start();
        SelectedChannelStore.setVoiceChannel(VOICE_CHANNEL_ID);
        FluxDispatcher.dispatch({ type: "VOICE_CHANNEL_SELECT", channelId: VOICE_CHANNEL_ID, guildId: null });
        await waitFor(() => assert.equal(getState().channelId, VOICE_CHANNEL_ID));
        await flushPromises();
    });
});
