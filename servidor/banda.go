// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"fmt"
	"math"
	"slices"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
)

// A casa do dono sobe 45 Mbps no total, divididos entre todos os amigos. Aqui fica o que impede a internet ruim de um de
// piorar a live dos outros: o limite do que cada um pede de novo, o teto que desce quando a perda e da maioria, e a
// saida de quem nao acompanha sozinho.

const (
	parteReenvio = 4       // o reenvio de um amigo vai ate 1/4 do video dele
	folgaReenvio = 600_000 // bytes de video que se juntam para uma rajada: 150 KB de reenvio

	quadrosLivres = 3 // pedidos de quadro-chave de um amigo; depois, um a cada cadaQuadro
	cadaQuadro    = 5 * time.Second

	perdaBaixa, perdaAlta, perdaFraca = 2, 10, 15 // %
	relatosAltos                      = 2         // janelas seguidas, para valer
	tempoFraco                        = 10 * time.Second
	minimoJanela                      = 200 // pacotes, na conta da perda
	naoSei                            = -1  // no lugar da perda de um amigo

	pisoTeto                    = 3 // Mbps
	desceTeto, sobeTeto         = 0.8, 1.05
	entreDescidas, antesDeSubir = 2, 3 // segundos
	entreLentas                 = 10   // segundos, com perda entre a baixa e a alta

	parteUsada = 0.5 // do teto: com menos que isso na entrada, nada prova que cabe mais

	// Um corte logo depois de uma subida, e de novo perto do mesmo teto: e o que cabe na internet. Ali a proxima subida
	// espera o dobro, ate 160 s. Sem isso, numa internet no limite, a imagem ficava ruim 2 s a cada 10 a 25 s. Um soluco de
	// Wi-Fi corta em qualquer teto: se ele tambem dobrasse, a live acabava em 3 Mbps com internet de sobra.
	logoDepois = 6 * time.Second // quem passou do que cabe perde em 2 a 3 s; com 10 s, soluco demais contava como limite
	margem     = 0.08            // perto do mesmo teto: um degrau e meio
	dobrasMax  = 4
	semCorte   = 5 * time.Minute // e a espera volta ao comeco

	perdaPropria = 3 // segundos perdendo sem nenhuma outra live perder: o problema e so desta

	passaDoTeto = 1.5
)

// reenvio limita o que volta para um amigo que perde pacote. Fica embaixo do reenvio do Pion, que poe os repetidos em
// outro SSRC. Cada pacote de video passa por aqui: sem trava, porque os repetidos saem de outra goroutine.
type reenvio struct {
	interceptor.NoOp
	credito atomic.Int64 // bytes de video que ainda nao viraram reenvio
	taxa    taxa         // o que voltou
	negados atomic.Uint64
}

func (r *reenvio) NewInterceptor(string) (interceptor.Interceptor, error) { return r, nil }

func (r *reenvio) BindLocalStream(info *interceptor.StreamInfo, w interceptor.RTPWriter) interceptor.RTPWriter {
	if info.SSRCRetransmission == 0 { // o som
		return w
	}
	return interceptor.RTPWriterFunc(func(h *rtp.Header, p []byte, a interceptor.Attributes) (int, error) {
		if h.SSRC == info.SSRC {
			if r.credito.Load() < folgaReenvio { // sem perda ele vive cheio, e isto e tudo o que se gasta
				r.credito.Add(int64(len(p)))
			}
			return w.Write(h, p, a)
		}
		custo := int64(len(p)) * parteReenvio
		if r.credito.Add(-custo) < 0 {
			r.credito.Add(custo)
			r.negados.Add(1)
			return len(p), nil // some calado: um erro viraria uma linha de log por pacote
		}
		r.taxa.soma(h.MarshalSize() + len(p))
		return w.Write(h, p, a)
	})
}

// podeQuadro segura quem pede quadro-chave sem parar: ele pesa muito mais que os outros, e vai para todos. O que passa do
// limite se perde, e nao faz falta: o navegador insiste enquanto esta sem imagem. E chamada com m.mu tomado.
func (m *medida) podeQuadro(agora time.Time) bool {
	if m.quadros >= quadrosLivres && agora.Sub(m.quadroEm) < cadaQuadro {
		m.quadroNegado++
		return false
	}
	m.quadros++
	m.quadroEm = agora
	return true
}

// relata guarda os totais do ultimo relatorio do amigo. E chamada com m.mu tomado, como podeQuadro.
func (m *medida) relata(r rtcp.ReceptionReport, agora time.Time) {
	if m.relatoEm.IsZero() { // o primeiro so marca o comeco
		m.deviamAntes, m.faltamAntes = r.LastSequenceNumber, r.TotalLost
	}
	m.relatoEm, m.deviam, m.faltam = agora, r.LastSequenceNumber, r.TotalLost
}

