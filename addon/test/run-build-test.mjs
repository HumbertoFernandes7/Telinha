/*
 * The two packages of addon/build/build-addon.mjs (with its own smoke): normal, and test (TELINHA_TEST_SERVER=1), which
 * adds telinha-live.exe and needs a version above the published one. A fake exe stands in for it: nothing here runs it. Needs .vencord and telinha-audio.exe, as
 * `pnpm build:addon` does.
 */
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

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

try {
    const normal = build("normal", null, "--live-helper", fake);
    check("normal build and smoke pass", normal.status === 0, normal.log);
    if (normal.status === 0) {
        const { files } = JSON.parse(normal.read("version.json"));
        check("normal package has no telinha-live.exe, even with --live-helper", !files["telinha-live.exe"] && !existsSync(join(normal.payload, "telinha-live.exe")));
        check("normal bundles: the define is false, nothing left to runtime", flags(normal).every(js => !/typeof TELINHA_TEST_SERVER|TEST_SERVER = true/.test(js)));
    }

    const other = build("zero", "0");
    check("TELINHA_TEST_SERVER=0 is the normal build", other.status === 0 && !existsSync(join(other.payload, "telinha-live.exe")), other.log);

    const test = build("test", "1", "--live-helper", fake);
    check("test build and smoke pass", test.status === 0, test.log);
    if (test.status === 0) {
        const { files } = JSON.parse(test.read("version.json"));
        const buf = readFileSync(fake);
        const entry = files["telinha-live.exe"];
        check("test zip is named apart from the normal one", /^Telinha-addon-test-[\w-]+\.zip$/.test(test.zips()), test.zips());
        check("test package lists telinha-live.exe with size and sum", entry?.size === buf.length && entry.sha256 === createHash("sha256").update(buf).digest("hex"), JSON.stringify(entry));
        const [renderer] = flags(test);
        check("test bundles: the define is true", /TEST_SERVER = true/.test(renderer) && flags(test).every(js => !js.includes("typeof TELINHA_TEST_SERVER")));
    }

    const old = buildAs(null, "noversion", "1", "--live-helper", fake);
    check("test build without TELINHA_VERSION is refused before writing anything", old.status === 1 && /needs TELINHA_VERSION above/.test(old.log) && !existsSync(old.out), old.log);

    const missing = build("missing", "1", "--live-helper", join(tmp, "nope.exe"));
    check("test build without the program fails with a clear message", missing.status === 1 && /telinha-live\.exe not found \(looked in .*nope\.exe\)/.test(missing.log), missing.log);
} finally {
    rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\nBUILD TEST FAILED (${failures})` : "\nBUILD TEST PASSED");
process.exit(failures ? 1 : 0);
