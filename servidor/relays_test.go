// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bufio"
	"context"
	"crypto/rsa"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/net/websocket"
)

// Nenhum teste sai para a internet: os relays são falsos. Quase todos rodam numa bolha do synctest, com as conexões em memória
// e um relógio que só anda quando ninguém tem o que fazer: uma hora de espera não demora nada, e os tempos saem exatos.

// relayFalso confere o que chega como os de verdade e repassa por tipo e tópico. Cada teste troca o que quiser estragar.
type relayFalso struct {
	abre        func(net.Conn)                           // no lugar do WebSocket inteiro
	trata       func(r *relayFalso, c *aberta, m []byte) // no lugar de normal
	manda       func(r *relayFalso, c *aberta, m []byte) // no lugar de mandar o evento uma vez, na hora
	cumprimento string                                   // sai colado na resposta da abertura

	mu        sync.Mutex
	fora      bool
	tentaram  []time.Time // cada vez que o servidor procurou este relay
	abertas   []*aberta
	recusados int
	voltas    map[string][]vinda // o que saiu em cada tópico, e quando
}

type vinda struct {
	em time.Time
	m  string
}

// aberta é uma conexão do servidor, vista do relay.
type aberta struct {
	*websocket.Conn
	cru     *caboRelay
	topico  string
	pedidos int // inscrições que ela já fez
	fechou  time.Time
	pings   atomic.Int64
}

// caboRelay é o lado do relay. Cortado, nada do que ele manda chega, como quando o roteador esquece a conexão.
type caboRelay struct {
	net.Conn
	cortado atomic.Bool
	aoLer   func([]byte)
	cola    bool // a próxima escrita espera a seguinte, e as duas saem juntas
	preso   []byte
	fila    chan []byte // o que o servidor ainda não leu: escrever não espera por ele, como no TCP
	fim     chan struct{}
	fecha   sync.Once
}

func (c *caboRelay) leva() {
	for {
		select {
		case b := <-c.fila:
			if _, err := c.Conn.Write(b); err != nil {
				_ = c.Close()
			}
		case <-c.fim:
			return
		}
	}
}

func (c *caboRelay) Close() error {
	c.fecha.Do(func() { close(c.fim) })
	return c.Conn.Close()
}

func (c *caboRelay) Write(b []byte) (int, error) {
	if c.cortado.Load() {
		return len(b), nil
	}
	if c.cola {
		c.cola, c.preso = false, slices.Clone(b)
		return len(b), nil
	}
	sai := slices.Clone(b)
	if c.preso != nil {
		sai, c.preso = append(c.preso, b...), nil
	}
	select {
	case c.fila <- sai:
		return len(b), nil
	case <-c.fim:
		return 0, net.ErrClosed
	}
}

func (c *caboRelay) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if c.aoLer != nil {
		c.aoLer(b[:n])
	}
	return n, err
}

// tomada deixa o pacote do WebSocket atender uma conexão sem um servidor HTTP em volta.
type tomada struct {
	http.ResponseWriter
	c net.Conn
	b *bufio.ReadWriter
}

func (t tomada) Hijack() (net.Conn, *bufio.ReadWriter, error) { return t.c, t.b, nil }

func (r *relayFalso) atende(c net.Conn) {
	if r.abre != nil {
		r.abre(c)
		return
	}
	a := &aberta{cru: &caboRelay{Conn: c, cola: r.cumprimento != "", fila: make(chan []byte, 4096), fim: make(chan struct{})}}
	defer a.cru.Close()
	go a.cru.leva()
	a.cru.aoLer = func(b []byte) {
		if len(b) == 6 && b[0] == 0x80|websocket.PingFrame { // só o ping tem 6 bytes: sem texto, com a máscara
			a.pings.Add(1)
		}
	}
	b := bufio.NewReader(a.cru)
	q, err := http.ReadRequest(b)
	if err != nil {
		return
	}
	websocket.Server{Handler: func(w *websocket.Conn) { a.Conn = w; r.conversa(a) }}.
		ServeHTTP(tomada{c: a.cru, b: bufio.NewReadWriter(b, bufio.NewWriter(a.cru))}, q)
}

// ServeHTTP é o mesmo relay numa porta de verdade, para o teste de ponta a ponta.
func (r *relayFalso) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	websocket.Server{Handler: func(c *websocket.Conn) { r.conversa(&aberta{Conn: c}) }}.ServeHTTP(w, q)
}

func (r *relayFalso) conversa(c *aberta) {
	r.mu.Lock()
	r.abertas = append(r.abertas, c)
	r.mu.Unlock()
	defer func() { r.mu.Lock(); c.fechou = time.Now(); r.mu.Unlock() }()
	if r.cumprimento != "" {
		_ = websocket.Message.Send(c.Conn, r.cumprimento)
	}
	for {
		var m []byte
		if websocket.Message.Receive(c.Conn, &m) != nil {
			return
		}
		r.mu.Lock()
		trata := r.trata
		r.mu.Unlock()
		if trata != nil {
			trata(r, c, m)
		} else {
			r.normal(c, m)
		}
	}
}

func (r *relayFalso) normal(c *aberta, m []byte) {
	var partes []json.RawMessage
	_ = json.Unmarshal(m, &partes)
	switch texto(partes, 0) {
	case "REQ":
		var f map[string]json.RawMessage
		_ = json.Unmarshal(partes[2], &f)
		var topicos []string
		_ = json.Unmarshal(f["#x"], &topicos)
		if len(f) != 2 || len(topicos) != 1 || string(f["kinds"]) != fmt.Sprintf("[%d]", tipoDoTopico(topicos[0])) {
			_ = websocket.Message.Send(c.Conn, `["CLOSED","`+texto(partes, 1)+`","invalid: filtro"]`)
			return
		}
		r.mu.Lock()
		c.topico, c.pedidos = topicos[0], c.pedidos+1
		r.mu.Unlock()
		_ = websocket.Message.Send(c.Conn, `["EOSE","`+texto(partes, 1)+`"]`)
	case "EVENT":
		_, e := leEvento(m)
		// os de verdade também recusam o evento sem prazo que não é de agora
		bom := e.vale() && e.Tipo == tipoDoTopico(e.topico()) && time.Since(time.Unix(e.Hora, 0)).Abs() < time.Minute
		_ = websocket.JSON.Send(c.Conn, []any{"OK", e.ID, bom, map[bool]string{false: "invalid: não confere"}[bom]})
		if bom {
			r.repassa(m)
		} else {
			r.mu.Lock()
			r.recusados++
			r.mu.Unlock()
		}
	}
}

