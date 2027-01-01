// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Com "-http -" o servidor não abre porta para as mensagens: cada pedido é uma linha de JSON na entrada, e a resposta, uma
// na saída. É assim que o PC fala com ele pela mesma sessão de ssh que o ligou (teste/ponte.mjs). Fechou a entrada, acabou.
const semPorta = "-"

// O PC que some da rede não fecha nada: sem nenhuma linha (a ponte manda uma vazia a cada 10 s), o servidor sai sozinho e
// solta a porta do vídeo para a próxima vez.
const prazoSemLinha = 40 * time.Second

const maxLinha = 1 << 20

type pedidoLinha struct {
	K       int    `json:"k"` // liga a resposta ao pedido; 0 não é pedido
	Metodo  string `json:"metodo"`
	Caminho string `json:"caminho"`
	Token   string `json:"token"`
	Corpo   string `json:"corpo"`
}

type respostaLinha struct {
	K      int    `json:"k"`
	Status int    `json:"status"`
	Corpo  string `json:"corpo"`

	cabecalho http.Header
	buf       bytes.Buffer
}

func (r *respostaLinha) Header() http.Header         { return r.cabecalho }
func (r *respostaLinha) Write(b []byte) (int, error) { return r.buf.Write(b) }
func (r *respostaLinha) WriteHeader(status int)      { r.Status = status }

func atendeLinhas(entrada io.Reader, saida io.Writer, trata http.Handler, semLinha time.Duration) error {
	fim := make(chan error, 2)
	sumiu := time.AfterFunc(semLinha, func() { fim <- errors.New("o PC que ligou o servidor sumiu") })
	defer sumiu.Stop()
	var mu sync.Mutex
	go func() {
		linhas := bufio.NewScanner(entrada)
		linhas.Buffer(nil, maxLinha)
		for linhas.Scan() {
			sumiu.Reset(semLinha)
			var p pedidoLinha
			if json.Unmarshal(linhas.Bytes(), &p) != nil || p.K == 0 {
				continue
			}
			go func() { // um pedido demorado (entrar) não segura o sinal de vida
				r := respostaLinha{K: p.K, Status: http.StatusOK, cabecalho: http.Header{}}
				if pedido, err := http.NewRequest(p.Metodo, p.Caminho, strings.NewReader(p.Corpo)); err != nil {
					r.Status = http.StatusBadRequest
				} else {
					pedido.Header.Set("Authorization", "Bearer "+p.Token)
					pedido.Header.Set("Content-Type", "application/json")
					trata.ServeHTTP(&r, pedido)
				}
				r.Corpo = r.buf.String()
				b, _ := json.Marshal(&r)
				mu.Lock()
				defer mu.Unlock()
				_, _ = saida.Write(append(b, '\n'))
			}()
		}
		fim <- linhas.Err()
	}()
	return <-fim
}
