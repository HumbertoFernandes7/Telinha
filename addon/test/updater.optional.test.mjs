/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/*
 * O campo `optional` do version.json (PAYLOAD.md 1 e 8.7): um arquivo que o antivírus pode apagar. A regra que estes
 * testes seguram: nada que aconteça com ele impede a atualização de entrar, a versão anterior de voltar ou o Discord de
 * abrir. Ele só gera um aviso em status() e o conserto: sozinho, no máximo 1 vez por dia e 3 por versão (falha de rede não
 * conta); quando a pessoa pede, sempre.
 *
 *   node --test addon/test/updater.optional.test.mjs        (roda também no `pnpm test:addon`)
 *
 * fake/updater-0.4.19.js é o atualizador que já está no PC das pessoas (cópia do addon/loader/updater.js do commit
 * 76c123a, igual à v0.4.19). Não editar: ele tem de continuar lendo os pacotes novos.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { fakeGitHub, fsError, makeHome, makePayload, payloadZip, reply, sha256, upd, updaterFor, wrapFs } from "./fake/update-kit.mjs";

const require = createRequire(import.meta.url);
const OLD_FILE = require.resolve("./fake/updater-0.4.19.js");
const old = require(OLD_FILE);

const EXE = "telinha-live.exe";
const BYTES = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(3000, 7)]);
const WARNING = `aviso de ${EXE}`;
const HOUR = 60 * 60_000;

const V1 = () => makePayload({ version: "0.1.0", commit: "base0100" });
const V2 = (extra = {}) => makePayload({ version: "0.1.1", commit: "new00101", optional: { [EXE]: BYTES }, ...extra });
/** version.json com o campo `optional` que se quiser, torto ou não. */
const lying = (optional, extra = {}) => makePayload({ version: "0.1.1", commit: "new00101", manifest: { optional }, ...extra });
const entry = (extra = {}) => ({ size: BYTES.length, sha256: sha256(BYTES), warning: WARNING, ...extra });

function setup(t, { installed = V1(), now, ...rest } = {}) {
    const h = makeHome({ installed, ...rest });
    t.after(() => h.cleanup());
    const gh = fakeGitHub();
    return { h, gh, u: updaterFor(h, { fetch: gh.fetch, now }), exe: join(h.addonDir, EXE) };
}
const read = file => (fs.existsSync(file) ? fs.readFileSync(file) : null);
const isExe = file => read(file)?.equals(BYTES) === true;
const zips = gh => gh.fetch.count(/\.zip$/);
const leftovers = h => h.names(h.updateDir).filter(n => n.startsWith("staging-"));
/** nome + SHA-256 de cada arquivo de `dir`, menos o opcional: prova de que nada mais mudou. */
const others = dir => JSON.stringify(fs.readdirSync(dir).filter(n => n !== EXE).sort().map(n => [n, sha256(fs.readFileSync(join(dir, n)))]));
/** Um início novo do Discord: atualizador novo, startup(). */
const start = (h, opts) => {
    const u = updaterFor(h, opts);
    return Object.assign(u, { result: u.startup() });
};

let savedMarker;
beforeEach(() => {
    savedMarker = globalThis.__TelinhaRunMarker;
});
afterEach(() => {
    const m = globalThis.__TelinhaRunMarker;
    if (m && m !== savedMarker) clearInterval(m.timer);
    if (savedMarker) globalThis.__TelinhaRunMarker = savedMarker;
    else delete globalThis.__TelinhaRunMarker;
});

