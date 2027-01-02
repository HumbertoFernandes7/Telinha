/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes das configuracoes do plugin (settings.ts): as chaves salvas (nao podem mudar), os padroes, a migracao da
// opcao antiga "Aprovar quem vai assistir" e o que cada opcao faz no nucleo ao ser mudada (a ligacao dos onChange):
// a senha do grupo troca de sala (com 800 ms de espera), "recusar quem nao esta na call" muda quem e admitido, "exigir
// identidade verificada" libera os pedidos que esperavam, "qualidade automatica" liga/desliga o controlador.
// Nao entra no build (nada importa este arquivo).
// Rodar:  pnpm test:file src/plugins/telinha/settings.test.ts  (todos: pnpm test:unit)

import "@test/fakes/dom";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { stopStreaming } from "@plugins/telinha/actions";
import { resetScreenAudioHelperBlockForTests, startScreenAudioCapture } from "@plugins/telinha/core/audio/screenAudio";
import { qualityFromSettings } from "@plugins/telinha/core/quality/choice";
import { refreshScreenAudioChromium, resetScreenAudioChromiumForTests } from "@plugins/telinha/core/screenAudioChromium";
import { QUALITY } from "@plugins/telinha/core/streaming";
import { isStreamAccess } from "@plugins/telinha/protocol";
import { getEventLog, getState } from "@plugins/telinha/store";
import { defaultQuality } from "@plugins/telinha/ui/common";
import { eventually, useFakeClock } from "@test/fakes/clock";
import { installNative } from "@test/fakes/native";
import { trystero } from "@test/fakes/trystero";
import { OTHER_ID, pluginSettings, resetVencordFakes } from "@test/fakes/vencord";
import { type Call, friendArrives, goLive, joinCall } from "@test/helpers/wpc-session";
import { OptionType } from "@utils/types";

import { migrateAccessSettings, migrateCodecSettings, migrateGpuCaptureSettings, migrateGpuPrioritySettings, migrateQualitySettings, resetShownSettingsForTests, settings } from "./settings";

// defaultQuality ("Qualidade padrão", ate a v0.3.x) virou defaultResolution + defaultFps: migrateQualitySettings
const STORED_KEYS = [
    "playSounds", "captureByProgram", "codec", "codecStatus", "liveServer", "liveServerAddress", "liveServerList", "autoUpdate", "shareDiagnostics",
    "groupPassword", "rejectOutsiders", "defaultAccess", "requireVerifiedIdentity", "defaultResolution", "defaultFps", "autoQuality", "jitterCushion",
    "shareAudioByDefault", "gpuCapture", "gpuPriorityMode", "captureBoostStatus", "screenAudioChromium", "liveServerInfo"
];

