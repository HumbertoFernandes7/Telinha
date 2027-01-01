/*
 * What is different in the test build (TELINHA_TEST_SERVER=1) and the smoke of the live through the server, apart from
 * build-addon.mjs so that each rule has a test.
 */
import { createServer } from "http";
import { createRequire } from "module";

import { lastReleaseTag } from "../../scripts/release.mjs";

const { compareSemver } = createRequire(import.meta.url)("../loader/updater.js");

/**
 * Why this version cannot be a test build's, or null. The updater swaps the installed add-on for any newer release:
 * with package.json's version the test package would turn back into the normal one at the next Discord start.
 */
export function testVersionProblem(fromEnv, tags) {
    const last = lastReleaseTag(tags)?.slice(1);
    if (fromEnv && (!last || compareSemver(fromEnv, last) === 1)) return null;
    return `the test build needs TELINHA_VERSION above the published release (${last ? `last tag here: v${last}` : "no vX.Y.Z tag here"}), else the updater replaces it with the normal package; got ${fromEnv || "none"}`;
}

/** Default output folder and zip name: a test package never lands where the normal one is looked for. */
export const outputNames = (testServer, commit) => ({
    dir: testServer ? "dist/addon-test" : "dist/addon",
    zip: `Telinha-addon-${testServer ? "test-" : ""}${commit}.zip`
});

/** liveServerCall against a local server: only the test build may reach it; not being exported is a failure. */
export async function checkLiveCall(natives, testServer) {
    const label = `liveServerCall ${testServer ? "reaches the local server" : "refuses"} in this build`;
    if (typeof natives.liveServerCall !== "function") return { label, ok: false, extra: "not exported by native.ts" };
    let hits = 0;
    const server = createServer((_, res) => { hits++; res.end("{}"); });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    try {
        await natives.liveServerCall({}, server.address().port, "smoke", "{}");
    } catch { /* a refusal may throw */ }
    server.closeAllConnections();
    server.close();
    return { label, ok: hits === (testServer ? 1 : 0), extra: { hits } };
}