// repassa leva um evento a quem ouve o tópico dele. É também como o plugin e os estranhos publicam.
func (r *relayFalso) repassa(m []byte) {
	_, e := leEvento(m)
	r.mu.Lock()
	if r.voltas == nil {
		r.voltas = map[string][]vinda{}
	}
	r.voltas[e.topico()] = append(r.voltas[e.topico()], vinda{time.Now(), string(m)})
	var para []*aberta
	for _, c := range r.abertas {
		if c.fechou.IsZero() && c.topico == e.topico() {
			para = append(para, c)
		}
	}
	r.mu.Unlock()
	entrega, _ := json.Marshal([]any{"EVENT", "srv", e})
	for _, c := range para {
		if r.manda != nil {
			r.manda(r, c, entrega)
		} else {
			_ = websocket.Message.Send(c.Conn, string(entrega))
		}
	}
}

func (r *relayFalso) vieram(topico string) []vinda {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.voltas[topico])
}

// conexoes são as que o servidor abriu, e a última delas.
func (r *relayFalso) conexoes() (int, *aberta) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.abertas) == 0 {
		return 0, nil
	}
	return len(r.abertas), r.abertas[len(r.abertas)-1]
}

func (r *relayFalso) tentativas() []time.Time {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.tentaram)
}

func (r *relayFalso) poeFora(fora bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.fora = fora
}

// praca é o servidor ligado nos relays falsos.
type praca struct {
	*bancada
	k      *carteiro
	plugin assinante
}

var errForaDoAr = &net.OpError{Op: "dial", Net: "tcp4", Source: &net.TCPAddr{IP: net.IPv4(192, 168, 0, 110), Port: 50123},
	Addr: &net.TCPAddr{IP: net.IPv4(203, 0, 113, 7), Port: 443}, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}

func naPraca(t *testing.T, relays []*relayFalso, faz func(t *testing.T, p *praca)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		b := &bancada{t: t, d: discordFalso{chaveDiscord(), "k1"}, pasta: t.TempDir(), s: &servidor{}}
		if _, err := prepara(b.pasta, idDono); err != nil {
			t.Fatal(err)
		}
		var err error
		if b.p, err = abrePortaria(b.s, b.pasta, time.Now); err != nil {
			t.Fatal(err)
		}
		b.s.portaria = b.p
		p := &praca{b, novoCarteiro(b.p), novoAssinante()}
		porNome := map[string]*relayFalso{}
		var urls []*url.URL
		for i, r := range relays {
			u := &url.URL{Scheme: "wss", Host: fmt.Sprintf("relay-%d", i+1)}
			porNome[u.Host], urls = r, append(urls, u)
		}
		p.k.disca = func(_ context.Context, u *url.URL) (net.Conn, error) {
			r := porNome[u.Host]
			r.mu.Lock()
			defer r.mu.Unlock()
			r.tentaram = append(r.tentaram, time.Now())
			if r.fora {
				return nil, errForaDoAr
			}
			daqui, deLa := net.Pipe()
			go r.atende(deLa)
			return daqui, nil
		}
		ctx, para := context.WithCancel(t.Context())
		var fim sync.WaitGroup
		fim.Go(func() { p.k.trabalha(ctx, urls) })
		synctest.Wait()
		faz(t, p)
		para()
		fim.Wait()
		time.Sleep(time.Hour) // o que os relays falsos deixaram para depois; se sobrar algo parado, o synctest acusa
	})
}

// poeLive deixa uma live no ar só de nome: é o que os relays perguntam.
func (b *bancada) poeLive(l *live) {
	v := []*live{l}
	if l == nil {
		v = nil
	}
	b.s.mu.Lock()
	defer b.s.mu.Unlock()
	b.s.lives.Store(&v)
}

// pedido é um "ligar" como o plugin publica. A oferta vazia basta para ter resposta: um erro.
func (p *praca) pedido() (m []byte, v volta) {
	fio, v := p.fio(campos{"v": 1, "op": "ligar"})
	return p.plugin.publicacao(p.p.fechadura.Load().topico, fio, time.Now()), v
}

// respondidos confere as voltas que saíram num relay: quando cada uma, todas iguais, e que abrem para quem pediu.
func respondidos(t *testing.T, oque string, r *relayFalso, v volta, desde time.Time, quer ...time.Duration) {
	t.Helper()
	synctest.Wait()
	var veio []time.Duration
	vs := r.vieram(v.topico)
	for _, x := range vs {
		veio = append(veio, x.em.Sub(desde))
		if x.m != vs[0].m {
			t.Errorf("%s: a resposta repetida saiu diferente", oque)
		}
	}
	if !slices.Equal(veio, quer) {
		t.Errorf("%s: respondeu em %v, esperava %v", oque, veio, quer)
	} else if len(vs) > 0 {
		if x := v.le(t, doTopico(t, []byte(vs[0].m), v.topico)); x.Op != "erro" || x.Motivo != "oferta" {
			t.Errorf("%s: %s %q", oque, x.Op, x.Motivo)
		}
	}
}

// lixo é o que não serve para nada, de todo jeito que já se viu. Um por um, nenhum pode estragar o pedido que vem depois.
var lixo = []string{
	"nada", "", "null", "7", "{}", "[]", `"EVENT"`, `["EVENT"]`, `["EVENT","srv",null]`, `["EVENT","srv",7]`, `["EVENT","srv",{"content":7}]`,
	`["EVENT","srv",{"content":"<html>"}]`, `["EVENT","srv",{"content":""}]`, `["NOTICE","devagar"]`, `["AUTH","x"]`, `[7,8,9]`, "<html></html>", "]", "\x00\xff",
}

func despeja(t testing.TB, c *aberta, ms ...string) {
	t.Helper()
	for _, m := range ms {
		if err := websocket.Message.Send(c.Conn, m); err != nil {
			t.Fatal(err)
		}
	}
}