describe("as opcoes", () => {
    beforeEach(() => {
        resetVencordFakes();
    });

    test("as chaves salvas nao mudam (renomear apagaria a configuracao de quem ja usa)", () => {
        assert.deepEqual(Object.keys(settings.def), STORED_KEYS);
    });

    test("padroes: seguro e com tudo ligado", () => {
        assert.deepEqual(pluginSettings.defaults(), {
            groupPassword: "",
            rejectOutsiders: true,
            defaultAccess: "all",
            requireVerifiedIdentity: true,
            defaultResolution: 1080,
            defaultFps: 60,
            autoQuality: true,
            jitterCushion: 200,
            shareAudioByDefault: true,
            playSounds: true,
            codec: "auto",
            autoUpdate: true,
            shareDiagnostics: false,
            gpuCapture: true,
            gpuPriorityMode: "realtime",
            liveServer: false,
            liveServerAddress: "",
            captureByProgram: true,
            liveServerInfo: { via: "direct" }
        });
    });

    test("quem abriu a 0.4.21, com a captura pelo programa desligada e gravada, passa a ter ela ligada", () => {
        pluginSettings.load({ programCapture: false });
        assert.equal(settings.store.captureByProgram, true);
        pluginSettings.load({ programCapture: false, captureByProgram: false });
        assert.equal(settings.store.captureByProgram, false, "quem desliga continua com ela desligada");
    });

    test("toda opcao tem titulo e descricao em portugues na pagina do plugin (menos a linha de estado, que e um componente)", () => {
        for (const [key, def] of Object.entries(settings.def)) {
            if (!("displayName" in def)) {
                assert.ok(def.type === OptionType.COMPONENT || def.type === OptionType.CUSTOM, key);
                continue;
            }
            assert.ok(def.displayName && def.displayName.length > 3, `${key}: displayName`);
            assert.ok(def.description && def.description.length > 20, `${key}: description`);
        }
    });

    test("os valores dos seletores sao aceitos pelo nucleo", () => {
        const values = (key: "defaultAccess" | "defaultResolution" | "defaultFps" | "codec") => (settings.def[key].options as { value: unknown; }[]).map(o => o.value);
        assert.deepEqual(values("defaultAccess"), ["all", "friends", "approval", "password"]);
        for (const mode of values("defaultAccess")) assert.ok(isStreamAccess(mode), `defaultAccess ${mode}`);
        assert.deepEqual(values("defaultResolution"), [720, 1080, 1440]);
        assert.deepEqual(values("defaultFps"), [30, 60]);
        // todas as 6 combinacoes viram uma qualidade que o nucleo transmite (com o perfil da captura)
        for (const resolution of values("defaultResolution")) {
            for (const fps of values("defaultFps")) {
                const quality = qualityFromSettings(resolution, fps);
                assert.equal(quality, `${resolution}p${fps}`);
                assert.deepEqual([QUALITY[quality].height, QUALITY[quality].fps], [resolution, fps]);
            }
        }
        assert.deepEqual(values("codec"), ["auto", "h265", "h264", "vp9", "av1"]);
        assert.ok(!values("codec").includes("vp8"));
    });

    test("'Resolução padrão' (720p · 1080p · 2K) e 'FPS padrão' (30 · 60): 1080p a 60 fps; o texto fala da tela 2K e do teto de 20 Mbps", () => {
        const resolution = settings.def.defaultResolution;
        assert.equal(resolution.displayName, "Resolução padrão");
        assert.deepEqual(resolution.options.map(o => [o.label, o.value, !!(o as { default?: boolean; }).default]), [
            ["720p", 720, false], ["1080p", 1080, true], ["2K (1440p)", 1440, false]
        ]);
        assert.match(resolution.description, /2K precisa de uma tela 2K: numa tela ou janela menor, vai no tamanho dela/);
        assert.match(resolution.description, /até 20 Mbps/);
        assert.match(resolution.description, /720p a 30 fps: até 6 Mbps/, "o teto menor de cada combinação pequena");
        assert.match(resolution.description, /durante ela, na barra do Telinha/);

        const fps = settings.def.defaultFps;
        assert.equal(fps.displayName, "FPS padrão");
        assert.deepEqual(fps.options.map(o => [o.label, o.value, !!(o as { default?: boolean; }).default]), [["30 fps", 30, false], ["60 fps", 60, true]]);
        assert.match(settings.def.autoQuality.description, /^Recomendado: a resolução e o fps escolhidos viram o máximo/);
    });

    test("'Colchão contra engasgos': Desligado, 0,2 s (padrão) ou 0,4 s, com uma linha simples", () => {
        const def = settings.def.jitterCushion;
        assert.equal(def.displayName, "Colchão contra engasgos");
        assert.equal(def.description, "Ao assistir: a imagem chega um pouco atrasada, mas não engasga em soluços da internet.");
        assert.deepEqual(def.options.map(o => [o.label, o.value, !!(o as { default?: boolean; }).default]), [
            ["Desligado", 0, false], ["0,2 s (padrão)", 200, true], ["0,4 s", 400, false]
        ]);
    });

    test("'Exigir identidade verificada' no padrao fica fora da pagina; desligada, aparece", () => {
        assert.equal(settings.def.requireVerifiedIdentity.hidden(), true);
        pluginSettings.load({ requireVerifiedIdentity: false });
        assert.equal(settings.def.requireVerifiedIdentity.hidden(), false);
    });

    test("'Compartilhar diagnóstico' vem desligado, com o texto combinado, e aparece (o build tem Client ID do Discord)", () => {
        const def = settings.def.shareDiagnostics;
        assert.equal(def.default, false);
        assert.equal(def.displayName, "Compartilhar diagnóstico para ajudar a depurar");
        assert.equal(def.description, "Quem também ligou e está na mesma call pode pedir o registro do Telinha deste PC, que leva os nomes de quem está na call, sem IP. Enquanto a pessoa mantiver o pedido, o envio recomeça quando você reabrir o Discord.");
        assert.equal(def.hidden(), false);
    });
});

