// SPDX-License-Identifier: GPL-3.0-or-later

// Ponte do teste: o Telinha deste PC fala com http://127.0.0.1:8787, e a ponte leva cada pedido ao servidor do outro
// aparelho pela entrada e saida do proprio comando que o liga (ssh ... telinha-servidor -http -). Nenhuma porta fica
// aberta la, e quando a ponte fecha o servidor desliga.
//
//   node ponte.mjs registro.log ssh <opcoes> usuario@aparelho "./ligar.sh"

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const PORTA = 8787;
const MAX_CORPO = 64 * 1024;
const PRAZO_MS = 20_000;
const SINAL_MS = 10_000; // o servidor sai sozinho com 40 s sem nenhuma linha

const [registro, programa, ...args] = process.argv.slice(2);
if (!programa) {
    console.error("uso: node ponte.mjs <registro.log> <programa> [argumentos...]");
    process.exit(2);
}

const log = createWriteStream(registro, { flags: "a" });
const servidor = spawn(programa, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
const esperando = new Map();
let ultimo = 0;
let ligado = false;

const escreve = linha => servidor.stdin.writable && servidor.stdin.write(linha + "\n");

const sai = (codigo, porque) => {
    console.log(porque);
    servidor.kill();
    log.end(() => process.exit(codigo));
};

const web = createServer(async (req, res) => {
    const responde = ({ status, corpo }) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(corpo);
    };
    let corpo = "";
    req.setEncoding("utf8");
    for await (const parte of req) {
        corpo += parte;
        if (corpo.length > MAX_CORPO) return void responde({ status: 413, corpo: "" });
    }
    const k = ++ultimo;
    const prazo = setTimeout(() => {
        esperando.delete(k);
        responde({ status: 504, corpo: "" });
    }, PRAZO_MS);
    esperando.set(k, resposta => {
        clearTimeout(prazo);
        responde(resposta);
    });
    escreve(JSON.stringify({ k, metodo: req.method, caminho: req.url, token: (req.headers.authorization ?? "").replace(/^Bearer /, ""), corpo }));
});

servidor.stdin.on("error", () => { });
servidor.on("error", e => sai(1, `Nao deu para abrir ${programa}: ${e.message}`));
servidor.on("close", codigo => sai(1, `O servidor desligou (codigo ${codigo}).`));
createInterface({ input: servidor.stdout }).on("line", linha => {
    try {
        const resposta = JSON.parse(linha);
        esperando.get(resposta.k)?.(resposta);
        esperando.delete(resposta.k);
    } catch {
        log.write(linha + "\n");
    }
});
createInterface({ input: servidor.stderr }).on("line", linha => {
    log.write(linha + "\n");
    if (ligado) return;
    ligado = linha.includes("modo de teste");
    console.log(ligado ? "LIGADO." : linha);
});
setInterval(escreve, SINAL_MS, "");

web.on("error", e => sai(3, e.code === "EADDRINUSE" ? "Ja existe outra janela destas aberta." : e.message));
web.listen(PORTA, "127.0.0.1");
