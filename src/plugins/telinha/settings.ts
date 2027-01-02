/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { migrateAccessSetting } from "@plugins/telinha/core/access";
import { screenAudioHelperBlock } from "@plugins/telinha/core/audio/screenAudio";
import { onAv1SettingChanged } from "@plugins/telinha/core/av1Flag";
import {
    GPU_CAPTURE_MARKER, GPU_PRIORITY_MARKER, migrateGpuCaptureSetting, migrateGpuPrioritySetting, onGpuCaptureSettingChanged, onGpuPrioritySettingChanged
} from "@plugins/telinha/core/captureBoost";
import { onShareDiagnosticsChanged } from "@plugins/telinha/core/diagShare";
import { isIdentityConfigured } from "@plugins/telinha/core/identity/config";
import { migrateQualitySetting } from "@plugins/telinha/core/quality/choice";
import { screenAudioFlagState } from "@plugins/telinha/core/screenAudioChromium";
import { serverSendSupported } from "@plugins/telinha/core/server/availability";
import { parseServerAddress, PROJECT_SERVER } from "@plugins/telinha/core/server/flags";
import { answerServerInvite, type LiveServerInfo, onServerAddressChanged } from "@plugins/telinha/core/server/owner";
import { onAdmissionSettingChanged, onPasswordChanged } from "@plugins/telinha/core/session";
import { onApprovalPolicyChanged, onAutoQualitySettingChanged } from "@plugins/telinha/core/streaming";
import { onCodecSettingChanged } from "@plugins/telinha/core/stuckEncoder";
import { onJitterCushionChanged } from "@plugins/telinha/core/viewing";
import { captureBoostStatusElement } from "@plugins/telinha/ui/CaptureBoostStatus";
import { codecStatusElement } from "@plugins/telinha/ui/CodecStatus";
import { liveServerListElement } from "@plugins/telinha/ui/LiveServerSection";
import { screenAudioChromiumElement } from "@plugins/telinha/ui/ScreenAudioChromiumOption";
import { OptionType } from "@utils/types";

export type CodecSetting = "auto" | "h264" | "h265" | "vp8" | "vp9" | "av1";

// As chaves (groupPassword, rejectOutsiders...) sao o nome salvo nas configuracoes: nao renomear.
// O titulo mostrado na pagina do plugin vem de displayName (sem ele, o Vencord usa a chave em ingles).
// A ordem abaixo e a da pagina: primeiro o que aparece para todos, depois o que so aparece para quem ja mudou.

/** Opcoes que ja apareceram nesta partida: continuam na pagina mesmo se voltarem ao padrao. */
const changedKeys = new Set<string>();

/** A opcao esta no padrao (ou nunca foi salva) e por isso fica fora da pagina. Le plain: nao grava o padrao. */
function untouched(key: "rejectOutsiders" | "requireVerifiedIdentity" | "autoQuality" | "jitterCushion" | "gpuCapture" | "gpuPriorityMode"): boolean {
    if (changedKeys.has(key)) return false;
    const value = (settings.plain as Record<string, unknown> | undefined)?.[key];
    if (value === undefined) return true;
    const def = (settings.def as Record<string, { default?: unknown; options?: readonly { value: unknown; default?: boolean; }[]; }>)[key];
    if (value === (def.options ? def.options.find(o => o.default)?.value : def.default)) return true;
    changedKeys.add(key);
    return false;
}

/** O interruptor do som pelo Discord so interessa a quem ja o usa (ou desligou) ou teve o ajudante bloqueado. */
function screenAudioChromiumUnused(): boolean {
    const st = screenAudioFlagState();
    return !(st?.saved || st?.requested || st?.userOff || screenAudioHelperBlock()?.problem === "blocked");
}

/** So para testes. */
export function resetShownSettingsForTests() {
    changedKeys.clear();
}

