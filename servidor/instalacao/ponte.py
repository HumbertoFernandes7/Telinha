#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""O outro lado da teste/ponte.mjs quando o servidor já roda como serviço: leva cada linha que chega pela sessão de ssh a
http://127.0.0.1:8787 e devolve a resposta. Fechar a sessão fecha só a ponte; o servidor continua ligado."""
import http.client
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

PORTA = 8787
PRAZO_S = 15
MAX_RESPOSTA = 1 << 20  # a ponte roda fora do limite de memória do serviço
SEM_LINHA_S = 40  # a ponte do PC manda uma linha vazia a cada 10 s
saida = threading.Lock()
ultima = time.monotonic()


def pede(metodo, caminho, token="", corpo=""):
    c = http.client.HTTPConnection("127.0.0.1", PORTA, timeout=PRAZO_S)
    try:
        c.request(metodo, caminho, corpo.encode() if corpo else None,
                  {"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        r = c.getresponse()
        corpo = r.read(MAX_RESPOSTA + 1)
        if len(corpo) > MAX_RESPOSTA:
            raise ValueError("resposta grande demais")
        return r.status, corpo.decode("utf-8", "replace")
    finally:
        c.close()


def leva(p):
    try:
        status, corpo = pede(p["metodo"], p["caminho"], p.get("token", ""), p.get("corpo", ""))
    except (OSError, http.client.HTTPException, ValueError):
        status, corpo = 502, ""  # o servidor está reiniciando: o Telinha tenta de novo
    with saida:
        print(json.dumps({"k": p["k"], "status": status, "corpo": corpo}), flush=True)


def vigia():
    while time.monotonic() - ultima < SEM_LINHA_S:
        time.sleep(1)
    os._exit(1)  # o PC sumiu sem fechar a sessão


def main():
    global ultima
    for _ in range(20):
        try:
            pede("GET", "/estado")
            break
        except (OSError, ValueError, http.client.HTTPException):
            time.sleep(1)
    else:
        sys.exit("o servidor da live não respondeu no aparelho (systemctl status telinha-servidor)")
    print("modo de teste: ponte para o servidor que já está ligado", file=sys.stderr, flush=True)
    threading.Thread(target=vigia, daemon=True).start()
    with ThreadPoolExecutor(8) as fila:
        for linha in sys.stdin:
            ultima = time.monotonic()
            try:
                p = json.loads(linha)
                p["k"], p["metodo"], p["caminho"]
            except (ValueError, KeyError, TypeError):
                continue
            fila.submit(leva, p)


if __name__ == "__main__":
    main()
