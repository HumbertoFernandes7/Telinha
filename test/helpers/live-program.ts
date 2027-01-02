/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Um Windows com o telinha-live.exe "instalado" (um arquivo vazio numa pasta temporaria) e o spawn de mentira, para os
// testes de core/server/liveMain.ts e dos natives da live pelo servidor.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { LiveEvent } from "@plugins/telinha/core/server/types";
import { type FakeChildProcess, mockSpawn } from "@test/fakes/childProcess";

import { setPlatform } from "./wpd-audio";

/** O primeiro evento do programa. */
export const READY: LiveEvent = {
    ev: "ready", gpu: "NVIDIA GeForce RTX 3070", encoder: "NVIDIA HEVC Encoder MFT", encoderRefused: "", srcW: 1920, srcH: 1080, w: 1920, h: 1080,
    fps: 60, kbps: 12_000, monitorHz: 240, borderOff: 1, throttled: 1, gpuClass: "high"
};

export const readyLine = () => JSON.stringify(READY) + "\n";

/** `onSpawn`: como no mockSpawn. `build`: o do Windows. No fim do teste, os programas que sobraram saem. */
export function liveHost(t: TestContext, onSpawn?: (proc: FakeChildProcess) => void, build = 22631) {
    const dir = mkdtempSync(join(tmpdir(), "tl-live-"));
    const exe = join(dir, "telinha-live.exe");
    const setExe = (present: boolean) => (present ? writeFileSync(exe, "not a real exe") : rmSync(exe, { force: true }));
    setExe(true);
    setPlatform(t, "win32");
    t.mock.method(os, "release", () => `10.0.${build}`);
    const savedDir = process.env.TELINHA_HELPER_DIR;
    process.env.TELINHA_HELPER_DIR = dir;
    const { spawned } = mockSpawn(t, onSpawn);
    t.after(() => {
        for (const p of spawned) p.exit(0);
        if (savedDir === undefined) delete process.env.TELINHA_HELPER_DIR;
        else process.env.TELINHA_HELPER_DIR = savedDir;
        rmSync(dir, { recursive: true, force: true });
    });
    return { exe, spawned, setExe, setPlatform: (platform: NodeJS.Platform) => setPlatform(t, platform) };
}
