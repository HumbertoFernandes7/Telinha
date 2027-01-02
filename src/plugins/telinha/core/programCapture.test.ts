/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A captura pelo programa serve neste PC? (core/programCapture.ts): cada motivo de nao servir, um de cada vez. A placa de
// environment() e lida uma vez por processo, entao aqui ela e sempre a AMD; o caso em que serve esta em
// streaming.serverFull.test.ts.
// Rodar:  pnpm test:file src/plugins/telinha/core/programCapture.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { settings } from "@plugins/telinha/settings";
import { installNative, type NativeEnv } from "@test/fakes/native";
import { pluginSettings } from "@test/fakes/vencord";

import { fullGoesDirect, noteLivePath, programCaptureDiagnostics, programCaptureOn, programCaptureProblem, programGpuServes, refuseProgramCapture, resetProgramCaptureForTests } from "./programCapture";
import { type PageImages, ServerError } from "./server/types";

const AMD = "placa de vídeo AMD, ainda não testada";
const page = globalThis as { TelinhaImages?: PageImages; };
let native: NativeEnv;
let userAgent = "";

beforeEach(t => {
    userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
    (t as import("node:test").TestContext).mock.getter(navigator, "userAgent", () => userAgent);
    native = installNative({ gpuEnvironment: async () => ({ vendorId: 0x1002, deviceId: 0x7550 }) });
    page.TelinhaImages = { problem: null, receive() { } };
    pluginSettings.load({ captureByProgram: true });
});

afterEach(() => {
    resetProgramCaptureForTests();
    delete page.TelinhaImages;
    native.restore();
    pluginSettings.reset();
});

test("ligada de fabrica; desligada, nem olha o PC", async () => {
    pluginSettings.load({});
    assert.equal(await programCaptureProblem(), AMD);
    native.calls.length = 0;
    pluginSettings.load({ captureByProgram: false });
    assert.equal(await programCaptureProblem(), "a opção está desligada");
    assert.deepEqual(native.calls, []);
});

test("so aparece e so serve no Windows", async () => {
    const { hidden } = settings.def.captureByProgram;
    assert.equal(hidden(), false);
    userAgent = "Mozilla/5.0 (X11; Linux x86_64)";
    assert.equal(hidden(), true);
    assert.equal(await programCaptureProblem(), "só existe no Windows");
    assert.deepEqual([programCaptureOn(), programCaptureDiagnostics(), fullGoesDirect(new ServerError("cheio"))], [false, null, false], "ligada de fabrica, nao muda nada no Linux");
});

test("sem a ponte das imagens, ou com a ponte avisando que nao da", async () => {
    page.TelinhaImages!.problem = "sem sharedTexture";
    assert.equal(await programCaptureProblem(), "sem sharedTexture");
    delete page.TelinhaImages;
    assert.equal(await programCaptureProblem(), "o carregador do Telinha não ligou a ponte das imagens");
});

test("placa AMD: pelo ambiente, e pelo nome da que o programa abriu, que vale ate o Discord reiniciar", async () => {
    assert.equal(await programCaptureProblem(), AMD);
    for (const gpu of ["NVIDIA GeForce RTX 3070", "Intel(R) UHD Graphics 770", ""]) assert.equal(programGpuServes(gpu), true, gpu);
    refuseProgramCapture("outro motivo");
    assert.equal(await programCaptureProblem(), "outro motivo");
    for (const gpu of ["AMD Radeon RX 9070 XT", "AMD Radeon(TM) Graphics", "Radeon RX 580 Series"]) {
        resetProgramCaptureForTests();
        assert.equal(programGpuServes(gpu), false, gpu);
        assert.equal(await programCaptureProblem(), AMD);
    }
});

test("so o servidor cheio, com a opcao ligada, manda a live direto", () => {
    const answers = [new ServerError("ocupado", "1"), new ServerError("cheio"), new ServerError("naoLiberado"), new ServerError("semResposta"), "free", undefined];
    assert.deepEqual(answers.map(fullGoesDirect), [true, true, false, false, false, false]);
    pluginSettings.load({ captureByProgram: false });
    assert.deepEqual(answers.map(fullGoesDirect), answers.map(() => false));
});

test("o diagnostico diz por onde foi a ultima live; desligada, nem existe", () => {
    assert.equal(programCaptureDiagnostics(), "captura pelo programa: ligada; última live: nenhuma live nesta partida");
    noteLivePath("pelo servidor");
    pluginSettings.load({ captureByProgram: false });
    noteLivePath("direta");
    assert.equal(programCaptureDiagnostics(), null);
    pluginSettings.load({ captureByProgram: true });
    assert.equal(programCaptureDiagnostics(), "captura pelo programa: ligada; última live: pelo servidor");
});