// Sete relays ruins, cada um do seu jeito, e um bom: a resposta sai na hora pelo bom, uma vez só.
func TestRelaysRuins(t *testing.T) {
	t.Parallel()
	bom, duplica := &relayFalso{}, &relayFalso{manda: func(_ *relayFalso, c *aberta, m []byte) {
		_ = websocket.Message.Send(c.Conn, string(m))
		_ = websocket.Message.Send(c.Conn, string(m))
	}}
	atrasa := &relayFalso{manda: func(_ *relayFalso, c *aberta, m []byte) {
		time.AfterFunc(3*time.Second, func() { _ = websocket.Message.Send(c.Conn, string(m)) })
	}}
	cai := &relayFalso{manda: func(_ *relayFalso, c *aberta, _ []byte) { _ = c.cru.Close() }}
	recusa := &relayFalso{trata: func(_ *relayFalso, c *aberta, m []byte) {
		if strings.HasPrefix(string(m), `["REQ"`) {
			_ = websocket.Message.Send(c.Conn, `["CLOSED","srv","auth-required: entre antes"]`)
		} else {
			_ = websocket.Message.Send(c.Conn, `["OK","",false,"blocked: fora"]`)
		}
	}}
	mandaLixo := &relayFalso{trata: func(_ *relayFalso, c *aberta, _ []byte) {
		for _, m := range lixo {
			_ = websocket.Message.Send(c.Conn, m)
		}
	}}
	nuncaResponde := &relayFalso{abre: func(c net.Conn) { _, _ = bufio.NewReader(c).ReadString(0) }}
	fora := &relayFalso{fora: true}
	todos := []*relayFalso{nuncaResponde, fora, recusa, mandaLixo, cai, duplica, atrasa, bom}

	for _, comLive := range []bool{false, true} {
		naPraca(t, todos, func(t *testing.T, p *praca) {
			if comLive {
				p.poeLive(&live{})
			}
			m, v := p.pedido()
			inicio := time.Now()
			for _, r := range todos {
				go r.repassa(m)
			}
			respondidos(t, "o bom", bom, v, inicio, 0)
			respondidos(t, "o que duplica", duplica, v, inicio, 0)
			time.Sleep(3 * time.Second)
			// a cópia atrasada vale como repetição do plugin: a mesma resposta de novo
			respondidos(t, "o bom, depois da cópia atrasada", bom, v, inicio, 0, 3*time.Second)
			if bom.recusados != 0 {
				t.Errorf("o relay recusou %d respostas", bom.recusados)
			}
			if n, _ := bom.conexoes(); n != 1 {
				t.Errorf("%d conexões com o bom", n)
			}
			if n, _ := cai.conexoes(); n < 2 {
				t.Error("não voltou ao que caiu")
			}
			if n := len(recusa.tentativas()); n < 2 {
				t.Error("ficou na conexão em que a inscrição foi recusada: não ouviria mais nada por ela")
			}
		})
		for _, r := range todos {
			r.abertas, r.tentaram, r.voltas = nil, nil, nil
		}
	}
}

// O plugin insiste, e cada relay traz a cópia dele: a mesma resposta, no máximo uma por segundo e 4 ao todo.
func TestRelayRespondeAte4Vezes(t *testing.T) {
	t.Parallel()
	a, b := &relayFalso{}, &relayFalso{}
	naPraca(t, []*relayFalso{a, b}, func(t *testing.T, p *praca) {
		m, v := p.pedido()
		inicio := time.Now()
		for range 20 {
			a.repassa(m)
			b.repassa(m)
			time.Sleep(time.Second / 2)
		}
		quer := []time.Duration{0, time.Second, 2 * time.Second, 3 * time.Second}
		respondidos(t, "um relay", a, v, inicio, quer...)
		respondidos(t, "o outro", b, v, inicio, quer...)
	})
}

// De 1 a 60 s entre uma tentativa e outra, com sorteio. A conexão que durou recomeça do começo; a que cai logo, não.
func TestRelayReconecta(t *testing.T) {
	t.Parallel()
	a, b, pisca := &relayFalso{fora: true}, &relayFalso{fora: true}, &relayFalso{trata: func(_ *relayFalso, c *aberta, _ []byte) { _ = c.cru.Close() }}
	intervalos := func(ts []time.Time) (v []time.Duration) {
		for i := 1; i < len(ts); i++ {
			v = append(v, ts[i].Sub(ts[i-1]))
		}
		return v
	}
	naPraca(t, []*relayFalso{a, b, pisca}, func(t *testing.T, p *praca) {
		time.Sleep(20 * time.Minute)
		for nome, r := range map[string]*relayFalso{"fora": a, "outro fora": b, "cai logo": pisca} {
			vs := intervalos(r.tentativas())
			teto := 2 * time.Second
			for i, v := range vs {
				if v <= teto/2 || v > teto {
					t.Errorf("%s: a espera %d foi de %v, e o teto dela é %v", nome, i+1, v, teto)
				}
				teto = min(2*teto, time.Minute)
			}
			if len(vs) < 20 {
				t.Errorf("%s: só %d tentativas em 20 min", nome, len(vs))
			}
		}
		if slices.Equal(intervalos(a.tentativas()), intervalos(b.tentativas())) {
			t.Error("os dois voltaram sempre juntos: não há sorteio")
		}
		if n := len(a.tentativas()); n > 50 {
			t.Errorf("%d tentativas em 20 min", n)
		}

		a.poeFora(false)
		time.Sleep(time.Minute)
		m, v := p.pedido()
		inicio := time.Now()
		a.repassa(m)
		respondidos(t, "o que voltou", a, v, inicio, 0)
		time.Sleep(time.Minute)
		_, c := a.conexoes()
		_ = c.cru.Close()
		time.Sleep(2 * time.Second)
		if n, _ := a.conexoes(); n != 2 {
			t.Error("a conexão que tinha durado não voltou em 2 s")
		}
	})
}

// O ping a cada 8 s segura a conexão parada. Sem a resposta dele, a conexão morreu: o servidor abre outra.
func TestRelayParado(t *testing.T) {
	t.Parallel()
	r := &relayFalso{}
	naPraca(t, []*relayFalso{r}, func(t *testing.T, p *praca) {
		time.Sleep(time.Hour + time.Second)
		n, c := r.conexoes()
		if n != 1 || c.pings.Load() != 450 {
			t.Errorf("em 1 h: %d conexões, %d pings", n, c.pings.Load())
		}
		c.cru.cortado.Store(true) // o último ping, respondido, foi há 1 s
		corte := time.Now()
		time.Sleep(30 * time.Second)
		if n, _ = r.conexoes(); n != 2 {
			t.Fatalf("%d conexões: o servidor ficou surdo neste relay", n)
		}
		r.mu.Lock()
		durou := c.fechou.Sub(corte)
		r.mu.Unlock()
		if durou != relayMudo-time.Second {
			t.Errorf("a conexão morta levou %v para cair", durou)
		}
		m, v := p.pedido()
		inicio := time.Now()
		r.repassa(m)
		respondidos(t, "a conexão nova", r, v, inicio, 0)
	})
}

