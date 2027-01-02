// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"encoding/binary"
	"fmt"
	"math"
	"math/rand/v2"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/interceptor/pkg/report"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// entradaFalsa guarda o teto que quem transmite receberia. Atomico: numa live com amigo de verdade, quem o muda e o Pion.
type entradaFalsa struct{ bps atomic.Int64 }

func (e *entradaFalsa) pedeQuadro() bool { return true }
func (e *entradaFalsa) teto(bps float64) { e.bps.Store(int64(math.Round(bps))) }
func (e *entradaFalsa) fecha()           {}
func (e *entradaFalsa) mbps() float64    { return arredonda(float64(e.bps.Load()) / 1e6) }

// casa e uma live com relogio e perda de mentira: cada segundo dela leva microssegundos.
type casa struct {
	t     *testing.T
	s     *servidor
	l     *live
	ent   *entradaFalsa
	agora time.Time
	seq   uint16
	resto float64
	nomes []string // de quem entrou, na ordem
}

const (
	calado      = -1   // o amigo nao manda relatorio
	bytesPacote = 1229 // um pacote cheio do programa
)

func novaCasa(t *testing.T, amigos int) *casa {
	s := &servidor{cfg: config{totalMbps: 45, liveMbps: 20, maxEspectadores: 5, pesoEntrada: 0.5}}
	return (&casa{t: t, s: s, agora: inicioRede}).vizinha(amigos)
}

// vizinha e mais uma live no mesmo servidor. Cada uma anda com o proprio relogio.
func (c *casa) vizinha(amigos int) *casa {
	c = &casa{t: c.t, s: c.s, ent: &entradaFalsa{}, agora: c.agora}
	c.l = &live{s: c.s, ent: c.ent, fim: make(chan struct{})}
	c.l.lista.Store(&[]*espectador{})
	todas := append(slices.Clone(c.s.todas()), c.l)
	c.s.lives.Store(&todas)
	for range amigos {
		c.entra()
	}
	return c
}

func (c *casa) entra() {
	c.t.Helper()
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{}) // so para ter o que fechar
	if err != nil {
		c.t.Fatal(err)
	}
	c.t.Cleanup(func() { _ = pc.Close() })
	nome := fmt.Sprintf("amigo%d", len(c.nomes)+1)
	c.nomes = append(c.nomes, nome)
	e := &espectador{identidade: identidade{amigo: nome}, id: nome + "-----", pc: pc}
	e.conectado.Store(true)
	e.relata(1, 0, c.agora)
	nova := append(slices.Clone(c.l.espectadores()), e)
	c.l.lista.Store(&nova)
}

// video manda n pacotes, e perde% deles so chegam no reenvio.
func (c *casa) video(n int, perde float64) {
	var voltam []uint16
	for i := range n {
		c.seq++
		if c.resto += perde / 100; c.resto >= 1 && i < n-1 {
			c.resto--
			voltam = append(voltam, c.seq)
			continue
		}
		c.l.repassa(&rtp.Packet{Header: rtp.Header{SequenceNumber: c.seq}}, true, false, bytesPacote)
	}
	for _, s := range voltam {
		c.l.repassa(&rtp.Packet{Header: rtp.Header{SequenceNumber: s}}, true, true, bytesPacote)
	}
}

func pacotesDe(mbps float64) int { return int(mbps * 1e6 / 8 / bytesPacote) }

// segundo passa um segundo de live: o video chega, cada amigo relata a perda dele (em %), e o servidor faz a conta.
func (c *casa) segundo(mbps, perdeEntrada float64, perdas ...float64) {
	c.agora = c.agora.Add(time.Second)
	c.video(pacotesDe(mbps), perdeEntrada)
	for i, e := range c.l.espectadores() {
		if perdas[i] != calado {
			e.relata(1000, int(perdas[i]*10), c.agora)
		}
	}
	c.l.segundo(c.agora, time.Second)
}

// pouco passa um segundo de pouco movimento, como a tela parada: chegam n pacotes, e cada amigo relata quantos perdeu deles.
func (c *casa) pouco(n int, perderam ...int) {
	c.agora = c.agora.Add(time.Second)
	c.video(n, 0)
	for i, e := range c.l.espectadores() {
		if perderam[i] != calado {
			e.relata(n, perderam[i], c.agora)
		}
	}
	c.l.segundo(c.agora, time.Second)
}

// relata manda um relatorio sobre mais n pacotes, com `perdeu` perdidos entre eles.
func (e *espectador) relata(n, perdeu int, agora time.Time) {
	e.medida.anota([]rtcp.Packet{&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{
		SSRC: 7, FractionLost: uint8(perdeu * 255 / n), LastSequenceNumber: e.medida.deviam + uint32(n), TotalLost: e.medida.faltam + uint32(perdeu),
	}}}}, 7, agora)
}

// manda e o que o programa transmite: a taxa da tabela ou o teto, o que for menor.
func (c *casa) manda() float64 { return min(12, c.l.tetoMbps()) }

func (c *casa) teto() float64 { return c.ent.mbps() }

func (c *casa) avisos() (v []string) { return avisos(respostaMsg{Avisos: c.s.balcao.avisos}) }

// quer confere o teto mandado depois de cada segundo.
func (c *casa) quer(oque string, tetos []float64, passa func()) {
	c.t.Helper()
	var veio []float64
	for range tetos {
		passa()
		veio = append(veio, c.teto())
	}
	if !slices.Equal(veio, tetos) {
		c.t.Errorf("%s:\n veio %v\nquero %v", oque, veio, tetos)
	}
}

// Perda em mais da metade dos amigos, ou no unico: o teto desce 20% a cada 2 s, ate 3 Mbps, e ninguem sai.
func TestBandaMaioriaComPerda(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		perdas []float64
		tetos  []float64 // um por segundo; no primeiro ainda ha um relatorio so
	}{
		{[]float64{30}, []float64{20, 16, 16, 12.8, 12.8, 10.24, 10.24, 8.19, 8.19, 6.55, 6.55, 5.24, 5.24, 4.19, 4.19, 3.36, 3.36, 3, 3, 3, 3, 3}},
		{[]float64{30, 0, 30}, []float64{13.64, 10.91, 10.91, 8.73, 8.73, 6.98, 6.98, 5.59, 5.59, 4.47, 4.47, 3.57, 3.57, 3, 3, 3, 3, 3}},
		{[]float64{0, 30, 11, 30, 0}, []float64{8.18, 6.55, 6.55, 5.24, 5.24, 4.19, 4.19, 3.35, 3.35, 3, 3, 3, 3, 3}},
	} {
		n := len(c.perdas)
		casa := novaCasa(t, n)
		casa.quer(fmt.Sprintf("%d amigos", n), c.tetos, func() { casa.segundo(casa.manda(), 0, c.perdas...) })
		if len(casa.l.espectadores()) != n {
			t.Errorf("%d amigos: saiu alguem: %v", n, casa.avisos())
		}
	}
}

// Ate metade, o problema nao e de todos: o teto nao mexe. De 10% a 15% o amigo fica.
func TestBandaMetadeComPerda(t *testing.T) {
	t.Parallel()
	for _, perdas := range [][]float64{{14, 0}, {0, 14, 0}, {14, 0, 14, 0}, {14, 14, 0, 0, 0}} {
		c := novaCasa(t, len(perdas))
		cheio := arredonda(c.l.tetoCheio())
		c.quer(fmt.Sprint(perdas), slices.Repeat([]float64{cheio}, 30), func() { c.segundo(c.manda(), 0, perdas...) })
		if len(c.l.espectadores()) != len(perdas) {
			t.Errorf("%v: saiu alguem: %v", perdas, c.avisos())
		}
	}
}

// Com perda o Chrome manda um relatorio a cada pedido de reenvio, e cada um fala de meia duzia de pacotes: 40% em varios
// seguidos pode ser 4% no segundo, e um limpo no meio nao quer dizer que a internet melhorou.
func TestBandaRelatorioPicado(t *testing.T) {
	t.Parallel()
	segundo := func(c *casa, ruins int) { // dos 200 relatorios de 5 pacotes, quantos perderam 2; o ultimo sempre limpo ou sempre ruim
		c.agora = c.agora.Add(time.Second)
		c.video(1000, 0)
		e := c.l.espectadores()[0]
		for i := range 200 {
			if perdeu := i >= 200-ruins; ruins <= 100 && perdeu || ruins > 100 && i < ruins {
				e.relata(5, 2, c.agora)
			} else {
				e.relata(5, 0, c.agora)
			}
		}
		for _, outro := range c.l.espectadores()[1:] {
			outro.relata(1000, 0, c.agora)
		}
		c.l.segundo(c.agora, time.Second)
	}
	c := novaCasa(t, 1)
	c.quer("4%, os ultimos 20 relatorios em 40%", slices.Repeat([]float64{20}, 20), func() { segundo(c, 20) })

	c = novaCasa(t, 2)
	c.quer("30%, os ultimos 50 relatorios limpos", slices.Repeat([]float64{20}, 10), func() { segundo(c, 150) })
	if v := c.avisos(); len(v) != 0 {
		t.Errorf("antes dos 10 s: %v", v)
	}
	segundo(c, 150)
	if v := c.avisos(); !slices.Equal(v, []string{"amigoSaiu:internetFraca:amigo1"}) {
		t.Errorf("com 30%% ha 10 s: %v", v)
	}
}

// Um relatorio ruim sozinho, ou 10% justos, nao baixam o teto.
func TestBandaDoisRelatoriosSeguidos(t *testing.T) {
	t.Parallel()
	c := novaCasa(t, 1)
	i := 0
	c.quer("um sim, um nao", slices.Repeat([]float64{20}, 20), func() { i++; c.segundo(12, 0, float64(i%2*50)) })
	c.quer("10%", slices.Repeat([]float64{20}, 10), func() { c.segundo(12, 0, 10) })
	// tela parada: 5 pacotes por segundo, e dois segundos seguidos com um perdido
	c.quer("1 em 5", slices.Repeat([]float64{20}, 60), func() {
		i++
		c.agora = c.agora.Add(time.Second)
		c.video(5, 0)
		perdeu := 0
		if i%20 < 2 {
			perdeu = 1
		}
		c.l.espectadores()[0].relata(5, perdeu, c.agora)
		c.l.segundo(c.agora, time.Second)
	})
}