describe("optionalFiles(): o que vale e o que fica de fora", () => {
    const names = optional => {
        const { entries, refused } = upd.optionalFiles(lying(optional).manifest);
        return { ok: [...entries.keys()], refused };
    };

    test("entrada certa: tamanho, SHA-256 em minúsculas e o aviso; sem o campo, nada", () => {
        const { entries, refused } = upd.optionalFiles(lying({ [EXE]: entry({ sha256: sha256(BYTES).toUpperCase() }) }).manifest);
        assert.deepEqual([...entries], [[EXE, { size: BYTES.length, sha256: sha256(BYTES), warning: WARNING }]]);
        assert.deepEqual(refused, []);
        for (const m of [V1().manifest, lying(null).manifest, null, undefined]) assert.equal(upd.optionalFiles(m).entries.size, 0);
    });

    test("nome estranho, de arquivo obrigatório ou com maiúscula: recusado; o que está certo ao lado continua valendo", () => {
        const bad = ["../x.exe", "..\\x.exe", "..", ".", "", "a/b.exe", "a\\b.exe", "c:x.exe", "con.exe", "x.exe.", "x y.exe", ".x.exe", "main.js", "MAIN.JS", "addon.json", "version.json", "Version.json", "Telinha-Live.exe", "x".repeat(300)];
        for (const name of bad) assert.deepEqual(names({ [name]: entry(), [EXE]: entry() }), { ok: [EXE], refused: [name.slice(0, 80)] }, name);
        const proto = JSON.parse(`{"__proto__":${JSON.stringify(entry())}}`);
        assert.deepEqual(names(proto), { ok: [], refused: ["__proto__"] });
    });

    test("entrada torta ou grande demais: recusada, sem lançar", () => {
        for (const bad of [null, 5, "x", [], {}, entry({ size: "3002" }), entry({ size: 0 }), entry({ size: -1 }), entry({ size: 1.5 }), entry({ size: 2 ** 60 }), entry({ size: 257 << 20 }), entry({ sha256: "zz" }), entry({ sha256: 5 })])
            assert.deepEqual(names({ [EXE]: bad }), { ok: [], refused: [EXE] }, JSON.stringify(bad));
        for (const bad of ["x", 5, [], [entry()], true]) assert.deepEqual(names(bad), { ok: [], refused: ["optional"] }, JSON.stringify(bad));
        const many = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`f${i}.exe`, entry({ size: 1 })]));
        assert.equal(names(many).ok.length, 497, "500 no total, com os 3 obrigatórios");
    });

    test("aviso sem texto vira o padrão; quebra de linha e texto longo são limpos", () => {
        const warning = w => upd.optionalFiles(lying({ [EXE]: entry({ warning: w }) }).manifest).entries.get(EXE).warning;
        for (const w of [undefined, 5, "", "  \n "]) assert.match(warning(w), /telinha-live\.exe.*antivírus/);
        assert.equal(warning("um\r\ndois"), "um dois");
        assert.equal(warning("x".repeat(900)).length, 200);
    });
});