// Um relay que para de ler enche a fila dele, e só a dele.
func TestRelayTravado(t *testing.T) {
	t.Parallel()
	trava, bom := &relayFalso{}, &relayFalso{}
	trava.trata = func(r *relayFalso, c *aberta, m []byte) {
		r.normal(c, m)
		time.Sleep(time.Minute) // e não lê mais nada
	}
	naPraca(t, []*relayFalso{trava, bom}, func(t *testing.T, p *praca) {
		inicio := time.Now()
		for range 5 {
			m, v := p.pedido()
			go trava.repassa(m) // chega por ele: a leitura de cá não parou
			respondidos(t, "o outro relay", bom, v, inicio, 0)
		}
		for range 5 * filaDoRelay {
			p.k.publica([]byte("x"))
		}
		if d := time.Since(inicio); d != 0 {
			t.Errorf("quem publica esperou %v pelo relay travado", d)
		}
		time.Sleep(prazoEscrita + 2*time.Second)
		if n := len(trava.tentativas()); n != 2 {
			t.Error("o relay travado não foi largado")
		}
	})
}

// Conferir uma prova pode custar uma ida ao Discord: os outros pedidos do mesmo relay não esperam.
func TestRelayPedidoDemorado(t *testing.T) {
	t.Parallel()
	r := &relayFalso{}
	naPraca(t, []*relayFalso{r}, func(t *testing.T, p *praca) {
		p.p.prova.chaves = func(string) []*rsa.PublicKey { time.Sleep(5 * time.Second); return nil }
		c := novoCliente(t, idDono)
		sdp := "v=0\r\na=fingerprint:sha-256 " + comDoisPontos(c.imp) + "\r\n"
		fio, lento := p.fio(campos{"v": 1, "op": "ligar", "prova": p.nova(c), "oferta": sdp})
		inicio := time.Now()
		r.repassa(p.plugin.publicacao(p.p.fechadura.Load().topico, fio, time.Now()))
		m, v := p.pedido()
		r.repassa(m)
		respondidos(t, "o pedido de trás", r, v, inicio, 0)
		time.Sleep(6 * time.Second)
		if vs := r.vieram(lento.topico); len(vs) != 1 || vs[0].em.Sub(inicio) != 5*time.Second {
			t.Errorf("o pedido demorado: %d respostas", len(vs))
		} else if x := lento.le(t, doTopico(t, []byte(vs[0].m), lento.topico)); x.Motivo != "semChaves" {
			t.Errorf("o pedido demorado: %s %q", x.Op, x.Motivo)
		}
	})
}

// respondeNaJanela confere que a resposta, que não saiu na hora, sai uma vez só e até a janela acabar.
func respondeNaJanela(t *testing.T, r *relayFalso, v volta, inicio time.Time) {
	t.Helper()
	respondidos(t, "com a janela cheia", r, v, inicio)
	time.Sleep(janelaRelay)
	synctest.Wait()
	if vs := r.vieram(v.topico); len(vs) != 1 {
		t.Errorf("acabou a janela: %d respostas", len(vs))
	} else {
		respondidos(t, "acabou a janela", r, v, inicio, vs[0].em.Sub(inicio))
	}
}

// atende confere que um pedido de agora, publicado num relay, tem resposta por ele na hora.
func (p *praca) atende(t *testing.T, oque string, r *relayFalso) {
	t.Helper()
	m, v := p.pedido()
	inicio := time.Now()
	r.repassa(m)
	respondidos(t, oque, r, v, inicio, 0)
}

func largou(r *relayFalso, c *aberta) bool {
	synctest.Wait()
	r.mu.Lock()
	defer r.mu.Unlock()
	return !c.fechou.IsZero()
}

// Com live no ar, o relay que manda demais fica de fora por 5 min, seja o que for que ele mande, e o outro segue atendendo.
func TestRelayDemaisComLive(t *testing.T) {
	t.Parallel()
	manda := func(m string) func(*testing.T, *praca, *relayFalso, *aberta) func() {
		return func(t *testing.T, _ *praca, _ *relayFalso, c *aberta) func() { return func() { despeja(t, c, m) } }
	}
	cru := func(b ...byte) func(*testing.T, *praca, *relayFalso, *aberta) func() {
		return func(_ *testing.T, _ *praca, _ *relayFalso, c *aberta) func() { return func() { _, _ = c.cru.Write(b) } }
	}
	for nome, prepara := range map[string]func(*testing.T, *praca, *relayFalso, *aberta) (um func()){
		"EOSE":             manda(`["EOSE","srv"]`),
		"OK":               manda(`["OK","x",true,""]`),
		"resposta negada":  manda(`["OK","x",false,"rate-limited: x"]`),
		"aviso":            manda(`["NOTICE","x"]`),
		"lixo de estranho": manda(`["EVENT","srv",{"content":"<html>"}]`),
		"vazio":            manda(""),
		"cópia do pedido": func(_ *testing.T, p *praca, r *relayFalso, _ *aberta) func() {
			m, _ := p.pedido()
			return func() { r.repassa(m) }
		},
		"ping": func(_ *testing.T, _ *praca, _ *relayFalso, c *aberta) func() {
			return func() { _ = mandaPing.Send(c.Conn, nil) }
		},
		"pong que ninguém pediu": cru(0x80|websocket.PongFrame, 0),
		// o pacote ignora o primeiro bit do tamanho, e este é só mais um ping vazio
		"ping de tamanho torto": cru(0x80|websocket.PingFrame, 127, 0x80, 0, 0, 0, 0, 0, 0, 0),
	} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			ruim, bom := &relayFalso{}, &relayFalso{}
			naPraca(t, []*relayFalso{ruim, bom}, func(t *testing.T, p *praca) {
				_, c := ruim.conexoes()
				um := prepara(t, p, ruim, c)
				enche := func(n int) {
					for range n {
						um()
					}
				}
				// sem live não há o que proteger
				enche(2 * maxQuadrosRelay)
				p.atende(t, "sem live", ruim)
				time.Sleep(janelaRelay)

				p.poeLive(&live{titular: titular{conta: idAna}})
				for range 3 { // os pongs do relay também contam
					time.Sleep(janelaRelay)
					enche(maxQuadrosRelay - 10)
				}
				time.Sleep(janelaRelay)
				enche(maxQuadrosRelay)
				if largou(ruim, c) {
					t.Fatal("largou o relay antes da hora")
				}
				enche(1)
				if !largou(ruim, c) {
					t.Fatal("continuou no relay que manda demais com a live no ar")
				}
				for range 9 {
					time.Sleep(30 * time.Second)
					p.atende(t, "o outro relay, enquanto isso", bom)
				}
				if n, _ := ruim.conexoes(); n != 1 {
					t.Error("voltou antes de 5 min")
				}
				time.Sleep(30*time.Second + time.Millisecond)
				if n, _ := ruim.conexoes(); n != 2 {
					t.Error("não voltou depois de 5 min")
				}
				p.atende(t, "o que voltou", ruim)
				if n, _ := bom.conexoes(); n != 1 {
					t.Error("o que um mandou derrubou o outro")
				}
			})
		})
	}
}