// Um soluco e a tela para: os poucos pacotes que vao chegam todos, e a medida velha nao pode valer de novo a cada segundo.
// Ja tirou um amigo, e a live inteira, 10 s depois de um unico segundo ruim.
func TestBandaTelaParada(t *testing.T) {
	t.Parallel()
	passa := func(c *casa, n int, perdas ...float64) {
		for range n {
			c.segundo(12, 0, perdas...)
		}
	}
	for _, ruim := range []struct {
		segundos int
		perdas   []float64
	}{{1, []float64{0, 20, 0}}, {9, []float64{0, 20, 0}}, {1, []float64{20, 20, 20}}, {1, []float64{20}}} {
		n := len(ruim.perdas)
		c := novaCasa(t, n)
		cheio := arredonda(c.l.tetoCheio())
		passa(c, 60, make([]float64, n)...)
		passa(c, ruim.segundos, ruim.perdas...)
		c.quer(fmt.Sprint(ruim, " e tela parada"), slices.Repeat([]float64{cheio}, 60), func() { c.pouco(1, make([]int, n)...) })
		c.quer(fmt.Sprint(ruim, " e outro soluco na volta"), []float64{cheio}, func() { passa(c, 1, ruim.perdas...) })
		if len(c.avisos()) != 0 || len(c.l.espectadores()) != n {
			t.Errorf("%v: %v, ficaram %d", ruim, c.avisos(), len(c.l.espectadores()))
		}
	}

	for n, tetos := range map[int][3]float64{1: {16, 16.8, 17.64}, 3: {10.91, 11.45, 12.03}} {
		c := novaCasa(t, n)
		oque := fmt.Sprintf("dois segundos ruins com %d", n)
		passa(c, 2, slices.Repeat([]float64{12}, n)...)
		c.quer(oque+", tela parada", slices.Repeat(tetos[:1], 60), func() { c.pouco(1, make([]int, n)...) })
		c.quer(oque+", o jogo volta", []float64{tetos[0], tetos[0], tetos[1], tetos[2]}, func() { passa(c, 1, make([]float64, n)...) })
	}

	// Sem medida ele tambem nao sobe: ninguem sabe se cabe mais, e a volta do jogo seria uma pancada de perda.
	for perda, falta := range map[float64]int{0: antesDeSubir, 3: entreLentas} {
		c := novaCasa(t, 1)
		passa(c, 2, 12)
		passa(c, falta-1, perda)
		oque := fmt.Sprintf("com %v%%, faltava 1 s para subir", perda)
		c.quer(oque+", tela parada", slices.Repeat([]float64{16}, 60), func() { c.pouco(1, 0) })
		c.quer(oque+", o jogo volta", []float64{16.8}, func() { passa(c, 1, perda) })
	}
	c := novaCasa(t, 1)
	c.segundo(12, 12, 0)
	c.quer("perda na entrada e tela parada", slices.Repeat([]float64{16}, 30), func() { c.pouco(1, 0) })

	c = novaCasa(t, 1)
	for c.teto() != 3 {
		c.segundo(c.manda(), 30, 0)
	}
	c.quer("no piso, com a conta fechando a cada 2 s", []float64{3, 3, 3, 3, 3, 3.15}, func() { c.segundo(1.6, 0, 0) })

	c = novaCasa(t, 1)
	c.quer("a conta fecha a cada 5 s", []float64{20, 20, 20, 20, 20, 20, 20, 20, 20, 16, 16, 16, 16, 16, 12.8}, func() { c.pouco(40, 8) })
	c = novaCasa(t, 1)
	c.quer("a cada 6 s, uma nao emenda com a outra", slices.Repeat([]float64{20}, 40), func() { c.pouco(34, 7) })
}

// Com pouco movimento a conta de cada amigo fecha a cada 2 s, e nem sempre no mesmo segundo: a perda continua a ser de
// todos, e ninguem paga por ela.
func TestBandaJanelasDesencontradas(t *testing.T) {
	t.Parallel()
	c := novaCasa(t, 2)
	c.pouco(150, 30, calado)
	c.quer("os dois com 20%", []float64{20, 20, 20, 16, 16, 12.8, 12.8, 10.24, 10.24, 8.19, 8.19, 6.55, 6.55, 5.24}, func() { c.pouco(150, 30, 30) })
	for range 30 {
		c.pouco(150, 30, 30)
	}
	if len(c.avisos()) != 0 || c.teto() != 3 {
		t.Errorf("os dois com 20%%: avisos %v, teto %v", c.avisos(), c.teto())
	}
	for range 14 { // o primeiro melhorou: 10 s, e o segundo em que a conta fecha
		c.pouco(150, 0, 30)
	}
	if v := c.avisos(); !slices.Equal(v, []string{"amigoSaiu:internetFraca:amigo2"}) {
		t.Errorf("so o segundo com 20%%: %v", v)
	}
}

// Com a tela quase parada a conta de um fecha a tempo, e a do outro demora mais de 5 s e recomeca. Os dois perdem a mesma
// coisa, e nenhum pode pagar.
func TestBandaTodosPerdendo(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		oque    string
		segundo func(c *casa, s, n int) int // quantos dos n o segundo amigo perde neste segundo
		sai     []string
	}{
		{"os dois com 20%", func(_ *casa, _, n int) int { return n / 5 }, nil},
		{"o outro calou", func(_ *casa, s, n int) int {
			if s >= 9 {
				return calado
			}
			return n / 5
		}, nil},
		{"entraram mais dois, ainda sem medida", func(c *casa, s, n int) int {
			if s == 14 {
				c.entra()
				c.entra()
			}
			return n / 5
		}, nil},
		{"o outro esta bem", func(*casa, int, int) int { return 0 }, []string{"amigoSaiu:internetFraca:amigo1"}},
	} {
		casa := novaCasa(t, 2)
		for s := range 20 {
			n := []int{45, 60, 50, 20}[s%4]
			outro := c.segundo(casa, s, n)
			if s < 2 { // ele entrou depois
				outro = calado
			}
			casa.pouco(n, n/5, outro, n/5, n/5)
			if len(c.sai) > 0 && len(casa.avisos()) > 0 {
				break
			}
		}
		if v := casa.avisos(); !slices.Equal(v, c.sai) {
			t.Errorf("%s: %v", c.oque, v)
		}
	}

	sorte := rand.New(rand.NewPCG(1, 2))
	for i := range 60 { // qualquer movimento, e cada um entra numa hora
		c, teto := novaCasa(t, 1), 10<<(i%8) // pacotes por segundo
		for s := range 120 {
			if len(c.nomes) < 2+i%4 && sorte.IntN(8) == 0 {
				c.entra()
			}
			n := 1 + sorte.IntN(teto)
			perderam := make([]int, len(c.nomes))
			for a := range perderam {
				for range n {
					if sorte.IntN(4) == 0 {
						perderam[a]++
					}
				}
			}
			c.pouco(n, perderam...)
			if v := c.avisos(); len(v) != 0 {
				t.Fatalf("volta %d, ate %d pacotes por segundo, aos %d s: %v", i, teto, s, v)
			}
		}
	}
}

// O amigo que perde mais de 15% por 10 s sai, se os outros estao bem, e quem transmite sabe o motivo.
func TestBandaAmigoFracoSai(t *testing.T) {
	t.Parallel()
	passa := func(c *casa, n int, perdas ...float64) {
		for range n {
			c.segundo(c.manda(), 0, perdas...)
		}
	}
	quer := func(c *casa, oque string, sairam ...string) {
		c.t.Helper()
		var v []string
		for _, n := range sairam {
			v = append(v, "amigoSaiu:internetFraca:"+n)
		}
		if !slices.Equal(c.avisos(), v) || len(c.l.espectadores()) != len(c.nomes)-len(sairam) {
			c.t.Errorf("%s: avisos %v, %d ficaram", oque, c.avisos(), len(c.l.espectadores()))
		}
	}
	t.Run("os outros bem", func(t *testing.T) {
		for _, n := range []int{2, 3, 5} {
			c := novaCasa(t, n)
			perdas := make([]float64, n)
			perdas[1] = 16
			cheio := arredonda(c.l.tetoCheio())
			passa(c, 10, perdas...)
			quer(c, "9 s depois do primeiro relatorio ruim")
			if c.teto() != cheio {
				t.Errorf("com %d amigos o teto foi para %v por causa de um so", n, c.teto())
			}
			fraco := c.l.espectadores()[1]
			passa(c, 1, perdas...)
			quer(c, "10 s", "amigo2")
			if fraco.pc.ConnectionState() != webrtc.PeerConnectionStateClosed {
				t.Error("a conexao dele continua aberta")
			}
			if c.teto() != arredonda(c.l.tetoCheio()) {
				t.Errorf("teto %v com %d amigos", c.teto(), n-1)
			}
		}
	})
	t.Run("metade sai junta", func(t *testing.T) {
		c := novaCasa(t, 4)
		passa(c, 11, 30, 0, 30, 0)
		quer(c, "dois de quatro", "amigo1", "amigo3")
	})
	t.Run("melhorou no meio", func(t *testing.T) {
		c := novaCasa(t, 3)
		passa(c, 10, 0, 30, 0)
		passa(c, 1, 0, 15, 0) // 15% justos ja contam como melhora
		passa(c, 10, 0, 30, 0)
		quer(c, "a conta recomeca")
		passa(c, 1, 0, 30, 0)
		quer(c, "10 s seguidos", "amigo2")
	})
	t.Run("sozinho", func(t *testing.T) {
		c := novaCasa(t, 1)
		passa(c, 60, 30)
		quer(c, "sozinho na live")
		if c.teto() != 3 {
			t.Errorf("teto %v: devia ter descido para ele", c.teto())
		}
		c.entra() // com companhia, ele tem os 10 s inteiros
		passa(c, 9, 30, 0)
		quer(c, "9 s com companhia")
		passa(c, 1, 30, 0)
		quer(c, "10 s com companhia", "amigo1")
	})
	t.Run("os outros tambem perdiam", func(t *testing.T) {
		c := novaCasa(t, 3)
		passa(c, 20, 30, 30, 30)
		passa(c, 9, 0, 30, 0) // foi o ultimo a melhorar: nao pode pagar pelo problema de todos
		quer(c, "9 s depois de os outros melhorarem")
		passa(c, 1, 0, 30, 0)
		quer(c, "10 s depois", "amigo2")
	})
	t.Run("a entrada tambem perdia", func(t *testing.T) {
		c := novaCasa(t, 3)
		for range 20 {
			c.segundo(c.manda(), 30, 0, 30, 0)
		}
		quer(c, "a culpa pode nao ser dele")
	})
	t.Run("calou", func(t *testing.T) { // de quem nao da noticia, quem cuida e o tempo da conexao
		c := novaCasa(t, 3)
		passa(c, 4, 0, 30, 0)
		passa(c, 30, 0, calado, 0)
		quer(c, "sem relatorio")
		passa(c, 10, 0, 30, 0)
		quer(c, "a conta recomeca")
	})
}

