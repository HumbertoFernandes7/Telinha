/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O prazo da captura pelo programa (core/directProgram.ts) vale desde a pergunta "serve neste PC?". Num arquivo so dele: a resposta
// do Electron sobre a placa fica guardada pela partida inteira do Discord. O resto esta em streaming.program.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/directProgram.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";

import { flushPromises, useFakeClock } from "@test/fakes/clock";
import { installNative } from "@test/fakes/native";
import { pluginSettings } from "@test/fakes/vencord";

import { openDirectProgram } from "./directProgram";
import type { PageImages } from "./server/types";

const page = globalThis as { TelinhaImages?: PageImages; };

test("o Electron nao responde qual e a placa: a captura do Chromium entra em 3 s, sem abrir o programa", async t => {
    const clock = useFakeClock(t);
    t.mock.getter(navigator, "userAgent", () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const native = installNative({ gpuEnvironment: () => new Promise(() => { }) });
    page.TelinhaImages = { problem: null, receive() { } };
    pluginSettings.load({ captureByProgram: true });
    t.after(() => {
        native.restore();
        delete page.TelinhaImages;
        pluginSettings.reset();
    });

    let fallen: string | undefined;
    void openDirectProgram({ kind: "screen", id: "screen:0:0", name: "Tela 1" }, "1080p60", { clickedAt: performance.now() }, { images() { }, ended() { } })
        .then(r => fallen = r instanceof Error ? r.message : "abriu");
    await flushPromises();
    clock.tick(2999);
    await flushPromises();
    assert.equal(fallen, undefined);
    clock.tick(1);
    await flushPromises();
    assert.equal(fallen, "não abriu em 3 s");
    assert.deepEqual(native.calls.map(c => c.name), ["gpuEnvironment"]);
});