describe("o que aparece na pagina", () => {
    const WINDOWS = "Mozilla/5.0 (Windows NT 10.0)";
    // [chave, valor diferente do padrao, padrao]
    const HIDDEN_AT_DEFAULT = [
        ["rejectOutsiders", false, true],
        ["requireVerifiedIdentity", false, true],
        ["autoQuality", false, true],
        ["jitterCushion", 0, 200],
        ["gpuCapture", false, true],
        ["gpuPriorityMode", "high", "realtime"]
    ] as const;

    const isHidden = (key: string) => !!(settings.def as Record<string, { hidden?(): boolean; }>)[key].hidden?.();
    // o fake nao esconde o CUSTOM como o Vencord: nunca vai para a pagina
    const shown = () => Object.keys(settings.def).filter(key => key !== "liveServerInfo" && !isHidden(key));

    function onDisk(values: Record<string, unknown>) {
        pluginSettings.load(values, { lazy: true });
    }

    beforeEach(() => {
        resetVencordFakes();
        resetShownSettingsForTests();
        resetScreenAudioChromiumForTests();
        onDisk({});
    });

    after(() => {
        resetShownSettingsForTests();
    });

    test("instalacao nova no Windows: a lista e a ordem (os componentes se escondem sozinhos)", t => {
        t.mock.getter(navigator, "userAgent", () => WINDOWS);
        assert.equal(shown().join(), "playSounds,captureByProgram,codec,codecStatus,liveServer,autoUpdate,shareDiagnostics,groupPassword");
    });

    test("instalacao nova no Linux: sem as opcoes da live pelo servidor", t => {
        t.mock.getter(navigator, "userAgent", () => "Mozilla/5.0 (X11; Linux x86_64)");
        assert.equal(shown().join(), "playSounds,codec,codecStatus,autoUpdate,shareDiagnostics,groupPassword");
    });

    test("a senha do grupo fica na pagina mesmo vazia: quem entra num grupo com senha so tem ali para digita-la", () => {
        for (const values of [{}, { groupPassword: "" }]) {
            onDisk(values);
            assert.equal(isHidden("groupPassword"), false);
        }
    });

    test("no padrao (salvo ou nao) some, e a checagem nao grava nada", () => {
        for (const [key, , def] of HIDDEN_AT_DEFAULT) {
            onDisk({});
            assert.equal(isHidden(key), true, `${key}: nada salvo`);
            assert.equal(Object.keys(settings.plain).length, 0, `${key}: gravou`);
            onDisk({ [key]: def });
            assert.equal(isHidden(key), true, `${key}: padrao salvo`);
        }
    });

    test("valor diferente aparece, e continua na pagina se voltar ao padrao na mesma partida", () => {
        for (const [key, other, def] of HIDDEN_AT_DEFAULT) {
            onDisk({ [key]: other });
            assert.equal(isHidden(key), false, `${key}: mudado`);
            onDisk({ [key]: def });
            assert.equal(isHidden(key), false, `${key}: voltou ao padrao`);
        }
    });

    test("as escolhas da tela de transmitir ficam sempre fora da pagina", () => {
        onDisk({ defaultAccess: "friends", defaultResolution: 720, defaultFps: 30, shareAudioByDefault: false });
        for (const key of ["defaultAccess", "defaultResolution", "defaultFps", "shareAudioByDefault"]) assert.equal(isHidden(key), true, key);
    });

    test("a linha de estado da captura aparece junto com a captura ou a prioridade", () => {
        assert.equal(isHidden("captureBoostStatus"), true);
        onDisk({ gpuCapture: false });
        assert.equal(isHidden("captureBoostStatus"), false);
        resetShownSettingsForTests();
        onDisk({ gpuPriorityMode: "off" });
        assert.equal(isHidden("captureBoostStatus"), false);
    });

    test("o som pelo proprio Discord so aparece ligado, pedido, desligado a mao ou com o ajudante bloqueado", async t => {
        const base = { loader: true, saved: false, userOff: false, build: 26300, requested: false, applied: null, disableFeatures: null, loaderReason: null, saveError: null };
        for (const [patch, hidden] of [[{}, true], [{ saved: true }, false], [{ requested: true, applied: true }, false], [{ userOff: true }, false]] as const) {
            const env = installNative({ screenAudioFlagStatus: async () => ({ ...base, ...patch }) });
            t.after(() => env.restore());
            await refreshScreenAudioChromium();
            assert.equal(isHidden("screenAudioChromium"), hidden, JSON.stringify(patch));
            env.restore();
        }
    });

    test("ajudante de audio bloqueado: o interruptor do som aparece", async t => {
        resetScreenAudioHelperBlockForTests();
        const unused = async () => { };
        const env = installNative({
            startScreenAudio: async () => ({ ok: false, reason: "bloqueado", helperProblem: "blocked" }),
            readScreenAudio: unused,
            stopScreenAudio: unused
        });
        t.after(() => {
            env.restore();
            resetScreenAudioHelperBlockForTests();
        });
        assert.equal(isHidden("screenAudioChromium"), true);
        await assert.rejects(startScreenAudioCapture());
        assert.equal(isHidden("screenAudioChromium"), false);
    });
});