// Cair e voltar não recomeça a conta.
func TestRelayDemaisEmDuasConexoes(t *testing.T) {
	t.Parallel()
	ruim, bom := &relayFalso{}, &relayFalso{}
	naPraca(t, []*relayFalso{ruim, bom}, func(t *testing.T, p *praca) {
		p.poeLive(&live{})
		time.Sleep(janelaRelay)
		_, c := ruim.conexoes()
		despeja(t, c, slices.Repeat([]string{`["EOSE"]`}, maxQuadrosRelay*2/3)...)
		synctest.Wait()
		_ = c.cru.Close()
		time.Sleep(3 * time.Second)
		n, c := ruim.conexoes()
		if n != 2 || largou(ruim, c) {
			t.Fatalf("%d conexões com o que caiu", n)
		}
		for range maxQuadrosRelay * 2 / 3 {
			_ = websocket.Message.Send(c.Conn, `["EOSE"]`) // ele é largado no meio destas
		}
		time.Sleep(time.Minute)
		if n, _ := ruim.conexoes(); n != 2 || !largou(ruim, c) {
			t.Errorf("continuou no relay: %d conexões", n)
		}
	})
}

// Poucas mensagens, e enormes, dão o mesmo trabalho. No meio de um ping o pacote do WebSocket engole o erro da leitura, e lê de
// novo: o relay ocuparia dois lugares de fora, e devolveria um.
func TestRelayBytesDemaisComLive(t *testing.T) {
	t.Parallel()
	for nome, tipo := range map[string]byte{"mensagem": websocket.TextFrame, "ping": websocket.PingFrame} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			ruim, bom := &relayFalso{}, &relayFalso{}
			naPraca(t, []*relayFalso{ruim, bom}, func(t *testing.T, p *praca) {
				p.poeLive(&live{})
				_, c := ruim.conexoes()
				grande := quadro(true, tipo, `["NOTICE","`+strings.Repeat("x", 40_000)+`"]`)
				manda := func(n int) {
					for range n {
						_, _ = c.cru.Write(grande)
					}
				}
				for range 3 {
					time.Sleep(janelaRelay)
					manda(maxBytesRelay / len(grande))
					if largou(ruim, c) {
						t.Fatal("largou o relay antes da hora")
					}
				}
				manda(1)
				if !largou(ruim, c) {
					t.Fatal("continuou no relay que manda demais com a live no ar")
				}
				p.atende(t, "o outro", bom)
			})
		})
	}
}

// Passou do limite no meio de um ping, e não lê a resposta: a escrita que falha em seguida não esconde o motivo, e o relay fica de
// fora os 5 min. Na segunda vez também, porque o lugar de fora (com 2 relays, só há um) foi devolvido.
func TestRelayPingDemaisSemLer(t *testing.T) {
	t.Parallel()
	ruim, bom := &relayFalso{}, &relayFalso{}
	ruim.trata = func(r *relayFalso, c *aberta, m []byte) {
		r.normal(c, m)
		time.Sleep(time.Minute) // e não lê mais nada
	}
	ping := binary.BigEndian.AppendUint64([]byte{0x80 | websocket.PingFrame, 127}, 2*maxBytesRelay)
	ping = append(ping, make([]byte, 2*maxBytesRelay)...)
	naPraca(t, []*relayFalso{ruim, bom}, func(t *testing.T, p *praca) {
		p.poeLive(&live{})
		for volta := range 2 {
			_, c := ruim.conexoes()
			_, _ = c.cru.Write(ping)
			time.Sleep(pausaRelay) // conta desde que a resposta não saiu, uns segundos depois do ping
			synctest.Wait()
			if n := len(ruim.tentativas()); n != volta+1 {
				t.Fatalf("volta %d: o servidor ligou %d vezes, e uma foi antes dos 5 min", volta+1, n)
			}
			p.atende(t, "o outro", bom)
			time.Sleep(prazoEscrita + time.Second)
			synctest.Wait()
			if n := len(ruim.tentativas()); n != volta+2 {
				t.Fatalf("volta %d: 5 min depois, o servidor ligou %d vezes", volta+1, n)
			}
		}
	})
}

// Um estranho que viu o tópico passar escreve nos 8 relays de uma vez, e eles só repassam. Saem 4, e os outros ficam sem ser
// lidos até a janela acabar: o pedido de quem está na lista atrasa, e não se perde.
func TestRelayEstranhoEmTodos(t *testing.T) {
	t.Parallel()
	rs := make([]*relayFalso, 8)
	for i := range rs {
		rs[i] = &relayFalso{}
	}
	naPraca(t, rs, func(t *testing.T, p *praca) {
		p.poeLive(&live{})
		lixo := novoAssinante().publicacao(p.p.fechadura.Load().topico, "x", time.Now())
		ligados := func() (v []*relayFalso) {
			for _, r := range rs {
				if _, c := r.conexoes(); !largou(r, c) {
					v = append(v, r)
				}
			}
			return v
		}
		inunda := func() {
			for _, r := range ligados() {
				for range maxQuadrosRelay + 1 {
					r.repassa(lixo)
				}
			}
		}
		for volta := range 2 {
			time.Sleep(janelaRelay)
			inicio := time.Now()
			inunda()
			bons := ligados()
			if len(bons) != 4 {
				t.Fatalf("volta %d: %d relays ligados, esperava 4", volta+1, len(bons))
			}
			m, v := p.pedido()
			bons[0].repassa(m) // por um só: a janela de cada um acaba numa hora, e a cópia de outro teria outra resposta
			respondeNaJanela(t, bons[0], v, inicio)
			p.atende(t, "depois", bons[0])

			inunda() // de novo, com 4 de fora: não sai mais nenhum
			if n := len(ligados()); n != 4 {
				t.Errorf("volta %d: %d relays ligados depois de outra", volta+1, n)
			}
			time.Sleep(pausaRelay)
			if n := len(ligados()); n != 8 {
				t.Errorf("volta %d: %d relays ligados 5 min depois", volta+1, n)
			}
		}
		time.Sleep(janelaRelay)
		inunda() // o servidor é desligado com 4 de fora e 4 esperando
	})
}