// Mais de 10% de perda no caminho de quem transmite: o teto desce, estejam os amigos como estiverem.
func TestBandaPerdaNaEntrada(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		oque   string
		amigos int
		n      int // pacotes por segundo
		perde  float64
		tetos  []float64
	}{
		{"12%", 3, 1200, 12, []float64{10.91, 10.91, 8.73, 8.73, 6.98}},
		{"12%, ninguem assistindo", 0, 1200, 12, []float64{16, 16, 12.8}},
		{"12%, cinco amigos", 5, 1200, 12, []float64{6.55, 6.55, 5.24, 5.24, 4.19}},
		{"9%", 3, 1200, 9, []float64{13.64, 13.64, 13.64, 13.64, 13.64}},
		{"12%, 150 pacotes por segundo: a conta fecha a cada 2 s", 3, 150, 12, []float64{13.64, 10.91, 10.91, 8.73}},
		{"tela parada: 1 de cada 3, mas sao poucos", 3, 3, 34, slices.Repeat([]float64{13.64}, 60)},
	} {
		casa := novaCasa(t, c.amigos)
		casa.quer(c.oque, c.tetos, func() {
			casa.agora = casa.agora.Add(time.Second)
			casa.video(c.n, c.perde)
			casa.l.segundo(casa.agora, time.Second)
		})
	}

	c := novaCasa(t, 1)
	c.segundo(12, 12, 0)
	if e := noEstado(c.s); e.PerdaEntrada < 11.5 || e.PerdaEntrada > 12 || e.TetoMbps != 16 || e.TetoCheio != 20 {
		t.Errorf("/estado: %v%% de perda, teto %v de %v", e.PerdaEntrada, e.TetoMbps, e.TetoCheio)
	}
}

// Depois de 3 s sem perda o teto volta, 5% por segundo, e para no de sempre.
func TestBandaRecupera(t *testing.T) {
	t.Parallel()
	sobe := []float64{10.91, 10.91, 11.45, 12.03, 12.63, 13.26, 13.64, 13.64, 13.64}
	depois := func(oque string, amigos int, tetos []float64, perdeEntrada float64, perdas ...float64) {
		t.Helper()
		c := novaCasa(t, amigos)
		c.segundo(c.manda(), 50, make([]float64, amigos)...)
		c.quer(oque, tetos, func() { c.segundo(c.manda(), perdeEntrada, perdas...) })
	}
	depois("sem perda", 3, sobe, 0, 0, 0, 0)
	depois("1,5% em todos", 3, sobe, 1.5, 1.5, 1.5, 1.5)
	depois("um com 5% nao segura o dos outros", 3, sobe, 0, 0, 5, 0)
	devagar := func(tetos ...float64) (v []float64) { // um degrau a cada 10 s; o corte foi no segundo anterior
		for _, teto := range tetos {
			v = append(v, slices.Repeat([]float64{teto}, 10)...)
		}
		return v[1:]
	}
	depois("dois de tres com 5%", 3, devagar(10.91, 11.45, 12.03, 12.63, 13.26, 13.64, 13.64), 0, 5, 0, 5)
	depois("5% na entrada", 3, devagar(10.91, 11.45, 12.03, 12.63, 13.26, 13.64, 13.64), 5, 0, 0, 0)
	depois("sozinho com 3%", 1, devagar(16, 16.8, 17.64, 18.52, 19.45, 20, 20), 0, 3)
	depois("sozinho com 10% justos", 1, devagar(16, 16.8, 17.64), 0, 10)
	depois("um com 12% nao segura o dos outros, com 3%", 3, devagar(10.91, 11.45, 12.03, 12.63, 13.26, 13.64, 13.64), 0, 3, 12, 3)
	depois("nem um com 12%, e os outros sem perda", 3, sobe, 0, 0, 12, 0)
	depois("nem metade", 4, devagar(8.18, 8.59, 9.02, 9.47, 9.95, 10.23), 0, 12, 3, 12, 3)
	depois("um amigo", 1, []float64{16, 16, 16.8, 17.64, 18.52, 19.45, 20, 20}, 0, 0)
	depois("cinco amigos", 5, []float64{6.55, 6.55, 6.87, 7.22, 7.58, 7.96, 8.18, 8.18}, 0, 0, 0, 0, 0, 0)

	c := novaCasa(t, 3)
	c.segundo(c.manda(), 50, 0, 0, 0)
	c.segundo(c.manda(), 0, 0, 0, 0)
	c.segundo(c.manda(), 0, 0, 0, 0)
	c.segundo(c.manda(), 5, 0, 0, 0) // os 3 s sao seguidos
	c.quer("recomeca a contar", []float64{10.91, 10.91, 11.45}, func() { c.segundo(c.manda(), 0, 0, 0, 0) })

	c = novaCasa(t, 1)
	c.segundo(12, 50, 0)
	c.segundo(12, 0, 0)
	c.segundo(12, 0, 0)
	c.segundo(12, 0, 12)
	c.quer("um segundo com 12% recomeca os 3 s", []float64{16, 16, 16.8}, func() { c.segundo(12, 0, 0) })

	c = novaCasa(t, 1)
	for range 5 {
		c.segundo(12, 0, 0)
	}
	c.segundo(12, 12, 0)
	c.quer("os 3 s contam do corte", []float64{16, 16, 16.8}, func() { c.segundo(12, 0, 0) })

	c = novaCasa(t, 1)
	c.segundo(12, 50, 0)
	i := 0
	c.quer("em volta de 2%", devagar(16, 16.8, 17.64), func() { i++; c.segundo(12, 0, float64(1+i%2*2)) })
	c.quer("um segundo com 12%: nao e nele que sobe", []float64{17.64}, func() { c.segundo(12, 0, 12) })
	c.quer("e no seguinte, porque nao houve corte", append(append([]float64{18.52}, devagar(18.52)...), 19.45), func() { c.segundo(12, 0, 3) })
	c.quer("sem perda", []float64{19.45, 19.45, 20}, func() { c.segundo(12, 0, 0) })
	c.quer("3% de novo", slices.Repeat([]float64{20}, 15), func() { c.segundo(12, 0, 3) })
	c.quer("um corte", []float64{16}, func() { c.segundo(12, 12, 3) })
	c.quer("os 10 s contam do corte", devagar(16, 16.8), func() { c.segundo(12, 0, 3) })

	c = novaCasa(t, 1) // Wi-Fi com uma rajada a cada 5 s: nunca corta, e nao pode prender o teto
	c.segundo(12, 50, 0)
	for s := range 120 {
		c.segundo(12, 0, []float64{3, 3, 3, 3, 12}[s%5])
	}
	if c.teto() != 20 {
		t.Errorf("3%% com rajadas de 1 s: teto %v depois de 2 min", c.teto())
	}
}

// Quem calou ha mais de 5 s tambem nao segura o teto dos outros com a ultima perda dele.
func TestBandaCaladoNaoSeguraOTeto(t *testing.T) {
	t.Parallel()
	c := novaCasa(t, 1)
	c.segundo(12, 0, 12)
	c.segundo(12, 0, 12)
	c.quer("calou", []float64{16, 16, 16, 16, 16, 16, 16, 16.8, 17.64}, func() { c.segundo(12, 0, calado) })
}

// Uma perda pequena e constante, que o reenvio cobre, nao pode prender o teto: cada soluco da noite tirava 20%, e a live
// acabava em 3 Mbps.
func TestBandaSolucosDaNoite(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		oque    string
		entrada float64
		perdas  []float64
		corte   float64
	}{
		{"sozinho com 3%", 0, []float64{3}, 16},
		{"3% na entrada", 3, []float64{0, 0, 0}, 10.91},
	} {
		casa := novaCasa(t, len(c.perdas))
		cheio := arredonda(casa.l.tetoCheio())
		for hora := range 8 {
			casa.quer(fmt.Sprintf("%s, soluco %d", c.oque, hora+1), []float64{c.corte}, func() { casa.segundo(casa.manda(), 12, c.perdas...) })
			for range 600 {
				casa.segundo(casa.manda(), c.entrada, c.perdas...)
			}
			if casa.teto() != cheio || casa.l.banda.corte.Load() != 0 {
				t.Fatalf("%s: 10 min depois do soluco %d o teto esta em %v, e o cheio e %v", c.oque, hora+1, casa.teto(), cheio)
			}
		}
	}
}

