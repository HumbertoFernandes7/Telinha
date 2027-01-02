/*
 * The two packages of addon/build/build-addon.mjs (with its own smoke): normal, and test (TELINHA_TEST_SERVER=1), which
 * needs a version above the published one. Both carry telinha-live.exe in `optional`, never in `files`. A fake exe stands
 * in for it: nothing here runs it. Needs .vencord and telinha-audio.exe, as `pnpm build:addon` does.
 */
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

import { sha256, upd } from "./fake/update-kit.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "tl-buildtest-"));
const fake = join(tmp, "fake-live.exe");
writeFileSync(fake, Buffer.concat([Buffer.from("MZ"), Buffer.alloc(5000, 7)]));

let failures = 0;
const check = (label, cond, extra) => {
    console.log(`${cond ? "  ok  " : "  FAIL"} ${label}${!cond && extra !== undefined ? "  -> " + extra : ""}`);
    if (!cond) failures++;
};
const vencordDist = process.argv.includes("--vencord-dist") ? ["--vencord-dist", process.argv[process.argv.indexOf("--vencord-dist") + 1]] : [];
const build = (name, flag, ...args) => buildAs(flag === "1" ? "999.0.0" : null, name, flag, ...args);
function buildAs(version, name, flag, ...args) {
    const env = { ...process.env };
    if (flag === "1") delete env.TELINHA_VERSION;
    if (version) env.TELINHA_VERSION = version;
    delete env.TELINHA_TEST_SERVER;
    if (flag) env.TELINHA_TEST_SERVER = flag;
    const out = join(tmp, name);
    const r = spawnSync(process.execPath, [join(REPO, "addon", "build", "build-addon.mjs"), "--out", out, ...vencordDist, ...args], { cwd: REPO, env, encoding: "utf8" });
    const payload = join(out, "payload");
    const read = f => readFileSync(join(payload, f), "utf8");
    const zips = () => readdirSync(out).filter(f => f.endsWith(".zip")).join();
    return { status: r.status, log: r.stdout + r.stderr, out, payload, read, zips };
}
const flags = p => ["telinha.renderer.js", "telinha.main.js"].map(f => p.read(f));

/** O pacote leva o programa da live em `optional`, com o aviso, e o zip o entrega inteiro. */
function checkLiveProgram(label, p) {
    const { files, optional } = JSON.parse(p.read("version.json"));
    const bytes = readFileSync(fake);
    const want = { "telinha-live.exe": { size: bytes.length, sha256: sha256(bytes), warning: "O antivírus removeu o programa da live" } };
    check(`${label}: telinha-live.exe in \`optional\`, with size, sum and warning`, JSON.stringify(optional) === JSON.stringify(want), JSON.stringify(optional));
    check(`${label}: never in \`files\`, where a missing file refuses the update`, !files["telinha-live.exe"] && !!files["telinha-audio.exe"], Object.keys(files).join());
    const zip = upd.readPayloadZip(readFileSync(join(p.out, p.zips())));
    check(`${label}: the same program in the zip and in payload/`, !!zip.optional.get("telinha-live.exe")?.equals(bytes) && readFileSync(join(p.payload, "telinha-live.exe")).equals(bytes), zip.optionalErrors.join());
}

try {
    const normal = build("normal", null, "--live-helper", fake);
    check("normal build and smoke pass", normal.status === 0, normal.log);
    if (normal.status === 0) {
        checkLiveProgram("normal package", normal);
        check("preload-images.js in `files`, which every updater already out there copies", !!JSON.parse(normal.read("version.json")).files["preload-images.js"]);
        check("normal bundles: the define is false, nothing left to runtime", flags(normal).every(js => !/typeof TELINHA_TEST_SERVER|TEST_SERVER = true/.test(js)));
    }

    const other = build("zero", "0", "--live-helper", fake);
    check("TELINHA_TEST_SERVER=0 is the normal build", other.status === 0 && !/Telinha-addon-test-/.test(other.zips()) && flags(other).every(js => !/TEST_SERVER = true/.test(js)), other.log);

    const test = build("test", "1", "--live-helper", fake);
    check("test build and smoke pass", test.status === 0, test.log);
    if (test.status === 0) {
        check("test zip is named apart from the normal one", /^Telinha-addon-test-[\w-]+\.zip$/.test(test.zips()), test.zips());
        checkLiveProgram("test package", test);
        const [renderer] = flags(test);
        check("test bundles: the define is true", /TEST_SERVER = true/.test(renderer) && flags(test).every(js => !js.includes("typeof TELINHA_TEST_SERVER")));
    }

    const old = buildAs(null, "noversion", "1", "--live-helper", fake);
    check("test build without TELINHA_VERSION is refused before writing anything", old.status === 1 && /needs TELINHA_VERSION above/.test(old.log) && !existsSync(old.out), old.log);

    for (const [label, flag] of [["normal", null], ["test", "1"]]) {
        const missing = build(`missing-${label}`, flag, "--live-helper", join(tmp, "nope.exe"));
        check(`${label} build without the program fails, says how to build it and writes nothing`, missing.status === 1 &&
            /telinha-live\.exe not found \(looked in .*nope\.exe\)\. Build it with: native-capture\\build\.cmd/.test(missing.log) && !existsSync(missing.out), missing.log);
    }
} finally {
    rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\nBUILD TEST FAILED (${failures})` : "\nBUILD TEST PASSED");
process.exit(failures ? 1 : 0);