// Com um relay só na lista (-relays), largar ele deixaria o servidor surdo.
func TestRelayUnicoNaoSai(t *testing.T) {
	t.Parallel()
	r := &relayFalso{}
	naPraca(t, []*relayFalso{r}, func(t *testing.T, p *praca) {
		p.poeLive(&live{})
		_, c := r.conexoes()
		time.Sleep(janelaRelay)
		inicio := time.Now()
		for range maxQuadrosRelay + 1 {
			despeja(t, c, `["EOSE"]`)
		}
		m, v := p.pedido()
		r.repassa(m)
		respondeNaJanela(t, r, v, inicio)
		if largou(r, c) {
			t.Error("largou o único relay")
		}
	})
}

// O relay cumprimenta junto com a resposta da abertura, e a mensagem chega partida no meio: a conta continua certa.
func TestRelayCumprimenta(t *testing.T) {
	t.Parallel()
	// 0x7f no lugar do tamanho seria o começo de um quadro sem fim
	ruim, bom := &relayFalso{cumprimento: `["AUTH","` + strings.Repeat("\x7f", 5000) + `"]`}, &relayFalso{}
	naPraca(t, []*relayFalso{ruim, bom}, func(t *testing.T, p *praca) {
		_, c := ruim.conexoes()
		p.atende(t, "depois do cumprimento", ruim)
		p.poeLive(&live{})
		time.Sleep(janelaRelay)
		for range maxQuadrosRelay + 1 {
			despeja(t, c, `["EOSE"]`)
		}
		if !largou(ruim, c) {
			t.Error("perdeu a conta dos quadros")
		}
	})
}

func TestContaQuadros(t *testing.T) {
	t.Parallel()
	var tudo []byte
	quadros := 0
	poe := func(cabeca []byte, n int) {
		tudo = append(append(tudo, cabeca...), slices.Repeat([]byte{0x7f}, n)...)
		quadros++
	}
	for _, n := range []int{0, 1, 125} {
		poe([]byte{0x81, byte(n)}, n)
	}
	for _, n := range []int{0, 126, 300, 65535} {
		poe([]byte{1, 126, byte(n >> 8), byte(n)}, n)
	}
	for _, n := range []int{0, 5, 65536, 70000} {
		poe([]byte{0x80, 127, 0, 0, 0, 0, 0, byte(n >> 16), byte(n >> 8), byte(n)}, n)
	}
	poe([]byte{0x89, 127, 0x80, 0, 0, 0, 0, 0, 0, 2}, 2)
	poe([]byte{0x8a, 0}, 0)
	for _, pedaco := range []int{1, 2, 3, 7, 4096, len(tudo)} {
		var c contaQuadros
		n := 0
		for b := range slices.Chunk(tudo, pedaco) {
			n += c.conta(b)
		}
		if n != quadros || c.falta != 0 || len(c.cabeca) != 0 {
			t.Errorf("de %d em %d bytes: %d quadros, esperava %d", pedaco, pedaco, n, quadros)
		}
	}
}

// Quem viu um pedido passar pode repetir ele com a cifra estragada: passa no filtro, e não abre. Cada relay gasta só a cota dele.
func TestRelayEnvelopeEstragado(t *testing.T) {
	t.Parallel()
	ruim, bom := &relayFalso{}, &relayFalso{}
	naPraca(t, []*relayFalso{ruim, bom}, func(t *testing.T, p *praca) {
		fio, _ := p.fio(campos{"v": 1, "op": "ligar"})
		letra := map[bool]string{true: "A", false: "Q"}[fio[len(fio)-1] != 'A']
		estragado := p.plugin.publicacao(p.p.fechadura.Load().topico, fio[:len(fio)-1]+letra, time.Now())
		for range 3 * 20 {
			ruim.repassa(estragado)
		}
		for range 10 {
			ruim.repassa(estragado)
			ruim.repassa(estragado)
			synctest.Wait()
			m, v := p.pedido()
			inicio := time.Now()
			ruim.repassa(m)
			respondidos(t, "pelo relay que gastou a cota dele", bom, v, inicio)
			bom.repassa(m)
			respondidos(t, "pelo outro", bom, v, inicio, 0)
			time.Sleep(time.Second)
		}
	})
}

// O lixo não estraga o pedido que vem logo depois dele, na mesma conexão.
func TestRelayLixoAntesDoPedido(t *testing.T) {
	t.Parallel()
	for _, m := range lixo {
		r := &relayFalso{}
		naPraca(t, []*relayFalso{r}, func(t *testing.T, p *praca) {
			_, c := r.conexoes()
			despeja(t, c, m)
			pedido, v := p.pedido()
			inicio := time.Now()
			r.repassa(pedido)
			respondidos(t, fmt.Sprintf("depois de %q", m), r, v, inicio, 0)
			if n, _ := r.conexoes(); n != 1 {
				t.Errorf("%q derrubou a conexão", m)
			}
		})
	}
}

// quadro é um pedaço de mensagem como sai no fio: os relays feitos em Go partem as grandes.
func quadro(ultimo bool, tipo byte, b string) []byte {
	if ultimo {
		tipo |= 0x80
	}
	return append([]byte{tipo, 126, byte(len(b) >> 8), byte(len(b))}, b...)
}

