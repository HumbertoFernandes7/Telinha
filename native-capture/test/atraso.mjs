// Atraso real: da hora em que a janela de teste desenha ate o video pronto sair do programa. USA A PLACA DE VIDEO.
//     node atraso.mjs <nome> live|ffmpeg <segundos> "<opcoes do test-window>" ["<opcoes a mais do telinha-live>"]
//     python analisa.py atraso <nome>...
// O video sai por um pipe com a hora de chegada de cada pedaco; grava <nome>.h265 e <nome>.json na pasta atual.
import { execSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const [, , name, target, seconds, windowArgs, extra = ""] = process.argv;
if (execSync("tasklist").toString("latin1").includes("League of Legends.exe")) throw new Error("LoL aberto: parei");
const bin = fileURLToPath(new URL("../bin/", import.meta.url));
const words = text => text.split(" ").filter(Boolean);

const pipe = `\\\\.\\pipe\\telinha-teste-${process.pid}`;
const chunks = [];
let end = 0;
const server = createServer(socket => socket.on("error", () => { }).on("data", data => {
    end += data.length;
    chunks.push({ ms: Number(process.hrtime.bigint() / 1000n) / 1000, end, data });
}));
await new Promise(done => server.listen(pipe, done));

const window = spawn(`${bin}test-window.exe`, [...words(windowArgs), "--seconds", String(Number(seconds) + 4)], { windowsHide: true });
const hwnd = await new Promise(done => window.stdout.once("data", data => done(JSON.parse(String(data)).hwnd)));
await new Promise(done => setTimeout(done, 700));

const program = target === "live"
    ? spawn(`${bin}telinha-live.exe`, ["--source", `window:${hwnd}`, "--kbps", "15000", "--seconds", seconds, "--stats", "--out", pipe, ...words(extra)], { windowsHide: true })
    : spawn("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error",
        "-filter_complex", `gfxcapture=hwnd=${hwnd}:max_framerate=60:width=1920:height=1080:resize_mode=scale_aspect`, "-an",
        ...words("-c:v hevc_nvenc -preset p1 -tune ull -rc cbr -b:v 15000k -maxrate 15000k -bufsize 1500k -bf 0 -g 36000 -zerolatency 1 -delay 0 -fps_mode passthrough"),
        "-t", seconds, "-flush_packets", "1", "-f", "hevc", "-y", pipe], { windowsHide: true });
let output = "";
program.stdout.on("data", data => { output += data; });
program.stderr.on("data", data => { output += data; });
await new Promise(done => program.once("close", done));
window.kill();
server.close();
writeFileSync(`${name}.h265`, Buffer.concat(chunks.map(c => c.data)));
writeFileSync(`${name}.json`, JSON.stringify(chunks.map(c => [c.ms, c.end])));
console.log(output.split("\n").filter(line => /"end"|rror/.test(line)).join("\n"));
process.exit(0);