// resume fecha o segundo de um amigo e diz como ele esta. A conta sai dos totais, e nao da fracao que vem pronta: quando ha
// perda o Chrome manda um relatorio a cada pedido de reenvio, centenas por segundo, e um perdido em cinco nao quer dizer
// nada. De quem parou de relatar nao se sabe nada: nao conta contra ninguem.
//
// Com a tela parada a janela demora a fechar. Ate la nao ha nada novo contra ele (alta e fraca so valem no segundo em que
// ela fecha), e depois de semContato a medida velha nao emenda com a seguinte. A perda e a da ultima janela; sem nenhuma
// ainda, ou sem relatorio, e naoSei.
func (m *medida) resume(agora time.Time) (perda float64, alta, fraca bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if agora.Sub(m.janelaEm) > semContato {
		m.altos, m.fracaDesde = 0, time.Time{}
	}
	n := m.deviam - m.deviamAntes
	if agora.Sub(m.relatoEm) > semContato || n < minimoJanela && m.janelaEm.IsZero() {
		return naoSei, false, false
	}
	if n < minimoJanela {
		return m.perdaPct, false, false
	}
	faltou := int32((m.faltam-m.faltamAntes)<<8) >> 8 // 24 bits com sinal: um duplicado conta ao contrario
	m.perdaPct = 100 * float64(max(0, faltou)) / float64(n)
	m.janelaEm, m.deviamAntes, m.faltamAntes = agora, m.deviam, m.faltam
	m.altos++
	if m.perdaPct <= perdaAlta {
		m.altos = 0
	}
	if m.perdaPct <= perdaFraca {
		m.fracaDesde = time.Time{}
	} else if m.fracaDesde.IsZero() {
		m.fracaDesde = agora
	}
	return m.perdaPct, m.altos >= relatosAltos, !m.fracaDesde.IsZero() && agora.Sub(m.fracaDesde) >= tempoFraco
}

// banda e a conta que live.segundo faz a cada segundo. So ele mexe nela; os atomicos tambem sao lidos de fora, e `junto` e
// escrito por outra live.
type banda struct {
	corte    atomic.Int64  // o teto que a perda pede, em bps; 0 = nenhum
	perdaPct atomic.Uint64 // na entrada, antes dos reenvios; guardada como taxa.mbps

	// o corte que vale para mais de uma live (ver juntas)
	perdendo atomic.Int64           // o teto, em bps, do ultimo segundo em que a perda pode ser das outras tambem; 0 = nao foi
	junto    atomic.Pointer[aperto] // deixado por quem cortou, para o proximo segundo desta
	sozinha  int                    // segundos perdendo sem nenhuma outra perder, ou ja perdaPropria

	mandados, faltou int64                              // na entrada, ate o comeco da janela
	comumEm          time.Time                          // a ultima vez em que a perda nao era de um amigo so
	espera           int                                // segundos ate poder descer de novo
	boas, calmas     int                                // segundos medidos: seguidos sem perda, e desde a ultima mexida no teto
	subiuEm          time.Time                          // a ultima subida que nao deu em corte
	doeu             float64                            // o teto em que uma subida deu em corte, em Mbps
	dobras           int                                // da espera para subir, perto dele
	lista            []*espectador                      // a do segundo anterior
	uso              [3]struct{ entrou, cabia float64 } // dos 3 ultimos segundos
}

// aperto e o que as lives que perdem juntas passam a saber: onde o aparelho nao aguentou, pelo teto da mais alta delas.
type aperto struct {
	teto   float64
	dobras int
}

// segundo fecha as contas do segundo que passou, cuida da banda e repete o teto, que pode ter se perdido no caminho.
func (l *live) segundo(agora time.Time, passou time.Duration) {
	l.entrada.fecha(passou)
	for _, e := range l.espectadores() {
		e.saida.fecha(passou)
		e.reenvio.taxa.fecha(passou)
	}
	if l.entraDemais(passou) {
		l.encerra(fimSemBanda)
		return
	}
	l.cuidaDaPerda(agora)
	l.avisaTeto()
}

// entraDemais diz se quem transmite ignora o teto: na media de 3 s, mais de 1,5 vez o que cabia. Vale o teto sem o corte
// da perda: passar so dele nao tira nada da casa, e num corte fundo os reenvios de quem obedece chegariam perto do limite.
// Cada segundo conta com o teto dele: cinco amigos podem entrar de uma vez, e o teto de agora nao valia antes. Do programa
// conta tudo, e nao so o video: uma enxurrada de sondas atrapalha igual as outras lives.
func (l *live) entraDemais(passou time.Duration) bool {
	b, cheio, s, entrada := &l.banda, l.tetoCheio(), passou.Seconds(), &l.entrada
	if e, ok := l.ent.(*entradaUDP); ok {
		entrada = &e.chegou
		entrada.fecha(passou)
	}
	copy(b.uso[:], b.uso[1:])
	b.uso[2].entrou, b.uso[2].cabia = entrada.valor()*s, cheio*s
	var entrou, cabia float64
	for _, u := range b.uso {
		entrou += u.entrou
		cabia += u.cabia
	}
	if b.uso[0].cabia == 0 || entrou <= passaDoTeto*cabia {
		return false
	}
	l.diz("quem transmite manda %.1f vezes o teto de %.1f Mbps", entrou/cabia, cheio)
	return true
}