// limite e uma live de 12 Mbps com o teto em 16, cortado de 20 pela terceira vez seguida: perto de 20 a espera ja e de 20 s.
type limite struct{ *casa }

func noLimite(t *testing.T, amigos int) limite {
	c := limite{novaCasa(t, amigos)}
	c.corta()
	for range 2 {
		c.sobe(0, 5)
		c.corta()
	}
	return c
}

func (c limite) passa(n int, perda float64) {
	for range n {
		c.segundo(12, 0, slices.Repeat([]float64{perda}, len(c.l.espectadores()))...)
	}
}

func (c limite) corta() { c.segundo(12, 12, make([]float64, len(c.l.espectadores()))...) }

// sobe espera o teto subir n vezes, e diz em quantos segundos foi cada uma.
func (c limite) sobe(perda float64, n int) []int {
	v := make([]int, n)
	for i := range v {
		for antes := c.teto(); c.teto() == antes && v[i] < 1000; v[i]++ {
			c.passa(1, perda)
		}
	}
	return v
}

// Cortes logo depois de uma subida, e sempre no mesmo teto: a cada um dobra a espera para voltar la, nos dois ritmos.
func TestBandaVaivem(t *testing.T) {
	t.Parallel()
	for perda, esperas := range map[float64][][]int{
		0: {{3, 1, 1, 1, 1}, {3, 1, 1, 1, 1}, {3, 1, 16, 10, 10}, {3, 1, 36, 10, 10}, {3, 1, 76, 10, 10}, {3, 1, 156, 10, 10}, {3, 1, 156, 10, 10}},
		3: {{10, 10, 10, 10, 10}, {10, 10, 10, 10, 10}, {10, 10, 20, 20, 20}, {10, 10, 40, 40, 40}, {10, 10, 80, 80, 80},
			{10, 10, 160, 120, 10}}, // com 5 min sem corte ela volta ao comeco
	} {
		c := limite{novaCasa(t, 1)}
		for i, quer := range esperas {
			c.corta()
			if veio := c.sobe(perda, 5); !slices.Equal(veio, quer) || c.teto() != 20 {
				t.Errorf("com %v%% de perda, corte %d: subiu em %v s, esperado %v", perda, i+1, veio, quer)
			}
		}
	}

	for _, x := range []struct {
		oque    string
		passou  func(c limite) // ate antes do corte
		esperas []int
	}{
		{"corte 6 s depois da subida", func(c limite) { c.sobe(0, 5); c.passa(5, 0) }, []int{10, 10, 40}},
		{"no teto cheio ha 7 s", func(c limite) { c.sobe(0, 5); c.passa(6, 0) }, []int{10, 10, 10, 10, 10}},
		{"um degrau abaixo", func(c limite) { c.sobe(3, 4); c.passa(5, 3) }, []int{10, 10, 40}},
		{"um degrau abaixo, 7 s depois: nao foi a subida", func(c limite) { c.sobe(3, 4); c.passa(6, 3) }, []int{10, 10, 10, 20}},
		{"os cortes seguintes sao da mesma subida", func(c limite) { c.sobe(0, 5); c.corta(); c.passa(1, 0) }, []int{10, 10, 10, 10, 10, 10, 10, 40}},
		{"em outro teto", func(c limite) { c.sobe(0, 2) }, []int{10, 10, 10, 10, 10}},
		{"um pouco acima: o de antes coube", func(c limite) { c.sobe(0, 4); c.corta(); c.sobe(0, 5) }, []int{10, 10, 40}},
	} {
		c := noLimite(t, 1)
		x.passou(c)
		c.corta()
		if veio := c.sobe(3, len(x.esperas)); !slices.Equal(veio, x.esperas) {
			t.Errorf("%s: subiu em %v s, esperado %v", x.oque, veio, x.esperas)
		}
	}
}

// A espera e da internet de quem estava na live: saiu alguem, ela volta ao comeco.
func TestBandaSaiuAlguem(t *testing.T) {
	t.Parallel()
	nova := func(c limite, conectou bool) *espectador {
		c.entra()
		e := c.l.espectadores()[len(c.l.espectadores())-1]
		e.conectado.Store(conectou)
		return e
	}
	for _, x := range []struct {
		oque    string
		passou  func(c limite)
		esperas []int
	}{
		{"ninguem", func(limite) {}, []int{3, 1, 16}},
		{"um dos dois", func(c limite) { c.l.tira(c.l.espectadores()[0], saiuTirado) }, []int{3, 1, 1, 1, 1}},
		{"um, e outro no lugar dele", func(c limite) { c.l.tira(c.l.espectadores()[0], saiuTrocado); nova(c, true) }, []int{3, 1, 1, 1, 1}},
		{"um que nem conectou", func(c limite) {
			e := nova(c, false)
			c.passa(1, 0)
			c.l.tira(e, "não conectou")
		}, []int{2, 1, 16}},
	} {
		c := noLimite(t, 2)
		x.passou(c)
		if veio := c.sobe(0, len(x.esperas)); !slices.Equal(veio, x.esperas) {
			t.Errorf("saiu %s: o teto subiu em %v s, esperado %v", x.oque, veio, x.esperas)
		}
	}
}

// Um menu ou um saguao nao provam que cabe mais, mesmo com movimento para fechar a conta: o teto espera o jogo voltar.
func TestBandaMenu(t *testing.T) {
	t.Parallel()
	for _, perda := range []float64{0, 3} {
		c := novaCasa(t, 1)
		c.segundo(12, 12, 0)
		c.segundo(12, 0, perda)
		c.quer(fmt.Sprintf("com %v%%, a pouco menos da metade do teto", perda), slices.Repeat([]float64{16}, 180), func() { c.segundo(7.9, 0, perda) })
		falta := antesDeSubir
		if perda > 0 {
			falta = entreLentas
		}
		c.quer(fmt.Sprintf("com %v%%, a pouco mais da metade", perda), append(slices.Repeat([]float64{16}, falta-2), 16.8), func() { c.segundo(8.1, 0, perda) })
	}
}

// codificador segue o teto como o programa de captura (NextRate, em link.cpp): so muda a taxa em 5% ou mais.
type codificador struct{ taxa, quer int }

func (p *codificador) manda(tetoMbps float64) float64 {
	alvo := min(p.quer, int(tetoMbps*1000))
	if 20*max(alvo-p.taxa, p.taxa-alvo) >= p.taxa {
		p.taxa = alvo
	}
	return float64(p.taxa) / 1000
}

// Internet que so leva `cabe`, por 30 min: o teto fica por perto sem a imagem ficar ruim a toda hora.
func TestBandaInternetNoLimite(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		cabe    float64
		amigos  int
		entrada bool    // o limite e de quem transmite
		reenvio bool    // o que volta disputa o mesmo espaco
		fila    float64 // KB que o roteador segura: a perda so aparece quando ela enche
	}{
		{5, 1, false, false, 0}, {9, 1, false, false, 0}, {15, 1, false, false, 0},
		{5, 1, false, true, 0}, {9, 1, false, true, 0}, {15, 1, false, true, 0},
		{5, 3, true, false, 0}, {9, 3, true, false, 0}, {15, 1, true, false, 0},
		{9.5, 4, false, true, 0}, // logo abaixo do teto cheio, que e 10,2
		{5, 1, false, true, 100}, {9, 1, false, true, 250}, {15, 1, false, true, 250},
	} {
		casa, p := novaCasa(t, c.amigos), &codificador{16000, 16000}
		ruins, soma, perda, naFila := 0, 0.0, 0.0, 0.0
		for s := range 1800 {
			manda := p.manda(casa.l.tetoMbps())
			if c.fila > 0 {
				chega := manda * (1 + min(0.25, perda/100))
				naFila = max(0, naFila+chega-c.cabe)
				passou := max(0, naFila-c.fila*8/1000)
				naFila -= passou
				perda = 100 * passou / chega
			} else {
				perda = max(0, 1-c.cabe/manda)
				for range 50 {
					if c.reenvio {
						perda = max(0, 1-c.cabe/(manda*(1+min(0.25, perda))))
					}
				}
				perda *= 100
			}
			entrada, amigo := 0.0, perda
			if c.entrada {
				entrada, amigo = perda, 0
			}
			casa.segundo(manda, entrada, slices.Repeat([]float64{amigo}, c.amigos)...)
			if s < 120 {
				continue
			}
			soma += manda
			if max(casa.l.banda.perda(), casa.l.espectadores()[0].medida.perdaPct) > perdaAlta {
				ruins++
			}
		}
		if media := soma / 1680; ruins*100 >= 1680*3 || media < 0.85*c.cabe || media > 1.1*c.cabe {
			t.Errorf("%+v: %d s ruins em 1680, media de %.1f Mbps", c, ruins, media)
		}
		if len(casa.l.espectadores()) != c.amigos {
			t.Errorf("%+v: saiu alguem", c)
		}
	}
}

// Dois amigos com internet quase igual, os dois no limite, e um roteador com 100 KB de fila em cada casa: o teto acha o que
// serve aos dois, e o mais fraco nao sai.
func TestBandaInternetParecida(t *testing.T) {
	t.Parallel()
	for _, cabe := range [][2]float64{{9, 9.18}, {9, 9.3}, {9, 9.45}, {5, 5.2}, {12, 12.4}} {
		casa, p := novaCasa(t, 2), &codificador{16000, 16000}
		var naFila, perda [2]float64
		for s := range 3600 {
			manda := p.manda(casa.l.tetoMbps())
			for i := range cabe {
				chega := manda * (1 + min(0.25, perda[i]/100))
				naFila[i] = max(0, naFila[i]+chega-cabe[i])
				passou := max(0, naFila[i]-0.8)
				naFila[i] -= passou
				perda[i] = 100 * passou / chega
			}
			casa.segundo(manda, 0, perda[0], perda[1])
			if len(casa.l.espectadores()) < 2 {
				t.Errorf("%v Mbps: saiu alguem aos %d s", cabe, s)
				break
			}
		}
	}
}

