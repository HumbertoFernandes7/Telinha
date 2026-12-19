/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Página do plugin: a placa de vídeo que travou com H.264 neste PC (core/stuckEncoder.ts). Só aparece com o travamento
// lembrado: a linha "A placa de vídeo travou com H.264 neste PC em 31/10; o H.264 dela está desligado. ..." e o botão
// que esquece o travamento para o automático tentar o H.264 da placa de novo. Também aparece com o AV1 salvo como "offHw" (o Chromium
// trocou a placa pelo software): a linha diz que o AV1 saiu da placa e o mesmo botão o esquece (forgetStuckEncoder). E com
// o H.265 que travou, quando ele vale (h265StuckRecord): o mesmo botão testa ele de novo, e só um ok do teste o esquece.

import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { dualGpuParagraphs } from "@plugins/telinha/core/gpuAdapters";
import { av1ProbeRecord, dualGpuTip, environment, forgetStuckEncoder, h265StuckRecord, type RetryOutcome, shortDate, stuckLine, stuckRecord } from "@plugins/telinha/core/stuckEncoder";
import { settings } from "@plugins/telinha/settings";
import { showToast, useEffect, useState } from "@webpack/common";

/** O aviso depois do botao, conforme o que ele fez (core/stuckEncoder.ts → forgetStuckEncoder). */
const RETRY_TOAST: Record<RetryOutcome, string> = {
    testing: "Pronto: testando a placa de vídeo agora. Se ela não travar no teste, a próxima pessoa que assistir recebe o H.264 dela.",
    // o botao com a linha do H.265: a sonda do H.264 roda de novo antes (o botao esquece os resultados dela tambem)
    testingH265: "Pronto: testando a placa de vídeo agora, primeiro o H.264 e depois o H.265. Só volta o que passar no teste, a partir da próxima pessoa que assistir.",
    restart: "Pronto: a placa de vídeo é testada de novo quando você reiniciar o Discord.",
    now: "Pronto: a próxima pessoa que assistir recebe o H.264 da placa de vídeo de novo.",
    h265Now: "Pronto: este Discord não oferece H.264, então o Telinha está testando o H.265 da placa de vídeo agora. Se ele passar, a próxima pessoa que assistir recebe o H.265 dela.",
    h265Later: "Pronto: este Discord não oferece H.264. A transmissão no ar continua como está, e o Telinha testa o H.265 da placa de vídeo de novo quando ela acabar."
};

export function StuckEncoderSection() {
    // re-renderiza quando o registro muda (o botao, ou um travamento novo com a pagina aberta)
    settings.withPrivateSettings<{ stuckHwH264?: unknown; hwH265Probe?: unknown; hwAv1Probe?: unknown; }>().use(["stuckHwH264", "hwH265Probe", "hwAv1Probe"]);
    // a lista de placas chega junto com o ambiente (lido uma vez por sessao): re-renderiza quando ele chega
    const [, setVersion] = useState(0);
    useEffect(() => {
        let alive = true;
        void environment().then(() => {
            if (alive) setVersion(v => v + 1);
        });
        return () => {
            alive = false;
        };
    }, []);
    const record = stuckRecord();
    const tip = record ? dualGpuTip() : null;
    // o AV1 que saiu da placa (offHw): o botao tambem o esquece; so o "travou" de verdade fica
    const av1 = av1ProbeRecord();
    const av1Off = av1?.verdict === "offHw" ? av1 : null;
    // o H.265 que travou (num Discord sem H.264, o unico formato pela placa): o botao testa ele de novo
    const h265 = h265StuckRecord();
    if (!record && !h265 && !av1Off) return null;

    const retry = () => {
        showToast({ text: RETRY_TOAST[forgetStuckEncoder()], variant: "success" });
    };

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
            {record && <Paragraph>{stuckLine(record)}</Paragraph>}
            {tip && dualGpuParagraphs(tip, { pinned: settings.store.codec === "h264" }).map(paragraph => <Paragraph key={paragraph}>{paragraph}</Paragraph>)}
            {h265 && <Paragraph>{`O H.265 da placa de vídeo travou neste PC em ${shortDate(h265.at)}; ele fica desligado até passar num teste (botão abaixo).`}</Paragraph>}
            {av1Off && <Paragraph>{`O AV1 saiu da placa de vídeo neste PC em ${shortDate(av1Off.at)}; ele fica desligado até você tentar de novo.`}</Paragraph>}
            <Button size="small" variant="secondary" onClick={retry}>
                Tentar a placa de vídeo de novo
            </Button>
        </div>
    );
}