// medeEntrada fecha a conta da perda entre quem transmite e o servidor. Com poucos pacotes (tela parada) a janela continua
// aberta: um perdido em cinco nao quer dizer nada.
func (b *banda) medeEntrada(l *live) (fechou bool) {
	perdidos := l.seq.perdidos.Load()
	faltou := perdidos + l.seq.recuperados.Load()          // o que voltou no reenvio tambem se perdeu
	mandados := int64(l.entrada.pacotes.Load()) + perdidos // e ja esta entre os que chegaram
	n := mandados - b.mandados
	if n < minimoJanela {
		return false
	}
	b.perdaPct.Store(math.Float64bits(100 * float64(max(0, faltou-b.faltou)) / float64(n)))
	b.mandados, b.faltou = mandados, faltou
	return true
}

func (b *banda) perda() float64 { return math.Float64frombits(b.perdaPct.Load()) }

// doi diz se este teto fica perto do ultimo em que uma subida deu em corte.
func (b *banda) doi(teto float64) bool { return math.Abs(teto-b.doeu) <= margem*b.doeu }

// juntas sao as outras lives que perdem ao mesmo tempo que esta: o limite e do aparelho, como o Wi-Fi dele. Cada uma cortando
// por si, a que visse a perda primeiro pagava pelas outras, e nenhuma aprendia o limite, porque ele mudava com o que as outras
// subiam. Quem perde enquanto as outras estao bem tem a internet ruim: esse corte e so dela.
func (l *live) juntas(perde bool) (v []*live) {
	b := &l.banda
	if perde {
		for _, o := range l.s.todas() {
			if o != l && o.banda.perdendo.Load() > 0 {
				v = append(v, o)
			}
		}
		if len(v) == 0 {
			b.sozinha++
		}
	} else {
		b.sozinha = 0
	}
	if !perde || b.sozinha >= perdaPropria {
		b.perdendo.Store(0)
		return nil
	}
	b.perdendo.Store(int64(l.tetoMbps() * 1e6))
	return v
}

