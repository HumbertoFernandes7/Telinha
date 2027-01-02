// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"math"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

// Várias lives no mesmo servidor: quem cabe, o que cada pessoa ouve, e que uma não mexe na outra.

// noG5S são os limites dele: 45 Mbps, 5 pessoas, e cada live a mais pesando meio amigo.
func noG5S(c *config) { c.pesoEntrada = 0.5 }

func liveDeMentira(s *servidor, conta, nome string) *live {
	l := &live{s: s, titular: titular{conta: conta}, id: nome, ent: &entradaFalsa{}, video: h265Programa, fim: make(chan struct{})}
	l.lista.Store(&[]*espectador{})
	return l
}

// chega põe uma live no ar, sem substituir nenhuma.
func (s *servidor) chega(l *live) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.poeNoAr(l, nil)
}

func TestVariasNaLista(t *testing.T) {
	t.Parallel()
	s, _ := sobe(t, nil)
	ana, bia := liveDeMentira(s, "ana", nomeLive), liveDeMentira(s, "bia", outraLive)
	if err := s.chega(ana); err != nil {
		t.Fatal(err)
	}
	if err := s.chega(liveDeMentira(s, "ana", outraLive)); !errors.Is(err, errOcupado) || !slices.Equal(s.todas(), []*live{ana}) {
		t.Errorf("a segunda da mesma conta: %v, %d no ar", err, len(s.todas()))
	}
	if err := s.chega(bia); err != nil || !slices.Equal(s.todas(), []*live{ana, bia}) {
		t.Fatalf("a da Bia: %v, %d no ar", err, len(s.todas()))
	}
	if s.liveDe(ana.titular) != ana || s.liveDe(bia.titular) != bia || s.liveDe(titular{}) != nil || s.liveDe(titular{"ana", "outro"}) != nil {
		t.Error("liveDe trocou as lives")
	}
	// o amigo entra na live de quem chamou, e só nela
	_, o := ofertaDeAmigo(t, "H265r")
	pede := func(de *live, op string, live *live) error {
		_, err := s.despacha(de.titular, pedido{Op: op, Live: live.id, Amigo: "caio", Oferta: o}, time.Now())
		return err
	}
	if err := pede(bia, "entrar", bia); err != nil || len(ana.espectadores()) != 0 || len(bia.espectadores()) != 1 {
		t.Fatalf("entrar: %v, %d com a Ana e %d com a Bia", err, len(ana.espectadores()), len(bia.espectadores()))
	}
	for _, op := range []string{"entrar", "tirar", "encerrar"} {
		if err := pede(ana, op, bia); !errors.Is(err, errSemLive) {
			t.Errorf("%s na live da outra: %v", op, err)
		}
	}
	if err := pede(ana, "tirar", ana); err != nil || len(bia.espectadores()) != 1 {
		t.Errorf("o tirar da Ana: %v, e a Bia ficou com %d", err, len(bia.espectadores()))
	}
	if err := pede(bia, "tirar", bia); err != nil || len(bia.espectadores()) != 0 {
		t.Errorf("o tirar da Bia: %v, e ela ficou com %d", err, len(bia.espectadores()))
	}

	// o fim de uma não leva a outra
	if err := pede(bia, "encerrar", bia); err != nil || !acabou(bia) || acabou(ana) || !slices.Equal(s.todas(), []*live{ana}) {
		t.Errorf("encerrar: %v, sobraram %d", err, len(s.todas()))
	}
	for nome, l := range map[string]*live{"que acabou": bia, "nenhuma": nil} {
		if _, _, err := s.entra(l, o, identidade{}); !errors.Is(err, errSemLive) {
			t.Errorf("entrar na live %s: %v", nome, err)
		}
	}
	// acabou com a conexão do amigo já montada
	if err := bia.poe(&espectador{}); !errors.Is(err, errSemLive) || len(bia.espectadores()) != 0 {
		t.Errorf("pôr na live que acabou: %v, e ela ficou com %d", err, len(bia.espectadores()))
	}
	// e desligar o servidor leva todas
	caio := liveDeMentira(s, "caio", outraLive)
	s.lives.Store(&[]*live{ana, caio})
	if s.encerra("o servidor foi desligado"); !acabou(ana) || !acabou(caio) || s.noAr() != nil {
		t.Error("sobrou live com o servidor desligado")
	}
}

// A conta do teto, com os amigos conectados de cada live. Com uma só ela é a de sempre, seja qual for o peso.
func TestVariasTeto(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		peso   float64
		amigos []int
		teto   float64
	}{
		{0.5, []int{0, 0}, 16.36}, {0.5, []int{1, 1}, 16.36}, {0.5, []int{2, 1}, 11.69}, {0.5, []int{3, 1}, 9.09}, {0.5, []int{2, 2}, 9.09},
		{0.5, []int{1, 1, 1}, 10.23}, {0.5, []int{1, 2, 1}, 8.18},
		{0, []int{1, 1}, 20}, {0, []int{2, 1}, 13.64}, {1, []int{1, 1}, 13.64},
		{0.5, []int{0}, 20}, {0.5, []int{1}, 20}, {0.5, []int{2}, 20}, {0.5, []int{3}, 13.64}, {0.5, []int{4}, 10.23}, {0.5, []int{5}, 8.18}, {10, []int{5}, 8.18},
	} {
		s := &servidor{cfg: config{totalMbps: 45, liveMbps: 20, maxEspectadores: 5, pesoEntrada: c.peso}}
		var lives []*live
		for _, n := range c.amigos {
			l := liveDeMentira(s, "", "")
			lista := []*espectador{{}} // um que não consegue conectar não muda o teto de ninguém
			for range n {
				e := &espectador{}
				e.conectado.Store(true)
				lista = append(lista, e)
			}
			l.lista.Store(&lista)
			lives = append(lives, l)
		}
		s.lives.Store(&lives)
		for i, l := range lives {
			if v := arredonda(l.tetoCheio()); v != c.teto {
				t.Errorf("peso %v, amigos %v: o teto da %dª é %v, esperado %v", c.peso, c.amigos, i+1, v, c.teto)
			}
		}
		if n := c.amigos[0]; len(lives) == 1 && lives[0].tetoCheio() != min(20, 45/cabecalhos/float64(max(1, n))) {
			t.Errorf("sozinha com %d: %v", n, lives[0].tetoCheio())
		}
		// a que acabou ainda faz a conta uma vez, e continua dentro dela
		resto := lives[1:]
		s.lives.Store(&resto)
		if v := arredonda(lives[0].tetoCheio()); v != c.teto {
			t.Errorf("peso %v, amigos %v: fora da lista, o teto da 1ª é %v, esperado %v", c.peso, c.amigos, v, c.teto)
		}
	}
}

