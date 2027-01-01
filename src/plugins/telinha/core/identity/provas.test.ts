/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2027 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O servidor da live confere a mesma prova em Go (servidor/prova.go). Os dois leem os casos de servidor/testdata/provas.json
// e têm de concordar: uma prova que só um dos lados aceita é um amigo que entra na sala e não na live, ou o contrário.
// Chaves, IDs e certificados são inventados. Rodar:  pnpm test:file src/plugins/telinha/core/identity/provas.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import type { Jwks } from "./jwt";
import { type IdentityFailure, verifyPeerIdentity } from "./verify";

interface Provas {
    agora: number;
    jwks: Jwks;
    casos: { nome: string; token: string; quem: string; impressao: string; motivo: string; }[];
}

const provas: Provas = JSON.parse(readFileSync(new URL("../../../../../servidor/testdata/provas.json", import.meta.url), "utf8"));

/** O servidor diz menos que o plugin: cada motivo dele junta alguns dos daqui. */
const MOTIVOS: Record<string, (IdentityFailure | "ok")[]> = {
    "": ["ok"],
    semProva: ["missing"],
    provaVencida: ["expired"],
    relogio: ["not-yet-valid"],
    semChaves: ["unknown-key"],
    provaErrada: ["malformed", "unsupported-alg", "bad-signature", "wrong-issuer", "wrong-audience", "wrong-subject", "fingerprint-mismatch"]
};

describe("provas.json: o plugin e o servidor concordam", () => {
    test("o arquivo tem casos de todos os motivos", () => {
        assert.ok(provas.casos.length >= 30);
        const faltam = Object.keys(MOTIVOS).filter(m => !provas.casos.some(c => c.motivo === m));
        assert.equal(faltam.join(), "");
    });

    for (const caso of provas.casos) {
        test(caso.nome, async () => {
            const r = await verifyPeerIdentity({
                idToken: caso.token, claimedUserId: caso.quem, remoteDtlsFingerprint: `sha-256:${caso.impressao}`, now: provas.agora, jwks: provas.jwks
            });
            const veio = r.ok ? "ok" : r.reason;
            assert.ok(MOTIVOS[caso.motivo]?.includes(veio), `aqui deu ${veio}, e o servidor diz ${caso.motivo || "ok"}`);
            if (r.ok) assert.equal(r.userId, caso.quem);
        });
    }
});
