// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/websocket"
)

// Os relays Nostr trazem o "ligar" e levam a resposta. O servidor só faz conexões de saída: nada entra no aparelho. Eles são
// públicos e de outras pessoas, e qualquer um escreve no nosso tópico: cada relay tem a sua conexão e a sua fila, e um que
// caia, trave ou mande lixo não atrasa os outros.

// relaysDoTelinha são os mesmos de RELAY_URLS, em src/plugins/telinha/protocol.ts (um teste confere).
var relaysDoTelinha = []string{
	"wss://relay.nostr.dev.br",
	"wss://cdn.satellite.earth",
	"wss://nostr.red5d.dev",
	"wss://nostrcity-club.fly.dev",
	"wss://relay.snort.social",
	"wss://nostr-pub.wellorder.net",
	"wss://nos.lol",
	"wss://relay.primal.net",
}

const (
	entrePings   = 8 * time.Second // mantém o caminho aberto no roteador
	relayMudo    = 3 * entrePings  // nem a resposta do ping: a conexão morreu sem ninguém avisar
	prazoRelay   = 10 * time.Second
	prazoEscrita = 5 * time.Second
	menorPausa   = 2 * time.Second // entre uma tentativa e outra; o sorteio tira até metade
	maiorPausa   = time.Minute
	conexaoFirme = time.Minute // durou isto: a próxima queda volta a tentar depressa
	filaDoRelay  = 16

	// O que um relay pode mandar em cada janela, sirva ou não, com live no ar. Passou, fica de fora por pausaRelay. Mas quem
	// escreve no nosso tópico pode ser um estranho, e em todos ao mesmo tempo: nunca saem mais que maxDeFora, nem mais que a
	// metade deles.
	maxQuadrosRelay = 1000
	maxBytesRelay   = 2 << 20
	janelaRelay     = 10 * time.Second
	pausaRelay      = 5 * time.Minute
	maxDeFora       = 4

	// Maior que tudo que os relays deixam passar (os mais folgados param em 500 KB). Menor, um estranho derrubaria os 8 com um
	// evento só no nosso tópico.
	maxDoRelay  = 512 << 10
	maxAbertura = 64 << 10
)

var errDemais = errors.New("mandou coisa demais com a live no ar")

func leRelays(lista string) (relays []*url.URL, err error) {
	for _, r := range strings.Split(lista, ",") {
		u, err := url.Parse(r)
		if err != nil || u.Scheme != "wss" && u.Scheme != "ws" || u.Hostname() == "" {
			return nil, errors.New("-relays: informe endereços wss://, separados por vírgula e sem espaço")
		}
		relays = append(relays, u)
	}
	return relays, nil
}

// carteiro leva os pedidos dos relays à portaria, e a resposta a todos eles.
type carteiro struct {
	p      *portaria
	disca  func(context.Context, *url.URL) (net.Conn, error)
	deFora chan struct{} // um lugar para cada relay de fora por errDemais; feito por trabalha

	mu      sync.Mutex
	abertos map[chan []byte]bool // a fila de saída de cada conexão aberta
}

func novoCarteiro(p *portaria) *carteiro {
	return &carteiro{p: p, disca: disca, abertos: map[chan []byte]bool{}}
}

// disca usa só IPv4, como o resto do servidor.
func disca(ctx context.Context, u *url.URL) (net.Conn, error) {
	rede := &net.Dialer{Timeout: prazoRelay} // no wss, vale para o TLS também
	porta := u.Port()
	if porta == "" {
		porta = map[string]string{"ws": "80", "wss": "443"}[u.Scheme]
	}
	destino := net.JoinHostPort(u.Hostname(), porta)
	if u.Scheme == "ws" {
		return rede.DialContext(ctx, "tcp4", destino)
	}
	return (&tls.Dialer{NetDialer: rede}).DialContext(ctx, "tcp4", destino)
}

func (k *carteiro) trabalha(ctx context.Context, relays []*url.URL) {
	k.deFora = make(chan struct{}, min(maxDeFora, len(relays)/2))
	var todos sync.WaitGroup
	for _, u := range relays {
		todos.Go(func() { k.mantem(ctx, u) })
	}
	todos.Wait()
}

// mantem refaz a conexão com um relay sempre que ela cai. O sorteio espalha as 8 quando a queda foi da internet.
func (k *carteiro) mantem(ctx context.Context, u *url.URL) {
	var chegou volume
	pausa := menorPausa
	for primeira := true; ; primeira = false {
		inicio := time.Now()
		abriu, err := k.conversa(ctx, u, &chegou)
		if ctx.Err() != nil {
			return
		}
		if abriu || primeira { // o relay que continua fora não enche o log
			log.Printf("relay %s: sem conexão (%.200q)", u.Host, semEndereco(err))
		}
		if time.Since(inicio) >= conexaoFirme {
			pausa = menorPausa
		}
		espera := pausa - rand.N(pausa/2)
		pausa = min(2*pausa, maiorPausa)
		demais := errors.Is(err, errDemais)
		if demais {
			espera = pausaRelay
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(espera):
		}
		if demais {
			<-k.deFora
		}
	}
}

