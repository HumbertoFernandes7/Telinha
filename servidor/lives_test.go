// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"encoding/json"
	"errors"
	"log"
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

// O limite ainda é de uma live. Estes testes põem duas direto na lista, para ver que cada uma responde por si.

func liveDeMentira(s *servidor, conta, nome string) *live {
	l := &live{s: s, titular: titular{conta: conta}, id: nome, ent: &entradaFalsa{}, video: h265Programa, fim: make(chan struct{})}
	l.lista.Store(&[]*espectador{})
	return l
}

func TestVariasNaLista(t *testing.T) {
	t.Parallel()
	s, _ := sobe(t, nil)
	ana, bia := liveDeMentira(s, "ana", nomeLive), liveDeMentira(s, "bia", outraLive)
	poe := func(l *live) error {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.poeNoAr(l)
	}
	if err := poe(ana); err != nil {
		t.Fatal(err)
	}
	if err := poe(bia); !errors.Is(err, errOcupado) || !slices.Equal(s.todas(), []*live{ana}) {
		t.Errorf("a segunda: %v, %d no ar", err, len(s.todas()))
	}

	s.lives.Store(&[]*live{ana, bia})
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
	s, url := sobe(t, func(c *config) { c.pesoEntrada = 0.5 })
	ana, bia := liveDeMentira(s, "", nomeLive), liveDeMentira(s, "bia", outraLive)
	s.lives.Store(&[]*live{ana, bia})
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
	l, _, err := s.inicia(titular{"caio", ""}, nomeLive, nil, h265Programa, time.Now())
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
	s, url := sobe(t, func(c *config) { c.pesoEntrada = 0.5 })
	ana, bia := liveDeMentira(s, idAna, nomeLive), liveDeMentira(s, idBia, outraLive)
	// uma de cada vez pela porta, que é quem numera; depois as duas juntas na lista
	for _, l := range []*live{ana, bia} {
		s.mu.Lock()
		s.lives.Store(nil)
		err := s.poeNoAr(l)
		s.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
	}
	s.lives.Store(&[]*live{ana, bia})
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

	l, _, err := s.inicia(titular{}, nomeLive, nil, h265Programa, time.Now())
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

// Quem pergunta no meio do fim de uma live espera os avisos dele. Antes disso, a resposta mostraria no ar uma live que o
// "mudou", que já chegou a quem perguntou, diz que acabou, e nenhum outro aviso viria corrigir.
func TestVariasRespostaNoFim(t *testing.T) {
	t.Parallel()
	s := &servidor{}
	l := liveDeMentira(s, "ana", nomeLive)
	s.lives.Store(&[]*live{l})
	s.balcao.mu.Lock() // o fim para no primeiro aviso, com s.mu tomado
	go l.encerra(fimEncerrada)
	for s.mu.TryLock() {
		s.mu.Unlock()
		time.Sleep(time.Millisecond)
	}
	situacao, dela, noEstado := make(chan any, 1), make(chan *live, 1), make(chan estado, 1)
	go func() { situacao <- s.situacao(titular{"bia", ""})["live"] }()
	go func() { dela <- s.liveDe(l.titular) }()
	go func() { noEstado <- s.estado() }()
	time.Sleep(100 * time.Millisecond)
	if len(situacao) > 0 || len(dela) > 0 || len(noEstado) > 0 {
		t.Errorf("no meio do fim, respondeu: estado %v, liveDe %v, /estado %v", len(situacao) > 0, len(dela) > 0, len(noEstado) > 0)
	}
	s.balcao.mu.Unlock()
	if r := <-situacao; r != "" {
		t.Errorf("estado depois do fim: a live %v", r)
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
		if _, _, err := s.transmite(o); !errors.Is(err, errOcupado) {
			t.Error(err)
		}
	})
}

// duasNoAr é a Ana e a Bia, as duas na lista de acesso e com a live no ar. A Bia é a segunda: quem só olhasse a primeira não a
// acharia.
func duasNoAr(t *testing.T) (b *bancada, ana, bia *live) {
	t.Helper()
	b = comAcesso(t)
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

func pedeIniciar(s *servidor, conta, nome string) chan campos {
	veio := make(chan campos, 1)
	go func() {
		r, _ := s.despacha(titular{conta: conta}, pedido{Op: "iniciar", Live: nome, Largura: 1920, Altura: 1080, Fps: 60}, time.Now())
		veio <- r
	}()
	return veio
}

// Quem recomeça a live não perde a vaga para outra conta no meio da troca, e a outra ouve com quem ela está.
func TestVariasTroca(t *testing.T) {
	t.Parallel()
	s, _ := sobe(t, nil)
	ana := liveDeMentira(s, "ana", nomeLive)
	var bia chan campos
	ana.ent = aoFechar{ana.ent, func() { // a antiga já saiu, e a nova ainda não entrou
		bia = pedeIniciar(s, "bia", outraLive)
		for prazo := time.Now().Add(200 * time.Millisecond); time.Now().Before(prazo) && len(bia) == 0; time.Sleep(time.Millisecond) {
		}
	}}
	s.lives.Store(&[]*live{ana})
	if r := <-pedeIniciar(s, "ana", "aaaaaaaaaaaaaaaa"); r["op"] != "pronto" {
		t.Errorf("a Ana, que já estava no ar: %v", r)
	}
	if r := <-bia; r["motivo"] != "ocupado" || r["quem"] != "ana" {
		t.Errorf("a Bia: %v %v, quem %v", r["op"], r["motivo"], r["quem"])
	}
}

// Quem recomeça troca a própria live, e a de outra conta segue no ar.
func TestVariasRecomeco(t *testing.T) {
	t.Parallel()
	b, ana, bia := duasNoAr(t)
	<-pedeIniciar(b.s, idAna, "aaaaaaaaaaaaaaaa") // o que ela ouve não é daqui: depende de quantas lives cabem
	if !acabou(ana) || acabou(bia) || b.s.liveDe(bia.titular) != bia {
		t.Errorf("a Ana recomeçou: a antiga dela acabou %v, a da Bia %v", acabou(ana), acabou(bia))
	}
}

// A vaga já é de quem começou quando o servidor pergunta o endereço ao STUN: o "iniciar" de outra conta não espera por ele.
func TestVariasSTUNMudo(t *testing.T) {
	t.Parallel()
	mudo, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer mudo.Close()
	s, _ := sobe(t, func(c *config) { c.stun = mudo.LocalAddr().String() })
	ana := pedeIniciar(s, "ana", nomeLive)
	_ = mudo.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, _, err = mudo.ReadFrom(make([]byte, 1500)); err != nil {
		t.Fatal(err)
	}
	if !s.balcao.vaga.TryLock() {
		t.Error("o STUN de quem começou segura as outras contas")
	} else {
		s.balcao.vaga.Unlock()
	}
	if r := <-ana; r["op"] != "pronto" {
		t.Errorf("a Ana: %v", r)
	}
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