// Wi-Fi com um soluco de vez em quando, e internet de sobra: o teto volta, em vez de afundar. Cada caso fica a ate 10
// pontos do que a live usava sem a espera dobrada.
func TestBandaSolucoDeWiFi(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		amigos  int
		entrada bool    // o soluco e de quem transmite
		sempre  float64 // % de perda fora dos solucos
		cada    int     // segundos
		sorte   bool
		usava   float64 // % de 12 Mbps
	}{
		{1, false, 3, 60, false, 100}, {1, false, 3, 52, false, 100}, {1, false, 0, 15, false, 100},
		{3, true, 3, 60, false, 97}, {3, true, 3, 52, false, 96.5}, // 52 s e o tempo de subir de volta, e um pouco
		{1, false, 3, 60, true, 90}, {1, false, 3, 120, true, 98.8}, {1, false, 3, 180, true, 100},
		{3, true, 3, 60, true, 77.1}, {3, true, 3, 120, true, 94.3}, {3, true, 3, 180, true, 96.4},
	} {
		casa, p, sorte := novaCasa(t, c.amigos), &codificador{12000, 12000}, rand.New(rand.NewPCG(1, 11))
		soma, ate, dura := 0.0, 0, 2
		if c.entrada { // a entrada corta com um segundo so
			dura = 1
		}
		const total = 2 * 3600
		for s := range total {
			if c.sorte && s >= ate && sorte.IntN(c.cada) == 0 || !c.sorte && s%c.cada == 0 {
				ate = s + dura
			}
			perda := c.sempre
			if s < ate {
				perda = 25
			}
			entrada, amigo := 0.0, perda
			if c.entrada {
				entrada, amigo = perda, 0
			}
			manda := p.manda(casa.l.tetoMbps())
			soma += manda
			casa.segundo(manda, entrada, slices.Repeat([]float64{amigo}, c.amigos)...)
		}
		if usa := 100 * soma / total / 12; usa < c.usava-10 {
			t.Errorf("%+v: usa %.1f%%", c, usa)
		}
	}
}

// A internet do unico amigo aguenta 8 Mbps: o teto acha o lugar dele e fica por perto.
func TestBandaAchaAInternetDoAmigo(t *testing.T) {
	t.Parallel()
	const cabe = 8.0
	c := novaCasa(t, 1)
	for s := range 120 {
		manda := c.manda()
		c.segundo(manda, 0, max(0, 100*(1-cabe/manda)))
		if teto := c.teto(); s > 15 && (teto < 0.7*cabe || teto > 1.2*cabe) {
			t.Fatalf("aos %d s o teto esta em %v", s, teto)
		}
	}
	if len(c.l.espectadores()) != 1 {
		t.Error("ele saiu")
	}
}

// Quem transmite muito acima do teto perde a live em 3 s. Abaixo de 1,5 vez, ou por um instante, nao.
func TestBandaEntradaAcimaDoTeto(t *testing.T) {
	t.Parallel()
	acabou := func(c *casa) bool { return c.s.noAr() == nil }
	passa := func(c *casa, mbps float64) {
		if !acabou(c) {
			c.segundo(mbps, 0, make([]float64, len(c.l.espectadores()))...)
		}
	}
	for _, n := range []int{0, 1, 3, 5} {
		c := novaCasa(t, n)
		dobro := 2 * c.l.tetoCheio()
		passa(c, dobro)
		passa(c, dobro)
		if acabou(c) {
			t.Errorf("%d amigos: acabou antes de 3 s", n)
		}
		passa(c, dobro)
		if v := c.avisos(); !acabou(c) || !slices.Equal(v, []string{"encerrada:semBanda", "mudou:"}) {
			t.Errorf("%d amigos a 2 vezes o teto: avisos %v", n, v)
		}

		c = novaCasa(t, n)
		for range 10 {
			passa(c, 1.45*c.l.tetoCheio())
		}
		if acabou(c) {
			t.Errorf("%d amigos: acabou a 1,45 vez o teto", n)
		}
	}

	c := novaCasa(t, 3)
	for i := range 30 { // um segundo a 2 vezes o teto, dois normais
		passa(c, c.l.tetoCheio()*float64(1+(i%3)/2))
	}
	if acabou(c) {
		t.Error("acabou por um pico de 1 s")
	}

	c = novaCasa(t, 0)
	for range 5 {
		passa(c, 16)
	}
	for range 5 { // o servidor reiniciou e todos voltam juntos: o teto cai de 20 para 8,2 no meio do segundo
		c.entra()
	}
	passa(c, 16)
	for range 5 {
		passa(c, c.manda())
	}
	if acabou(c) {
		t.Error("acabou porque entraram cinco amigos de uma vez")
	}

	c = novaCasa(t, 1)
	for range 30 { // no fundo do corte, com reenvio e codificador passando um pouco: nao e ataque
		c.segundo(min(20, 1.8*c.l.tetoMbps()), 0, 30)
	}
	if acabou(c) || c.teto() != 3 {
		t.Errorf("com o teto cortado: acabou %v, teto %v", acabou(c), c.teto())
	}
}

// Do programa conta tudo o que vem com a chave, e nao so o video: quem esta na lista podia mandar sondas sem parar, e a live
// dele nunca caia. O que qualquer um pode mandar no lugar dele nao conta, ou um estranho acabaria com a live.
func TestBandaEnxurrada(t *testing.T) {
	t.Parallel()
	video := func(seq uint16) []byte {
		return append([]byte{mVideo, 0x80, 96, byte(seq >> 8), byte(seq), 0, 0, 0, 1, 0, 0, 0, 1}, make([]byte, 1000)...)
	}
	for _, c := range []struct {
		oque  string
		vezes float64 // do teto
		m     func(seq uint16) []byte
		muda  func(d, primeiro []byte) []byte
		acaba bool
	}{
		{"sondas grandes", 2, func(uint16) []byte { return append([]byte{mSonda}, make([]byte, 1200)...) }, nil, true},
		{"sondas de 1 byte", 2, func(uint16) []byte { return []byte{mSonda} }, nil, true},
		{"mensagens que nao existem", 2, func(uint16) []byte { return append([]byte{0x7F}, make([]byte, 1200)...) }, nil, true},
		{"video que nao e RTP", 2, func(uint16) []byte { return []byte{mVideo} }, nil, true},
		{"video dentro do limite", 1.4, video, nil, false}, // e cada pacote conta uma vez so
		{"um pacote gravado e repetido", 2, video, func(_, primeiro []byte) []byte { return primeiro }, false},
		{"pacotes sem a chave", 2, video, func(d, _ []byte) []byte { d[len(d)-1] ^= 1; return d }, false},
	} {
		casa, k := novaCasa(t, 1), novasChaves()
		casa.s.cfg.liveMbps = 2
		e, pc := novaEntrada(k, nil, casa.agora), gcm(k.sobe)
		e.manda, e.sai, e.desistiu = func([]byte, netip.AddrPort) {}, func() {}, func() {}
		e.recebe = func(p *rtp.Packet, reenvio bool, n int) { casa.l.repassa(p, true, reenvio, n) }
		casa.l.ent = e
		var conta uint64
		var primeiro []byte
		durou := 0
		for ; durou < 10 && casa.s.noAr() != nil; durou++ {
			for bytes := 0.0; bytes < c.vezes*2e6/8; conta++ {
				d := sela(k, pc, conta+1, c.m(uint16(conta)))
				if primeiro == nil {
					primeiro = slices.Clone(d)
				}
				if c.muda != nil {
					d = c.muda(d, primeiro)
				}
				bytes += float64(len(d))
				e.pacote(slices.Clone(d), casaPC, casa.agora) // a cifra e aberta por cima do proprio pacote
			}
			casa.segundo(0, 0, 0)
		}
		if quer := map[bool]int{true: 3, false: 10}[c.acaba]; durou != quer {
			t.Errorf("%s: a live durou %d s, esperado %d", c.oque, durou, quer)
		}
	}
}

// Numa live sem perda nada disso aparece: o teto e sempre o de 4.2, e ninguem sai.
func TestBandaSemPerda(t *testing.T) {
	t.Parallel()
	for n, teto := range map[int]float64{1: 20, 3: 13.64, 5: 8.18} {
		c := novaCasa(t, n)
		perdas := slices.Repeat([]float64{1.5}, n)
		c.quer(fmt.Sprintf("%d amigos", n), slices.Repeat([]float64{teto}, 120), func() { c.segundo(c.manda(), 0, perdas...) })
		if len(c.avisos()) != 0 || len(c.l.espectadores()) != n || c.l.banda.corte.Load() != 0 {
			t.Errorf("%d amigos: avisos %v, corte %d", n, c.avisos(), c.l.banda.corte.Load())
		}
	}
}

// A mesma conta com o protocolo do programa: a perda e na rede, e o teto chega ao PC pelo retorno.
func TestBandaPrograma(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		porMil int
		tetos  []uint32
	}{
		{0, []uint32{20000, 20000, 20000, 20000, 20000}},
		{40, []uint32{20000, 20000, 20000, 20000, 20000}},
		{180, []uint32{16000, 16000, 12800, 12800, 10240}},
	} {
		casa, r := novaCasa(t, 0), novaRede()
		l := casa.l
		l.ent, l.seq.comecou, l.seq.maior = r.e, true, 65535
		r.e.recebe = func(p *rtp.Packet, reenvio bool, n int) { l.repassa(p, true, reenvio, n) }
		r.liga()
		r.perde = func() bool { return r.sorte.IntN(1000) < c.porMil }
		var veio []uint32
		for range c.tetos {
			r.anda(500)
			l.segundo(r.agora(), time.Second)
			r.anda(500) // ate aqui algum retorno chegou
			veio = append(veio, binary.BigEndian.Uint32(r.p.retorno[16:]))
		}
		if !slices.Equal(veio, c.tetos) {
			t.Errorf("perda de %d por mil: no PC chegou %v, esperado %v", c.porMil, veio, c.tetos)
		}
	}
}

