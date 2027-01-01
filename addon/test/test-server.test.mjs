// addon/build/test-server.mjs: versao, nomes e smoke do pacote de teste.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";

import { checkLiveCall, outputNames, testVersionProblem } from "../build/test-server.mjs";

const TAGS = ["v0.4.9", "v0.4.19", "nightly"];

test("pacote de teste exige versao acima da publicada", () => {
    for (const v of [undefined, "", "0.4.0", "0.4.19", "0.4.19-test"]) assert.match(testVersionProblem(v, TAGS), /TELINHA_VERSION above .*v0\.4\.19/, String(v));
    assert.equal(testVersionProblem("0.4.20", TAGS), null);
    assert.equal(testVersionProblem("0.5.0", TAGS), null);
    assert.match(testVersionProblem(undefined, []), /no vX\.Y\.Z tag here/);
    assert.equal(testVersionProblem("0.4.0", []), null);
});

test("pacote de teste nao divide pasta nem nome de zip com o normal", () => {
    assert.deepEqual(outputNames(false, "abc"), { dir: "dist/addon", zip: "Telinha-addon-abc.zip" });
    assert.deepEqual(outputNames(true, "abc"), { dir: "dist/addon-test", zip: "Telinha-addon-test-abc.zip" });
});

test("smoke do liveServerCall: falta reprova; so o de teste chega no servidor", async () => {
    const calls = (_, port) => new Promise((ok, fail) => request({ port, host: "127.0.0.1" }, res => res.resume().on("end", ok)).on("error", fail).end());
    const refuses = () => { throw new Error("no"); };
    for (const testServer of [false, true]) assert.equal((await checkLiveCall({}, testServer)).ok, false);
    assert.equal((await checkLiveCall({ liveServerCall: calls }, true)).ok, true);
    assert.equal((await checkLiveCall({ liveServerCall: calls }, false)).ok, false);
    assert.equal((await checkLiveCall({ liveServerCall: refuses }, false)).ok, true);
    assert.equal((await checkLiveCall({ liveServerCall: refuses }, true)).ok, false);
});
