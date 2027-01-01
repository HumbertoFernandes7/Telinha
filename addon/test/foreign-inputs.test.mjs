// addon/build/foreign-inputs.mjs: o que o empacotador recusa no pacote, com .vencord normal ou por atalho (worktree).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { foreignInputs } from "../build/foreign-inputs.mjs";

const INJECT = ".vencord/scripts/build/inject/react.mjs";

test(".vencord por atalho: o inject de JSX passa, o resto do Vencord nao", () => {
    const root = mkdtempSync(join(tmpdir(), "tl-inputs-"));
    const repo = join(root, "wt", "repo");
    const link = join(repo, ".vencord");
    try {
        mkdirSync(join(root, "vencord", "scripts", "build", "inject"), { recursive: true });
        writeFileSync(join(root, "vencord", "scripts", "build", "inject", "react.mjs"), "");
        mkdirSync(repo, { recursive: true });
        symlinkSync(join(root, "vencord"), link, "junction");
        const ok = ["src/plugins/telinha/index.tsx", "node_modules/trystero/index.js", "vencord-shim:@api/Settings", "telinha-addon-entry.ts", INJECT, "..\\..\\vencord\\scripts\\build\\inject\\react.mjs"];
        const bad = ["../../vencord/src/utils/types.ts", ".vencord/src/Vencord.ts"];
        assert.deepEqual(foreignInputs(repo, "src/plugins/telinha", INJECT, [...ok, ...bad]), bad);
    } finally {
        try { unlinkSync(link); } catch { /* nao criado */ }
        rmSync(root, { recursive: true, force: true });
    }
});