// ---- mais de uma live

// O corte e o que se sabe da internet de quem transmite. Com a banda tomada pelas outras lives o teto desce abaixo dele, e
// isso nao prova que a internet melhorou: quando a banda volta, ele ainda vale.
func TestBandaCorteComVizinha(t *testing.T) {
	t.Parallel()
	c := noLimite(t, 1)
	c.sobe(0, 2)
	c.quer("sozinha", []float64{17.64}, func() { c.passa(1, 0) })
	corte := c.l.banda.corte.Load()
	v := c.vizinha(1)
	c.quer("a outra entrou", slices.Repeat([]float64{16.36}, 61), func() { c.passa(1, 0) })
	if veio := c.l.banda.corte.Load(); veio != corte {
		t.Errorf("o corte era de %d, e com a outra no ar virou %d", corte, veio)
	}
	if v.l.encerra(fimEncerrada); c.teto() != 17.64 {
		t.Errorf("a outra saiu, e o teto foi para %v", c.teto())
	}
	// 20 s por causa dos cortes de antes: o minuto la embaixo nao conta
	if veio := c.sobe(0, 1); veio[0] != 20 {
		t.Errorf("depois que a outra saiu, subiu em %d s", veio[0])
	}

	c = noLimite(t, 1)
	v = c.vizinha(1)
	c.quer("o corte ainda abaixo do que cabe com a outra", []float64{16, 16, 16.36, 16.36, 16.36, 16.36, 16.36, 16.36}, func() { c.passa(1, 0) })
	if v.l.encerra(fimEncerrada); c.teto() != 16.8 {
		t.Errorf("so um degrau acima do que cabia com a outra, e nao %v", c.teto())
	}

	// com banda para todas quem limita e o teto da live, e o corte acaba como sempre
	c = noLimite(t, 1)
	c.s.cfg.totalMbps = 200
	c.vizinha(1)
	if c.sobe(0, 5); c.teto() != 20 || c.l.banda.corte.Load() != 0 {
		t.Errorf("com banda de sobra: teto %v, corte %d", c.teto(), c.l.banda.corte.Load())
	}
}

// A internet da Ana so leva 9 Mbps. Um amigo da outra live entra e sai de minuto em minuto, e ela nao pode pagar por isso.
func TestBandaVaivemDaVizinha(t *testing.T) {
	t.Parallel()
	meiaHora := func(vaivem bool) (cortes int) {
		ana, v := novaCasa(t, 1), (*casa)(nil)
		for s := range 1800 {
			if vaivem && s == 60 {
				v = ana.vizinha(2)
			} else if vaivem && s > 60 && s%60 == 0 {
				if l := v.l.espectadores(); len(l) == 2 {
					v.entra()
				} else {
					v.l.tira(l[2], saiuTirado)
				}
			}
			antes, manda := ana.l.banda.corte.Load(), ana.manda()
			ana.segundo(manda, max(0, 100*(manda-9)/manda), 0)
			depois := ana.l.banda.corte.Load()
			if depois < antes || antes == 0 && depois > 0 {
				cortes++
			}
			if antes > 0 && depois == 0 {
				t.Errorf("vaivem %v: no segundo %d o servidor esqueceu o corte", vaivem, s)
			}
		}
		return cortes
	}
	if so, com := meiaHora(false), meiaHora(true); com > so {
		t.Errorf("%d cortes com o vaivem na outra live, e %d sem ela", com, so)
	}
}

// varias sao lives no mesmo servidor, com estes amigos em cada uma.
func varias(t *testing.T, amigos []int) []*casa {
	v := []*casa{novaCasa(t, amigos[0])}
	for _, n := range amigos[1:] {
		v = append(v, v[0].vizinha(n))
	}
	return v
}

// todos e a mesma perda em cada amigo.
func (c *casa) todos(perda float64) []float64 {
	return slices.Repeat([]float64{perda}, len(c.l.espectadores()))
}

// Uma live parada, como num menu, continua com a parte dela guardada: ninguem sobe por isso, e ninguem paga quando o jogo volta.
func TestBandaParadaVolta(t *testing.T) {
	t.Parallel()
	for _, x := range []struct {
		amigos []int
		teto   float64
	}{{[]int{1, 1}, 16.36}, {[]int{2, 2}, 9.09}, {[]int{1, 1, 1}, 10.23}} {
		casas := varias(t, x.amigos)
		for s := range 600 {
			for i, c := range casas {
				manda := c.manda()
				if i == 0 && s%120 < 60 {
					manda = 1
				}
				if c.segundo(manda, 0, c.todos(0)...); c.teto() != x.teto {
					t.Fatalf("%v amigos, aos %d s: o teto da live %d foi para %v", x.amigos, s, i+1, c.teto())
				}
			}
		}
	}
}

// A internet de quem transmite a primeira so leva 6 Mbps. As outras nao descem por isso em 30 min, nem a que ja perdia 8% por
// conta propria: o corte so e de todas quando a perda tambem e. Se as perdas comecam juntas nao da para saber: elas descem um
// degrau, so um, e em 1 min estao de volta.
func TestBandaSoUmaComInternetRuim(t *testing.T) {
	t.Parallel()
	for _, x := range []struct {
		amigos       []int
		perdem       []float64 // as outras, na entrada e em cada amigo, desde o comeco
		piora        int       // o segundo em que a internet da primeira fica ruim
		fundo        float64   // o que a primeira perde mesmo mandando pouco
		antes        bool      // as outras fecham o segundo antes dela
		teto, degrau float64
	}{
		{[]int{1, 1}, []float64{0}, 11, 0, false, 16.36, 16.36}, {[]int{1, 1}, []float64{4}, 11, 0, false, 16.36, 16.36},
		{[]int{1, 1}, []float64{8}, 11, 0, false, 16.36, 16.36}, {[]int{1, 1, 1}, []float64{0, 8}, 11, 0, false, 10.23, 10.23},
		{[]int{1, 1}, []float64{4}, 0, 0, false, 16.36, 13.09}, {[]int{1, 1}, []float64{8}, 0, 0, false, 16.36, 13.09},
		{[]int{1, 1}, []float64{8}, 0, 0, true, 16.36, 13.09}, {[]int{2, 2}, []float64{4}, 0, 0, true, 9.09, 7.27},
		{[]int{1, 1, 1}, []float64{8, 8}, 11, 0, false, 10.23, 8.18}, {[]int{1, 1}, []float64{3}, 0, 3, false, 16.36, 13.09},
	} {
		casas := varias(t, x.amigos)
		ruim := casas[0]
		for s := range 1800 {
			primeira := func() {
				manda, perde := ruim.manda(), x.fundo
				if s >= x.piora {
					perde += max(0, 100*(manda-6)/manda)
				}
				ruim.segundo(manda, perde, ruim.todos(0)...)
			}
			if !x.antes {
				primeira()
			}
			for i, c := range casas[1:] {
				c.segundo(c.manda(), x.perdem[i], c.todos(x.perdem[i])...)
				if teto := c.teto(); teto < x.degrau || s >= x.piora+60 && teto != x.teto {
					t.Fatalf("%+v, aos %d s: o teto da live %d foi para %v", x, s, i+2, teto)
				}
			}
			if x.antes {
				primeira()
			}
			if teto := ruim.teto(); s > 30 && (teto < 4 || teto > 8) {
				t.Fatalf("%+v, aos %d s: o da que so leva 6 Mbps esta em %v", x, s, teto)
			}
		}
	}
}

// Um amigo entra e sai da primeira de minuto em minuto: as outras so mudam de degrau, pela divisao, e sem corte.
func TestBandaVaivemSoMudaODegrau(t *testing.T) {
	t.Parallel()
	for _, x := range []struct {
		amigos   []int
		sem, com float64
	}{{[]int{1, 1}, 16.36, 11.69}, {[]int{1, 1, 1}, 10.23, 8.18}} {
		casas := varias(t, x.amigos)
		for s := range 1800 {
			teto := x.sem
			if s/60%2 == 1 {
				teto = x.com
			}
			if s%120 == 60 {
				casas[0].entra()
			} else if s > 0 && s%120 == 0 {
				casas[0].l.tira(casas[0].l.espectadores()[1], saiuTirado)
			}
			for i, c := range casas {
				if c.segundo(c.manda(), 0, c.todos(0)...); c.teto() != teto || c.l.banda.corte.Load() != 0 {
					t.Fatalf("%v amigos, aos %d s: o teto da live %d e %v, com corte de %d; esperado %v", x.amigos, s, i+1, c.teto(), c.l.banda.corte.Load(), teto)
				}
			}
		}
	}
}

// Um amigo com internet fraca so conta na live em que esta. Ele sai dela se os outros dela estao bem; sozinho, fica, e o teto
// desce para ele, por melhor que estejam os amigos das outras.
func TestBandaAmigoFracoDeOutraLive(t *testing.T) {
	t.Parallel()
	for _, x := range []struct {
		amigos []int // o primeiro da primeira live e o fraco
		sai    bool
		tetos  [2]float64 // das outras, no comeco e no fim
	}{
		{[]int{3, 1}, true, [2]float64{9.09, 11.69}}, {[]int{2, 1, 1}, true, [2]float64{8.18, 10.23}},
		{[]int{1, 3}, false, [2]float64{9.09, 9.09}}, {[]int{1, 1, 2}, false, [2]float64{8.18, 8.18}},
	} {
		casas := varias(t, x.amigos)
		fraco := casas[0].l.espectadores()[0]
		for s := range 300 {
			for i, c := range casas {
				perdas := c.todos(0)
				if c.l.espectadores()[0] == fraco {
					perdas[0] = 30
				}
				if c.segundo(c.manda(), 0, perdas...); i == 0 {
					continue
				}
				teto := x.tetos[0]
				if x.sai && s >= 10 {
					teto = x.tetos[1]
				}
				if c.teto() != teto || len(c.l.espectadores()) != x.amigos[i] {
					t.Fatalf("%v amigos, aos %d s: a live %d esta com teto %v e %d amigos", x.amigos, s, i+1, c.teto(), len(c.l.espectadores()))
				}
			}
		}
		if ficou := slices.Contains(casas[0].l.espectadores(), fraco); ficou == x.sai || !x.sai && casas[0].teto() != 3 {
			t.Errorf("%v amigos: o fraco ficou: %v, com o teto dele em %v", x.amigos, ficou, casas[0].teto())
		}
	}
}