func TestRelayMensagemGrande(t *testing.T) {
	t.Parallel()
	r, bom := &relayFalso{}, &relayFalso{}
	naPraca(t, []*relayFalso{r, bom}, func(t *testing.T, p *praca) {
		_, c := r.conexoes()
		partido := func(c *aberta, m string) {
			for i := 0; i < len(m); i += 1000 {
				fim := min(i+1000, len(m))
				tipo := byte(websocket.ContinuationFrame)
				if i == 0 {
					tipo = websocket.TextFrame
				}
				_, _ = c.cru.Write(quadro(fim == len(m), tipo, m[i:fim]))
			}
		}
		// o pedido de verdade passa de 4 KB: em pedaços, é o mesmo
		fio, v := p.fio(campos{"v": 1, "op": "ligar", "enche": strings.Repeat("x", 4000)})
		_, e := leEvento(p.plugin.publicacao(p.p.fechadura.Load().topico, fio, time.Now()))
		m, _ := json.Marshal([]any{"EVENT", "srv", e})
		inicio := time.Now()
		partido(c, string(m))
		respondidos(t, "o pedido em pedaços", bom, v, inicio, 0)

		// o maior evento que um estranho consegue pôr no nosso tópico não derruba ninguém
		r.repassa(p.plugin.publicacao(p.p.fechadura.Load().topico, strings.Repeat("A", 500_000), time.Now()))
		m2, v2 := p.pedido()
		r.repassa(m2)
		respondidos(t, "depois do evento enorme", r, v2, inicio, 0)
		if n, _ := r.conexoes(); n != 1 {
			t.Fatal("o evento enorme de um estranho derrubou a conexão")
		}

		// maior que isso é defeito do relay: a conexão fecha, inteira ou em pedaços
		for i, manda := range []func(*aberta){
			func(c *aberta) {
				_ = websocket.Message.Send(c.Conn, `["NOTICE","`+strings.Repeat("A", maxDoRelay)+`"]`)
			},
			func(c *aberta) { partido(c, `["NOTICE","`+strings.Repeat("A", maxDoRelay)+`"]`) },
			func(c *aberta) {
				for range maxDoRelay/16 + 1 { // pedaços vazios também contam
					if _, err := c.cru.Write(quadro(false, websocket.TextFrame, "")); err != nil {
						return
					}
				}
			},
		} {
			_, c := r.conexoes()
			go manda(c)
			time.Sleep(time.Minute)
			if n, _ := r.conexoes(); n != i+2 || c.fechou.IsZero() {
				t.Errorf("gigante %d: %d conexões", i+1, n)
			}
		}
		if n, _ := bom.conexoes(); n != 1 {
			t.Error("a mensagem gigante de um derrubou o outro")
		}
	})
}

// O pacote do WebSocket lê a resposta da abertura inteira, do tamanho que vier: quem limita é o servidor.
func TestRelayAberturaGigante(t *testing.T) {
	t.Parallel()
	var mandou atomic.Int64
	r := &relayFalso{abre: func(c net.Conn) {
		go func() { _, _ = bufio.NewReader(c).ReadString(0) }()
		_, err := c.Write([]byte("HTTP/1.1 101 "))
		for b := make([]byte, 1000); err == nil && mandou.Load() < 10<<20; {
			mandou.Add(1000)
			_, err = c.Write(b)
		}
		_ = c.Close()
	}}
	naPraca(t, []*relayFalso{r}, func(t *testing.T, _ *praca) {
		if n := mandou.Load(); n > 2*maxAbertura {
			t.Errorf("aceitou %d bytes de abertura", n)
		}
	})
}

// Trocou o endereço: o servidor passa a escutar no tópico novo pelas mesmas conexões, e larga o antigo.
func TestRelayTrocaDeTopico(t *testing.T) {
	t.Parallel()
	a, b := &relayFalso{}, &relayFalso{}
	naPraca(t, []*relayFalso{a, b}, func(t *testing.T, p *praca) {
		velho, vVelho := p.pedido()
		for range 3 {
			antes := p.p.fechadura.Load().topico
			if _, err := p.p.trocaChave(); err != nil {
				t.Fatal(err)
			}
			synctest.Wait()
			for _, r := range []*relayFalso{a, b} {
				if _, c := r.conexoes(); c.topico == antes || c.topico != p.p.fechadura.Load().topico {
					t.Fatal("continua escutando no tópico antigo")
				}
			}
			inicio := time.Now()
			a.repassa(velho)
			respondidos(t, "o endereço antigo", a, vVelho, inicio)
			m, v := p.pedido()
			a.repassa(m)
			respondidos(t, "o endereço novo", b, v, inicio, 0)
		}
		// reler o mesmo arquivo não é trocar
		if err := p.p.releChave(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		if n, c := a.conexoes(); n != 1 || c.pedidos != 4 {
			t.Errorf("%d conexões e %d inscrições, esperava 1 e 4", n, c.pedidos)
		}
	})
}

func TestRelaysDoTelinha(t *testing.T) {
	t.Parallel()
	b, err := os.ReadFile("../src/plugins/telinha/protocol.ts")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?s)export const RELAY_URLS = \[(.*?)\];`).FindSubmatch(b)
	if m == nil {
		t.Fatal("não achei RELAY_URLS")
	}
	var doPlugin []string
	for _, x := range regexp.MustCompile(`"([^"]*)"`).FindAllSubmatch(m[1], -1) {
		doPlugin = append(doPlugin, string(x[1]))
	}
	if !slices.Equal(doPlugin, relaysDoTelinha) {
		t.Errorf("o plugin usa %q, e o servidor %q: quem só está numa lista não encontra ninguém", doPlugin, relaysDoTelinha)
	}
}

func TestConfigRelays(t *testing.T) {
	t.Parallel()
	le := func(args ...string) (config, error) {
		return leConfig(append([]string{"-ip", "192.168.0.50"}, args...), func(string) string { return tokenTeste })
	}
	if c, err := le(); err != nil || len(c.relays) != len(relaysDoTelinha) || c.relays[0].String() != relaysDoTelinha[0] {
		t.Errorf("sem -relays: %v %v", c.relays, err)
	}
	if c, err := le("-relays", "ws://127.0.0.1:7001,wss://relay.exemplo.com"); err != nil || len(c.relays) != 2 || c.relays[1].Host != "relay.exemplo.com" {
		t.Errorf("dois: %v %v", c.relays, err)
	}
	for _, ruim := range []string{"relay.exemplo.com", "https://relay.exemplo.com", "wss://", "wss://:443", "wss://a, wss://b", ",", "wss://a,"} {
		if _, err := le("-relays", ruim); err == nil || !strings.Contains(err.Error(), "-relays") {
			t.Errorf("%q passou: %v", ruim, err)
		}
	}
	if c, err := le("-modo-teste"); err != nil || len(c.relays) != 0 {
		t.Errorf("o modo de teste usa relays: %v %v", c.relays, err)
	}
	if _, err := le("-modo-teste", "-relays", "wss://a"); err == nil || !strings.Contains(err.Error(), "-relays") {
		t.Error("-modo-teste com -relays passou:", err)
	}
}

func TestRelayMotivoSemEndereco(t *testing.T) {
	t.Parallel()
	for _, err := range []error{errForaDoAr, fmt.Errorf("x: %w", errForaDoAr)} {
		if s := semEndereco(err).Error(); s != syscall.ECONNREFUSED.Error() {
			t.Errorf("saiu %q", s)
		}
	}
}