// Quem entra ou sai de uma live muda o teto de todas na hora, sem esperar o segundo seguinte.
func TestVariasAvisaTodas(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, noG5S)
	ana, bia := liveDeMentira(s, "", nomeLive), liveDeMentira(s, "bia", outraLive)
	if s.chega(ana) != nil || ana.ent.(*entradaFalsa).mbps() != 20 {
		t.Errorf("a Ana, sozinha, começou com o teto em %v", ana.ent.(*entradaFalsa).mbps())
	}
	if s.chega(bia) != nil {
		t.Fatal("a Bia não coube")
	}
	tetos := func() [2]float64 { return [2]float64{ana.ent.(*entradaFalsa).mbps(), bia.ent.(*entradaFalsa).mbps()} }
	vem := func(oque string, quer float64) {
		t.Helper()
		espera(t, oque, 10*time.Second, func() bool { return tetos() == [2]float64{quer, quer} })
	}
	ja := func(oque string, quer float64) {
		t.Helper()
		if v := tetos(); v != [2]float64{quer, quer} {
			t.Errorf("%s: %v, esperado %v nas duas", oque, v, quer)
		}
	}
	pede := func(nome string) (*amigo, string) {
		a, o := ofertaDeAmigo(t, "H265r")
		return a, fala(t, url, "entrar", campos{"amigo": nome, "oferta": o}).Resposta
	}
	ja("a live da Bia começou", 16.36)
	entra(t, url, "caio")
	vem("o primeiro amigo da Ana conectar", 16.36)
	entra(t, url, "davi")
	vem("o segundo conectar", 11.69)
	pede("eva")
	s.avisaTetos()
	ja("a Eva não consegue conectar", 11.69)
	davi, resposta := pede("davi")
	ja("o Davi voltou, e a conexão nova ainda não fechou", 16.36)
	responde(t, davi, resposta)
	vem("o Davi conectar de novo", 11.69)
	fala(t, url, "tirar", campos{"amigo": "davi"})
	ja("o Davi saiu", 16.36)
	if bia.encerra(fimEncerrada); tetos()[0] != 20 {
		t.Errorf("a live da Bia acabou, e o teto da Ana é %v", tetos()[0])
	}

	// e a que começa já nasce com o dela
	ana.encerra(fimEncerrada)
	l, _, err := s.inicia(titular{"caio", ""}, nil, nomeLive, nil, h265Programa, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	e := l.ent.(*entradaUDP)
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.tetoKbps != 20000 {
		t.Errorf("a live começou com o teto em %d kbps", e.tetoKbps)
	}
}

// O /estado traz todas as lives, cada uma com o seu número, e as somas do aparelho. Nada nele diz quem é quem.
func TestVariasEstado(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, noG5S)
	ana, bia := liveDeMentira(s, idAna, nomeLive), liveDeMentira(s, idBia, outraLive)
	for _, l := range []*live{ana, bia} {
		if err := s.chega(l); err != nil {
			t.Fatal(err)
		}
	}
	poe := func(l *live, conectado bool, mbps, reenvio float64) {
		pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pc.Close() })
		e := &espectador{identidade: identidade{amigo: "caio", quem: idDono, impressao: "impressao"}, id: novoID(), pc: pc}
		e.conectado.Store(conectado)
		e.saida.mbps.Store(math.Float64bits(mbps))
		e.reenvio.taxa.mbps.Store(math.Float64bits(reenvio))
		lista := append(slices.Clone(l.espectadores()), e)
		l.lista.Store(&lista)
	}
	ana.entrada.mbps.Store(math.Float64bits(12))
	bia.entrada.mbps.Store(math.Float64bits(7))
	poe(bia, true, 25, 1)
	poe(bia, false, 0, 0)

	pega := func() (e estado, corpo string) {
		t.Helper()
		codigo, corpo, _ := pede(t, "GET", url+"/estado", tokenTeste, "")
		if err := json.Unmarshal([]byte(corpo), &e); codigo != http.StatusOK || err != nil {
			t.Fatalf("/estado: %d %v %s", codigo, err, corpo)
		}
		return e, corpo
	}
	e, corpo := pega()
	if len(e.Lives) != 2 || e.Lives[0].Numero != 1 || e.Lives[1].Numero != 2 || len(e.Lives[0].Espectadores) != 0 || len(e.Lives[1].Espectadores) != 2 {
		t.Fatalf("as lives: %s", corpo)
	}
	// Ana sem ninguém ocupa um lugar, e a Bia os dois dela, conectados ou não. Na banda só conta quem conectou.
	if e.Lugares != 3 || e.NivelMbps != 16.36 || e.EntradaMbps != 19 || e.SaidaMbps != 26 || e.Lives[1].SaidaMbps != 26 || e.AcimaDoTotal {
		t.Errorf("o aparelho: %s", corpo)
	}
	// cada uma cabe sozinha no total, e as duas juntas não
	poe(ana, true, 22, 0)
	if e, corpo = pega(); e.SaidaMbps != 48 || !e.AcimaDoTotal || e.Lives[0].SaidaMbps != 22 {
		t.Errorf("acima do total: %s", corpo)
	}
	for _, segredo := range []string{idAna, idBia, idDono, nomeLive, outraLive, "caio", "impressao", `"live":`} {
		if strings.Contains(corpo, segredo) {
			t.Errorf("o /estado traz %q: %s", segredo, corpo)
		}
	}
}

// registroGuardado recebe o log enquanto o servidor ainda escreve nele.
type registroGuardado struct {
	mu sync.Mutex
	b  strings.Builder
}

func (r *registroGuardado) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.b.Write(p)
}

func (r *registroGuardado) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.b.String()
}

