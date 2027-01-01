// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"crypto/ecdh"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// servidorDeChaves faz de conta que é o https://discord.com/api/oauth2/keys, com um relógio que o teste adianta.
type servidorDeChaves struct {
	c      *chavesDiscord
	pasta  string
	buscas atomic.Int32
	trata  atomic.Pointer[http.HandlerFunc]

	mu    sync.Mutex
	passa time.Duration
}

func novasChavesDiscord(t *testing.T) *servidorDeChaves {
	t.Helper()
	s := &servidorDeChaves{pasta: t.TempDir()}
	s.fora()
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.buscas.Add(1)
		(*s.trata.Load())(w, r)
	}))
	t.Cleanup(web.Close)
	s.religa(web.URL)
	return s
}

// religa é o servidor desligado e ligado de novo: só sobra o que está no disco.
func (s *servidorDeChaves) religa(url string) {
	s.c = abreChaves(s.pasta, func() time.Time {
		s.mu.Lock()
		defer s.mu.Unlock()
		return time.Now().Add(s.passa)
	})
	s.c.url = url
}

func (s *servidorDeChaves) anda(d time.Duration) { s.mu.Lock(); s.passa += d; s.mu.Unlock() }

func (s *servidorDeChaves) responde(f http.HandlerFunc) { s.trata.Store(&f) }

func (s *servidorDeChaves) fora() {
	s.responde(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "fora do ar", http.StatusBadGateway) })
}

func (s *servidorDeChaves) entrega(ds ...discordFalso) {
	g := chavesGuardadas{}
	for _, d := range ds {
		g.Keys = append(g.Keys, d.jwk())
	}
	b, _ := json.Marshal(campos{"keys": g.Keys})
	s.responde(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(b) })
}

// tem confere quantas chaves saem para a etiqueta, e quantas buscas já foram feitas.
func (s *servidorDeChaves) tem(t *testing.T, oque, kid string, chaves, buscas int) {
	t.Helper()
	if n, b := len(s.c.para(kid)), int(s.buscas.Load()); n != chaves || b != buscas {
		t.Fatalf("%s: %d chaves e %d buscas, esperava %d e %d", oque, n, b, chaves, buscas)
	}
}

func TestChavesTrocadas(t *testing.T) {
	s, k1, k2 := novasChavesDiscord(t), novoDiscord(t, "k1"), novoDiscord(t, "k2")
	s.entrega(k1)
	s.tem(t, "primeira", "k1", 1, 1)
	s.tem(t, "guardada", "k1", 1, 1)
	s.tem(t, "sem etiqueta, todas", "", 1, 1)

	// o Discord troca de chave: a nova entra sozinha, e a que ele tirou do ar sai
	s.entrega(k2)
	s.anda(time.Hour)
	s.tem(t, "a nova", "k2", 1, 2)
	s.tem(t, "a velha saiu", "k1", 0, 2)

	// e a prova assinada pela nova passa do começo ao fim
	c := &conferente{pode: func(string) bool { return true }, chaves: s.c.para, agora: time.Now}
	if id, err := c.confere(k2.prova(idAna, impAna, nil), idAna, impAna, nil); id != idAna || err != nil {
		t.Fatal(id, err)
	}
	_, err := c.confere(k1.prova(idAna, impAna, nil), idAna, impAna, nil)
	quer(t, "assinada pela que saiu", err, errSemChaves)
}

func TestChavesUmaBuscaPorMinuto(t *testing.T) {
	s, k1 := novasChavesDiscord(t), novoDiscord(t, "k1")
	s.entrega(k1)
	s.tem(t, "primeira", "k1", 1, 1)
	for i := range 50 { // etiquetas inventadas por quem não provou nada
		s.tem(t, "inventada", fmt.Sprint("x", i), 0, 1)
	}
	s.anda(entreBuscas - time.Second)
	s.tem(t, "59 s depois", "x", 0, 1)
	s.anda(time.Second)
	s.tem(t, "1 min depois", "x", 0, 2)
	s.tem(t, "a conhecida continua", "k1", 1, 2)
}

func TestChavesDiscordFora(t *testing.T) {
	s, k1 := novasChavesDiscord(t), novoDiscord(t, "k1")
	s.tem(t, "nunca teve", "k1", 0, 1)
	s.tem(t, "falha também conta no minuto", "k1", 0, 1)
	s.entrega(k1)
	s.anda(entreBuscas)
	s.tem(t, "voltou", "k1", 1, 2)

	s.fora()
	s.anda(29 * 24 * time.Hour)
	s.religa(s.c.url)
	s.tem(t, "29 dias, do disco", "k1", 1, 2)
	s.tem(t, "busca que falha não apaga as boas", "k2", 0, 3)
	s.tem(t, "depois da falha", "k1", 1, 3)

	s.anda(2 * 24 * time.Hour)
	s.tem(t, "31 dias, ligado", "k1", 0, 4)
	s.religa(s.c.url)
	s.tem(t, "31 dias, religado", "k1", 0, 5)
	s.entrega(k1)
	s.anda(entreBuscas)
	s.tem(t, "31 dias, com o Discord de volta", "k1", 1, 6)
	s.religa("http://127.0.0.1:1")
	s.tem(t, "a busca nova vale mais 30 dias no disco", "k1", 1, 6)
}