export const settings = definePluginSettings({
    playSounds: {
        type: OptionType.BOOLEAN,
        displayName: "Sons de entrar e sair",
        description: "Toca um som quando alguém começa ou para de assistir você, ou quando alguém da call começa ou para de transmitir.",
        default: true
    },
    // core/programCapture.ts diz se serve neste PC; lida no comeco de cada transmissao. Na 0.4.21 a chave era programCapture e
    // nascia desligada: o Vencord grava o padrao ao ler, entao so um nome novo liga para quem ja abriu aquela versao
    captureByProgram: {
        type: OptionType.BOOLEAN,
        displayName: "Captura pelo programa do Telinha",
        description: "Captura a tela uma vez só, para o servidor e para quem recebe direto do seu PC (se o servidor lotar, quem chega depois recebe direto). Se não servir no seu PC, vale a captura do Discord; muda na próxima transmissão.",
        default: true,
        hidden: () => !serverSendSupported()
    },
    codec: {
        type: OptionType.SELECT,
        displayName: "Formato de vídeo (codec)",
        description: "Automático: pela placa de vídeo (recomendado). VP9: pelo processador, só se a placa não servir; pesa no jogo. AV1: precisa de placa mais nova e de reiniciar o Discord.",
        options: [
            { label: "Automático (recomendado)", value: "auto", default: true },
            { label: "H.265", value: "h265" },
            { label: "H.264", value: "h264" },
            { label: "VP9", value: "vp9" },
            { label: "AV1", value: "av1" }
        ],
        // fixado em H.265 ou AV1: a sonda dele roda agora (so com ele fixado); AV1: o pedido do WebRtcAV1HWEncode para a
        // proxima partida do Discord (core/av1Flag.ts)
        onChange: () => {
            void onCodecSettingChanged();
            void onAv1SettingChanged();
        }
    },
    // o que falta para o AV1 fixado ir (ui/CodecStatus.tsx); nada fica salvo nesta chave
    codecStatus: {
        type: OptionType.COMPONENT,
        component: () => codecStatusElement()
    },
    // live pelo servidor (core/server/): so no build que a tem e no Windows
    liveServer: {
        type: OptionType.BOOLEAN,
        displayName: "Live pelo servidor",
        description: "Para quem foi liberado pelo dono de um servidor: a tela de transmitir passa a mostrar \"Enviar por\", e você escolhe em cada live se ela sai direto do seu PC ou pelo servidor.",
        default: false,
        hidden: () => !serverSendSupported(),
        onChange: () => answerServerInvite()
    },
    liveServerAddress: {
        type: OptionType.STRING,
        displayName: "Endereço do servidor",
        description: PROJECT_SERVER
            ? "Pode deixar vazio: vale o servidor do Telinha. Só preencha se outra pessoa passou o endereço do servidor dela."
            : "Chega sozinho quando o dono do servidor libera você. Não é segredo: quem não está na lista não usa.",
        default: "",
        hidden: (): boolean => !serverSendSupported() || !settings.store.liveServer,
        onChange: () => onServerAddressChanged(),
        isValid: (value: string) => !value.trim() || parseServerAddress(value) !== null || "Este endereço não é válido. Copie de novo, inteiro."
    },
    // o que o servidor diz desta conta e, para o dono, quem pode transmitir por ele (ui/LiveServerSection.tsx); nada fica
    // salvo nesta chave
    liveServerList: {
        type: OptionType.COMPONENT,
        hidden: (): boolean => !serverSendSupported() || !settings.store.liveServer,
        component: () => liveServerListElement()
    },
    autoUpdate: {
        type: OptionType.BOOLEAN,
        displayName: "Atualizar automaticamente",
        description: "Recomendado: a versão nova é baixada sozinha e só entra quando o Discord reiniciar, nunca no meio de uma transmissão. Desligado: só avisa, com o botão Atualizar.",
        default: true
    },
    // protocol.ts, passo 9 (core/diagShare.ts); sem Client ID ninguem e verificado e a opcao nao faria nada
    shareDiagnostics: {
        type: OptionType.BOOLEAN,
        displayName: "Compartilhar diagnóstico para ajudar a depurar",
        description: "Quem também ligou e está na mesma call pode pedir o registro do Telinha deste PC, que leva os nomes de quem está na call, sem IP. Enquanto a pessoa mantiver o pedido, o envio recomeça quando você reabrir o Discord.",
        default: false,
        hidden: () => !isIdentityConfigured(),
        onChange: () => onShareDiagnosticsChanged()
    },
    // sempre na pagina: quem entra num grupo que ja usa senha so tem este lugar para digita-la
    groupPassword: {
        type: OptionType.STRING,
        displayName: "Senha do grupo",
        description: "Opcional: só se conecta a você quem usa a mesma senha, então todos na call precisam da mesma. Vazio: sem senha.",
        default: "",
        placeholder: "(sem senha)",
        onChange: () => onPasswordChanged()
    },
    rejectOutsiders: {
        type: OptionType.BOOLEAN,
        hidden: () => untouched("rejectOutsiders"),
        displayName: "Recusar quem não está na call",
        description: "Ignorar quem não está no seu canal de voz (recomendado): não vê sua presença nem recebe sua transmissão. Desligado: qualquer pessoa na sala é aceita (útil para testes).",
        default: true,
        onChange: () => onAdmissionSettingChanged()
    },
    // substitui a opcao booleana approveViewers da v0.1.0 (migrada em migrateAccessSettings: true → "approval")
    defaultAccess: {
        type: OptionType.SELECT,
        // fora da pagina: a escolha se faz na tela de transmitir
        hidden: () => true,
        displayName: "Quem pode assistir (padrão)",
        description: "O que já vem marcado em \"Quem pode assistir\" quando você transmite (dá para trocar a cada transmissão e também durante ela, na barra do Telinha). Todos da call: quem está no seu canal de voz. Só meus amigos do Discord: entra direto quem é seu amigo e provou a identidade; os outros não assistem. Só quem eu aprovar: cada pedido espera você clicar em Permitir ou Recusar (recusado sozinho em 60 segundos). Com senha: você cria uma senha a cada transmissão, que nunca fica salva.",
        options: [
            { label: "Todos da call", value: "all", default: true },
            { label: "Só meus amigos do Discord", value: "friends" },
            { label: "Só quem eu aprovar", value: "approval" },
            { label: "Com senha", value: "password" }
        ]
    },
    requireVerifiedIdentity: {
        type: OptionType.BOOLEAN,
        displayName: "Exigir identidade verificada",
        description: "Recomendado. Vale para \"Todos da call\": quem não provou ser a conta do Discord que diz ser (aparece como \"não verificado\": não autorizou o Telinha ou usa uma versão antiga) continua vendo que você está na call, mas só assiste à sua transmissão depois que você clicar em Permitir. Desligado: quem não está verificado assiste como antes. (\"Só meus amigos do Discord\" sempre exige a identidade verificada; \"Com senha\" aceita quem acertar a senha.) Uma identidade falsa nunca é aceita.",
        default: true,
        // sem Client ID o recurso esta desligado e a opcao nao faria nada
        hidden: () => !isIdentityConfigured() || untouched("requireVerifiedIdentity"),
        onChange: () => onApprovalPolicyChanged()
    },
    // as duas substituem "Qualidade padrão" (defaultQuality: "1080p60", "720p60" ou "1080p30" ate a v0.3.x), migrada em
    // migrateQualitySettings; juntas dao a qualidade (core/quality/choice.ts)
    defaultResolution: {
        type: OptionType.SELECT,
        // fora da pagina: a escolha se faz na tela de transmitir
        hidden: () => true,
        displayName: "Resolução padrão",
        description: "A resolução que já vem marcada ao transmitir (dá para trocar a cada transmissão e também durante ela, na barra do Telinha). 2K precisa de uma tela 2K: numa tela ou janela menor, vai no tamanho dela. Por pessoa assistindo, até 20 Mbps (720p a 30 fps: até 6 Mbps; 720p a 60 fps e 1080p a 30 fps: até 12 Mbps).",
        options: [
            { label: "720p", value: 720 },
            { label: "1080p", value: 1080, default: true },
            { label: "2K (1440p)", value: 1440 }
        ]
    },
    defaultFps: {
        type: OptionType.SELECT,
        // fora da pagina: a escolha se faz na tela de transmitir
        hidden: () => true,
        displayName: "FPS padrão",
        description: "Os quadros por segundo que já vêm marcados ao transmitir. 60: jogos e movimento mais fluidos; 30: gasta menos processador e menos internet.",
        options: [
            { label: "30 fps", value: 30 },
            { label: "60 fps", value: 60, default: true }
        ]
    },
    autoQuality: {
        type: OptionType.BOOLEAN,
        hidden: () => untouched("autoQuality"),
        displayName: "Qualidade automática",
        description: "Recomendado: a resolução e o fps escolhidos viram o máximo, e o Telinha reduz resolução/fps de quem assiste quando o seu processador, o seu upload ou a conexão do amigo não dão conta (cada espectador é mais uma codificação). Em jogos, mantém 60 fps sempre que possível e volta a subir sozinho quando estabiliza.",
        default: true,
        onChange: () => onAutoQualitySettingChanged()
    },
    // core/viewing.ts → applyCushion: jitterBufferTarget (ms) nos receivers de video e de audio do que voce assiste
    jitterCushion: {
        type: OptionType.SELECT,
        hidden: () => untouched("jitterCushion"),
        displayName: "Colchão contra engasgos",
        description: "Ao assistir: a imagem chega um pouco atrasada, mas não engasga em soluços da internet.",
        options: [
            { label: "Desligado", value: 0 },
            { label: "0,2 s (padrão)", value: 200, default: true },
            { label: "0,4 s", value: 400 }
        ],
        onChange: () => onJitterCushionChanged()
    },
    shareAudioByDefault: {
        type: OptionType.BOOLEAN,
        // fora da pagina: a escolha se faz na tela de transmitir
        hidden: () => true,
        displayName: "Compartilhar som por padrão",
        description: "Compartilhar o som por padrão ao transmitir. Janela: só o som do aplicativo dessa janela. Tela inteira: todo o som do PC, menos o do Discord (Windows 10 versão 2004 ou superior; sem o ajudante de áudio a tela vai só com imagem).",
        default: true
    },
    // core/captureBoost.ts: a live com um jogo que usa a placa de video toda (ligada por padrao; migrateGpuCaptureSettings liga uma vez para quem ja usava)
    gpuCapture: {
        type: OptionType.BOOLEAN,
        hidden: () => untouched("gpuCapture"),
        displayName: "Captura pela placa de vídeo (Windows 11 atualizado; reinicie o Discord)",
        description: "Deixa a live mais fluida quando um jogo usa a placa de vídeo toda: a imagem da tela fica na placa de vídeo, sem passar pelo processador. Se a placa de vídeo reiniciar, a transmissão para; é só transmitir de novo.",
        default: true,
        onChange: () => void onGpuCaptureSettingChanged()
    },
    // substitui a opcao booleana gpuPriority (migrada em migrateGpuPrioritySettings: true → "realtime"; "Tempo real" e o padrao); a chave e nova porque
    // um true salvo nao e um valor valido do seletor
    gpuPriorityMode: {
        type: OptionType.SELECT,
        hidden: () => untouched("gpuPriorityMode"),
        displayName: "Prioridade da captura na placa de vídeo",
        description: "Tempo real: enquanto você transmite, o Telinha pede ao serviço do Discord a prioridade máxima na placa de vídeo, como o Discord original, para a live não travar mesmo com o jogo usando a placa toda (o jogo pode perder alguns fps). Alta: um nível mais fraco. Desligada: deixa tudo como o Windows faz.",
        options: [
            { label: "Desligada", value: "off" },
            { label: "Alta", value: "high" },
            { label: "Tempo real", value: "realtime", default: true }
        ],
        onChange: () => onGpuPrioritySettingChanged()
    },
    // o que as opcoes acima fazem agora (ui/CaptureBoostStatus.tsx); nada fica salvo nesta chave
    captureBoostStatus: {
        type: OptionType.COMPONENT,
        hidden: () => untouched("gpuCapture") && untouched("gpuPriorityMode"),
        component: () => captureBoostStatusElement()
    },
    // core/screenAudioChromium.ts: interruptor + estado do som da tela pelo proprio Discord (nada fica salvo nesta chave;
    // o pedido vai para o capture-flags.json pelo main)
    screenAudioChromium: {
        type: OptionType.COMPONENT,
        hidden: () => screenAudioChromiumUnused(),
        component: () => screenAudioChromiumElement()
    },
    // a ultima escolha de "Enviar por" (ui/SourcePickerModal.tsx) e o que se sabe do servidor salvo (core/server/owner.ts);
    // nao aparece na pagina
    liveServerInfo: {
        type: OptionType.CUSTOM,
        default: { via: "direct" } as LiveServerInfo
    }
});

