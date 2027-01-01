// SPDX-License-Identifier: GPL-3.0-or-later
// Quem transmite, no teste do caminho, sem o Discord: abre o programa (prova.exe, que manda um vídeo gravado, ou o
// telinha-live.exe, que captura), faz o "iniciar" e o "connect", e responde a oferta que o amigo colar (assistir.html).
//
//   node caminho.mjs --token-arquivo token --video video.h265
//   node caminho.mjs --token-arquivo token --programa ..\..\native-capture\bin\telinha-live.exe --fonte window:<HWND>
//
// Outras: --servidor http://127.0.0.1:8787  --largura 1920  --altura 1080  --fps 60  --kbps 12000
// O token vem do arquivo ou de TELINHA_TOKEN; ele, as chaves e os endereços nunca aparecem na tela.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const { values: op } = parseArgs({
    options: {
        servidor: { type: "string", default: "http://127.0.0.1:8787" },
        "token-arquivo": { type: "string" },
        programa: { type: "string", default: fileURLToPath(new URL("../../native-capture/bin/prova.exe", import.meta.url)) },
        video: { type: "string" },
        fonte: { type: "string" },
        largura: { type: "string", default: "1920" },
        altura: { type: "string", default: "1080" },
        fps: { type: "string", default: "60" },
        kbps: { type: "string", default: "12000" }
    }
});

const token = process.env.TELINHA_TOKEN || (op["token-arquivo"] && readFileSync(op["token-arquivo"], "utf8").trim());
delete process.env.TELINHA_TOKEN; // o programa não precisa dele
const gravado = basename(op.programa).toLowerCase().startsWith("prova");
if (!token || !(gravado ? op.video : op.fonte)) {
    console.error(`Falta ${token ? gravado ? "--video <arquivo.h265>" : "--fonte window:<HWND> ou screen@x,y" : "o token (--token-arquivo ou TELINHA_TOKEN)"}.`);
    process.exit(2);
}

const programa = spawn(op.programa, gravado
    ? [op.video, "--fps", op.fps, "--kbps", op.kbps]
    : ["--source", op.fonte, "--max-height", op.altura, "--fps", op.fps, "--kbps", op.kbps, "--stats", "--server", "--parent", String(process.pid)],
{ stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
const comando = cmd => programa.stdin.writable && programa.stdin.write(JSON.stringify(cmd) + "\n");

let n = 0;
async function pede(oque, campos) {
    const r = await fetch(op.servidor + "/mensagem", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ v: 1, n: ++n, op: oque, ...campos }),
        signal: AbortSignal.timeout(oque === "entrar" ? 8000 : 3000)
    });
    if (!r.ok) throw new Error(`${oque}: o servidor respondeu ${r.status}`);
    const resposta = await r.json();
    for (const a of resposta.avisos ?? []) {
        console.log("aviso:", a.que, a.motivo ?? "", a.amigo ?? "");
        if (a.que === "encerrada") termina("o servidor encerrou a live");
    }
    if (resposta.op === "erro") throw new Error(`${oque}: ${resposta.motivo}`);
    return resposta;
}

let acabou = false, sinal;
async function termina(porque, codigo = 0) {
    if (acabou) return;
    acabou = true;
    clearInterval(sinal);
    console.log("fim:", porque);
    await pede("encerrar").catch(() => { });
    comando({ cmd: "stop" });
    programa.stdin.end();
    setTimeout(() => { programa.kill(); process.exit(codigo); }, 800).unref();
    process.stdin.destroy();
    process.exitCode = codigo;
}

programa.stdin.on("error", () => { });
programa.on("error", e => termina("o programa não abriu: " + e.code, 1));
programa.on("close", codigo => termina(`o programa saiu (código ${codigo})`, codigo ? 1 : 0));
process.on("SIGINT", () => termina("interrompido"));

let tamanho = { w: Number(op.largura), h: Number(op.altura) }, segundos = 0;
createInterface({ input: programa.stdout }).on("line", async linha => {
    let ev;
    try {
        ev = JSON.parse(linha);
    } catch {
        return;
    }
    if (ev.ev === "ready" && ev.w) tamanho = { w: ev.w, h: ev.h };
    else if (ev.ev === "routes") comeca(ev.list.split(",")).catch(e => termina(e.message, 1));
    else if (ev.ev === "net") console.log("rede:", ev.state);
    else if (ev.ev === "error") console.log("programa:", ev.stage, ev.text);
    else if (ev.ev === "end") console.log("programa: fim,", ev.reason);
    else if (ev.ev === "stats" && ev.t !== undefined && segundos++ % 5 === 0) {
        console.log(`programa: ${ev.encoded ?? "-"} imagens, ${ev.kbps ?? "-"} kbps, perda ${ev.loss ?? "-"}%, RTT ${ev.rtt ?? "-"} ms, ${ev.viewers ?? 0} assistindo`);
    }
});

async function comeca(rotas) {
    const p = await pede("iniciar", {
        live: randomBytes(8).toString("hex"), largura: tamanho.w, altura: tamanho.h,
        fps: Number(op.fps), kbps: Number(op.kbps), rotas, retoma: false
    });
    comando({ cmd: "connect", sid: p.sid, up: p.sobe, down: p.desce, upsalt: p.salSobe, downsalt: p.salDesce, routes: p.rotas.join(",") });
    let falhou = false;
    sinal = setInterval(() => pede("estado").then(() => { falhou = false; }, e => {
        if (!falhou) console.log(e.message);
        falhou = true;
    }), 2000);
    console.log("live no ar. Cole a oferta do amigo (TL-OFERTA:...) e dê Enter. \"tirar <amigo>\" expulsa.");
}

createInterface({ input: process.stdin }).on("line", async linha => {
    const texto = linha.trim();
    try {
        if (texto.startsWith("TL-OFERTA:")) {
            const { amigo, sdp } = JSON.parse(inflateRawSync(Buffer.from(texto.slice("TL-OFERTA:".length), "base64"), { maxOutputLength: 64 << 10 }));
            const r = await pede("entrar", { amigo, oferta: sdp });
            console.log(`resposta para ${amigo}, mande de volta:\nTL-RESPOSTA:${deflateRawSync(r.resposta).toString("base64")}`);
        } else if (texto.startsWith("tirar ")) {
            await pede("tirar", { amigo: texto.slice(6).trim() });
        } else if (texto) {
            console.log("Não entendi. Cole a linha inteira, que começa com TL-OFERTA:");
        }
    } catch (e) {
        console.log("não deu:", e.message);
    }
});