describe("migracao de 'Aprovar quem vai assistir' (v0.1.0 -> v0.2.0)", () => {
    // No Vencord de verdade os padroes aparecem so quando alguem LE a opcao pelo store: settings.plain traz apenas o que
    // foi gravado em disco (a v0.1.0 nao conhecia defaultAccess). O modo lazy do fake e isso.
    function onDisk(values: Record<string, unknown>) {
        pluginSettings.load(values, { lazy: true });
    }

    beforeEach(() => {
        resetVencordFakes();
    });

    test("approveViewers ligado vira 'Só quem eu aprovar' e a chave antiga some", () => {
        onDisk({ approveViewers: true, groupPassword: "" });
        migrateAccessSettings();
        assert.equal(settings.plain.defaultAccess, "approval");
        assert.equal("approveViewers" in settings.plain, false);
        assert.equal(settings.plain.groupPassword, "", "o resto da configuracao fica como estava");
    });

    test("approveViewers desligado: so some a chave antiga, o padrao continua 'Todos da call'", () => {
        onDisk({ approveViewers: false });
        migrateAccessSettings();
        assert.equal("defaultAccess" in settings.plain, false, "nada gravado: vale o padrao");
        assert.equal("approveViewers" in settings.plain, false);
    });

    test("quem ja escolheu um modo novo mantem a escolha", () => {
        onDisk({ approveViewers: true, defaultAccess: "password" });
        migrateAccessSettings();
        assert.equal(settings.plain.defaultAccess, "password");
        assert.equal("approveViewers" in settings.plain, false);
    });

    test("configuracao limpa: nada muda; rodar de novo tambem nao", () => {
        onDisk({});
        migrateAccessSettings();
        migrateAccessSettings();
        assert.deepEqual(Object.keys(settings.plain), []);
    });

    test("depois de migrar, rodar de novo nao desfaz a escolha do usuario", () => {
        onDisk({ approveViewers: true });
        migrateAccessSettings();
        settings.store.defaultAccess = "friends";
        migrateAccessSettings();
        assert.equal(settings.plain.defaultAccess, "friends");
    });

    test("nunca lanca: sem configuracoes carregadas nao ha o que migrar; uma falha vira so um aviso no console", t => {
        const warn = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => undefined as never);
        migrateAccessSettings();
        assert.equal(warn.mock.callCount(), 0);
        t.mock.restoreAll();

        const warned = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => {
            throw new Error("Cannot access settings before plugin is initialized");
        });
        migrateAccessSettings();
        assert.equal(warned.mock.callCount(), 1);
        assert.match(String(warned.mock.calls[0].arguments[0]), /migração de "Aprovar quem vai assistir" falhou/);
    });
});