describe("a atualização com um opcional", () => {
    test("certo: vai para addon.new, entra em addon\\ na troca, sem aviso", async t => {
        const { h, gh, u } = setup(t);
        gh.publish("v0.1.1", payloadZip(V2()));
        const s = await u.check({ autoDownload: true });
        assert.equal(s.phase, "ready");
        assert.ok(isExe(join(h.staged, EXE)));
        const u2 = start(h);
        assert.equal(u2.result.kind, "swapped");
        assert.ok(isExe(join(h.addonDir, EXE)));
        assert.deepEqual(updaterFor(h).status().optionalMissing, []);
        assert.ok(![...u.lines, ...u2.lines].some(l => /optional|not listed/.test(l)), "tudo certo: nada no log");
    });

    const broken = {
        "não está no zip": { zip: () => payloadZip(V2(), { without: [EXE] }), why: /not in the zip/ },
        "SHA-256 errado": { zip: () => payloadZip(lying({ [EXE]: entry({ sha256: "0".repeat(64) }) }), { extra: [{ name: EXE, data: BYTES }] }), why: /SHA-256 does not match/ },
        "tamanho errado": { zip: () => payloadZip(lying({ [EXE]: entry({ size: 10 }) }), { extra: [{ name: EXE, data: BYTES }] }), why: /has 3002 bytes, version\.json says 10/ },
        "dados estragados no zip": { zip: () => payloadZip(lying({ [EXE]: entry() }), { extra: [{ name: EXE, data: BYTES, compressed: Buffer.from("lixo") }] }), why: /bad compressed data|size\/CRC/ }
    };
    for (const [label, { zip, why }] of Object.entries(broken)) {
        test(`${label}: a versão nova entra sem ele, e o aviso fica em status()`, async t => {
            const { h, gh, u, exe } = setup(t);
            gh.publish("v0.1.1", zip());
            const s = await u.check({ autoDownload: true });
            assert.equal(s.phase, "ready", u.lines.join("\n"));
            assert.equal(s.error, null);
            assert.equal(fs.existsSync(join(h.staged, EXE)), false);
            assert.ok(u.lines.some(l => why.test(l)), u.lines.join("\n"));
            assert.equal(start(h).result.kind, "swapped");
            assert.equal(h.versionOf(h.addonDir), "0.1.1");
            assert.equal(fs.existsSync(exe), false);
            assert.deepEqual(updaterFor(h).status().optionalMissing, [{ name: EXE, reason: "missing", warning: WARNING, tries: 0, gaveUp: false }]);
        });
    }

    test("nomes estranhos em `optional`: a atualização entra, nada é escrito fora", async t => {
        const { h, gh, u } = setup(t);
        gh.publish("v0.1.1", payloadZip(lying({ "../evil.exe": entry(), "main.js": entry(), "MAIN.JS": entry(), [EXE]: entry() }), { extra: [{ name: EXE, data: BYTES }] }));
        assert.equal((await u.check({ autoDownload: true })).phase, "ready");
        assert.equal(start(h).result.kind, "swapped");
        assert.ok(isExe(join(h.addonDir, EXE)));
        assert.equal(read(join(h.addonDir, "main.js")).toString(), "// loader 0.1.1\n");
        assert.equal(fs.existsSync(join(h.home, "evil.exe")), false);
        assert.ok(u.lines.some(l => /optional files left out/.test(l) && /evil/.test(l)));
    });

    test("o antivírus não deixa gravar o opcional: a versão nova fica pronta sem ele", async t => {
        const { h, gh, u } = setup(t);
        gh.publish("v0.1.1", payloadZip(V2()));
        wrapFs(t, fs, "writeFileSync", (orig, file, ...rest) => {
            if (String(file).endsWith(EXE)) throw fsError("UNKNOWN", "contains a virus");
            return orig(file, ...rest);
        });
        assert.equal((await u.check({ autoDownload: true })).phase, "ready");
        assert.equal(h.versionOf(h.staged), "0.1.1");
        assert.ok(u.lines.some(l => /optional file not written.*contains a virus/.test(l)));
    });

    test("trocado ou pela metade em addon.new: sai antes da troca, que segue", t => {
        const { h, exe } = setup(t, { staged: V2() });
        fs.writeFileSync(join(h.staged, EXE), "outro programa");
        const u = start(h);
        assert.equal(u.result.kind, "swapped");
        assert.equal(fs.existsSync(exe), false);
        assert.ok(u.lines.some(l => /optional file is not right/.test(l) && /invalid/.test(l)));
    });

    test("a volta para a versão anterior não depende do opcional dela", t => {
        for (const spoil of [f => fs.rmSync(f), f => fs.writeFileSync(f, "outro programa")]) {
            const bad = makePayload({ version: "0.1.2", commit: "bad00102" });
            const { h, exe } = setup(t, { installed: bad, prev: V2(), state: { format: 1, bad: {}, trial: { version: "0.1.2", commit: "bad00102", previous: "0.1.1", armed: true } } });
            spoil(join(h.prev, EXE));
            assert.equal(start(h).result.kind, "rolledBack");
            assert.equal(h.versionOf(h.addonDir), "0.1.1");
            assert.equal(fs.existsSync(exe), false);
        }
    });
});