// Ninguém no meio do caminho se passa por um relay: o certificado dele é conferido.
func TestRelayCertificado(t *testing.T) {
	t.Parallel()
	s := httptest.NewTLSServer(&relayFalso{})
	defer s.Close()
	u, _ := url.Parse("wss" + strings.TrimPrefix(s.URL, "https"))
	if c, err := disca(t.Context(), u); err == nil {
		_ = c.Close()
		t.Error("aceitou um certificado que ninguém assinou")
	}
}

// ---- de ponta a ponta

// pedePelosRelays é o plugin: escuta o tópico da volta, publica o pedido em todos, e fica com a primeira que abre.
func (b *bancada) pedePelosRelays(urls []*url.URL, claro campos) respostaMsg {
	b.t.Helper()
	fio, v := b.fio(claro)
	m := novoAssinante().publicacao(b.p.fechadura.Load().topico, fio, time.Now())
	veio := make(chan string, 64)
	for _, u := range urls {
		c, err := websocket.Dial(u.String(), "", "https://discord.com")
		if err != nil {
			continue // o que está fora do ar
		}
		defer c.Close()
		_ = websocket.JSON.Send(c, []any{"REQ", "volta", campos{"kinds": []int{tipoDoTopico(v.topico)}, "#x": []string{v.topico}}})
		_ = websocket.Message.Send(c, string(m))
		go func() {
			for {
				var x []byte
				if websocket.Message.Receive(c, &x) != nil {
					return
				}
				if tipo, e := leEvento(x); tipo == "EVENT" && e.topico() == v.topico {
					veio <- e.Texto
				}
			}
		}()
	}
	select {
	case x := <-veio:
		return v.le(b.t, x)
	case <-time.After(8 * time.Second):
		b.t.Fatal("nenhuma volta pelos relays")
		return respostaMsg{}
	}
}

// TestProgramaFilho não é um teste: é o programa inteiro, que o TestRelaysAteOAmigo liga em outro processo.
func TestProgramaFilho(t *testing.T) {
	args := os.Getenv("TELINHA_FILHO")
	if args == "" {
		t.Skip("só dentro do TestRelaysAteOAmigo")
	}
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); os.Exit(0) }() // o teste acabou, mesmo que à força
	os.Args = append(os.Args[:1], strings.Split(args, "\n")...)
	main()
}

// Do "ligar" pelos relays até o amigo vendo a imagem: o programa de verdade, com portas de verdade em 127.0.0.1.
func TestRelaysAteOAmigo(t *testing.T) {
	t.Parallel()
	b := &bancada{t: t, d: discordFalso{chaveDiscord(), "k1"}, pasta: t.TempDir(), p: &portaria{}}
	for _, args := range [][]string{{"prepara", "-dados", b.pasta, "-dono", idDono}, {"liberar", "-dados", b.pasta, idAna, "Ana"}} {
		if err := comando(args, io.Discard, usuarioComum); err != nil {
			t.Fatal(err)
		}
	}
	// com a chave já no disco, o programa não vai ao Discord
	chaves, _ := json.Marshal(chavesGuardadas{Em: time.Now(), Keys: []jwk{b.d.jwk()}})
	poeArquivo(t, b.pasta, arquivoChaves, string(chaves))
	k, err := leChave(b.pasta)
	if err != nil {
		t.Fatal(err)
	}
	b.p.fechadura.Store(novaFechadura(k))

	duplica := &relayFalso{manda: func(_ *relayFalso, c *aberta, m []byte) {
		_ = websocket.Message.Send(c.Conn, string(m))
		_ = websocket.Message.Send(c.Conn, string(m))
	}}
	falsos := []*relayFalso{{}, duplica}
	lista := "ws://127.0.0.1:1" // um fora do ar
	for _, r := range falsos {
		s := httptest.NewServer(r)
		t.Cleanup(s.Close)
		lista += ",ws" + strings.TrimPrefix(s.URL, "http")
	}
	filho := exec.Command(os.Args[0], "-test.run=^TestProgramaFilho$")
	filho.Env = append(os.Environ(), "TELINHA_TOKEN="+tokenTeste, "TELINHA_FILHO="+strings.Join([]string{
		"-ip", "127.0.0.1", "-porta-video", "0", "-http", "127.0.0.1:0", "-dados", b.pasta, "-relays", lista}, "\n"))
	var disse strings.Builder
	filho.Stdout, filho.Stderr = &disse, &disse
	vida, err := filho.StdinPipe()
	if err == nil {
		err = filho.Start()
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = vida.Close()
		_ = filho.Wait()
		if t.Failed() {
			t.Logf("o programa disse:\n%s", disse.String())
		}
	})
	for _, r := range falsos {
		espera(t, "a inscrição nos relays", 20*time.Second, func() bool {
			r.mu.Lock()
			defer r.mu.Unlock()
			return len(r.abertas) > 0 && r.abertas[0].topico != ""
		})
	}

	urls, err := leRelays(lista)
	if err != nil {
		t.Fatal(err)
	}
	c := novoCliente(t, idAna)
	ana := c.ponta(t, nomeCanal)
	ana.aplica(b.pedePelosRelays(urls, campos{"v": 1, "op": "ligar", "prova": b.nova(c), "oferta": ofertaCompleta(t, ana.pc)}))
	if ana.oi = ana.espera(); ana.oi.Op != "oi" || ana.oi.Dono != idDono {
		t.Fatalf("esperava o oi, veio %+v", ana.oi)
	}
	f := b.transmite(t, ana)
	bia := entraPelo(t, ana, "bia", idBia)
	confere(t, bia, f.programa)

	// quem não está na lista ouve só o motivo
	x := novoCliente(t, idFora)
	if r := b.pedePelosRelays(urls, campos{"v": 1, "op": "ligar", "prova": b.nova(x), "oferta": ofertaCompleta(t, x.ponta(t, nomeCanal).pc)}); r.Op != "erro" || r.Motivo != "naoLiberado" {
		t.Errorf("fora da lista: %s %q", r.Op, r.Motivo)
	}

	// os relays só servem para ligar: sem eles, a live segue
	for _, r := range falsos {
		_, a := r.conexoes()
		r.mu.Lock()
		r.trata = func(_ *relayFalso, c *aberta, _ []byte) { _ = c.Close() }
		r.mu.Unlock()
		_ = a.Close()
	}
	vendo(t, bia)
	if r := ana.pede("estado", nil); r.Live != nomeLive {
		t.Errorf("sem os relays: %+v", r)
	}
	ana.ok("encerrar", nil)
}