describe("migracao de 'Qualidade padrão' (ate a v0.3.x) para 'Resolução padrão' + 'FPS padrão'", () => {
    // como acima: settings.plain traz so o que foi gravado em disco (modo lazy do fake)
    function onDisk(values: Record<string, unknown>) {
        pluginSettings.load(values, { lazy: true });
    }

    beforeEach(() => {
        resetVencordFakes();
    });

    const cases: [old: string, resolution: number, fps: number][] = [["1080p60", 1080, 60], ["720p60", 720, 60], ["1080p30", 1080, 30]];
    for (const [old, resolution, fps] of cases) {
        test(`${old} vira ${resolution}p + ${fps} fps e a chave antiga some`, () => {
            onDisk({ defaultQuality: old, groupPassword: "x" });
            migrateQualitySettings();
            assert.equal(settings.plain.defaultResolution, resolution);
            assert.equal(settings.plain.defaultFps, fps);
            assert.equal("defaultQuality" in settings.plain, false);
            assert.equal(settings.plain.groupPassword, "x", "o resto da configuracao fica como estava");
            assert.equal(defaultQuality(), old, "o seletor abre com a mesma escolha de antes");
        });
    }

    test("valor antigo desconhecido (ou de outro tipo): so some a chave antiga, valem os padroes (1080p, 60)", () => {
        for (const old of ["4k", "1080p", 1080, null, ""]) {
            onDisk({ defaultQuality: old });
            migrateQualitySettings();
            assert.equal("defaultQuality" in settings.plain, false, String(old));
            assert.equal("defaultResolution" in settings.plain, false, String(old));
            assert.equal("defaultFps" in settings.plain, false, String(old));
            assert.equal(defaultQuality(), "1080p60", String(old));
        }
    });

    test("quem ja escolheu nas opcoes novas mantem a escolha; so a que falta vem da antiga", () => {
        onDisk({ defaultQuality: "720p60", defaultResolution: 1440, defaultFps: 30 });
        migrateQualitySettings();
        assert.deepEqual([settings.plain.defaultResolution, settings.plain.defaultFps], [1440, 30]);
        assert.equal("defaultQuality" in settings.plain, false);

        onDisk({ defaultQuality: "1080p30", defaultResolution: 720 });
        migrateQualitySettings();
        assert.deepEqual([settings.plain.defaultResolution, settings.plain.defaultFps], [720, 30]);

        onDisk({ defaultQuality: "720p60", defaultFps: 30, defaultResolution: "2K" });
        migrateQualitySettings();
        assert.deepEqual([settings.plain.defaultResolution, settings.plain.defaultFps], [720, 30], "uma resolucao invalida gravada nao conta como escolha");
    });

    test("configuracao limpa ou ja migrada: nada muda, e rodar de novo nao desfaz a escolha do usuario", () => {
        onDisk({});
        migrateQualitySettings();
        assert.deepEqual(Object.keys(settings.plain), []);

        onDisk({ defaultQuality: "720p60" });
        migrateQualitySettings();
        settings.store.defaultResolution = 1440;
        migrateQualitySettings();
        assert.deepEqual([settings.plain.defaultResolution, settings.plain.defaultFps], [1440, 60]);
    });

    test("nunca lanca: sem configuracoes carregadas nao ha o que migrar; uma falha vira so um aviso no console", t => {
        const warn = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => undefined as never);
        migrateQualitySettings();
        assert.equal(warn.mock.callCount(), 0);
        t.mock.restoreAll();

        const warned = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => {
            throw new Error("Cannot access settings before plugin is initialized");
        });
        migrateQualitySettings();
        assert.equal(warned.mock.callCount(), 1);
        assert.match(String(warned.mock.calls[0].arguments[0]), /migração de "Qualidade padrão" falhou/);
    });
});

