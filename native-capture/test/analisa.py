# Le os videos da janela de teste (numero e hora do quadro escritos no topo). So processador: o ffmpeg decodifica por software.
#     python analisa.py atraso <nome>...            <nome>.h265 + <nome>.json do atraso.mjs: atraso, ritmo e atraso por segundo
#     python analisa.py seq <video>...              quadros da janela que faltaram, repetiram ou voltaram, e o ultimo
#     python analisa.py psnr <referencia> <video>...  qualidade contra uma gravacao da mesma cena em taxa alta (--kbps 100000)
# Precisa de python com numpy, ffmpeg e ffprobe.
import json
import re
import subprocess
import sys

import numpy as np

BITS_W = 800  # a faixa com os blocos; cortar so ela serve para qualquer tamanho de video


def size_of(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", path], capture_output=True, text=True).stdout
    return tuple(int(n) for n in out.strip().split("\n")[0].split(",")[:2])


def frames(path, w, h, crop=False):
    command = ["ffmpeg", "-v", "error", "-i", path, *(["-vf", f"crop={w}:{h}:0:0"] if crop else []), "-fps_mode", "passthrough", "-pix_fmt", "gray", "-f", "rawvideo", "-"]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p:
        while len(data := p.stdout.read(w * h)) == w * h:
            yield np.frombuffer(data, np.uint8).reshape(h, w)
        p.kill()


def stamp(luma):
    """(hora em 0,1 ms, numero do quadro), ou None se o topo nao esta legivel (imagem reduzida ou deslocada)."""
    c = luma[8, 8:BITS_W:16]
    if c[0] < 150 or c[1] > 100:
        return None
    on = [int(v > 126) for v in c]
    return sum(b << i for i, b in enumerate(on[2:34])), sum(b << i for i, b in enumerate(on[34:50]))


def stamps(path):
    return [stamp(y) for y in frames(path, BITS_W, 16, crop=True)]


def frame_ends(data):
    """Ultimo byte de cada quadro: o anterior ao cabecalho ou a primeira fatia que vem depois de uma fatia."""
    ends, picture = [], False
    for m in re.finditer(b"\x00\x00\x01", data):
        kind = data[m.start() + 3] >> 1 & 63
        starts = 32 <= kind < 40 or (kind < 32 and data[m.start() + 5] & 0x80)
        if picture and starts:
            ends.append(m.start() - 1)
            picture = False
        picture |= kind < 32
    return np.array([*ends, len(data) - 1])


def delay(name, skip=60):
    data = open(name + ".h265", "rb").read()
    chunks = np.array(json.load(open(name + ".json")))
    when = chunks[np.searchsorted(chunks[:, 1], frame_ends(data), side="right"), 0]
    read = [(t, *s) for t, s in zip(when, stamps(name + ".h265")) if s]
    t = np.array([r[0] for r in read])
    late = np.array([(r[0] * 10 - r[1]) % 2**32 / 10 for r in read])
    lost = int((np.diff([r[2] for r in read[skip:]]) - 1).clip(0).sum())
    a, gap = late[skip:], np.diff(t[skip:])   # o comeco (abrir o codificador) fica de fora
    print(f"{name}: {len(a)} quadros | atraso medio {a.mean():.1f} p50 {np.median(a):.1f} p95 {np.percentile(a, 95):.1f} max {a.max():.1f} ms"
          f" | entre saidas p50 {np.median(gap):.1f} p95 {np.percentile(gap, 95):.1f} p99 {np.percentile(gap, 99):.1f} max {gap.max():.1f} ms"
          f" | perto de 31 ms {100 * ((gap > 30) & (gap < 33)).mean():.1f}% | quadros da janela pulados {lost}")
    s = (t - t[0]) / 1000
    print("   atraso medio em cada segundo:", " ".join(f"{late[(s >= i) & (s < i + 1)].mean():.1f}" for i in range(int(s[-1]))))


def sequence(path):
    read = stamps(path)
    ids = [s[1] for s in read if s]
    d = np.diff(ids)
    print(f"{path}: {len(read)} quadros, ilegiveis {len(read) - len(ids)}, repetidos {int((d == 0).sum())}, voltou {int((d < 0).sum())},"
          f" pulados {int((d - 1).clip(0).sum())}, maior pulo {int(d.max()) if len(d) else 0}, ultimo {ids[-1] if ids else '-'}")


def quality(reference, paths):
    w, h = size_of(reference)
    wanted = {}
    for y in frames(reference, w, h):
        s = stamp(y)
        if s and s[1] % 8 == 0 and s[1] > 120:
            wanted[s[1]] = y.copy()
        if len(wanted) >= 40:
            break
    for path in paths:
        errors = [((y[16:].astype(np.int32) - wanted[s[1]][16:]) ** 2).mean() for y in frames(path, w, h) if (s := stamp(y)) and s[1] in wanted]
        db = lambda e: 10 * np.log10(65025 / max(e, 1e-9))
        print(f"{path}: {len(errors)} quadros comparados, PSNR do brilho {db(np.mean(errors)):.2f} dB, pior {db(np.max(errors)):.2f}" if errors else f"{path}: nenhum quadro em comum")


mode, *args = sys.argv[1:]
if mode == "atraso":
    for a in args:
        delay(a)
elif mode == "seq":
    for a in args:
        sequence(a)
elif mode == "psnr":
    quality(args[0], args[1:])
else:
    sys.exit("modo: atraso, seq ou psnr")