// semEndereco tira o que o Go põe em volta do motivo: os IPs dos dois lados não vão para o log.
func semEndereco(err error) error {
	for u := errors.Unwrap(err); u != nil; u = errors.Unwrap(err) {
		err = u
	}
	return err
}

// volume é quanto chegou de um relay na janela, em todas as conexões com ele.
type volume struct {
	desde          time.Time
	quadros, bytes int
}

func (v *volume) soma(quadros, bytes int) {
	if agora := time.Now(); agora.Sub(v.desde) >= janelaRelay {
		*v = volume{desde: agora}
	}
	v.quadros += quadros
	v.bytes += bytes
}

// contaQuadros acha os quadros do WebSocket no que passa. O pacote responde o ping e engole o pong sem contar a ninguém, e cada
// um dá trabalho com dois bytes só.
type contaQuadros struct {
	cabeca []byte // do quadro que está chegando, até dar para ler o tamanho
	falta  uint64 // do corpo dele
}

func (c *contaQuadros) conta(b []byte) (n int) {
	for len(b) > 0 {
		if c.falta > 0 {
			corpo := min(c.falta, uint64(len(b)))
			c.falta, b = c.falta-corpo, b[corpo:]
			continue
		}
		c.cabeca, b = append(c.cabeca, b[0]), b[1:]
		if len(c.cabeca) < 2 {
			continue
		}
		curto, inteira := c.cabeca[1]&0x7f, 2
		switch curto {
		case 126:
			inteira += 2
		case 127:
			inteira += 8
		}
		if len(c.cabeca) < inteira {
			continue
		}
		tamanho := uint64(0)
		if inteira == 2 {
			tamanho = uint64(curto)
		}
		for _, x := range c.cabeca[2:] {
			tamanho = tamanho<<8 | uint64(x)
		}
		c.falta = tamanho &^ (1 << 63) // o pacote também ignora esse bit: diferente dele, a conta se perderia
		c.cabeca = c.cabeca[:0]
		n++
	}
	return n
}

// vivo é uma conexão que não espera para sempre. O roteador que reinicia esquece a conexão e não avisa: sem isto, o servidor
// ficaria surdo por uns 15 min.
type vivo struct {
	net.Conn
	freia  func() error // perguntada antes de cada leitura, até dar erro
	fim    error        // o dela
	aberto bool         // antes disto é a abertura, em HTTP
	cabe   int          // quanto ainda aceita de abertura: o pacote do WebSocket não limita
	chegou *volume
	contaQuadros
}

func (v *vivo) Read(b []byte) (int, error) {
	if v.fim == nil {
		v.fim = v.freia()
	}
	if v.fim != nil { // no meio de um ping grande o pacote do WebSocket engole o erro, e lê de novo
		return 0, v.fim
	}
	if !v.aberto {
		if v.cabe == 0 {
			return 0, websocket.ErrFrameTooLarge
		}
		v.cabe--
		b = b[:1] // para na última letra dela, e a conta dos quadros começa no primeiro
	}
	_ = v.SetReadDeadline(time.Now().Add(relayMudo))
	n, err := v.Conn.Read(b)
	if v.aberto {
		v.chegou.soma(v.conta(b[:n]), n)
	}
	return n, err
}

func (v *vivo) Write(b []byte) (int, error) {
	_ = v.SetWriteDeadline(time.Now().Add(prazoEscrita))
	return v.Conn.Write(b)
}

// freia segura o relay que passou do limite. Sem live não há o que proteger.
func (k *carteiro) freia(ctx context.Context, v *volume) error {
	falta := janelaRelay - time.Since(v.desde)
	if falta <= 0 || v.quadros <= maxQuadrosRelay && v.bytes <= maxBytesRelay || len(k.p.s.todas()) == 0 {
		return nil
	}
	select {
	case k.deFora <- struct{}{}:
		return errDemais
	default: // já saíram muitos: este fica, sem ser lido até a janela acabar
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(falta):
		return nil
	}
}

// conversa liga num relay e escuta os pedidos até a conexão cair.
func (k *carteiro) conversa(ctx context.Context, u *url.URL, chegou *volume) (abriu bool, err error) {
	fio, err := k.disca(ctx, u)
	if err != nil {
		return false, err
	}
	defer fio.Close()
	defer context.AfterFunc(ctx, func() { _ = fio.Close() })()
	v := &vivo{Conn: fio, cabe: maxAbertura, chegou: chegou, freia: func() error { return k.freia(ctx, chegou) }}
	c, err := websocket.NewClient(&websocket.Config{
		Location: u, Origin: &url.URL{Scheme: "https", Host: u.Host}, Version: websocket.ProtocolVersionHybi13,
		Header: http.Header{"User-Agent": {"telinha-servidor"}}, // há proteção de site que barra quem não diz nada
	}, v)
	if err != nil {
		return false, err
	}
	v.aberto, c.MaxPayloadBytes = true, maxDoRelay
	log.Printf("relay %s: ligado", u.Host)

	fila, fim := make(chan []byte, filaDoRelay), make(chan struct{})
	defer close(fim)
	k.mu.Lock()
	k.abertos[fila] = true
	k.mu.Unlock()
	defer func() {
		k.mu.Lock()
		delete(k.abertos, fila)
		k.mu.Unlock()
	}()
	go func() {
		defer fio.Close() // não deu para escrever: acorda a leitura
		k.fala(c, fila, fim)
	}()
	err = k.escuta(c, u)
	if v.fim != nil { // a resposta ao ping falha logo depois, e o erro dela esconderia este
		err = v.fim
	}
	return true, err
}

