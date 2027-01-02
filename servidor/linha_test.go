// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// porLinha liga um servidor de verdade pelas linhas: escreve pedidos em `manda` e lê respostas em `chega`.
func porLinha(t *testing.T, trata http.Handler, semLinha time.Duration) (manda *io.PipeWriter, chega *bufio.Scanner, fim chan error) {
	t.Helper()
	le, manda := io.Pipe()
	saiu, esc := io.Pipe()
	fim = make(chan error, 1)
	go func() {
		err := atendeLinhas(le, esc, trata, semLinha)
		_ = esc.Close()
		fim <- err
	}()
	t.Cleanup(func() { _, _ = manda.Close(), saiu.Close() })
	return manda, bufio.NewScanner(saiu), fim
}

func TestLinhas(t *testing.T) {
	t.Parallel()
	s, _ := sobe(t, nil)
	manda, chega, fim := porLinha(t, s.rotas(), 5*time.Second)
	pede := func(k int, token, corpo string) respostaLinha {
		t.Helper()
		b, _ := json.Marshal(pedidoLinha{K: k, Metodo: "POST", Caminho: "/mensagem", Token: token, Corpo: corpo})
		_, _ = fmt.Fprintf(manda, "%s\n", b)
		var r respostaLinha
		if !chega.Scan() || json.Unmarshal(chega.Bytes(), &r) != nil || r.K != k {
			t.Fatalf("resposta ao %d: %q", k, chega.Text())
		}
		return r
	}
	if r := pede(7, tokenTeste, `{"v":1,"n":3,"op":"estado"}`); r.Status != 200 || !strings.Contains(r.Corpo, `"n":3`) {
		t.Errorf("%+v", r)
	}
	if r := pede(8, "outro token qualquer", `{"v":1,"n":4,"op":"estado"}`); r.Status != 401 {
		t.Errorf("token errado: %+v", r)
	}
	// linha vazia, lixo e caminho torto não derrubam nem confundem a resposta seguinte
	_, _ = io.WriteString(manda, "\n{lixo\n{\"k\":9,\"metodo\":\"PO ST\",\"caminho\":\"/\"}\n")
	var r respostaLinha
	if !chega.Scan() || json.Unmarshal(chega.Bytes(), &r) != nil || r.K != 9 || r.Status != 400 {
		t.Errorf("pedido torto: %q", chega.Text())
	}
	_ = manda.Close()
	if err := <-fim; err != nil {
		t.Errorf("a entrada fechou, e isso é o fim normal: %v", err)
	}
}

// Um pedido demorado não segura os outros: sem isso, um amigo entrando pararia o sinal de vida da live.
func TestLinhasNaoEsperamAMaisLenta(t *testing.T) {
	t.Parallel()
	solta := make(chan struct{})
	manda, chega, _ := porLinha(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/lento" {
			<-solta
		}
		_, _ = io.WriteString(w, r.URL.Path)
	}), 5*time.Second)
	_, _ = io.WriteString(manda, `{"k":1,"metodo":"GET","caminho":"/lento"}`+"\n"+`{"k":2,"metodo":"GET","caminho":"/rapido"}`+"\n")
	for _, quer := range []string{"/rapido", "/lento"} {
		if !chega.Scan() || !strings.Contains(chega.Text(), quer) {
			t.Fatalf("veio %q, esperado %s", chega.Text(), quer)
		}
		if quer == "/rapido" {
			close(solta)
		}
	}
}

// O PC que sumiu da rede não fecha a entrada: o servidor tem de sair sozinho, e não sair enquanto chegam linhas vazias.
func TestLinhasSemNinguem(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) { // com o relógio de verdade, um PC ocupado atrasa as linhas e o servidor sai com razão
		manda, _, fim := porLinha(t, http.NotFoundHandler(), prazoSemLinha)
		for range 8 {
			_, _ = io.WriteString(manda, "\n")
			select {
			case err := <-fim:
				t.Fatal("saiu com o PC vivo:", err)
			case <-time.After(prazoSemLinha - time.Second):
			}
		}
		select {
		case err := <-fim:
			if err == nil {
				t.Error("devia dizer por que saiu")
			}
		case <-time.After(2 * time.Second):
			t.Error("continuou sem ninguém do outro lado")
		}
	})
}
