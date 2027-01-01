/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Contrato entre o processo main (screenAudioMain.ts, via native.ts) e o renderer (screenAudio.ts) para o
// audio da tela inteira. So tipos e constantes: seguro de importar dos dois lados.

/** Formato fixo do PCM que o telinha-audio.exe escreve: 48 kHz, estereo, float32 LE intercalado. */
export const SCREEN_AUDIO_RATE = 48000;
export const SCREEN_AUDIO_CHANNELS = 2;
export const SCREEN_AUDIO_BYTES_PER_FRAME = 8;

/** Espera maxima de uma leitura (long poll) no main. */
export const SCREEN_AUDIO_MAX_WAIT_MS = 250;

export interface ScreenAudioStatus {
    available: boolean;
    /** Motivo em pt-BR (para a UI) quando indisponivel; descricao curta quando disponivel. */
    reason: string;
    /** a sonda do helper falhou por bloqueio/ausencia do exe (a deixa para o som pelo Chromium) */
    helperProblem?: ScreenAudioHelperProblem;
}

/**
 * O telinha-audio.exe nao serve neste PC: "blocked" = o Windows/antivirus (Smart App Control) barrou o spawn (EACCES/EPERM/
 * UNKNOWN); "missing" = o exe nao esta la (ENOENT, ou nunca foi instalado). E a deixa para ligar o som da tela pelo
 * Chromium do Discord (core/screenAudioFlagMain.ts), que nao precisa do exe.
 */
export type ScreenAudioHelperProblem = "blocked" | "missing";

export type ScreenAudioStart =
    | { ok: true; id: number; sampleRate: number; channels: number; }
    | { ok: false; reason: string; helperProblem?: ScreenAudioHelperProblem; };

export interface ScreenAudioRead {
    /** Frames inteiros de float32 estereo intercalado; null se nada chegou dentro da espera. */
    pcm: Uint8Array | null;
    /** A captura acabou (helper saiu, foi parada ou o id e antigo): pare de ler. */
    ended: boolean;
    /** Motivo em pt-BR quando ended. */
    reason?: string;
}

/** Funcoes que o native.ts precisa exportar (mesmos nomes); o renderer confere se existem. */
export interface ScreenAudioNativeApi {
    screenAudioStatus(): Promise<ScreenAudioStatus>;
    /** sem `sourceId`, o PC sem o Discord; com uma janela, so o app dela */
    startScreenAudio(sourceId?: string): Promise<ScreenAudioStart>;
    readScreenAudio(id: number, maxWaitMs: number): Promise<ScreenAudioRead>;
    stopScreenAudio(id?: number): Promise<void>;
}