// cuidaDaPerda separa dois problemas. Perda na entrada, ou em mais da metade dos amigos, e de todos: o teto desce. Perda
// em menos que isso e da internet de quem perde: o teto nao mexe, e quem nao acompanha sai.
func (l *live) cuidaDaPerda(agora time.Time) {
	b := &l.banda
	mediu := b.medeEntrada(l)
	entrada := mediu && b.perda() > perdaAlta
	n, altos, nova := 0, 0, false
	bons, turvos, ruins := 0, 0, 0 // pela ultima medida de cada um
	var fracos []*espectador
	lista := l.espectadores()
	if slices.ContainsFunc(b.lista, func(e *espectador) bool { return e.conectado.Load() && !slices.Contains(lista, e) }) {
		b.dobras, b.doeu = 0, 0 // saiu alguem, e a internet no limite podia ser a dele
	}
	b.lista = lista
	for _, e := range lista {
		if !e.conectado.Load() {
			continue
		}
		n++
		perda, alta, fraca := e.medida.resume(agora)
		nova = nova || alta
		if e.medida.altos >= relatosAltos { // com pouco movimento as janelas de dois amigos fecham em segundos diferentes
			altos++
		}
		if perda > perdaAlta {
			ruins++
		} else if perda != naoSei {
			bons++
		}
		if perda >= perdaBaixa {
			turvos++
		}
		if fraca {
			fracos = append(fracos, e)
		}
	}
	maioria := nova && altos*2 > n // com um amigo so, e ele
	if nova && b.dobras > 0 && b.doi(l.tetoMbps()) && agora.Sub(b.subiuEm) <= logoDepois {
		// Subiu de volta para onde doeu: basta um. Com internet quase igual a do outro, so o mais fraco perde neste degrau, e
		// sairia da live cabendo no de baixo.
		maioria = true
	}
	if b.espera > 0 {
		b.espera--
	}
	teto, juntas := l.tetoMbps(), l.juntas(mediu && b.perda() >= perdaBaixa || turvos*2 > n)
	if x := b.junto.Swap(nil); x != nil { // com a mesma memoria, elas sobem e cortam juntas, e a mais baixa alcanca a outra
		if !entrada && ruins*2 <= n { // um degrau acaba com uma perda de ate 10% que seja de todas: se continuar, e so desta
			b.sozinha = perdaPropria
		}
		b.comumEm, b.boas, b.calmas, b.espera = agora, 0, 0, entreDescidas
		b.doeu, b.dobras, b.subiuEm = x.teto, x.dobras, time.Time{}
		l.baixaDe(x.teto, "outra live perde junto")
	}
	// no teto cheio so depois de logoDepois: se ele e que nao cabe, o corte ainda vem
	if b.corte.Load() == 0 && agora.Sub(b.subiuEm) > logoDepois || agora.Sub(b.comumEm) >= semCorte {
		b.dobras = 0
	}
	switch {
	case entrada || maioria:
		b.comumEm, b.boas, b.calmas = agora, 0, 0
		if b.espera == 0 {
			b.espera = entreDescidas
			for _, o := range juntas {
				teto = max(teto, float64(o.banda.perdendo.Load())/1e6)
			}
			if agora.Sub(b.subiuEm) <= logoDepois {
				if !b.doi(teto) {
					b.dobras = 0
				} else if teto <= b.doeu { // um degrau acima nao dobra: o de antes coube
					b.dobras = min(b.dobras+1, dobrasMax)
				}
				b.doeu, b.subiuEm = teto, time.Time{} // os cortes seguintes sao da mesma subida
			}
			motivo := fmt.Sprintf("%d de %d amigos com perda", altos, n)
			if entrada {
				motivo = fmt.Sprintf("%.0f%% de perda na entrada", b.perda())
			}
			l.baixa(motivo)
			for _, o := range juntas {
				o.banda.junto.Store(&aperto{teto, b.dobras})
			}
		}
	case ruins*2 > n: // um segundo ruim so nao corta, mas tambem nao e hora de subir
		b.boas = 0
	case mediu && l.entrada.valor() >= parteUsada*l.tetoMbps():
		// Tela parada e menu nao chegam aqui: nada diz que cabe mais, e a volta do jogo seria uma pancada de perda.
		b.calmas++
		b.boas++
		if b.perda() >= perdaBaixa || turvos*2 > n { // um amigo com 3% de perda a noite toda nao segura o teto dos outros
			b.boas = 0
		}
		// Com perda que o reenvio cobre ele tambem sobe, devagar. Parado, cada soluco da noite tiraria 20% para sempre.
		rapida, lenta := antesDeSubir, entreLentas
		perto := b.dobras > 0 && b.doi(sobeTeto*l.tetoMbps())
		if perto {
			lenta <<= b.dobras
			rapida = lenta
		}
		if b.boas >= rapida || b.calmas >= lenta {
			b.calmas = 0
			if perto { // depois da espera, um degrau a cada 10 s: com fila no roteador a perda demora a aparecer
				b.boas = min(b.boas, lenta-entreLentas)
			}
			l.levanta(agora)
		}
	}
	// Quem perdia junto com os outros, ou sozinho na live, tem os 10 s inteiros depois disso. E quem acabou de entrar, ou
	// calou, nao serve de prova de que os outros estao bem.
	if bons*2 >= n && agora.Sub(b.comumEm) >= tempoFraco {
		for _, e := range fracos {
			l.diz("espectador %.6s perde mais de %d%% há %v, e os outros não", e.id, perdaFraca, tempoFraco)
			l.tira(e, saiuFraca)
		}
	}
}

func (l *live) baixa(motivo string) { l.baixaDe(l.tetoMbps(), motivo) }

// baixaDe desce para 20% abaixo de `teto`, se ja nao esta la.
func (l *live) baixaDe(teto float64, motivo string) {
	antes := l.tetoMbps()
	if novo := max(pisoTeto, teto*desceTeto); novo < antes {
		l.banda.corte.Store(int64(novo * 1e6))
		l.diz("teto de %.1f para %.1f Mbps: %s", antes, novo, motivo)
	}
}

// levanta sobe o corte um degrau, e o esquece quando ele passa do teto cheio. Menos quando o teto cheio esta baixo por causa
// das outras lives: o corte e o que se sabe da internet desta, e sem ele a imagem estragaria toda vez que uma outra saisse.
func (l *live) levanta(agora time.Time) {
	corte := l.banda.corte.Load()
	if corte == 0 {
		return
	}
	cheio, sozinha := l.tetos()
	if cheio < sozinha && float64(corte) >= cheio*1e6 {
		l.banda.boas = 0 // os segundos bons aqui embaixo nao provam que cabe mais do que o corte
		return
	}
	l.banda.subiuEm = agora
	corte = int64(float64(corte) * sobeTeto)
	if cheio == sozinha && float64(corte) >= cheio*1e6 {
		corte = 0
		l.diz("teto de volta a %.1f Mbps", cheio)
	}
	l.banda.corte.Store(corte)
}