describe("pasta presa por causa do opcional (antivírus lendo o programa)", () => {
    /** Enquanto `dir` tiver o opcional, o Windows não deixa mover `dir`. */
    const held = (t, dir, { always = false } = {}) => {
        t.mock.method(Atomics, "wait", () => "timed-out");
        wrapFs(t, fs, "renameSync", (orig, from, to) => {
            if (from === dir && (always || fs.existsSync(join(dir, EXE)))) throw fsError("EPERM");
            return orig(from, to);
        });
    };

    test("preso em addon.new: a atualização entra assim mesmo, com o opcional", t => {
        const { h, exe } = setup(t, { staged: V2() });
        held(t, h.staged);
        const u = start(h);
        assert.equal(u.result?.kind, "swapped", u.lines.join("\n"));
        assert.ok(isExe(exe));
        assert.deepEqual(leftovers(h), []);
    });

    test("preso em addon\\: a atualização entra, e a volta para a versão anterior também", t => {
        const next = makePayload({ version: "0.1.2", commit: "nxt00102" });
        const a = setup(t, { installed: V2(), staged: next });
        held(t, a.h.addonDir);
        assert.equal(start(a.h).result?.kind, "swapped");
        assert.ok(isExe(join(a.h.prev, EXE)), "a versão guardada continua completa");

        const b = setup(t, { installed: V2(), prev: V1(), state: { format: 1, bad: {}, trial: { version: "0.1.1", commit: "new00101", previous: "0.1.0", armed: true } } });
        held(t, b.h.addonDir);
        assert.equal(start(b.h).result?.kind, "rolledBack");
        assert.equal(b.h.versionOf(b.h.addonDir), "0.1.0");
    });

    test("presa por outro motivo: espera o próximo início como sempre, com o opcional de volta no lugar", t => {
        const { h, exe } = setup(t, { installed: V2(), staged: makePayload({ version: "0.1.2", commit: "nxt00102" }) });
        held(t, h.addonDir, { always: true });
        const u = start(h);
        assert.equal(u.result, null);
        assert.equal(u.status().waiting.reason, "in-use");
        assert.equal(h.versionOf(h.addonDir), "0.1.1");
        assert.ok(isExe(exe));
        assert.deepEqual(leftovers(h), []);
    });

    test("de verdade no Windows: o arquivo aberto segura a pasta, e a troca acontece", { skip: process.platform !== "win32" }, t => {
        const { h, exe } = setup(t, { staged: V2() });
        const fd = fs.openSync(join(h.staged, EXE), "r");
        try {
            assert.throws(() => fs.renameSync(h.staged, `${h.staged}-x`), { code: "EPERM" }, "é isto que o antivírus causa");
            assert.equal(start(h).result?.kind, "swapped");
            assert.ok(isExe(exe));
        } finally {
            fs.closeSync(fd);
        }
    });
});