describe("migracao de 'Formato de vídeo': o VP8 saiu da lista e vira VP9", () => {
    function onDisk(values: Record<string, unknown>) {
        pluginSettings.load(values, { lazy: true });
    }

    beforeEach(() => {
        resetVencordFakes();
    });

    test("vp8 salvo vira vp9; rodar de novo nao muda nada", () => {
        onDisk({ codec: "vp8", groupPassword: "x" });
        migrateCodecSettings();
        assert.equal(settings.plain.codec, "vp9");
        migrateCodecSettings();
        assert.equal(settings.plain.codec, "vp9");
        assert.equal(settings.plain.groupPassword, "x", "o resto da configuracao fica como estava");
    });

    test("os outros valores (e nada salvo) ficam como estao", () => {
        for (const codec of ["auto", "h265", "h264", "vp9", "av1"]) {
            onDisk({ codec });
            migrateCodecSettings();
            assert.equal(settings.plain.codec, codec);
        }
        onDisk({});
        migrateCodecSettings();
        assert.ok(!("codec" in settings.plain));
    });

    test("nunca lanca: sem configuracoes carregadas nao ha o que migrar; uma falha vira so um aviso no console", t => {
        const warn = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => undefined as never);
        migrateCodecSettings();
        assert.equal(warn.mock.callCount(), 0);
        t.mock.restoreAll();

        const warned = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => {
            throw new Error("Cannot access settings before plugin is initialized");
        });
        migrateCodecSettings();
        assert.equal(warned.mock.callCount(), 1);
        assert.match(String(warned.mock.calls[0].arguments[0]), /migração de "Formato de vídeo" falhou/);
    });
});

describe("migracao de 'Prioridade da captura na placa de vídeo' (liga/desliga) para o seletor", () => {
    function onDisk(values: Record<string, unknown>) {
        pluginSettings.load(values, { lazy: true });
    }

    beforeEach(() => {
        resetVencordFakes();
    });

    const PRIORITY_MARKER = "gpuPriorityRealtimeDefault";
    const raw = () => settings.plain as Record<string, unknown>;

    test("o antigo liga/desliga ligado vira Tempo real e a chave antiga FICA (um downgrade ainda a le); o resto fica como estava", () => {
        onDisk({ gpuPriority: true, groupPassword: "x" });
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "realtime");
        assert.equal(raw().gpuPriority, true);
        assert.equal(settings.plain.groupPassword, "x");
        assert.equal(raw()[PRIORITY_MARKER], true);
    });

    test("o antigo liga/desliga desligado: nada gravado no seletor, vale o padrao (Tempo real); a chave antiga fica", () => {
        onDisk({ gpuPriority: false });
        migrateGpuPrioritySettings();
        assert.equal(raw().gpuPriority, false);
        assert.equal("gpuPriorityMode" in settings.plain, false);
        assert.equal(settings.store.gpuPriorityMode, "realtime");
        assert.equal(raw()[PRIORITY_MARKER], true);
    });

    test("'Alta' salva antes do marcador vira Tempo real; depois do marcador, quem escolheu Alta fica com Alta", () => {
        onDisk({ gpuPriorityMode: "high" });
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "realtime");
        assert.equal(raw()[PRIORITY_MARKER], true);
        // o usuario escolhe Alta depois: o marcador ja existe e a escolha fica (mesmo rodando de novo)
        settings.store.gpuPriorityMode = "high";
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "high");
        onDisk({ gpuPriorityMode: "high", [PRIORITY_MARKER]: true });
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "high");
    });

    test("'Desligada' salva antes do marcador vira Tempo real (na 0.3.9 era o padrao, gravado pelo Vencord, nao uma escolha); depois do marcador, quem desliga fica desligado", () => {
        onDisk({ gpuPriorityMode: "off" });
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "realtime");
        assert.equal(raw()[PRIORITY_MARKER], true);
        // o usuario desliga depois: o marcador ja existe e a escolha fica (mesmo rodando de novo)
        settings.store.gpuPriorityMode = "off";
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "off");
        onDisk({ gpuPriorityMode: "off", [PRIORITY_MARKER]: true });
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "off");
    });

    test("Tempo real salvo fica; configuracao limpa: so o marcador, e vale o padrao (Tempo real)", () => {
        onDisk({ gpuPriority: true, gpuPriorityMode: "realtime" });
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "realtime");
        assert.equal(raw().gpuPriority, true);
        onDisk({});
        migrateGpuPrioritySettings();
        assert.deepEqual(Object.keys(settings.plain), [PRIORITY_MARKER]);
        assert.equal(settings.store.gpuPriorityMode, "realtime");
    });

    test("um onChange que lanca: o marcador ja esta salvo e a migracao nao roda de novo (a escolha seguinte fica)", t => {
        const warn = t.mock.method(console, "warn", () => { });
        t.mock.method(settings.def.gpuPriorityMode, "onChange", () => {
            throw new Error("onChange falhou");
        });
        onDisk({ gpuPriorityMode: "high" });
        migrateGpuPrioritySettings();
        assert.equal(warn.mock.callCount(), 1);
        assert.equal(raw()[PRIORITY_MARKER], true);
        // o usuario escolhe Alta e reabre o Discord: o marcador vale, nada muda
        raw().gpuPriorityMode = "high";
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "high");
        assert.equal(warn.mock.callCount(), 1, "nao rodou de novo");
    });

    test("valor desconhecido salvo volta ao padrao (Tempo real)", () => {
        onDisk({ gpuPriorityMode: "tempo real" });
        migrateGpuPrioritySettings();
        assert.equal(settings.plain.gpuPriorityMode, "realtime");
    });

    test("nunca lanca: sem configuracoes carregadas nao ha o que migrar; uma falha vira so um aviso no console", t => {
        const warn = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => undefined as never);
        migrateGpuPrioritySettings();
        assert.equal(warn.mock.callCount(), 0);
        t.mock.restoreAll();

        const warned = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => {
            throw new Error("Cannot access settings before plugin is initialized");
        });
        migrateGpuPrioritySettings();
        assert.equal(warned.mock.callCount(), 1);
        assert.match(String(warned.mock.calls[0].arguments[0]), /migração de "Prioridade da captura na placa de vídeo" falhou/);
    });
});