/**
 * v0.1.0 → v0.2.0: "Aprovar quem vai assistir" (approveViewers: true) vira "Quem pode assistir (padrão)" = "Só quem
 * eu aprovar"; a chave antiga sai. Chamado no start() do plugin (as configuracoes so existem depois do registro).
 * Nunca lanca.
 */
export function migrateAccessSettings(): void {
    try {
        const plain = settings.plain as Record<string, unknown> | undefined;
        if (!plain) return;
        const { defaultAccess, dropApproveViewers } = migrateAccessSetting(plain);
        // apagar primeiro: a gravacao abaixo salva o objeto inteiro (ja sem a chave antiga)
        if (dropApproveViewers) delete plain.approveViewers;
        if (defaultAccess) settings.store.defaultAccess = defaultAccess;
    } catch (e) {
        console.warn("[Telinha] migração de \"Aprovar quem vai assistir\" falhou", e);
    }
}

/**
 * Ate a v0.3.x: "Qualidade padrão" (defaultQuality: "1080p60", "720p60" ou "1080p30") vira "Resolução padrão" + "FPS
 * padrão" com o par dela; valor desconhecido: valem os padroes (1080p, 60). A chave antiga sai. Chamado no start() do
 * plugin. Nunca lanca.
 */
export function migrateQualitySettings(): void {
    try {
        const plain = settings.plain as Record<string, unknown> | undefined;
        if (!plain) return;
        const { resolution, fps, dropOld } = migrateQualitySetting(plain);
        // apagar primeiro: a gravacao abaixo salva o objeto inteiro (ja sem a chave antiga)
        if (dropOld) delete plain.defaultQuality;
        if (resolution) settings.store.defaultResolution = resolution;
        if (fps) settings.store.defaultFps = fps;
    } catch (e) {
        console.warn("[Telinha] migração de \"Qualidade padrão\" falhou", e);
    }
}