describe("conserto: o opcional da versão instalada sumiu", () => {
    /** 0.1.1 instalada sem o opcional, a própria 0.1.1 publicada, relógio falso. */
    const gone = (t, opts = {}) => {
        const clock = { now: Date.parse("2027-01-02T20:00:00Z") };
        const installed = opts.installed ?? V2();
        const x = setup(t, { ...opts, installed, now: () => clock.now });
        fs.rmSync(x.exe, { force: true });
        x.gh.publish("v0.1.1", opts.zip ?? payloadZip(V2()));
        return { ...x, clock };
    };

    test("baixa o zip da própria versão e põe só ele; a verificação continua \"em dia\"", async t => {
        const { h, gh, u, exe } = gone(t);
        const before = others(h.addonDir);
        assert.deepEqual(u.status().optionalMissing, [{ name: EXE, reason: "missing", warning: WARNING, tries: 0, gaveUp: false }]);
        const s = await u.check({ autoDownload: true });
        assert.ok(isExe(exe), u.lines.join("\n"));
        assert.equal(others(h.addonDir), before, "nenhum outro arquivo mudou");
        assert.deepEqual({ phase: s.phase, error: s.error, ready: s.ready, missing: s.optionalMissing }, { phase: "up-to-date", error: null, ready: null, missing: [] });
        assert.equal(fs.existsSync(h.staged), false);
        assert.deepEqual(leftovers(h), []);
        assert.equal(gh.fetch.count(/releases\/tags/), 0, "a última release já é esta versão");
        await u.check({ autoDownload: true });
        assert.equal(zips(gh), 1, "no lugar: não baixa de novo");
    });

    test("dois opcionais, um fora do pacote: o outro volta assim mesmo", async t => {
        const both = () => V2({ optional: { "a.exe": "a", [EXE]: BYTES } });
        const { h, u, exe } = gone(t, { installed: both(), zip: payloadZip(both(), { without: ["a.exe"] }) });
        fs.rmSync(join(h.addonDir, "a.exe"));
        const s = await u.check({ autoDownload: true });
        assert.ok(isExe(exe));
        assert.deepEqual(s.optionalMissing.map(p => p.name), ["a.exe"]);
        assert.ok(u.lines.some(l => /optional file not put back.*a\.exe \(missing\).*a\.exe: not in the zip/.test(l)), u.lines.join("\n"));
    });

    test("arquivo trocado por outro: também é reposto", async t => {
        const { u, exe } = gone(t);
        fs.writeFileSync(exe, "outro programa");
        assert.equal(u.status().optionalMissing[0].reason, "invalid");
        await u.check({ autoDownload: true });
        assert.ok(isExe(exe));
    });

    test("1 vez por dia e 3 no total, mesmo dando certo; versão nova começa do zero", async t => {
        const { h, gh, u, exe, clock } = gone(t);
        const day = async () => {
            fs.rmSync(exe, { force: true }); // o antivírus apaga toda vez
            return u.check({ autoDownload: true });
        };
        await day();
        assert.equal(zips(gh), 1);
        clock.now += 23 * HOUR;
        const s = await day();
        assert.equal(zips(gh), 1, "no mesmo dia não tenta de novo");
        assert.deepEqual([s.optionalMissing[0].tries, s.optionalMissing[0].gaveUp], [1, false]);
        for (const n of [2, 3]) {
            clock.now += 25 * HOUR;
            await day();
            assert.equal(zips(gh), n);
        }
        for (let i = 0; i < 5; i++) {
            clock.now += 25 * HOUR;
            await day();
        }
        assert.equal(zips(gh), 3, "3 no total");
        assert.deepEqual(u.status().optionalMissing, [{ name: EXE, reason: "missing", warning: WARNING, tries: 3, gaveUp: true }]);
        assert.deepEqual(updaterFor(h, { now: () => clock.now }).status().optionalMissing[0].gaveUp, true, "vale depois de reabrir o Discord");

        const next = makePayload({ version: "0.1.2", commit: "nxt00102", optional: { [EXE]: BYTES } });
        gh.publish("v0.1.2", payloadZip(next));
        assert.equal((await u.check({ autoDownload: true })).phase, "ready");
        assert.equal(start(h).result.kind, "swapped");
        fs.rmSync(exe);
        const u3 = updaterFor(h, { fetch: gh.fetch, now: () => clock.now });
        assert.equal(u3.status().optionalMissing[0].tries, 0);
        await u3.check({ autoDownload: true });
        assert.ok(isExe(exe));
    });

    test("o clique da pessoa sempre tenta: no mesmo dia e depois das 3 vezes; a automática continua no limite", async t => {
        const { gh, u, exe, clock } = gone(t);
        const check = async manual => {
            fs.rmSync(exe, { force: true }); // o antivírus apaga toda vez
            const before = zips(gh);
            await u.check({ autoDownload: !manual, manual });
            assert.equal(isExe(exe), zips(gh) > before);
            return zips(gh) - before;
        };
        assert.equal(await check(false), 1);
        for (let i = 0; i < 4; i++) assert.deepEqual([await check(true), await check(false)], [1, 0], `clique ${i + 1}`);
        assert.equal(u.status().optionalMissing[0].gaveUp, true, "já baixou 3 vezes ou mais, e não ficou");
        clock.now += 25 * HOUR;
        assert.deepEqual([await check(false), await check(true)], [0, 1]);
    });

    test("o clique conta: a automática espera 24 h desde ele", async t => {
        const { gh, u, exe, clock } = gone(t);
        await u.check({ manual: true });
        assert.ok(isExe(exe));
        fs.rmSync(exe);
        clock.now += 23 * HOUR;
        await u.check({ autoDownload: true });
        assert.equal(zips(gh), 1);
        clock.now += 2 * HOUR;
        await u.check({ autoDownload: true });
        assert.equal(zips(gh), 2);
    });

    test("automático desligado: só baixa quando a pessoa clica em procurar", async t => {
        const { gh, u, exe } = gone(t);
        await u.check({ autoDownload: false });
        assert.equal(zips(gh), 0);
        await u.check({ autoDownload: false, manual: true });
        assert.ok(isExe(exe));
    });

    test("há versão nova: baixa só ela, que já traz o opcional", async t => {
        const { h, gh, u, exe } = gone(t);
        gh.publish("v0.1.2", payloadZip(makePayload({ version: "0.1.2", commit: "nxt00102", optional: { [EXE]: BYTES } })));
        assert.equal((await u.check({ autoDownload: true })).phase, "ready");
        assert.equal(zips(gh), 1);
        assert.equal(fs.existsSync(exe), false);
        assert.ok(isExe(join(h.staged, EXE)));
    });

    test("a última release não é esta versão (a nova falhou ao iniciar): busca a release pela tag", async t => {
        const { gh, u, exe } = gone(t, { state: { format: 1, bad: { "0.1.2": { at: "x", reason: "r" } } } });
        const own = new Map(gh.files);
        gh.publish("v0.1.2", payloadZip(makePayload({ version: "0.1.2", commit: "nxt00102" })));
        for (const [n, b] of own) gh.files.set(n, b);
        const s = await u.check({ autoDownload: true });
        assert.equal(s.skipped, "0.1.2");
        assert.equal(gh.fetch.count(/releases\/tags\/v0\.1\.1$/), 1);
        assert.ok(isExe(exe), u.lines.join("\n"));
    });

    const network = {
        "a internet cai": () => new TypeError("fetch failed"),
        "o download para no meio": () => reply(200, payloadZip(V2()), { chunk: 100, failRead: 3 }),
        "o download vem pela metade": () => reply(200, payloadZip(V2()).subarray(0, 500)),
        "GitHub responde 500": () => reply(500, "boom"),
        "GitHub pede para esperar": () => reply(429, "")
    };
    for (const [label, broken] of Object.entries(network)) {
        for (const [when, tries] of [["na primeira vez", 0], ["dias depois de outra tentativa", 1]]) {
            test(`${label} ${when}: não conta; o próximo clique já tenta de novo, e a verificação automática só no dia seguinte`, async t => {
                for (const manual of [false, true]) {
                    const optional = tries ? { version: "0.1.1", commit: "new00101", tries, at: "2026-12-30T00:00:00.000Z" } : undefined;
                    const { h, gh, u, exe, clock } = gone(t, optional && { state: { format: 1, bad: {}, optional } });
                    const before = others(h.addonDir);
                    gh.hooks.before = url => (/\.zip$/.test(url) ? broken() : undefined);
                    const s = await u.check({ autoDownload: true });
                    assert.deepEqual({ phase: s.phase, error: s.error }, { phase: "up-to-date", error: null }, u.lines.join("\n"));
                    const { at, ...kept } = h.state().optional;
                    assert.deepEqual([s.optionalMissing[0].tries, kept, Date.parse(at)], [tries, { version: "0.1.1", commit: "new00101", tries }, clock.now]);
                    assert.deepEqual([fs.existsSync(exe), others(h.addonDir), leftovers(h)], [false, before, []]);
                    assert.ok(u.lines.some(l => /optional file not put back/.test(l)));

                    await u.check({ autoDownload: true });
                    assert.equal(zips(gh), 1);
                    if (manual) { // o clique que também cai na rede não gasta nada
                        const mark = h.state().optional;
                        await u.check({ manual });
                        assert.deepEqual([zips(gh), h.state().optional], [2, mark]);
                    } else clock.now += 24 * HOUR;

                    gh.hooks.before = undefined;
                    await u.check({ autoDownload: !manual, manual });
                    assert.ok(isExe(exe), u.lines.join("\n"));
                    assert.equal(h.state().optional.tries, tries + 1);
                }
            });
        }
    }

    test("a rede caiu e não dá para desfazer a anotação: fica contada, e a verificação não vira erro", async t => {
        const { h, gh, u, exe } = gone(t);
        gh.hooks.before = url => {
            if (!/\.zip$/.test(url)) return undefined;
            wrapFs(t, fs, "writeFileSync", (orig, file, ...rest) => {
                if (String(file).startsWith(h.stateFile)) throw fsError("ENOSPC");
                return orig(file, ...rest);
            });
            return new TypeError("fetch failed");
        };
        const s = await u.check({ autoDownload: true });
        assert.deepEqual([s.phase, s.error, s.optionalMissing[0].tries, fs.existsSync(exe)], ["up-to-date", null, 1, false]);
    });

    const failures = {
        "SHA-256 publicado não confere": gh => gh.publish("v0.1.1", payloadZip(V2()), { digest: "0".repeat(64) }),
        "sem SHA-256 publicado": gh => gh.publish("v0.1.1", payloadZip(V2()), { digest: null, sumFile: null }),
        "o pacote publicado tem outro programa": gh => gh.publish("v0.1.1", payloadZip(V2({ optional: { [EXE]: "outro programa" } }))),
        "o pacote publicado não tem o programa": gh => gh.publish("v0.1.1", payloadZip(V2(), { without: [EXE] }))
    };
    for (const [label, spoil] of Object.entries(failures)) {
        test(`${label}: a verificação não vira erro, nada é escrito, a tentativa conta`, async t => {
            const { h, gh, u, exe } = gone(t);
            const before = others(h.addonDir);
            spoil(gh);
            const s = await u.check({ autoDownload: true });
            assert.deepEqual({ phase: s.phase, error: s.error }, { phase: "up-to-date", error: null }, u.lines.join("\n"));
            assert.equal(fs.existsSync(exe), false);
            assert.equal(others(h.addonDir), before);
            assert.deepEqual(leftovers(h), []);
            assert.equal(s.optionalMissing[0].tries, 1);
            assert.ok(u.lines.some(l => /optional file not put back/.test(l)));
            const n = gh.fetch.calls.length;
            await u.check({ autoDownload: true });
            assert.equal(gh.fetch.calls.length, n + 1, "só a pergunta de sempre ao GitHub");
        });
    }

    test("arquivo preso na hora de pôr: espera e tenta de novo; preso de vez, desiste sem deixar sobra", async t => {
        const a = gone(t);
        let busy = 2;
        wrapFs(t, fs, "renameSync", (orig, from, to) => {
            if (to === a.exe && busy-- > 0) throw fsError("EBUSY");
            return orig(from, to);
        });
        const wait = t.mock.method(Atomics, "wait", () => "timed-out");
        t.mock.method(globalThis, "setTimeout", (fn, ms) => (ms === 500 ? (queueMicrotask(fn), 0) : 0));
        await a.u.check({ autoDownload: true });
        assert.ok(isExe(a.exe), a.u.lines.join("\n"));
        assert.equal(wait.mock.callCount(), 0, "com o Discord aberto, nunca trava o processo principal");

        fs.rmSync(a.exe);
        a.clock.now += 25 * HOUR;
        busy = 99;
        assert.equal((await a.u.check({ autoDownload: true })).phase, "up-to-date");
        assert.equal(fs.existsSync(a.exe), false);
        assert.deepEqual(leftovers(a.h), []);
    });

    test("a pasta já é de outra versão quando o download termina: não escreve nela", async t => {
        const { h, gh, u, exe } = gone(t);
        gh.hooks.before = url => {
            if (/\.zip$/.test(url)) fs.writeFileSync(join(h.addonDir, "version.json"), makePayload({ version: "0.1.2", commit: "nxt00102" }).manifestBytes);
        };
        await u.check({ autoDownload: true });
        assert.equal(fs.existsSync(exe), false);
        assert.ok(u.lines.some(l => /holds another version now/.test(l)));
    });

    test("não dá para anotar a tentativa: não baixa (senão repetiria sem limite)", async t => {
        const { h, gh, u } = gone(t);
        await u.check({ autoDownload: false });
        wrapFs(t, fs, "writeFileSync", (orig, file, data, ...rest) => {
            if (String(file).startsWith(h.stateFile) && /"optional"/.test(String(data))) throw fsError("ENOSPC");
            return orig(file, data, ...rest);
        });
        const s = await u.check({ autoDownload: true });
        assert.equal(s.phase, "up-to-date");
        assert.equal(zips(gh), 0);
    });

    test("anotação estragada ou com data no futuro não tranca o conserto", async t => {
        for (const optional of ["x", 5, [], { version: "0.1.1", commit: "new00101", tries: "muitas" }, { version: "0.1.1", commit: "new00101", tries: 1, at: "2099-01-01T00:00:00Z" }, { version: "0.1.1", commit: "new00101", tries: 1, at: "ontem" }]) {
            const { u, exe } = gone(t, { state: { format: 1, bad: {}, optional } });
            await u.check({ autoDownload: true });
            assert.ok(isExe(exe), JSON.stringify(optional));
        }
    });
});