describe("mudar uma opcao sem a sessao do plugin ligada nao faz nada", () => {
    test("senha do grupo, recusar de fora, identidade e qualidade automatica", t => {
        const clock = useFakeClock(t);
        pluginSettings.set("groupPassword", "segredo");
        pluginSettings.set("rejectOutsiders", false);
        pluginSettings.set("requireVerifiedIdentity", false);
        pluginSettings.set("autoQuality", false);
        clock.tick(5000);
        assert.equal(trystero.rooms.length, 0, "nenhuma sala foi aberta");
        assert.equal(getState().inRoom, false);
        pluginSettings.reset();
    });
});

describe("mudar uma opcao com a call no ar", () => {
    let call: Call;

    before(async () => {
        resetVencordFakes();
        call = await joinCall();
    });

    after(() => {
        stopStreaming();
        call.close();
    });

    test("'Recusar quem nao esta na call': quem esta fora so entra enquanto a opcao estiver desligada", async () => {
        await friendArrives(call.room, "peerOut", { discordUserId: OTHER_ID, username: "de fora" });
        const admitted = () => getState().peers.find(p => p.peerId === "peerOut")?.admitted;
        assert.equal(admitted(), false, "padrao: ignorado");

        pluginSettings.set("rejectOutsiders", false);
        await eventually(() => admitted() === true);

        pluginSettings.set("rejectOutsiders", true);
        await eventually(() => admitted() === false);
    });

    test("'Exigir identidade verificada' desligado: o pedido que esperava Permitir e atendido na hora", async () => {
        const pc = await friendArrives(call.room, "peerA");
        await goLive({ access: "all" });
        call.room.receive("watch", { op: "start" }, "peerA");
        await eventually(() => getState().local?.pendingViewers?.length === 1);
        assert.equal(call.room.streamsAdded.length, 0, "esperando Permitir: nao recebe nada");

        pluginSettings.set("requireVerifiedIdentity", false);
        await eventually(() => getState().local?.viewers.includes("peerA"));
        assert.equal(getState().local?.pendingViewers?.length, 0);
        assert.equal(call.room.streamsAdded.length, 1, "o stream foi para ele");
        assert.ok(pc.getSenders().length > 0);

        // ligar de novo nao derruba quem ja assiste
        pluginSettings.set("requireVerifiedIdentity", true);
        await eventually(() => getState().local?.viewers.includes("peerA"));
    });

    test("'Qualidade automatica': desligar e ligar de novo recomeca o controlador e avisa no diagnostico", async () => {
        pluginSettings.set("autoQuality", false);
        assert.ok(getEventLog().some(e => /Qualidade automática desligada: todos recebem/.test(e.msg)));
        await eventually(() => getState().local?.autoQuality == null);

        pluginSettings.set("autoQuality", true);
        assert.ok(getEventLog().some(e => /Qualidade automática ligada \(teto/.test(e.msg)));
        await eventually(() => getState().local?.autoQuality);
        stopStreaming();
    });

    test("'Senha do grupo': troca de sala depois de 800 ms sem mexer (varias digitacoes = uma troca so)", async () => {
        const first = call.room;
        pluginSettings.set("groupPassword", "a");
        pluginSettings.set("groupPassword", "ab");
        assert.equal(trystero.rooms.length, 1, "ainda na sala velha");

        await eventually(() => trystero.rooms.length === 2, { timeoutMs: 4000 });
        const second = trystero.lastRoom!;
        assert.equal(second.config.password, "ab");
        await eventually(() => first.left);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(trystero.rooms.length, 2, "uma troca so");
    });
});

describe("migracao de 'Captura pela placa de vídeo': ligada por padrao, uma vez", () => {
    const MARKER = "gpuCaptureDefaultOn";
    const raw = () => settings.plain as Record<string, unknown>;

    beforeEach(() => {
        resetVencordFakes();
    });

    test("quem tinha desligada (o padrao antigo ficou salvo) passa a ligada e ganha o marcador", () => {
        pluginSettings.load({ gpuCapture: false, groupPassword: "x" }, { lazy: true });
        migrateGpuCaptureSettings();
        assert.equal(settings.plain.gpuCapture, true);
        assert.equal(raw()[MARKER], true);
        assert.equal(settings.plain.groupPassword, "x");
    });

    test("depois do marcador a escolha fica: desligada continua desligada, mesmo rodando de novo", () => {
        pluginSettings.load({ gpuCapture: false, [MARKER]: true }, { lazy: true });
        migrateGpuCaptureSettings();
        assert.equal(settings.plain.gpuCapture, false);
        pluginSettings.load({ gpuCapture: true, [MARKER]: true }, { lazy: true });
        migrateGpuCaptureSettings();
        assert.equal(settings.plain.gpuCapture, true);
    });

    test("nada salvo: vale o padrao (ligada) e o marcador e gravado; rodar de novo respeita uma escolha feita depois", () => {
        pluginSettings.load({}, { lazy: true });
        migrateGpuCaptureSettings();
        assert.equal(settings.store.gpuCapture, true);
        assert.equal(raw()[MARKER], true);
        settings.store.gpuCapture = false;
        migrateGpuCaptureSettings();
        assert.equal(settings.store.gpuCapture, false);
    });

    test("um onChange que lanca: o marcador ja esta salvo e a migracao nao roda de novo (a escolha seguinte fica)", t => {
        const warn = t.mock.method(console, "warn", () => { });
        t.mock.method(settings.def.gpuCapture, "onChange", () => {
            throw new Error("onChange falhou");
        });
        pluginSettings.load({ gpuCapture: false }, { lazy: true });
        migrateGpuCaptureSettings();
        assert.equal(warn.mock.callCount(), 1);
        assert.equal(raw()[MARKER], true);
        raw().gpuCapture = false;
        migrateGpuCaptureSettings();
        assert.equal(settings.plain.gpuCapture, false);
        assert.equal(warn.mock.callCount(), 1, "nao rodou de novo");
    });

    test("nunca lanca: sem configuracoes nao ha o que migrar; uma falha vira so um aviso no console", t => {
        const warn = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => undefined as never);
        migrateGpuCaptureSettings();
        assert.equal(warn.mock.callCount(), 0);
        t.mock.restoreAll();

        const warned = t.mock.method(console, "warn", () => { });
        t.mock.getter(settings, "plain", () => {
            throw new Error("Cannot access settings before plugin is initialized");
        });
        migrateGpuCaptureSettings();
        assert.equal(warned.mock.callCount(), 1);
        assert.match(String(warned.mock.calls[0].arguments[0]), /migração de "Captura pela placa de vídeo" falhou/);
    });
});