// O Wi-Fi do aparelho so passa 30 Mbps, e nao os 45 da configuracao. Em 30 min cada live fica com 60% ou mais da parte justa, e
// perde mais de 10% em ate 3% dos segundos.
//
// A perda: o ar e um so, para o que entra e para o que sai, entao cada Mbps de uma live pesa uma vez ao chegar e uma por amigo.
// A cada 50 ms, o que passa de 30 se perde, e cada live perde na proporcao do que pos no ar: a % e igual para todas. O que se
// perdeu volta uma vez, ate o limite do reenvio, e disputa o mesmo ar. Cada live fecha o segundo dela numa hora sorteada, e
// por isso uma ve a perda antes da outra, como no aparelho.
func TestBandaGargaloComum(t *testing.T) {
	t.Parallel()
	const cabe, partes, segundos = 30.0, 20, 1800
	umCaso := func(amigos []int, comeco float64, reenvio bool, semente uint64) {
		type live struct {
			*casa
			p                           codificador
			fase                        int
			pesa                        float64
			manda, mandou, perdeu, soma float64
			ruins                       int
		}
		sorte := rand.New(rand.NewPCG(semente, 7))
		lives, pesos := []*live{}, 0.0
		for _, c := range varias(t, amigos) {
			l := &live{casa: c, p: codificador{12000, 12000}, fase: sorte.IntN(partes), pesa: float64(1 + len(c.l.espectadores()))}
			lives, pesos = append(lives, l), pesos+l.pesa
		}
		if comeco < 1 {
			lives[0].l.banda.corte.Store(int64(comeco * lives[0].l.tetoCheio() * 1e6))
		}
		for _, l := range lives {
			l.manda = l.p.manda(l.l.tetoMbps())
		}
		perda := 0.0
		for parte := range segundos * partes {
			noAr := 0.0
			for _, l := range lives {
				noAr += l.manda * l.pesa
			}
			if reenvio {
				noAr *= 1 + min(1.0/parteReenvio, perda)
			}
			perda = max(0, 1-cabe/noAr)
			for _, l := range lives {
				l.mandou += l.manda / partes
				l.perdeu += l.manda * perda / partes
				if parte < partes || parte%partes != l.fase {
					continue
				}
				pct := 100 * l.perdeu / l.mandou
				l.segundo(l.mandou, pct, l.todos(pct)...)
				if max(l.l.banda.perda(), l.l.espectadores()[0].medida.perdaPct) > perdaAlta {
					l.ruins++
				}
				l.soma += l.mandou
				l.mandou, l.perdeu, l.manda = 0, 0, l.p.manda(l.l.tetoMbps())
			}
		}
		for i, l := range lives {
			parte, ruins := 100*l.soma/segundos/(cabe/pesos), 100*float64(l.ruins)/segundos
			diz := t.Logf
			if parte < 60 || ruins > 3 || len(l.l.espectadores()) != amigos[i] {
				diz = t.Errorf
			}
			diz("%v amigos, a primeira em %v do teto, reenvio %v, sorte %d: a live %d ficou com %.0f%% da parte dela, %.1f%% dos segundos ruins e %d amigos",
				amigos, comeco, reenvio, semente, i+1, parte, ruins, len(l.l.espectadores()))
		}
	}
	for _, amigos := range [][]int{{1, 1}, {2, 2}, {1, 3}, {1, 1, 1}, {1, 1, 2}} {
		for _, comeco := range []float64{1, 0.5} {
			for semente := range uint64(3) {
				umCaso(amigos, comeco, false, semente)
				umCaso(amigos, comeco, true, semente)
			}
		}
	}
}

// Duas perdem no mesmo segundo, e a que esta bem mais baixa corta primeiro. A outra desce um degrau do teto dela, e nao ate o da
// primeira, e dali em diante e como se ela mesma tivesse cortado.
func TestBandaCorteJunto(t *testing.T) {
	t.Parallel()
	junto := func(amigos int, antes ...[]float64) (b *casa) { // antes: a perda dos amigos da segunda, em rodizio
		v := varias(t, []int{1, amigos})
		v[0].l.banda.corte.Store(5e6)
		b = v[1]
		b.l.banda.corte.Store(8e6)
		for s := range 8 {
			b.segundo(b.manda(), 0, antes[s%len(antes)]...)
		}
		b.segundo(b.manda(), 5, antes[0]...)
		v[0].segundo(5, 30, 0)
		if v[0].teto() != 4 {
			t.Fatalf("a primeira cortou para %v", v[0].teto())
		}
		return b
	}
	passa := [][]float64{{0}, {3}, {3}} // nem sobe antes da hora, nem perde 3 s seguidos sozinha
	b := junto(1, passa...)
	b.l.banda.subiuEm = b.agora
	b.quer("com perda, o corte seguinte so 2 s depois", []float64{6.4, 6.4, 5.12}, func() { b.segundo(b.manda(), 30, 30) })
	if b.l.banda.doeu != 8 {
		t.Errorf("o corte seguinte e do mesmo aperto, e o limite passou de 8 para %v", b.l.banda.doeu)
	}
	for _, perda := range [][2]float64{{30, 0}, {0, 30}} { // na entrada, e no amigo
		b = junto(1, passa...)
		for range 2 {
			b.segundo(b.manda(), perda[0], perda[1])
		}
		if b.l.banda.perdendo.Load() == 0 {
			t.Errorf("com %v%% um degrau nao basta: a perda que continua ainda pode ser de todas", perda)
		}
	}
	b = junto(1, passa...)
	b.quer("com 3%, a subida so 10 s depois", append(slices.Repeat([]float64{6.4}, 9), 6.72), func() { b.segundo(b.manda(), 0, 3) })
	b = junto(3, []float64{30, 0, 0})
	for range 10 {
		b.segundo(b.manda(), 0, 30, 0, 0)
	}
	if v := b.avisos(); len(v) != 0 {
		t.Errorf("o amigo fraco nao teve os 10 s inteiros depois do corte: %v", v)
	}
	if b.segundo(b.manda(), 0, 30, 0, 0); len(b.avisos()) != 1 {
		t.Errorf("com 10 s, o amigo fraco sai: %v", b.avisos())
	}

	v := varias(t, []int{1, 1})
	for range 4 { // a primeira ja corta sozinha ha 3 s: um soluco na outra e coincidencia
		v[0].segundo(v[0].manda(), 30, 0)
		v[1].segundo(12, 0, 0)
	}
	v[1].segundo(12, 5, 0)
	v[0].segundo(v[0].manda(), 30, 0)
	if v[1].segundo(12, 0, 0); v[0].teto() != 8.38 || v[1].teto() != 16.36 {
		t.Errorf("a internet ruim e so da primeira: tetos %v e %v", v[0].teto(), v[1].teto())
	}
}

// Cada live faz a conta na goroutine dela, e uma deixa o corte para a outra: e para o -race.
func TestVariasCortamJuntas(t *testing.T) {
	t.Parallel()
	casas := varias(t, []int{1, 1, 1})
	var todas sync.WaitGroup
	for _, c := range casas {
		todas.Go(func() {
			for range 60 {
				c.segundo(c.manda(), 30, 30)
			}
		})
	}
	todas.Wait()
	for i, c := range casas {
		if c.teto() != 3 || len(c.l.espectadores()) != 1 {
			t.Errorf("live %d: teto %v, com %d amigos", i+1, c.teto(), len(c.l.espectadores()))
		}
	}
}

// ---- o reenvio de cada amigo

var fluxo = &interceptor.StreamInfo{SSRC: 1, SSRCRetransmission: 2, PayloadTypeRetransmission: 101}

// O reenvio nunca passa de 25% do que ja foi de video, peca o amigo quanto pedir.
func TestReenvioAteUmQuarto(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ pede, volta float64 }{{0.1, 0.1}, {0.24, 0.24}, {0.5, 0.25}, {3, 0.25}} {
		var r reenvio
		var foi, voltou, pediu, resto float64
		w := r.BindLocalStream(fluxo, interceptor.RTPWriterFunc(func(h *rtp.Header, p []byte, _ interceptor.Attributes) (int, error) {
			if h.SSRC == fluxo.SSRC {
				foi += float64(len(p))
			} else {
				voltou += float64(len(p))
			}
			return len(p), nil
		}))
		carga := make([]byte, 1000)
		for range 20_000 { // ~13 s a 12 Mbps
			_, _ = w.Write(&rtp.Header{SSRC: 1}, carga, nil)
			for resto += c.pede; resto >= 1; resto-- {
				pediu++
				if n, err := w.Write(&rtp.Header{SSRC: 2}, carga, nil); n != len(carga) || err != nil {
					t.Fatalf("o negado tem de sumir calado: %d %v", n, err)
				}
			}
			if voltou > foi/4 {
				t.Fatalf("pedindo %v: voltaram %v de %v bytes", c.pede, voltou, foi)
			}
		}
		if v := voltou / foi; v < c.volta-0.001 || v > c.volta+0.001 {
			t.Errorf("pedindo %v voltou %v, esperado %v", c.pede, v, c.volta)
		}
		if negados := uint64(pediu - voltou/1000); r.negados.Load() != negados || float64(r.taxa.pacotes.Load()) != voltou/1000 {
			t.Errorf("pedindo %v: %d negados e %d de volta no /estado, esperado %d e %v", c.pede, r.negados.Load(), r.taxa.pacotes.Load(), negados, voltou/1000)
		}
	}
}