describe("o atualizador que já está no PC das pessoas (0.4.19, commit 76c123a)", () => {
    const oldUpdater = (h, fetch) => old.createUpdater({
        addonDir: h.addonDir, fetch, log: () => { }, processNames: () => {
            throw new Error("sem lista");
        }
    });

    test("a cópia guardada é mesmo a da 0.4.19", () => {
        const text = fs.readFileSync(OLD_FILE, "utf8").replace(/\r\n/g, "\n");
        assert.equal(createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex"), "e40954cb8885cba80f157b5d7109f42980685664", "git rev-parse 76c123a:addon/loader/updater.js");
    });

    for (const [label, optional] of [["certo", undefined], ["torto", { "../x.exe": 5, "main.js": null }], ["de outro tipo", "x"]]) {
        test(`lê um version.json com \`optional\` (${label}) e atualiza normalmente; só não copia o programa`, async t => {
            const { h, gh, exe } = setup(t, { installed: makePayload({ version: "0.4.19", commit: "76c123a0" }) });
            const next = makePayload({ version: "0.5.0", commit: "new00500", optional: { [EXE]: BYTES }, ...(optional === undefined ? {} : { manifest: { optional } }) });
            gh.publish("v0.5.0", payloadZip(next));
            const s = await oldUpdater(h, gh.fetch).check({ autoDownload: true });
            assert.deepEqual({ phase: s.phase, ready: s.ready, error: s.error }, { phase: "ready", ready: "0.5.0", error: null });
            assert.deepEqual(oldUpdater(h, gh.fetch).startup(), { kind: "swapped", from: "0.4.19", to: "0.5.0" });
            assert.equal(old.verifyDir(h.addonDir).version, "0.5.0");
            assert.equal(fs.existsSync(exe), false);
            assert.ok(read(join(h.addonDir, "version.json")).equals(next.manifestBytes), "o version.json chega inteiro, com o campo");

            const u = updaterFor(h, { fetch: gh.fetch });
            await u.check({ autoDownload: true });
            assert.equal(isExe(exe), optional === undefined, "o atualizador novo conserta no primeiro início");
        });
    }

    test("volta da versão nova para a 0.4.19, com o opcional na pasta", t => {
        const { h } = setup(t, {
            installed: makePayload({ version: "0.5.0", commit: "new00500", optional: { [EXE]: BYTES } }), prev: makePayload({ version: "0.4.19", commit: "76c123a0" }),
            state: { format: 1, bad: {}, trial: { version: "0.5.0", commit: "new00500", previous: "0.4.19", armed: false } }
        });
        assert.equal(oldUpdater(h).rollbackNow("o loader novo não abriu").kind, "rolledBack");
        assert.equal(h.versionOf(h.addonDir), "0.4.19");
        assert.deepEqual(h.names(h.addonDir), ["addon.json", "main.js", "stub-template.js", "version.json"]);
    });
});