// mandaPing: o pacote não faz isso sozinho. A resposta ele engole, e quem a percebe é o vivo.
var mandaPing = websocket.Codec{Marshal: func(any) ([]byte, byte, error) { return nil, websocket.PingFrame, nil }}

// fala é quem escreve num relay: a inscrição no tópico do servidor, as respostas e o ping.
func (k *carteiro) fala(c *websocket.Conn, fila <-chan []byte, fim <-chan struct{}) {
	ping := time.NewTicker(entrePings)
	defer ping.Stop()
	var inscrito *fechadura
	for {
		var err error
		if f := k.p.fechadura.Load(); f != inscrito { // a primeira, ou o endereço mudou: o mesmo nome troca a de antes
			inscrito = f
			// sem "since": com o relógio de alguém errado, ele esconderia o pedido
			err = websocket.JSON.Send(c, []any{"REQ", "srv", map[string]any{"kinds": []int{tipoDoTopico(f.topico)}, "#x": []string{f.topico}}})
		} else {
			select {
			case <-fim:
				return
			case <-inscrito.trocada:
			case m := <-fila:
				err = websocket.Message.Send(c, string(m))
			case <-ping.C:
				err = mandaPing.Send(c, nil)
			}
		}
		if err != nil {
			return
		}
	}
}

// publica põe a mensagem na fila de cada relay aberto. A fila cheia é de um relay que não está levando nada.
func (k *carteiro) publica(m []byte) {
	k.mu.Lock()
	defer k.mu.Unlock()
	for fila := range k.abertos {
		select {
		case fila <- m:
		default:
		}
	}
}

// quadros junta os pedaços em que alguns relays partem uma mensagem grande: o JSON diz onde ela acaba.
type quadros struct {
	c     *websocket.Conn
	resto []byte
	lido  int // desta mensagem
}

func (q *quadros) Read(b []byte) (int, error) {
	if len(q.resto) == 0 {
		if err := websocket.Message.Receive(q.c, &q.resto); err != nil {
			return 0, err
		}
		if q.lido += len(q.resto) + 16; q.lido > maxDoRelay { // o 16 é o trabalho de cada pedaço: o vazio também conta
			return 0, websocket.ErrFrameTooLarge
		}
	}
	n := copy(b, q.resto)
	q.resto = q.resto[n:]
	return n, nil
}

func (k *carteiro) escuta(c *websocket.Conn, u *url.URL) error {
	q := &quadros{c: c}
	d := json.NewDecoder(q)
	recusou := false
	for {
		var m []json.RawMessage
		q.lido = 0
		if err := d.Decode(&m); err != nil {
			var naoEJSON *json.SyntaxError
			var outraCoisa *json.UnmarshalTypeError
			if errors.As(err, &naoEJSON) { // o resto do pedaço não serve; o próximo começa outra mensagem
				q.resto, d = nil, json.NewDecoder(q)
			} else if !errors.As(err, &outraCoisa) {
				return err
			}
			m = nil
		}
		switch tipo := texto(m, 0); {
		case tipo == "EVENT" && len(m) == 3:
			k.entrega(u.Host, m[2])
		case tipo == "OK" && len(m) > 2 && string(m[2]) == "false" && !recusou: // com a hora daqui errada, todos recusam
			recusou = true
			log.Printf("relay %s: recusou a resposta: %.*q", u.Host, maxQue, texto(m, 3))
		case tipo == "CLOSED": // não ouvimos mais nada por ele
			return fmt.Errorf("recusou a inscrição: %.*q", maxQue, texto(m, 2))
		}
	}
}

func texto(m []json.RawMessage, i int) (s string) {
	if i < len(m) {
		_ = json.Unmarshal(m[i], &s)
	}
	return s
}

// entrega leva o pedido à portaria, se é um. Atender pode demorar: a leitura do relay não espera.
func (k *carteiro) entrega(relay string, bruto json.RawMessage) {
	var e struct {
		Content string `json:"content"`
	}
	if len(bruto) > 2*maxFio || json.Unmarshal(bruto, &e) != nil {
		return
	}
	if _, _, ok := k.p.fechadura.Load().filtra(e.Content); !ok {
		return
	}
	go func() {
		if m := k.p.liga(relay, e.Content); m != nil {
			k.publica(m)
		}
	}()
}