// O que sobrou de muito tempo sem perda nao vira uma rajada sem fim: no maximo 150 KB.
func TestReenvioRajada(t *testing.T) {
	t.Parallel()
	var r reenvio
	voltou := 0
	w := r.BindLocalStream(fluxo, interceptor.RTPWriterFunc(func(h *rtp.Header, p []byte, _ interceptor.Attributes) (int, error) {
		if h.SSRC == fluxo.SSRCRetransmission {
			voltou += len(p)
		}
		return len(p), nil
	}))
	carga := make([]byte, 1000)
	for range 100_000 {
		_, _ = w.Write(&rtp.Header{SSRC: 1}, carga, nil)
	}
	for range 1000 {
		_, _ = w.Write(&rtp.Header{SSRC: 2}, carga, nil)
	}
	if voltou != 150_000 {
		t.Errorf("voltaram %d bytes de uma vez", voltou)
	}
}

// Cada pacote de video de cada amigo passa por aqui: nem uma alocacao a mais.
func TestReenvioNaoAloca(t *testing.T) {
	var r reenvio
	w := r.BindLocalStream(fluxo, interceptor.RTPWriterFunc(func(_ *rtp.Header, p []byte, _ interceptor.Attributes) (int, error) { return len(p), nil }))
	h, carga := &rtp.Header{SSRC: 1}, make([]byte, 1200)
	if n := testing.AllocsPerRun(1000, func() { _, _ = w.Write(h, carga, nil) }); n != 0 {
		t.Errorf("%v alocacoes por pacote", n)
	}
}

// Os 3 primeiros pedidos de quadro-chave de um amigo passam; depois, um a cada 5 s, por mais que ele insista.
func TestQuadroPorAmigo(t *testing.T) {
	t.Parallel()
	var m medida
	var em []int // ms em que o pedido valeu
	for ms := 0; ms <= 16_000; ms += 100 {
		// PLI e FIR juntos sao um pedido so
		if m.anota([]rtcp.Packet{&rtcp.PictureLossIndication{}, &rtcp.FullIntraRequest{}}, 7, inicioRede.Add(time.Duration(ms)*time.Millisecond)) {
			em = append(em, ms)
		}
	}
	if !slices.Equal(em, []int{0, 100, 200, 5200, 10_200, 15_200}) || m.pedeQuadro != 322 || m.quadroNegado != 155 {
		t.Errorf("valeram em %v ms; %d pedidos, %d negados", em, m.pedeQuadro, m.quadroNegado)
	}
	if m.anota([]rtcp.Packet{&rtcp.ReceiverReport{}}, 7, inicioRede.Add(time.Hour)) {
		t.Error("um relatorio nao pede quadro-chave")
	}
}

// ---- com o Pion de verdade

// caboRuim perde parte do video que chega num amigo, e conta quantas vezes cada pacote passou pela rede.
type caboRuim struct {
	net.PacketConn
	perde atomic.Uint32 // por mil
	mu    sync.Mutex
	vezes map[uint16]int
}

func (c *caboRuim) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		n, de, err := c.PacketConn.ReadFrom(b)
		if video := n > 12 && b[0]>>6 == 2 && b[1]&0x7f == 100; err != nil || !video {
			return n, de, err
		}
		c.mu.Lock()
		c.vezes[binary.BigEndian.Uint16(b[2:])]++
		c.mu.Unlock()
		if rand.Uint32N(1000) >= c.perde.Load() {
			return n, de, err
		}
	}
}

func novoCaboRuim(t *testing.T) (*caboRuim, ajuste) {
	t.Helper()
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_ = c.(*net.UDPConn).SetReadBuffer(1 << 20)
	r := &caboRuim{PacketConn: c, vezes: map[uint16]int{}}
	mux := webrtc.NewICEUDPMux(nil, r)
	t.Cleanup(func() { _ = mux.Close() })
	return r, func(aj *webrtc.SettingEngine, _ *interceptor.Registry) { aj.SetICEUDPMux(mux) }
}

// cobra e relata sao o que o Chromium faz quando perde pacote: pede de novo, e conta a perda a cada segundo.
func cobra(t *testing.T) ajuste {
	t.Helper()
	i, err := nack.NewGeneratorInterceptor(nack.GeneratorInterval(20 * time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	return func(_ *webrtc.SettingEngine, r *interceptor.Registry) { r.Add(i) }
}

func relata(t *testing.T) ajuste {
	t.Helper()
	i, err := report.NewReceiverInterceptor()
	if err != nil {
		t.Fatal(err)
	}
	return func(_ *webrtc.SettingEngine, r *interceptor.Registry) { r.Add(i) }
}

func acha(s *servidor, nome string) *espectador {
	l := s.noAr()
	if l == nil {
		return nil
	}
	for _, e := range l.espectadores() {
		if e.amigo == nome {
			return e
		}
	}
	return nil
}

func TestBandaInternetFraca(t *testing.T) {
	if testing.Short() {
		t.Skip("leva ~12 s")
	}
	t.Parallel()
	s, url := sobe(t, nil)
	f, _ := comPrograma(t, url)
	go f.transmite()
	entra := func(nome string) (*amigo, *caboRuim) {
		cabo, noCabo := novoCaboRuim(t)
		a, o := ofertaDeAmigo(t, "H265r", noCabo, relata(t))
		responde(t, a, fala(t, url, "entrar", campos{"amigo": nome, "oferta": o}).Resposta)
		espera(t, "imagem para "+nome, 10*time.Second, func() bool { return a.n() > 10 })
		return a, cabo
	}
	bom, _ := entra("bom")
	_, cabo := entra("ruim")
	fala(t, url, "estado", nil)

	mandadas := func() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.resumos) }
	cabo.perde.Store(300)
	inicio, antes, mandou := time.Now(), bom.n(), mandadas()
	var v []string
	espera(t, "o amigo de internet fraca sair", 20*time.Second, func() bool {
		time.Sleep(time.Second)
		r := fala(t, url, "estado", nil)
		v = append(v, avisos(r)...)
		if r.TetoKbps != 20000 {
			t.Errorf("o teto foi para %d por causa dele", r.TetoKbps)
		}
		if e := noEstado(s); len(v) == 0 && time.Since(inicio) > 5*time.Second && (e.Espectadores[1].PerdaPct < 15 || e.Espectadores[1].ReenvioMbps == 0) {
			t.Errorf("/estado do fraco: %+v", e.Espectadores[1])
		}
		return len(v) > 0
	})
	if d := time.Since(inicio); d < tempoFraco || !slices.Equal(v, []string{"amigoSaiu:internetFraca:ruim"}) {
		t.Errorf("em %v: %v", d, v)
	}
	if n, de := bom.n()-antes, mandadas()-mandou; n*10 < de*9 { // com o PC ocupado saem menos
		t.Errorf("quem ficou recebeu %d de %d imagens", n, de)
	}
}

// Um amigo que pede tudo de novo, o tempo todo: o que volta para ele fica em 25%, e quem nao tem RTX nao recebe repetido.
func TestReenvioComPion(t *testing.T) {
	t.Parallel()
	for _, comRTX := range []bool{true, false} {
		t.Run(fmt.Sprintf("rtx=%v", comRTX), func(t *testing.T) {
			t.Parallel()
			s, url := sobe(t, nil)
			f, _ := comPrograma(t, url)
			go f.transmite()
			cabo, noCabo := novoCaboRuim(t)
			a, o := ofertaDeAmigo(t, "H265r", noCabo)
			if !comRTX {
				o = strings.Replace(o, "a=rtpmap:101 rtx/90000\r\n", "", 1)
			}
			resposta := fala(t, url, "entrar", campos{"amigo": "guloso", "oferta": o}).Resposta
			if strings.Contains(resposta, "rtx/90000") != comRTX {
				t.Fatalf("resposta:\n%s", resposta)
			}
			responde(t, a, resposta)
			espera(t, "imagem", 10*time.Second, func() bool { return a.n() > 10 })
			e := acha(s, "guloso")
			ssrc := uint32(e.pc.GetSenders()[0].GetParameters().Encodings[0].SSRC)
			for fim := time.Now().Add(3 * time.Second); time.Now().Before(fim); time.Sleep(5 * time.Millisecond) {
				f.mu.Lock()
				seq := f.seq - 340
				f.mu.Unlock()
				var pares []rtcp.NackPair
				for i := range uint16(20) {
					pares = append(pares, rtcp.NackPair{PacketID: seq + 17*i, LostPackets: 0xFFFF})
				}
				if err := a.pc.WriteRTCP([]rtcp.Packet{&rtcp.TransportLayerNack{MediaSSRC: ssrc, Nacks: pares}}); err != nil {
					t.Fatal(err)
				}
			}
			foi, voltou, negados := e.saida.bytes.Load(), e.reenvio.taxa.bytes.Load(), e.reenvio.negados.Load()
			if comRTX {
				if parte := float64(voltou) / float64(foi); parte > 0.26 || parte < 0.15 || negados == 0 {
					t.Errorf("voltaram %d de %d bytes, %d negados", voltou, foi, negados)
				}
				return
			}
			cabo.mu.Lock()
			defer cabo.mu.Unlock()
			for seq, n := range cabo.vezes {
				if n > 1 {
					t.Fatalf("sem RTX o pacote %d foi %d vezes", seq, n)
				}
			}
			if len(cabo.vezes) < 100 {
				t.Errorf("so %d pacotes passaram", len(cabo.vezes))
			}
		})
	}
}