func TestChavesRespostaRuim(t *testing.T) {
	s, k1 := novasChavesDiscord(t), novoDiscord(t, "k1")
	s.entrega(k1)
	s.tem(t, "boas", "k1", 1, 1)
	antes, err := os.ReadFile(s.c.arquivo)
	if err != nil {
		t.Fatal(err)
	}
	diz := func(texto string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(texto)) }
	}
	com := func(muda func(*jwk)) http.HandlerFunc {
		k := novoDiscord(t, "k9").jwk()
		muda(&k)
		b, _ := json.Marshal(campos{"keys": []jwk{k}})
		return diz(string(b))
	}
	cru := func(texto string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			c, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_, _ = c.Write([]byte(texto))
			_ = c.Close()
		}
	}
	outro := httptest.NewServer(com(func(*jwk) {}))
	defer outro.Close()
	buscas := 1
	for nome, trata := range map[string]http.HandlerFunc{
		"página de erro com 200": diz("<html>"), "vazia": diz(""), "sem chaves": diz("{}"), "lista vazia": diz(`{"keys":[]}`),
		"grande demais": diz(strings.Repeat(" ", maxResposta) + `{"keys":[]}`),
		"de cifrar":     com(func(k *jwk) { k.Use = "enc" }), "de outro tipo": com(func(k *jwk) { k.Kty = "EC" }),
		"de outro algoritmo": com(func(k *jwk) { k.Alg = "RS512" }), "curta": com(func(k *jwk) { k.N = k.N[:170] }),
		"módulo ilegível": com(func(k *jwk) { k.N = "*" }), "expoente grande": com(func(k *jwk) { k.E = "AAAAAAAAAAAB" }),
		"nem HTTP é": cru("lixo\r\n\r\n"), "cortada no meio": cru("HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n{"),
		"desvio para outro endereço": func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, outro.URL, http.StatusFound) },
	} {
		s.responde(trata)
		s.anda(entreBuscas)
		buscas++
		s.tem(t, nome, "k9", 0, buscas)
		s.tem(t, nome+": as boas ficam", "k1", 1, buscas)
	}
	if depois, _ := os.ReadFile(s.c.arquivo); !bytes.Equal(antes, depois) {
		t.Fatal("gravou uma resposta ruim")
	}
}

// O arquivo é só um atalho: ruim, o servidor busca de novo e não aproveita nada dele.
func TestChavesArquivoRuim(t *testing.T) {
	s, k1 := novasChavesDiscord(t), novoDiscord(t, "k1")
	s.entrega(k1)
	guarda := func(em time.Time) string {
		b, _ := json.Marshal(chavesGuardadas{Em: em, Keys: []jwk{k1.jwk()}})
		return string(b)
	}
	buscas := 0
	for nome, texto := range map[string]string{
		"lixo": "{", "vazio": "", "sem chaves": `{"em":"2027-01-01T00:00:00Z","keys":[]}`,
		"sem data": guarda(time.Time{}), "de um relógio adiantado": guarda(time.Now().Add(365 * 24 * time.Hour)),
	} {
		poeArquivo(t, s.pasta, arquivoChaves, texto)
		s.religa(s.c.url)
		buscas++
		s.tem(t, nome, "k1", 1, buscas)
	}
	// sem lugar para gravar, valem na memória
	s.pasta = filepath.Join(s.pasta, "não existe")
	s.religa(s.c.url)
	s.tem(t, "sem pasta", "k1", 1, buscas+1)
}

// Uma busca lenta, puxada por uma etiqueta inventada, não segura quem tem uma chave conhecida; e quem precisa da mesma
// chave nova espera a busca que já está no ar.
func TestChavesBuscaLenta(t *testing.T) {
	s, k1, k2 := novasChavesDiscord(t), novoDiscord(t, "k1"), novoDiscord(t, "k2")
	s.entrega(k1)
	s.tem(t, "boas", "k1", 1, 1)
	s.anda(time.Hour)
	s.entrega(k1, k2)
	pronta, solta := *s.trata.Load(), make(chan struct{})
	s.responde(func(w http.ResponseWriter, r *http.Request) { <-solta; pronta(w, r) })
	var todos sync.WaitGroup
	var acharam atomic.Int32
	for range 5 {
		todos.Go(func() { acharam.Add(int32(len(s.c.para("k2")))) })
	}
	espera(t, "a busca começar", 5*time.Second, func() bool { return s.buscas.Load() == 2 })
	veio := make(chan int, 1)
	go func() { veio <- len(s.c.para("k1")) }()
	select {
	case n := <-veio:
		if n != 1 {
			t.Error(n)
		}
	case <-time.After(2 * time.Second):
		t.Error("quem tem chave conhecida ficou esperando a busca")
	}
	close(solta)
	todos.Wait()
	if acharam.Load() != 5 || s.buscas.Load() != 2 {
		t.Fatal(acharam.Load(), s.buscas.Load())
	}
}

func TestEndereco(t *testing.T) {
	// conta feita fora daqui (node): o plugin tem de chegar no mesmo texto
	b := make([]byte, 32)
	for i := range b {
		b[i] = byte(i)
	}
	p, err := ecdh.X25519().NewPublicKey(b)
	if err != nil {
		t.Fatal(err)
	}
	if e := escreveEndereco(p); e != "TL1-AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh-3JM9Z" {
		t.Fatal(e)
	}

	pasta := t.TempDir()
	if _, err = leChave(pasta); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	k, err := novaChave(pasta)
	if err != nil {
		t.Fatal(err)
	}
	if lida, err := leChave(pasta); err != nil || !lida.Equal(k) {
		t.Fatal(err)
	}
	outra, err := novaChave(pasta)
	if lida, err2 := leChave(pasta); err != nil || err2 != nil || !lida.Equal(outra) || outra.Equal(k) {
		t.Fatal(err, err2)
	}
	for _, ruim := range []string{"", "x", "AAAA"} {
		poeArquivo(t, pasta, arquivoChave, ruim)
		if _, err = leChave(pasta); err == nil {
			t.Errorf("leu %q", ruim)
		}
	}
}
