/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// O codigo do Worker que completa o tamanho dos quadros (core/evenTrack.ts), como texto: roda num Worker de blob: (ou
// data:, se o CSP recusar), sem import. JavaScript puro de proposito (o esbuild do Vencord nao passa por aqui).
//
// Protocolo (main → worker):
//   { op: "run", readable, writable, multiple, min, settle } → transfere o readable do MediaStreamTrackProcessor (a captura) e o
//                                                  writable do MediaStreamTrackGenerator (o que vai para os envios);
//                                                  multiple = N, de que os lados que saem sao multiplos (evenTrack.ts);
//                                                  min = o menor lado que sai (levels.minSide, multiplo de N);
//                                                  settle = ms com o tamanho novo parado antes de ele valer (abaixo)
//   { op: "stats" }                              → { type: "stats", ... } (contadores acumulados e o tamanho atual)
//   { op: "stop" }                               → solta tudo e fecha o writable
// Worker → main, alem das respostas: { type: "hello" } ou { type: "failed", error } ao carregar (tem ou nao canvas 2D),
// { type: "running" } quando a leitura ja e do Worker (o main espera por ela: evenTrack.ts → startEvenTrack),
// { type: "size", source, out } quando o tamanho de saida muda (antes de o quadro sair), { type: "ended", error? } se a
// leitura acabou sem o main pedir e { type: "failed", error } depois de FAIL_LIMIT falhas seguidas.
//
// Por quadro: largura e altura ja multiplas de N e a partir do minimo → o MESMO quadro segue, sem copia. Senao, canvas 2D
// opaco no proximo multiplo de N (ou no minimo), a imagem 1:1 no meio e a sobra (1 a N-1 px por medida, mais numa janela
// abaixo do minimo) preta e dividida entre os lados, com o mesmo timestamp. A posicao e sempre par (1219x800 em 1224x804: 2 px
// a esquerda e 3 a direita): em 4:2:0 a cor vale para cada 2x2 pixels, e assim os pares sao os mesmos da imagem sem deslocar.
// Tamanho novo so vale depois de ficar parado por `settle` ms (evenTrack.SIZE_SETTLE_MS): arrastar a borda da janela da uns 30
// tamanhos por segundo, e cada um e um encoder novo em cada envio (addon/PAYLOAD.md, KeepEncoderInstanceOnRelease). Ate la a
// imagem sai no tamanho de antes: no meio, 1:1 se couber, senao reduzida ate caber.
// Nenhum quadro fica guardado para reenviar: o clone de um intacto prenderia uma textura do pool da captura (sao poucas, e o
// Windows reescreve nelas). A imagem de quem entra com a tela parada vem do refreshHolder (evenTrack.ts).
//
// SEGURANCA: um quadro fora do multiplo de N pode chegar impar ao encoder H.265 da placa (com ou sem a reducao de
// resolucao, levels.scaleFamily), o que derruba o Discord de quem transmite; um abaixo do minimo trava o decodificador de
// quem assiste para sempre (levels.MIN_ENCODED_SIDE). Por isso tudo sai por emit(), que confere o tamanho, e um quadro que
// nao deu para completar e DESCARTADO e contado, nunca vai o original (o contrario do captureCopyWorker.ts, que deixa o
// original passar). Falhando sempre, para de emitir e avisa.
export const EVEN_WORKER_SOURCE = String.raw`"use strict";
var FAIL_LIMIT = 30;
var N = 0, MIN = 0, SETTLE = 0; // o multiplo, o menor lado e a espera, do "run"; com N = 0 nenhum quadro passa
var size = null, coming = null, since = 0; // o tamanho que sai; o que a captura pede agora, se for outro, e desde quando
var canvas = null, ctx = null, barsFor = "";
var reader = null, writer = null, stopped = false, fails = 0;
var writing = false, waiting = null;
var source = null, out = null;
var st = { frames: 0, intact: 0, painted: 0, written: 0, dropped: 0, failed: 0, rejected: 0, paintMs: 0, paintMax: 0 };
function post(type, data) { var m = data || {}; m.type = type; self.postMessage(m); }
function describe(e) { return e && e.name ? e.name + ": " + e.message : String(e); }

function open() {
  canvas = new OffscreenCanvas(4, 4);
  ctx = canvas.getContext("2d", { alpha: false });
  barsFor = "";
  if (!ctx) throw new Error("sem contexto 2d");
}

// a medida e o displayWidth/displayHeight, a do laboratorio (nos 6429 tamanhos vistos, igual ao codedWidth e ao
// visibleRect). Para seguir intacto ou sair, os tres tem que ser multiplos de N e ter pelo menos MIN: o encoder da placa le a
// textura inteira (codedWidth), nao so a parte visivel. Com N = 0, x % 0 e NaN: recusado
function fits(f) {
  var v = f.visibleRect;
  return !!v && [f.displayWidth, f.displayHeight, f.codedWidth, f.codedHeight, v.width, v.height].every(function (s) { return s % N === 0 && s >= MIN; });
}

// o tamanho que o quadro pede: cada lado no proximo multiplo de N, a partir do minimo
function wanted(f) { return { width: Math.max(Math.ceil(f.displayWidth / N) * N, MIN), height: Math.max(Math.ceil(f.displayHeight / N) * N, MIN) }; }
function same(a, b) { return !!a && a.width === b.width && a.height === b.height; }
function settle(want) {
  if (!size || same(size, want)) { size = want; coming = null; return; }
  var now = performance.now();
  if (!same(coming, want)) { coming = want; since = now; }
  if (now - since >= SETTLE) { size = want; coming = null; }
}

function paint(f) {
  // janela maior que o maximo pedido: a textura (visibleRect) vem inteira e so o displayWidth/Height diminui. Ai o drawImage
  // reduz, e sem suavizacao a imagem sai serrilhada; em 1:1 ela fica desligada (so borraria)
  var w = f.displayWidth, h = f.displayHeight, W = size.width, H = size.height;
  // a janela cresceu e o tamanho novo ainda nao vale: reduz ate caber
  var k = Math.min(W / w, H / h);
  if (k < 1) { w = Math.max(Math.floor(w * k), 1); h = Math.max(Math.floor(h * k), 1); }
  var key = w + "x" + h, v = f.visibleRect, smooth = v.width !== w || v.height !== h;
  // no meio: metade da sobra, para baixo ate par (a sobra de 1 a 3 fica toda a direita ou embaixo)
  var x = Math.floor((W - w) / 4) * 2, y = Math.floor((H - h) / 4) * 2;
  if (!canvas) open();
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; barsFor = ""; }
  // dois tamanhos podem dar o mesmo canvas (1219 e 1217 → 1224), que nao se limpa sozinho: o preto cobre tudo a cada mudanca
  if (barsFor !== key) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H); barsFor = key; }
  ctx.imageSmoothingEnabled = smooth;
  ctx.drawImage(f, x, y, w, h);
  // com o contexto perdido, o drawImage nao desenha nada e nao da erro
  if (ctx.isContextLost()) throw new Error("o canvas perdeu a placa de vídeo");
  var opts = { timestamp: f.timestamp, alpha: "discard" };
  if (f.duration != null) opts.duration = f.duration;
  return new VideoFrame(canvas, opts);
}

// a UNICA saida do Worker (quadro intacto ou pintado): fora do multiplo de N ou abaixo do minimo nao passa. false = recusado (fechado).
// No maximo uma escrita em andamento no gerador e um quadro esperando: o mais novo toma o lugar dele
function emit(f, from) {
  if (stopped || !fits(f)) { f.close(); return false; }
  if (writing) { if (waiting) { waiting.f.close(); st.dropped++; } waiting = { f: f, from: from }; return true; }
  writing = true;
  if (!out || out.width !== f.displayWidth || out.height !== f.displayHeight) {
    out = { width: f.displayWidth, height: f.displayHeight };
    post("size", { source: from, out: out });
  }
  writer.write(f).then(function () { st.written++; f.close(); next(); }, function () { st.rejected++; f.close(); next(); });
  return true;
}
function next() {
  writing = false;
  var w = waiting; waiting = null;
  if (w) emit(w.f, w.from);
}

function take(frame) {
  st.frames++;
  source = { width: frame.displayWidth, height: frame.displayHeight };
  settle(wanted(frame));
  if (fits(frame) && same(size, source)) { st.intact++; fails = 0; emit(frame, source); return; }
  var t0 = performance.now(), done = null, why = "o quadro pintado saiu com o tamanho errado";
  try { done = paint(frame); } catch (e) { why = describe(e); }
  frame.close();
  var ms = performance.now() - t0;
  if (!done || !emit(done, source)) { failed(why); return; }
  st.painted++; st.paintMs += ms; if (ms > st.paintMax) st.paintMax = ms;
  fails = 0;
}
// nao deu para completar: o quadro ja foi descartado. O proximo comeca com um canvas novo (o contexto pode ter se perdido)
function failed(why) {
  st.failed++;
  canvas = ctx = null;
  if (++fails < FAIL_LIMIT) return;
  post("failed", { error: fails + " quadros seguidos sem dar para completar o tamanho (" + why + ")" });
  finish();
}

async function loop() {
  var error = null;
  while (!stopped) {
    var r;
    try { r = await reader.read(); } catch (e) { error = describe(e); break; }
    if (r.done || stopped) { if (r.value) r.value.close(); break; }
    take(r.value);
  }
  if (!stopped) post("ended", error ? { error: error } : {});
  finish();
}

function finish() {
  if (stopped) return;
  stopped = true;
  if (waiting) { waiting.f.close(); waiting = null; }
  if (reader) reader.cancel().catch(function () { });
  if (writer) writer.close().catch(function () { });
}

self.onmessage = function (e) {
  var d = e.data || {};
  if (d.op === "run") {
    N = d.multiple; MIN = d.min; SETTLE = d.settle || 0;
    reader = d.readable.getReader();
    writer = d.writable.getWriter();
    loop();
    post("running");
  } else if (d.op === "stats") {
    var s = {}; for (var k in st) s[k] = st[k];
    s.source = source; s.out = out;
    post("stats", s);
  } else if (d.op === "stop") {
    finish();
  }
};
try { open(); post("hello"); } catch (e) { post("failed", { error: "canvas 2D: " + describe(e) }); }
`;
