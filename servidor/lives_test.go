// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"errors"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/ice/v4"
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
	situacao, dela := make(chan any, 1), make(chan *live, 1)
	go func() { situacao <- s.situacao(titular{"bia", ""})["live"] }()
	go func() { dela <- s.liveDe(l.titular) }()
	time.Sleep(100 * time.Millisecond)
	if len(situacao) > 0 || len(dela) > 0 {
		t.Errorf("no meio do fim, respondeu: estado %v, liveDe %v", len(situacao) > 0, len(dela) > 0)
	}
	s.balcao.mu.Unlock()
	if r := <-situacao; r != "" {
		t.Errorf("estado depois do fim: a live %v", r)
	}
	if <-dela != nil {
		t.Error("liveDe ainda acha a que acabou")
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