// Toda linha de uma live começa com o número dela. Sem t.Parallel: o log é um só para o programa todo.
func TestVariasRegistro(t *testing.T) {
	var saida registroGuardado
	antes := log.Writer()
	log.SetOutput(&saida)
	t.Cleanup(func() { log.SetOutput(antes) })
	s, url := sobe(t, nil)

	l, _, err := s.inicia(titular{}, nil, nomeLive, nil, h265Programa, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	entra(t, url, "caio")
	espera(t, "o amigo conectar", 10*time.Second, func() bool { return l.conectados() == 1 })
	fala(t, url, "tirar", campos{"amigo": "caio"})
	l.encerra(fimEncerrada)
	transmite(t, url, "H265", 5*time.Millisecond)

	// as da banda, numa terceira
	c := novaCasa(t, 3)
	c.l.numero = 3
	c.l.baixa("teste")
	c.l.banda.corte.Store(19.5e6)
	c.l.levanta(c.agora)
	agora := c.agora
	for i, e := range c.l.espectadores() {
		e.medida.relatoEm, e.medida.janelaEm, e.medida.deviam, e.medida.altos = agora, agora.Add(-time.Second), 1000, 0
		if i == 0 {
			e.medida.faltam, e.medida.altos, e.medida.fracaDesde = 200, 1, agora.Add(-tempoFraco)
		}
	}
	c.l.cuidaDaPerda(agora)
	c.l.entrada.mbps.Store(math.Float64bits(100))
	for range 3 {
		c.l.entraDemais(time.Second)
	}

	texto := saida.String()
	for _, quer := range []string{
		"live 1: no ar pelo programa de captura: H265", "live 1: espectador ", " conectado", " saiu: tirado", "live 1: encerrada: encerrada",
		"live 2: no ar: H265", "live 3: teto de 13.6 para 10.9 Mbps: teste", "live 3: teto de volta a 13.6", "live 3: espectador ",
		" perde mais de 15%", "live 3: quem transmite manda",
	} {
		if !strings.Contains(texto, quer) {
			t.Errorf("falta %q no log:\n%s", quer, texto)
		}
	}
	for _, linha := range strings.Split(texto, "\n") {
		if strings.Contains(linha, "espectador ") && !strings.Contains(linha, "live ") {
			t.Errorf("linha sem o número da live: %q", linha)
		}
	}
	for _, segredo := range []string{nomeLive, "caio", "conta-caio"} {
		if strings.Contains(texto, segredo) {
			t.Errorf("o log traz %q:\n%s", segredo, texto)
		}
	}
}

func acabou(l *live) bool {
	select {
	case <-l.fim:
		return true
	default:
		return false
	}
}

// Quem pergunta no meio do fim de uma live espera os avisos dele. Antes disso, a resposta diria que não cabe outra, por causa de
// uma live que o "mudou", que já chegou a quem perguntou, diz que acabou, e nenhum outro aviso viria corrigir.
func TestVariasRespostaNoFim(t *testing.T) {
	t.Parallel()
	s := &servidor{cfg: config{totalMbps: 45, liveMbps: 20, maxEspectadores: 1}}
	l := liveDeMentira(s, "ana", nomeLive)
	s.lives.Store(&[]*live{l})
	s.balcao.mu.Lock() // o fim para no primeiro aviso, com s.mu tomado
	go l.encerra(fimEncerrada)
	for s.mu.TryLock() {
		s.mu.Unlock()
		time.Sleep(time.Millisecond)
	}
	situacao, dela, noEstado := make(chan error, 1), make(chan *live, 1), make(chan estado, 1)
	go func() { _, err := s.situacao(titular{"bia", ""}); situacao <- err }()
	go func() { dela <- s.liveDe(l.titular) }()
	go func() { noEstado <- s.estado() }()
	time.Sleep(100 * time.Millisecond)
	if len(situacao) > 0 || len(dela) > 0 || len(noEstado) > 0 {
		t.Errorf("no meio do fim, respondeu: estado %v, liveDe %v, /estado %v", len(situacao) > 0, len(dela) > 0, len(noEstado) > 0)
	}
	s.balcao.mu.Unlock()
	if err := <-situacao; err != nil {
		t.Errorf("estado depois do fim: %v", err)
	}
	if <-dela != nil {
		t.Error("liveDe ainda acha a que acabou")
	}
	if e := <-noEstado; len(e.Lives) != 0 {
		t.Errorf("o /estado depois do fim: %d lives", len(e.Lives))
	}
}

// O silêncio conta do pedido que começou a live, no relógio da portaria, mesmo que ela não diga mais nada.
func TestVariasSilencioComecaNoIniciar(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	ana := b.liga(novoCliente(t, idAna))
	b.anda(5 * time.Minute)
	if r := ana.pede("iniciar", pedidoIniciar(nil)); r.Op != "pronto" {
		t.Fatalf("iniciar: %s %q", r.Op, r.Motivo)
	}
	b.anda(semTransmissor - time.Second)
	if b.p.vistoria(); b.s.noAr() == nil {
		t.Error("a live acabou antes da hora")
	}
	b.anda(time.Second)
	if b.p.vistoria(); b.s.noAr() != nil {
		t.Error("calada, a live continua")
	}
}

// O WHIP recusado já tem uma conexão montada: se ela ficar aberta, o synctest acusa o que sobrou rodando.
func TestVariasRecusadaNaoSobra(t *testing.T) {
	t.Parallel()
	_, o := ofertaDeAmigo(t, "H265r")
	synctest.Test(t, func(t *testing.T) {
		s := &servidor{mux: &ice.UniversalUDPMuxDefault{}}
		s.lives.Store(&[]*live{liveDeMentira(s, "", nomeLive)})
		if _, _, err := s.transmite(titular{}, o); !errors.Is(err, errOcupado) {
			t.Error(err)
		}
	})
}

// duasNoAr é a Ana e a Bia, as duas na lista de acesso e com a live no ar. A Bia é a segunda: quem só olhasse a primeira não a
// acharia.
func duasNoAr(t *testing.T, muda ...func(*config)) (b *bancada, ana, bia *live) {
	t.Helper()
	b = comAcesso(t, muda...)
	if _, err := b.p.lista.libera(idBia, "Bia", time.Now()); err != nil {
		t.Fatal(err)
	}
	ana, bia = liveDeMentira(b.s, idAna, nomeLive), liveDeMentira(b.s, idBia, outraLive)
	agora := b.p.agora()
	ana.ouvido.Store(&agora)
	bia.ouvido.Store(&agora)
	b.s.lives.Store(&[]*live{ana, bia})
	return b, ana, bia
}

func (b *bancada) tem(c *canal) bool {
	b.p.mu.Lock()
	defer b.p.mu.Unlock()
	return b.p.canais[c]
}

// Um pedido demorado segura os outros da mesma conta, de qualquer PC dela, e não os de outra.
func TestVariasPortas(t *testing.T) {
	t.Parallel()
	b, ana, bia := duasNoAr(t)
	pede := func(de titular, op string, l *live) chan error {
		veio := make(chan error, 1)
		go func() {
			_, err := b.s.despacha(de, pedido{Op: op, Live: l.id, Amigo: "caio"}, time.Now())
			veio <- err
		}()
		return veio
	}
	porta := b.s.balcao.portaDe(idAna)
	porta.Lock() // um "entrar" da Ana, ainda juntando as rotas
	outroPC := pede(titular{idAna, "outro PC"}, "encerrar", ana)
	for _, op := range []string{"tirar", "encerrar"} {
		select {
		case err := <-pede(bia.titular, op, bia):
			if err != nil {
				t.Errorf("%s da Bia: %v", op, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("o %s da Bia espera a Ana", op)
		}
	}
	select {
	case <-outroPC:
		t.Fatal("o outro PC da Ana passou na frente")
	case <-time.After(100 * time.Millisecond):
	}
	porta.Unlock()
	if err := <-outroPC; !errors.Is(err, errSemLive) || acabou(ana) || !acabou(bia) {
		t.Errorf("o outro PC da Ana: %v", err)
	}
}

func pedeIniciar(s *servidor, de titular, nome string) chan campos {
	return pedeEm(s, de, pedido{Op: "iniciar", Live: nome, Largura: 1920, Altura: 1080, Fps: 60})
}

// pedeEm faz o pedido sem esperar, e traz a resposta como ela vai para o plugin.
func pedeEm(s *servidor, de titular, p pedido) chan campos {
	veio := make(chan campos, 1)
	go func() {
		r, err := s.despacha(de, p, time.Now())
		if err != nil {
			r = campos{"op": "erro", "motivo": motivoDoErro(err)}
		}
		veio <- r
	}()
	return veio
}

// amigoDeMentira nunca conecta: ocupa um lugar, e tem uma conexão só para haver o que fechar.
func amigoDeMentira(t *testing.T) *espectador {
	t.Helper()
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return &espectador{identidade: identidade{amigo: novoID()}, id: novoID(), pc: pc}
}

// ficaCom deixa a live com n amigos, sem passar pela conta de quem cabe.
func (l *live) ficaCom(t *testing.T, n int) {
	t.Helper()
	lista := []*espectador{}
	for range n {
		lista = append(lista, amigoDeMentira(t))
	}
	l.lista.Store(&lista)
}

// Com o servidor lotado, quem recomeça a live não perde o lugar no meio da troca: nem para a live de outra pessoa, nem para um
// amigo na live de outra.
func TestVariasTroca(t *testing.T) {
	t.Parallel()
	_, o := ofertaDeAmigo(t, "H265r")
	for _, c := range []struct {
		quem, motivo string
		lugares      int
		bia          bool // já está no ar
		pedido       pedido
	}{
		{"a live da Bia", "ocupado", 1, false, pedido{Op: "iniciar", Live: outraLive, Largura: 1920, Altura: 1080, Fps: 60}},
		{"o segundo amigo da Bia", "cheio", 2, true, pedido{Op: "entrar", Live: outraLive, Amigo: "caio", Oferta: o}},
	} {
		s, _ := sobe(t, func(c2 *config) { c2.maxEspectadores = c.lugares })
		ana, bia := liveDeMentira(s, "ana", nomeLive), liveDeMentira(s, "bia", outraLive)
		var chegou chan campos
		ana.ent = aoFechar{ana.ent, func() { // no meio da troca
			chegou = pedeEm(s, bia.titular, c.pedido)
			for prazo := time.Now().Add(200 * time.Millisecond); time.Now().Before(prazo) && len(chegou) == 0; time.Sleep(time.Millisecond) {
			}
		}}
		s.lives.Store(&[]*live{ana})
		if c.bia {
			bia.ficaCom(t, 1)
			s.lives.Store(&[]*live{ana, bia})
		}
		if r := <-pedeIniciar(s, ana.titular, "aaaaaaaaaaaaaaaa"); r["op"] != "pronto" {
			t.Errorf("%s chegou, e a Ana, que já estava no ar, ouviu %v %v", c.quem, r["op"], r["motivo"])
		}
		if r := <-chegou; r["motivo"] != c.motivo {
			t.Errorf("%s no meio da troca: %v %v", c.quem, r["op"], r["motivo"])
		}
	}
}

// Quem recomeça troca a própria live, mesmo com o servidor lotado, e a de outra conta segue no ar. Se a nova não entra, a antiga
// continua.
func TestVariasRecomeco(t *testing.T) {
	t.Parallel()
	b, ana, bia := duasNoAr(t, noG5S)
	ana.ficaCom(t, 2)
	bia.ficaCom(t, 2)
	if _, err := b.s.situacao(titular{idDono, ""}); !errors.Is(err, errOcupado) {
		t.Fatalf("devia estar lotado: %v", err)
	}
	if r := <-pedeIniciar(b.s, ana.titular, "aaaaaaaaaaaaaaaa"); r["op"] != "pronto" {
		t.Errorf("a Ana ouviu %v %v", r["op"], r["motivo"])
	}
	nova := b.s.liveDe(ana.titular)
	if !acabou(ana) || acabou(bia) || nova == nil || nova.id != "aaaaaaaaaaaaaaaa" || !slices.Equal(b.s.todas(), []*live{bia, nova}) {
		t.Errorf("a Ana recomeçou: a antiga dela acabou %v, a da Bia %v, e ficaram %d", acabou(ana), acabou(bia), len(b.s.todas()))
	}

	b, ana, bia = duasNoAr(t, func(c *config) { c.maxEspectadores = 1 }) // mais do que cabe: nem a troca passa
	if r := <-pedeIniciar(b.s, ana.titular, "aaaaaaaaaaaaaaaa"); r["motivo"] != "ocupado" || r["quem"] != nil {
		t.Errorf("sem caber, a Ana ouviu %v %v de %v", r["op"], r["motivo"], r["quem"])
	}
	if acabou(ana) || acabou(bia) || b.s.liveDe(ana.titular) != ana || sessoes(b.s) != 0 {
		t.Errorf("a nova não entrou, e a antiga acabou %v; %d sessões", acabou(ana), sessoes(b.s))
	}
}

// A vaga já é de quem começou quando o servidor pergunta o endereço ao STUN, e ninguém espera por ele.
func TestVariasSTUNMudo(t *testing.T) {
	t.Parallel()
	mudo, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer mudo.Close()
	s, _ := sobe(t, func(c *config) { c.stun = mudo.LocalAddr().String() })
	de := titular{conta: "ana"}
	ana := pedeIniciar(s, de, nomeLive)
	_ = mudo.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, _, err = mudo.ReadFrom(make([]byte, 1500)); err != nil {
		t.Fatal(err)
	}
	if !s.mu.TryLock() {
		t.Error("o STUN de quem começou segura as outras contas")
	} else {
		s.mu.Unlock()
	}
	if s.liveDe(de) == nil {
		t.Error("a live ainda não está no ar")
	}
	if r := <-ana; r["op"] != "pronto" {
		t.Errorf("a Ana: %v", r)
	}
}

// As duas transmitem juntas, e cada amigo recebe só a sua. O fim de uma não mexe na outra.
func TestVariasLives(t *testing.T) {
	t.Parallel()
	b := comAcesso(t, noG5S)
	if _, err := b.p.lista.libera(idBia, "Bia", time.Now()); err != nil {
		t.Fatal(err)
	}
	ana, bia := b.liga(novoCliente(t, idAna)), b.liga(novoCliente(t, idBia))
	bia.live = outraLive
	daAna, daBia := b.transmite(t, ana), b.transmite(t, bia)
	caio, davi := entraPelo(t, ana, "caio", ""), entraPelo(t, bia, "davi", "")
	vendo(t, caio) // com o Davi já na da Bia
	for _, x := range []struct {
		ponta *ponta
		amigo *amigo
		fio   *fio
	}{{ana, caio, daAna}, {bia, davi, daBia}} {
		confere(t, x.amigo, x.fio.programa)
		if r := x.ponta.pede("estado", nil); r.Live != x.ponta.live || r.Quem != "" || r.TetoKbps != 16363 {
			t.Errorf("estado de quem transmite %s: %+v", x.ponta.live, r)
		}
	}
	ana.ok("encerrar", nil)
	espera(t, "o amigo da Ana sair", 3*time.Second, fechada(caio))
	vendo(t, davi)
	confere(t, davi, daBia.programa)
	ana.esperaAvisos("mudou:"+nomeLive, "mudou:"+outraLive, "amigoEntrou:caio", "encerrada:encerrada", "mudou:")
	bia.esperaAvisos("mudou:"+nomeLive, "mudou:"+outraLive, "amigoEntrou:davi", "mudou:")
}

// Quem cabe, um de cada vez, na ordem: cada live e logo os amigos dela. Só o último pode ouvir não, e ele não tira ninguém.
func TestVariasLotado(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		peso   float64
		amigos []int
		falha  error
		teto   float64 // de todas, com os amigos conectados
	}{
		{0.5, []int{0}, nil, 20}, {0.5, []int{1}, nil, 20}, {0.5, []int{2}, nil, 20}, {0.5, []int{3}, nil, 13.64},
		{0.5, []int{4}, nil, 10.23}, {0.5, []int{5}, nil, 8.18}, {0.5, []int{6}, errLotado, 8.18},

		{0.5, []int{0, 0}, nil, 16.36}, {0.5, []int{1, 1}, nil, 16.36}, {0.5, []int{2, 1}, nil, 11.69}, {0.5, []int{1, 2}, nil, 11.69},
		{0.5, []int{3, 1}, nil, 9.09}, {0.5, []int{2, 2}, nil, 9.09}, {0.5, []int{3, 0}, nil, 9.09},
		{0.5, []int{3, 2}, errSemBanda, 9.09}, {0.5, []int{2, 3}, errSemBanda, 9.09}, {0.5, []int{4, 0}, errOcupado, 10.23},
		{0.5, []int{5, 0}, errOcupado, 8.18},

		{0.5, []int{1, 1, 1}, nil, 10.23}, {0.5, []int{0, 0, 0}, nil, 10.23}, {0.5, []int{2, 1, 1}, nil, 8.18}, {0.5, []int{1, 1, 2}, nil, 8.18},
		{0.5, []int{1, 1, 3}, errSemBanda, 8.18}, {0.5, []int{2, 2, 0}, errOcupado, 9.09}, {0.5, []int{1, 1, 1, 0}, errOcupado, 10.23},

		// no cabo, sem o peso, só os lugares acabam
		{0, []int{1, 1, 1, 1, 1}, nil, 8.18}, {0, []int{0, 0, 0, 0, 0, 0}, errOcupado, 8.18}, {0, []int{4, 2}, errLotado, 8.18},
	} {
		s := &servidor{cfg: config{totalMbps: 45, liveMbps: 20, maxEspectadores: 5, pesoEntrada: c.peso}}
		var errou error
		var ultimo *espectador // o último que entrou
		var onde *live
		tenta := func(err error) {
			if errou != nil {
				t.Errorf("peso %v, %v: %v antes do fim", c.peso, c.amigos, errou)
			}
			errou = err
		}
		for i, n := range c.amigos {
			l := liveDeMentira(s, strconv.Itoa(i), "")
			tenta(s.chega(l))
			for range n {
				e := amigoDeMentira(t)
				err := l.poe(e)
				if err == nil {
					ultimo, onde = e, l
				}
				tenta(err)
			}
		}
		if !errors.Is(errou, c.falha) {
			t.Errorf("peso %v, %v: o último ouviu %v, esperado %v", c.peso, c.amigos, errou, c.falha)
		}
		// com tudo tomado, quem já está dentro refaz a conexão
		if ultimo != nil {
			de := *onde.lista.Load()
			volta := &espectador{identidade: ultimo.identidade, id: novoID(), pc: ultimo.pc}
			if err := onde.poe(volta); err != nil || len(onde.espectadores()) != len(de) {
				t.Errorf("peso %v, %v: o mesmo amigo de novo: %v, e a live ficou com %d de %d", c.peso, c.amigos, err, len(onde.espectadores()), len(de))
			}
		}
		for _, l := range s.todas() {
			for _, e := range l.espectadores() {
				e.conectado.Store(true)
			}
		}
		s.avisaTetos()
		for i, l := range s.todas() {
			if v := l.ent.(*entradaFalsa).mbps(); v != c.teto {
				t.Errorf("peso %v, %v: o teto da %dª ficou em %v, esperado %v", c.peso, c.amigos, i+1, v, c.teto)
			}
		}
	}
}

// Dois chegam juntos e só há lugar para um, seja live ou amigo de lives diferentes.
func TestVariasUltimoLugar(t *testing.T) {
	t.Parallel()
	ana, bia := titular{conta: "ana"}, titular{conta: "bia"}
	junto := func(a, b func() error) (entraram int, recusa error) {
		erros, larga := make(chan error, 2), make(chan struct{})
		for _, f := range []func() error{a, b} {
			go func() { <-larga; erros <- f() }()
		}
		close(larga)
		for range 2 {
			if err := <-erros; err == nil {
				entraram++
			} else {
				recusa = err
			}
		}
		return entraram, recusa
	}
	s, _ := sobe(t, func(c *config) { c.maxEspectadores = 1 })
	inicia := func(de titular) func() error {
		return func() error {
			_, err := s.despacha(de, pedido{Op: "iniciar", Live: nomeLive, Largura: 1920, Altura: 1080, Fps: 60}, time.Now())
			return err
		}
	}
	for range 100 {
		if n, err := junto(inicia(ana), inicia(bia)); n != 1 || !errors.Is(err, errOcupado) || len(s.todas()) != 1 {
			t.Fatalf("duas contas: entraram %d, %d no ar, e a outra ouviu %v", n, len(s.todas()), err)
		}
		s.noAr().encerra(fimEncerrada)
	}
	// dois PCs da mesma conta: o segundo ouve que é dela mesma, e não derruba o primeiro
	a, b := pedeIniciar(s, titular{"ana", "um PC"}, nomeLive), pedeIniciar(s, titular{"ana", "outro PC"}, outraLive)
	r, outro := <-a, <-b
	if r["op"] != "pronto" {
		r, outro = outro, r
	}
	if r["op"] != "pronto" || outro["motivo"] != "ocupado" || outro["quem"] != "ana" || len(s.todas()) != 1 {
		t.Errorf("dois PCs: %v, e o outro %v de %v; %d no ar", r["op"], outro["motivo"], outro["quem"], len(s.todas()))
	}

	for _, c := range []struct {
		lugares int
		falha   error
	}{{5, errSemBanda}, {4, errLotado}} {
		s := &servidor{cfg: config{totalMbps: 45, liveMbps: 20, maxEspectadores: c.lugares, pesoEntrada: 0.5}}
		da, db := liveDeMentira(s, "ana", nomeLive), liveDeMentira(s, "bia", outraLive)
		s.lives.Store(&[]*live{da, db})
		for range 200 {
			da.lista.Store(&[]*espectador{{}, {}})
			db.lista.Store(&[]*espectador{{}})
			n, err := junto(func() error { return da.poe(&espectador{}) }, func() error { return db.poe(&espectador{}) })
			if total := len(da.espectadores()) + len(db.espectadores()); n != 1 || total != 4 || !errors.Is(err, c.falha) {
				t.Fatalf("dois amigos: entraram %d, ficaram %d, e o outro ouviu %v", n, total, err)
			}
		}
	}
}

// O que vai pelo fio para o plugin 0.4.20, letra por letra: para ele, um campo que falta não é o mesmo que um vazio. A live e a
// conta de outra pessoa não aparecem em resposta nenhuma.
func TestVariasPluginAntigo(t *testing.T) {
	t.Parallel()
	b := comAcesso(t, noG5S, func(c *config) { c.prazoConectar = time.Minute }) // os amigos nunca conectam: só importa o lugar
	if _, err := b.p.lista.libera(idBia, "Bia", time.Now()); err != nil {
		t.Fatal(err)
	}
	ana, outroPC, bia, dono := b.abre(titular{idAna, "x"}), b.abre(titular{idAna, "outro PC"}), b.abre(titular{idBia, "x"}), b.abre(titular{idDono, "x"})
	escrito := func(r campos) string { v, _ := json.Marshal(r); return string(v) }
	pede := func(c *canal, op string, mais campos) string {
		m := campos{"v": 1, "n": 7, "op": op}
		for k, v := range mais {
			m[k] = v
		}
		b.anda(time.Second)
		return escrito(b.p.responde(c, []byte(escrito(m))))
	}
	quer := func(oque, veio, esperado string) {
		t.Helper()
		if veio != esperado {
			t.Errorf("%s:\n  %s\nesperava\n  %s", oque, veio, esperado)
		}
	}
	// só os nomes dos campos, onde o valor é sorteado
	tem := func(oque, veio, op string, nomes ...string) (r campos) {
		t.Helper()
		_ = json.Unmarshal([]byte(veio), &r)
		if v := slices.Sorted(maps.Keys(r)); r["op"] != op || !slices.Equal(v, nomes) {
			t.Errorf("%s: %s, com %v", oque, veio, v)
		}
		return r
	}
	pronto := func(oque, veio string, teto float64) {
		t.Helper()
		r := tem(oque, veio, "pronto", "desce", "maxAmigos", "n", "op", "rotas", "salDesce", "salSobe", "sid", "sobe", "tetoKbps", "v")
		if r["tetoKbps"] != teto || r["maxAmigos"] != 5.0 {
			t.Errorf("%s: teto %v para %v amigos", oque, r["tetoKbps"], r["maxAmigos"])
		}
	}
	estado := func(live string, teto int, quem string) string {
		if quem != "" {
			quem = `,"quem":"` + quem + `"`
		}
		return fmt.Sprintf(`{"live":"%s","max":5,"n":7,"op":"estado"%s,"tetoKbps":%d,"v":1}`, live, quem, teto)
	}
	oi := func(live string, teto int, quem string) string {
		if quem != "" {
			quem = `,"quem":"` + quem + `"`
		}
		return fmt.Sprintf(`{"dono":"%s","live":"%s","max":5,"op":"oi"%s,"tetoKbps":%d,"v":1,"versao":1}`, idDono, live, quem, teto)
	}
	const ocupado = `{"motivo":"ocupado","n":7,"op":"erro","v":1}`
	erro := func(motivo string) string { return strings.Replace(ocupado, "ocupado", motivo, 1) }
	ocupadoPorMim := strings.Replace(ocupado, `"erro"`, `"erro","quem":"`+idAna+`"`, 1)

	quer("oi, sem live nenhuma", escrito(b.p.oi(ana)), oi("", 20000, ""))
	quer("estado, sem live nenhuma", pede(ana, "estado", nil), estado("", 20000, ""))
	pronto("iniciar", pede(ana, "iniciar", pedidoIniciar(nil)), 20000)
	quer("estado, a live é minha", pede(ana, "estado", nil), estado(nomeLive, 20000, ""))
	quer("oi, a live é minha", escrito(b.p.oi(ana)), oi(nomeLive, 20000, ""))
	quer("estado, cabe, com a de outra pessoa no ar", pede(bia, "estado", nil), estado("", 20000, ""))
	quer("oi, cabe, com a de outra pessoa no ar", escrito(b.p.oi(bia)), oi("", 20000, ""))
	quer("estado, a minha em outro PC", pede(outroPC, "estado", nil), estado(nomeLive, 20000, idAna))
	quer("oi, a minha em outro PC", escrito(b.p.oi(outroPC)), oi(nomeLive, 20000, idAna))
	quer("iniciar, a minha em outro PC", pede(outroPC, "iniciar", pedidoIniciar(campos{"live": outraLive})), ocupadoPorMim)
	pronto("iniciar, com a de outra pessoa no ar", pede(bia, "iniciar", pedidoIniciar(campos{"live": outraLive})), 16363)
	quer("estado, com as duas", pede(ana, "estado", nil), estado(nomeLive, 16363, ""))
	quer("estado, cabe uma terceira", pede(dono, "estado", nil), estado("", 20000, ""))

	_, o := ofertaDeAmigo(t, "H265r")
	entra := func(c *canal, live, nome string) string {
		return pede(c, "entrar", campos{"live": live, "amigo": nome, "oferta": o})
	}
	for _, nome := range []string{"um", "dois", "tres"} {
		if r := tem("entrar", entra(ana, nomeLive, nome), "entrou", "amigo", "n", "op", "resposta", "v"); r["amigo"] != nome {
			t.Errorf("entrou %v, e não %s", r["amigo"], nome)
		}
	}
	// lotou
	quer("estado, lotado", pede(dono, "estado", nil), ocupado)
	quer("iniciar, lotado", pede(dono, "iniciar", pedidoIniciar(campos{"live": "aaaaaaaaaaaaaaaa"})), ocupado)
	quer("iniciar torto, lotado", pede(dono, "iniciar", nil), ocupado)
	quer("oi, lotado", escrito(b.p.oi(dono)), oi("", 20000, ""))
	quer("estado, lotado, a live é minha", pede(ana, "estado", nil), estado(nomeLive, 16363, ""))
	quer("estado, lotado, a live é da outra", pede(bia, "estado", nil), estado(outraLive, 16363, ""))
	quer("estado, lotado, a minha em outro PC", pede(outroPC, "estado", nil), estado(nomeLive, 16363, idAna))
	quer("iniciar, lotado, a minha em outro PC", pede(outroPC, "iniciar", pedidoIniciar(campos{"live": "aaaaaaaaaaaaaaaa"})), ocupadoPorMim)
	quer("entrar, sem banda", entra(ana, nomeLive, "quatro"), erro("semBanda"))
	tem("entrar, sem banda, quem já estava", entra(ana, nomeLive, "tres"), "entrou", "amigo", "n", "op", "resposta", "v")
	tem("entrar, no lugar guardado", entra(bia, outraLive, "cinco"), "entrou", "amigo", "n", "op", "resposta", "v")
	quer("entrar na de outra pessoa", entra(bia, nomeLive, "seis"), erro("semLive"))
	quer("tirar da de outra pessoa", pede(bia, "tirar", campos{"live": nomeLive, "amigo": "um"}), erro("semLive"))

	const ok = `{"n":7,"op":"ok","v":1}`
	quer("encerrar", pede(bia, "encerrar", campos{"live": outraLive}), ok)
	quer("estado, depois de encerrar", pede(bia, "estado", nil), estado("", 20000, ""))
	for _, nome := range []string{"quatro", "cinco"} {
		tem("entrar, sozinha de novo", entra(ana, nomeLive, nome), "entrou", "amigo", "n", "op", "resposta", "v")
	}
	quer("entrar, cheio", entra(ana, nomeLive, "seis"), erro("cheio"))
	quer("tirar", pede(ana, "tirar", campos{"live": nomeLive, "amigo": "um"}), ok)
}

// O "estado" também muda quando um amigo toma ou solta o último lugar: quem está com a janela aberta pergunta de novo. Uma vez por
// mudança, na vistoria de cada segundo.
func TestVariasLotouAvisa(t *testing.T) {
	t.Parallel()
	b := comAcesso(t, noG5S)
	dono := b.liga(novoCliente(t, idDono))
	ana := liveDeMentira(b.s, idAna, nomeLive)
	agora := b.p.agora()
	ana.ouvido.Store(&agora)
	if err := b.s.chega(ana); err != nil {
		t.Fatal(err)
	}
	var quer []string
	for _, c := range []struct {
		amigos int
		avisa  bool
	}{{3, false}, {4, true}, {5, false}, {4, false}, {3, true}, {0, false}} {
		ana.ficaCom(t, c.amigos)
		for range 3 {
			b.p.vistoria()
		}
		if c.avisa {
			quer = append(quer, "mudou:")
		}
		dono.pede("estado", nil) // o canal entrega na ordem: o que foi avisado já chegou
		dono.esperaAvisos(quer...)
	}
}

// Lives que começam, recomeçam e acabam não deixam nada: nem sessão no desvio, nem goroutine, que o synctest acusa.
func TestVariasFimLimpo(t *testing.T) {
	t.Parallel()
	s, _ := sobe(t, func(c *config) { c.modoTeste = false; c.pesoEntrada = 0.5 })
	synctest.Test(t, func(t *testing.T) {
		defer s.encerra("fim do teste")
		pede := func(conta, op, live string) *live {
			r, err := s.despacha(titular{conta, "x"}, pedido{Op: op, Live: live, Largura: 1920, Altura: 1080, Fps: 60}, time.Now())
			if err != nil {
				t.Fatalf("%s de %s: %v %v", op, conta, r, err)
			}
			return s.liveDe(titular{conta, "x"})
		}
		for range 50 {
			for _, conta := range []string{"ana", "bia", "caio"} {
				l := pede(conta, "iniciar", nomeLive)
				pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
				if err != nil {
					t.Fatal(err)
				}
				if err := l.poe(&espectador{id: novoID(), pc: pc}); err != nil {
					t.Fatal(err)
				}
				if pede(conta, "iniciar", outraLive) == l || !acabou(l) {
					t.Fatal("não recomeçou")
				}
			}
			if n := sessoes(s); n != 3 || len(s.todas()) != 3 {
				t.Fatalf("%d sessões e %d lives, e são 3 no ar", n, len(s.todas()))
			}
			for _, conta := range []string{"bia", "ana", "caio"} {
				pede(conta, "encerrar", outraLive)
			}
		}
		if n := sessoes(s); n != 0 || len(s.todas()) != 0 {
			t.Errorf("sobraram %d sessões e %d lives", n, len(s.todas()))
		}
	})
}

// Cada live vive do que a dona dela diz, e guarda só os canais parados dela.
func TestVariasSilencio(t *testing.T) {
	t.Parallel()
	b, ana, bia := duasNoAr(t)
	fala := func(c *canal) {
		t.Helper()
		if _, err := b.p.atende(c, pedido{V: versaoMensagens, Op: "estado"}, b.p.agora()); err != nil {
			t.Fatal(err)
		}
	}
	daAna, daBia := b.abre(ana.titular), b.abre(bia.titular)
	paradoAna, paradoBia, doDono := b.abre(ana.titular), b.abre(bia.titular), b.abre(titular{idDono, "x"})
	for range canalParado / (10 * time.Second) {
		b.anda(10 * time.Second)
		fala(daAna)
		fala(daBia)
		b.p.vistoria()
	}
	if acabou(ana) || acabou(bia) || !b.tem(paradoAna) || !b.tem(paradoBia) || b.tem(doDono) {
		t.Fatalf("10 min depois: a da Ana acabou %v, a da Bia %v; canais parados: Ana %v, Bia %v, dono %v",
			acabou(ana), acabou(bia), b.tem(paradoAna), b.tem(paradoBia), b.tem(doDono))
	}
	b.anda(semTransmissor - time.Second)
	fala(daAna)
	if b.p.vistoria(); acabou(bia) {
		t.Error("a live da Bia acabou antes da hora")
	}
	b.anda(time.Second)
	if b.p.vistoria(); !acabou(bia) || acabou(ana) {
		t.Errorf("a Bia calou: a dela acabou %v, a da Ana %v", acabou(bia), acabou(ana))
	}
	if !b.tem(paradoBia) {
		t.Error("o canal fechou junto com a live, e pode não ter levado o aviso")
	}
	if b.p.vistoria(); b.tem(paradoBia) || !b.tem(daBia) || !b.tem(paradoAna) {
		t.Errorf("na seguinte: os da Bia %v e %v, o parado da Ana %v", b.tem(paradoBia), b.tem(daBia), b.tem(paradoAna))
	}
	b.anda(semTransmissor)
	if b.p.vistoria(); !acabou(ana) {
		t.Error("calada, a da Ana continua")
	}
}

func TestVariasSaiuDaLista(t *testing.T) {
	t.Parallel()
	b, ana, bia := duasNoAr(t)
	if _, err := b.p.lista.remove(idBia); err != nil {
		t.Fatal(err)
	}
	if !acabou(bia) || acabou(ana) {
		t.Errorf("a Bia saiu da lista: a dela acabou %v, a da Ana %v", acabou(bia), acabou(ana))
	}
}

// Cada uma, com a live no ar, entra com a casa cheia e não perde o canal por onde fala para outro PC da conta dela.
func TestVariasLugar(t *testing.T) {
	t.Parallel()
	b, ana, bia := duasNoAr(t)
	for _, l := range []*live{ana, bia} {
		daLive := b.abre(l.titular)
		for range maxCanaisPorConta {
			b.abre(titular{l.conta, "outro PC"})
		}
		if !b.tem(daLive) {
			t.Errorf("a live %s ficou sem o canal dela", l.id)
		}
	}
	for i := b.canais(); i < maxCanais; i++ {
		if _, err := b.p.reserva(titular{strconv.Itoa(i), "x"}); err != nil {
			t.Fatal(err)
		}
	}
	for _, l := range []*live{ana, bia} {
		if _, err := b.p.reserva(titular{l.conta, "outro PC"}); !errors.Is(err, errMuitos) {
			t.Errorf("com a casa cheia, o outro PC da live %s: %v", l.id, err)
		}
		if _, err := b.p.reserva(l.titular); err != nil {
			t.Errorf("com a casa cheia, a live %s: %v", l.id, err)
		}
	}
}

// No modo de teste, ?conta= é outra pessoa: cada uma tem a live e os espectadores dela, e os DELETE acham a certa.
func TestVariasContaDeMentira(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, noG5S)
	codigo1, _, _ := negocia(t, comVideo(t), url+"/whip")
	codigo2, _, local2 := negocia(t, comVideo(t), url+"/whip?conta=2")
	if codigo1 != http.StatusCreated || codigo2 != http.StatusCreated || len(s.todas()) != 2 {
		t.Fatalf("whip: %d e %d, %d no ar", codigo1, codigo2, len(s.todas()))
	}
	sem, dois := s.liveDe(titular{}), s.liveDe(titular{conta: "2"})
	if sem == nil || dois == nil {
		t.Fatal("cada conta devia ter a sua")
	}
	if codigo, _, _ := negocia(t, comVideo(t), url+"/whip?conta=2"); codigo != http.StatusConflict {
		t.Errorf("a segunda da mesma conta: %d", codigo)
	}
	olha := func(caminho string) string {
		pc := par(t, nil, "H265r")
		if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			t.Fatal(err)
		}
		codigo, corpo, local := negocia(t, pc, url+caminho)
		if codigo != http.StatusCreated {
			t.Fatalf("%s: %d %s", caminho, codigo, corpo)
		}
		return local
	}
	amigo := olha("/whep?conta=2")
	if len(sem.espectadores()) != 0 || len(dois.espectadores()) != 1 {
		t.Fatalf("o de ?conta=2 caiu em %d e %d", len(sem.espectadores()), len(dois.espectadores()))
	}
	apaga := func(caminho string) int {
		codigo, _, _ := pede(t, "DELETE", url+caminho, tokenTeste, "")
		return codigo
	}
	if c := apaga(amigo); c != http.StatusOK || len(dois.espectadores()) != 0 {
		t.Errorf("DELETE do espectador da conta 2: %d, sobraram %d", c, len(dois.espectadores()))
	}
	if c := apaga(local2); c != http.StatusOK || !acabou(dois) || acabou(sem) {
		t.Errorf("DELETE da live da conta 2: %d", c)
	}
}
