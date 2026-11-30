/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Testes do lado main do registro do Telinha em arquivo (core/diagLogMain.ts, pelos natives appendDiagLog/readDiagLog do
// native.ts) numa pasta temporaria: acrescentar, rodar para .1 antes de passar do limite (o .1 anterior some), ler as
// ultimas linhas das duas, recusar lote invalido e nunca lancar. Nunca toca a %APPDATA% de verdade: a pasta vem de
// setDiagLogDirForTests (sem ela, o electron falso responde um caminho que o teste faz falhar).
// Rodar:  pnpm test:file src/plugins/telinha/core/diagLogMain.test.ts  (todos: pnpm test:unit)

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { appendDiagLog, clearDiagLog, readDiagLog } from "@plugins/telinha/native";
import { app, ipcEvent } from "@test/fakes/electron";

import {
    appendDiagLogMain, clearDiagLogMain, DIAG_LOG_FILE, DIAG_LOG_MAX_APPEND_CHARS, DIAG_LOG_MAX_BYTES, DIAG_LOG_TAIL_LINES, readDiagLogMain, setDiagLogDirForTests
} from "./diagLogMain";

let root: string;
let dir: string;
let n = 0;
const file = () => join(dir, DIAG_LOG_FILE);

before(() => {
    root = mkdtempSync(join(tmpdir(), "telinha-diaglog-"));
});

after(() => {
    setDiagLogDirForTests(null);
    rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
    setDiagLogDirForTests(null);
});

/** Uma pasta nova (que ainda nao existe: o registro cria). */
function freshDir() {
    dir = join(root, `logs${++n}`);
    setDiagLogDirForTests(dir);
}

// ANTES de qualquer outro append: os ouvintes sao ligados no primeiro lote gravado do processo
test("app.on lancando nao quebra o append (os ouvintes sao ligados no proximo lote)", async () => {
    freshDir();
    app.onImpl = () => {
        throw new Error("sem app.on");
    };
    try {
        assert.equal(await appendDiagLogMain("2026-11-30T10:00:00.000Z 12345678 info a\n"), true);
    } finally {
        app.onImpl = null;
    }
    assert.ok(!app.listeners["render-process-gone"]?.length);
    assert.equal(await appendDiagLogMain("2026-11-30T10:00:00.000Z 12345678 info b\n"), true);
    assert.equal(app.listeners["render-process-gone"]?.length, 1);
    assert.equal(app.listeners["child-process-gone"]?.length, 1);
});

describe("registro em arquivo (processo main)", () => {
    test("cria a pasta, acrescenta os lotes na ordem e le de volta (pelos natives do native.ts)", async () => {
        freshDir();
        assert.equal(await appendDiagLog(ipcEvent(), "a\nb\n"), true);
        assert.equal(await appendDiagLog(ipcEvent(), "c"), true, "sem o \\n final: completa");
        assert.equal(readFileSync(file(), "utf8"), "a\nb\nc\n");
        assert.deepEqual(await readDiagLog(ipcEvent()), ["a", "b", "c"]);
    });

    test("lote que passaria do limite: o arquivo vira .1 (o .1 anterior some) e o lote comeca um novo", async () => {
        freshDir();
        const line = "x".repeat(1023) + "\n";
        const batch = line.repeat(40); // 40 KiB
        assert.equal(await appendDiagLogMain(batch), true);
        assert.equal(await appendDiagLogMain(batch), true);
        assert.equal(statSync(file()).size, 80 * 1024);
        assert.equal(existsSync(file() + ".1"), false);
        assert.equal(await appendDiagLogMain(batch), true, "80 + 40 KiB passaria de 100 KiB");
        assert.equal(statSync(file() + ".1").size, 80 * 1024);
        assert.equal(statSync(file()).size, 40 * 1024);
        assert.ok(DIAG_LOG_MAX_BYTES === 100 * 1024);

        writeFileSync(file(), "nova\n".repeat(10));
        assert.equal(await appendDiagLogMain(batch.repeat(3)), true);
        assert.equal(readFileSync(file() + ".1", "utf8"), "nova\n".repeat(10), "o .1 anterior some");
    });

    test("le as ultimas DIAG_LOG_TAIL_LINES das duas partes (.1 primeiro), sem linhas vazias", async () => {
        freshDir();
        assert.deepEqual(await readDiagLogMain(), [], "nada gravado ainda");
        await appendDiagLogMain("x\n");
        writeFileSync(file() + ".1", Array.from({ length: 300 }, (_, i) => `velha ${i}`).join("\r\n") + "\r\n\r\n");
        writeFileSync(file(), Array.from({ length: 300 }, (_, i) => `nova ${i}`).join("\n") + "\n");
        const lines = await readDiagLogMain();
        assert.equal(lines.length, DIAG_LOG_TAIL_LINES);
        assert.equal(lines[0], "velha 100");
        assert.equal(lines.at(-1), "nova 299");
    });

    test("apagar (a opcao foi desligada): renderer.log e .1 somem; sem arquivo tambem da certo", async () => {
        freshDir();
        assert.equal(await clearDiagLog(ipcEvent()), true, "nada gravado ainda: nada a apagar");
        await appendDiagLogMain("a\n");
        writeFileSync(file() + ".1", "velha\n");
        assert.equal(await clearDiagLogMain(), true);
        assert.equal(existsSync(file()), false);
        assert.equal(existsSync(file() + ".1"), false);
        assert.deepEqual(await readDiagLogMain(), []);
    });

    test("lote invalido (nao e texto, vazio, grande demais) e recusado sem gravar", async () => {
        freshDir();
        for (const bad of [42, null, "", "z".repeat(DIAG_LOG_MAX_APPEND_CHARS + 1)]) assert.equal(await appendDiagLogMain(bad), false, String(bad).slice(0, 20));
        assert.equal(existsSync(file()), false);
    });

    test("erro de disco ou de caminho: false / [] (nunca lanca para o renderer)", async t => {
        // um arquivo onde deveria estar a pasta
        dir = join(root, `ocupado${++n}`);
        writeFileSync(dir, "nao sou uma pasta");
        setDiagLogDirForTests(dir);
        assert.equal(await appendDiagLogMain("a\n"), false);

        // sem pasta de teste: o caminho de verdade vem do electron (aqui, falhando)
        setDiagLogDirForTests(null);
        t.mock.method(app, "getPath", () => {
            throw new Error("sem appData");
        });
        assert.equal(await appendDiagLogMain("a\n"), false);
        assert.deepEqual(await readDiagLogMain(), []);
        assert.equal(await clearDiagLogMain(), false);
    });
});

describe("queda de processo (ouvintes do processo main)", () => {
    const line = (sid: string) => `2026-11-30T10:00:00.000Z ${sid} info alguma coisa\n`;
    const gone = (reason: string, exitCode?: unknown) => app.emit("render-process-gone", {}, {}, { reason, exitCode });
    /** a linha que o main acrescentou depois do lote (o await da leitura vem depois da escrita sincrona da queda), ou undefined */
    async function crashLine() {
        const lines = await readDiagLogMain();
        return lines.find(l => l.includes("[processo principal]"));
    }

    test("render-process-gone: grava na sessao do ultimo lote, com o codigo e a dica", async () => {
        freshDir();
        await appendDiagLogMain(line("aaaaaaaa") + line("bbbbbbbb"));
        assert.ok(app.listeners["render-process-gone"]?.length === 1);
        gone("crashed", -2147483645);
        const l = await crashLine();
        assert.ok(l);
        assert.match(l, /^\S+ bbbbbbbb error \[processo principal\] A página do Discord caiu \(motivo: crashed, código 0x80000003: parada de segurança do Chromium \(CHECK\)\)$/);
        assert.ok(!Number.isNaN(Date.parse(l.split(" ")[0])));
    });

    test("todas as dicas conhecidas, codigo desconhecido sem dica, exitCode nao numerico e reason ausente", async () => {
        freshDir();
        await appendDiagLogMain(line("cccccccc"));
        const cases: [unknown, string][] = [
            [0xC0000005, "0xC0000005: acesso inválido à memória"],
            [0xC0000409, "0xC0000409: falha rápida detectada (fast fail)"],
            [0xC000001D, "0xC000001D: instrução inválida"],
            [0xC00000FD, "0xC00000FD: estouro de pilha"],
            [0xE0000008, "0xE0000008: sem memória"],
            [5, "0x00000005"],
            ["x", "?"]
        ];
        for (const [code, expected] of cases) {
            gone("crashed", code);
            const lines = (await readDiagLogMain()).filter(l => l.includes("[processo principal]"));
            assert.ok(lines.at(-1)!.endsWith(`, código ${expected})`), `${String(code)} -> ${lines.at(-1)}`);
        }
        app.emit("render-process-gone", {}, {}, undefined);
        const last = (await readDiagLogMain()).at(-1)!;
        assert.ok(last.endsWith("(motivo: ?, código ?)"), last);
    });

    test("clean-exit e ignorado", async () => {
        freshDir();
        await appendDiagLogMain(line("dddddddd"));
        gone("clean-exit", 0);
        assert.ok(!(await crashLine()));
    });

    test("child-process-gone: tipo GPU, com e sem name, e details ausente", async () => {
        freshDir();
        await appendDiagLogMain(line("eeeeeeee"));
        app.emit("child-process-gone", {}, { type: "GPU", reason: "launch-failed", exitCode: 0xC0000005 });
        app.emit("child-process-gone", {}, { type: "Utility", name: "Audio Service", reason: "crashed", exitCode: 1 });
        app.emit("child-process-gone", {}, { reason: "clean-exit", type: "GPU" });
        app.emit("child-process-gone", {});
        const lines = (await readDiagLogMain()).filter(l => l.includes("[processo principal]"));
        assert.equal(lines.length, 3);
        assert.match(lines[0], / eeeeeeee error \[processo principal\] O processo GPU do Discord caiu \(motivo: launch-failed, código 0xC0000005: acesso inválido à memória\)$/);
        assert.match(lines[1], /O processo Utility \(Audio Service\) do Discord caiu \(motivo: crashed, código 0x00000001\)$/);
        assert.match(lines[2], /O processo \? do Discord caiu \(motivo: \?, código \?\)$/);
    });

    test("sem sessao conhecida (lote sem sessao reconhecivel, ou depois de apagar) nada e gravado", async () => {
        freshDir();
        await appendDiagLogMain(line("ffffffff"));
        await appendDiagLogMain("sem sessao aqui\n");
        gone("crashed", 1);
        assert.ok(await crashLine(), "lote sem sessao nao muda o valor");

        await clearDiagLogMain();
        gone("crashed", 1);
        assert.deepEqual(await readDiagLogMain(), []);
        assert.ok(!existsSync(file()));

        await appendDiagLogMain("sem sessao aqui\n");
        gone("crashed", 1);
        assert.ok(!(await crashLine()), "sem sessao desde o apagar");
    });

    test("erro na escrita sincrona (um arquivo ocupa o lugar da pasta): o ouvinte nao lanca", async () => {
        freshDir();
        await appendDiagLogMain(line("99999999"));
        dir = join(root, `ocupado-sync${++n}`);
        writeFileSync(dir, "nao sou uma pasta");
        setDiagLogDirForTests(dir);
        assert.doesNotThrow(() => gone("crashed", 1));
        assert.equal(readFileSync(dir, "utf8"), "nao sou uma pasta");
    });

    test("details estranho (Symbol no reason ou no type): o ouvinte nao lanca", async () => {
        freshDir();
        await appendDiagLogMain(line("88888888"));
        assert.doesNotThrow(() => app.emit("render-process-gone", {}, {}, { reason: Symbol("x") }));
        assert.doesNotThrow(() => app.emit("child-process-gone", {}, { type: Symbol("y"), reason: "crashed" }));
        assert.ok(!(await crashLine()));
    });
});