/**
 * O VP8 saiu de "Formato de vídeo" (codifica pelo processador, como o VP9, que ficou como unica escolha manual dessa
 * familia): quem o tinha salvo passa a ter VP9. Idempotente. Chamado no start() do plugin. Nunca lanca.
 */
export function migrateCodecSettings(): void {
    try {
        const plain = settings.plain as Record<string, unknown> | undefined;
        if (!plain) return;
        if (plain.codec === "vp8") settings.store.codec = "vp9";
    } catch (e) {
        console.warn("[Telinha] migração de \"Formato de vídeo\" falhou", e);
    }
}

/**
 * "Tempo real" virou o padrao da "Prioridade da captura na placa de vídeo". Uma unica vez (marcador gpuPriorityRealtimeDefault
 * em settings.plain), "Alta" salva, "Desligada" salva (na 0.3.9 o padrao era "Desligada" e o Vencord o gravou ao ler a
 * opcao: nao era escolha) e o antigo liga/desliga gpuPriority: true viram "Tempo real". A chave antiga fica como esta (uma versao anterior do Telinha ainda a le). Depois do marcador, o que o
 * usuario escolher fica. Chamado no start() do plugin. Nunca lanca.
 */
export function migrateGpuPrioritySettings(): void {
    try {
        const plain = settings.plain as Record<string, unknown> | undefined;
        if (!plain) return;
        const { mode, markDone } = migrateGpuPrioritySetting(plain);
        // o marcador primeiro: o Vencord salva na hora dentro da gravacao do store, e um onChange que lance (ou uma gravacao
        // sem efeito) nao pode deixar o marcador sem salvar, senao a migracao rodaria de novo na proxima partida
        if (markDone) plain[GPU_PRIORITY_MARKER] = true;
        if (mode) settings.store.gpuPriorityMode = mode;
    } catch (e) {
        console.warn("[Telinha] migração de \"Prioridade da captura na placa de vídeo\" falhou", e);
    }
}

/**
 * "Captura pela placa de vídeo" virou ligada por padrao. Uma unica vez (marcador gpuCaptureDefaultOn em settings.plain),
 * liga para todo mundo (muita gente a desligou so por causa do problema antigo da copia dos quadros); depois, a escolha
 * fica. Chamado no start() do plugin, antes do startCaptureBoost, que grava o arquivo do loader com o valor de agora.
 * Nunca lanca.
 */
export function migrateGpuCaptureSettings(): void {
    try {
        const plain = settings.plain as Record<string, unknown> | undefined;
        if (!plain) return;
        const { on, markDone } = migrateGpuCaptureSetting(plain);
        // o marcador primeiro (mesmo motivo da prioridade acima)
        if (markDone) plain[GPU_CAPTURE_MARKER] = true;
        if (on) settings.store.gpuCapture = true;
    } catch (e) {
        console.warn("[Telinha] migração de \"Captura pela placa de vídeo\" falhou", e);
    }
}
