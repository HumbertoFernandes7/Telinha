// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"math"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtcp"
)

// taxa conta bytes e pacotes num sentido. Os contadores são somados a cada pacote; os Mbps, fechados uma vez por segundo.
type taxa struct {
	bytes, pacotes, erros atomic.Uint64
	anterior              uint64 // só live.mede usa
	mbps                  atomic.Uint64
}

func (t *taxa) soma(n int) {
	t.bytes.Add(uint64(n))
	t.pacotes.Add(1)
}

func (t *taxa) fecha(passou time.Duration) {
	total := t.bytes.Load()
	if passou > 0 {
		t.mbps.Store(math.Float64bits(float64(total-t.anterior) * 8 / 1e6 / passou.Seconds()))
	}
	t.anterior = total
}

func (t *taxa) valor() float64 { return math.Float64frombits(t.mbps.Load()) }

// janelaSeq é até onde dá para reconhecer um pacote repetido ou atrasado: ~1 s de vídeo a 20 Mbps.
const janelaSeq = 2048

// sequencia acompanha os números de sequência da entrada: separa o que é novo do que é repetido e conta os pacotes que
// não chegaram nem reenviados. Só a goroutine do vídeo chama `novo`; os totais podem ser lidos de fora.
type sequencia struct {
	comecou               bool
	maior                 uint16
	visto                 [janelaSeq]bool
	perdidos, recuperados atomic.Int64
}

// novo diz se o pacote ainda não tinha chegado. O repetido não é raro: o navegador mede a banda reenviando pacotes que já
// mandou, e repassar isso gastaria o Wi-Fi vezes o número de espectadores.
func (c *sequencia) novo(seq uint16, reenviado bool) bool {
	avanco := int(int16(seq - c.maior))
	switch {
	case !c.comecou:
		c.comecou, c.maior = true, seq
	case avanco > 0:
		for s := c.maior + 1; s != seq; s++ {
			c.visto[s%janelaSeq] = false
		}
		c.perdidos.Add(int64(avanco) - 1)
		c.maior = seq
	case avanco <= -janelaSeq || c.visto[seq%janelaSeq]:
		return false
	default: // chegou atrasado: tinha sido contado como perdido
		c.perdidos.Add(-1)
		if reenviado {
			c.recuperados.Add(1)
		}
	}
	c.visto[seq%janelaSeq] = true
	return true
}

// medida é o que um espectador conta de si pelo RTCP.
type medida struct {
	mu                      sync.Mutex
	perdaPct                float64 // na última janela (ver resume), antes dos reenvios
	perdidos                uint32  // total que não chegou
	rttMs, jitterMs         float64
	pedeReenvio, pedeQuadro uint64

	// para os limites de banda.go
	relatoEm, fracaDesde time.Time // o último relatório, e desde quando a perda passa de perdaFraca
	janelaEm             time.Time // quando a conta da perda fechou pela última vez
	altos                int       // janelas seguidas acima de perdaAlta
	deviam, faltam       uint32    // do último relatório: o maior número de sequência e o total perdido
	deviamAntes          uint32    // os mesmos, no começo da janela
	faltamAntes          uint32
	quadros              int       // pedidos de quadro completo aceitos
	quadroEm             time.Time // o último deles
	quadroNegado         uint64
}

// anota lê os retornos de um espectador sobre o vídeo (ssrc) e diz se vale pedir um quadro completo para ele.
func (m *medida) anota(pacotes []rtcp.Packet, ssrc uint32, agora time.Time) (pediu bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range pacotes {
		switch p := p.(type) {
		case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
			m.pedeQuadro++
			pediu = true
		case *rtcp.TransportLayerNack:
			for i := range p.Nacks {
				m.pedeReenvio += uint64(len(p.Nacks[i].PacketList()))
			}
		case *rtcp.ReceiverReport:
			for _, r := range p.Reports {
				if r.SSRC != ssrc {
					continue
				}
				m.perdidos = r.TotalLost
				if m.perdidos >= 1<<23 { // o campo tem sinal (24 bits): negativo quando chegam duplicados
					m.perdidos = 0
				}
				m.relata(r, agora)
				m.jitterMs = float64(r.Jitter) / 90
				if r.LastSenderReport != 0 {
					// RFC 3550, 6.4.1: agora - hora do último relatório - tempo que ele ficou parado do outro lado
					if rtt := ntp32(agora) - r.LastSenderReport - r.Delay; rtt < 1<<31 {
						m.rttMs = float64(rtt) / 65536 * 1000
					}
				}
			}
		}
	}
	return pediu && m.podeQuadro(agora)
}

// ntp32 é a hora no formato dos relatórios RTCP: os 32 bits do meio do NTP (segundos desde 1900, em 1/65536).
func ntp32(t time.Time) uint32 {
	s := uint64(t.Unix()) + 2208988800
	return uint32(s<<16) | uint32(uint64(t.Nanosecond())<<16/1e9)
}

// ---- /estado

// estado é o aparelho inteiro, e uma entrada em Lives para cada live no ar. Sem ID do Discord, nome, IP ou id de live.
type estado struct {
	Lives        []estadoLive  `json:"lives"` // na ordem em que entraram; vazia: ninguém transmitindo
	EntradaMbps  float64       `json:"entrada_mbps"`
	SaidaMbps    float64       `json:"saida_mbps"`
	NivelMbps    float64       `json:"nivel_mbps"`     // o teto sem perda de cada live; 0: nenhuma no ar
	Lugares      int           `json:"lugares"`        // ocupados, dos limites.espectadores: cada live ocupa ao menos um
	AcimaDoTotal bool          `json:"acima_do_total"` // quem transmite não respeita o teto, ou muito reenvio
	Limites      estadoLimites `json:"limites"`
}

type estadoLimites struct {
	Espectadores int     `json:"espectadores"`
	TotalMbps    float64 `json:"total_mbps"`
	LiveMbps     float64 `json:"live_mbps"`
}

type estadoLive struct {
	Numero       int                `json:"numero"` // o mesmo das linhas do registro
	Codec        string             `json:"codec"`
	Parametros   string             `json:"parametros"`
	Som          bool               `json:"som"`
	Segundos     int                `json:"segundos"`
	EntradaMbps  float64            `json:"entrada_mbps"`
	SaidaMbps    float64            `json:"saida_mbps"`
	PerdaEntrada float64            `json:"perda_entrada_pct"` // de quem transmite até aqui, antes dos reenvios
	TetoMbps     float64            `json:"teto_mbps"`
	TetoCheio    float64            `json:"teto_sem_perda_mbps"` // maior que o teto_mbps: ele desceu por causa da perda
	Pacotes      uint64             `json:"pacotes"`
	Perdidos     int64              `json:"perdidos"`
	Recuperados  int64              `json:"recuperados"`
	PedidosPLI   uint64             `json:"plis"`
	Espectadores []estadoEspectador `json:"espectadores"`
}

type estadoEspectador struct {
	ID          string  `json:"id"`
	Conectado   bool    `json:"conectado"`
	Rota        string  `json:"rota"` // tipo do endereço de cada lado, sem o IP
	Segundos    int     `json:"segundos"`
	Mbps        float64 `json:"mbps"`
	Pacotes     uint64  `json:"pacotes"`
	ErrosEnvio  uint64  `json:"erros_envio"`
	PerdaPct    float64 `json:"perda_pct"`
	Perdidos    uint32  `json:"perdidos"`
	RttMs       float64 `json:"rtt_ms"`
	JitterMs    float64 `json:"jitter_ms"`
	PedeReenvio uint64  `json:"pede_reenvio"`
	PedeQuadro  uint64  `json:"pede_quadro"`

	ReenvioMbps   float64 `json:"reenvio_mbps"` // fora do mbps
	ReenvioNegado uint64  `json:"reenvio_negado"`
	QuadroNegado  uint64  `json:"quadro_negado"`
}

func arredonda(v float64) float64 { return math.Round(v*100) / 100 }

func (s *servidor) estado() estado {
	r := estado{Lives: []estadoLive{}, Limites: estadoLimites{s.cfg.maxEspectadores, s.cfg.totalMbps, s.cfg.liveMbps}}
	s.mu.Lock() // como liveDe: não responde no meio do fim de uma live
	lives := s.todas()
	s.mu.Unlock()
	var entrada, saida float64
	for _, l := range lives {
		el := l.estado()
		entrada += l.entrada.valor()
		for _, e := range l.espectadores() {
			saida += e.saida.valor() + e.reenvio.taxa.valor()
		}
		r.Lugares += max(1, len(el.Espectadores))
		r.NivelMbps = el.TetoCheio // por enquanto é o mesmo em todas
		r.Lives = append(r.Lives, el)
	}
	r.AcimaDoTotal = saida > s.cfg.totalMbps*1.05
	r.EntradaMbps, r.SaidaMbps = arredonda(entrada), arredonda(saida)
	return r
}

func (l *live) estado() estadoLive {
	el := estadoLive{
		Numero: l.numero,
		Codec:  l.video.nome, Parametros: l.video.fmtp, Som: l.audio != nil, Segundos: int(time.Since(l.inicio).Seconds()),
		EntradaMbps: arredonda(l.entrada.valor()), TetoMbps: arredonda(l.tetoMbps()), Pacotes: l.entrada.pacotes.Load(),
		Perdidos: max(0, l.seq.perdidos.Load()), Recuperados: l.seq.recuperados.Load(), PedidosPLI: l.plis.Load(),
		PerdaEntrada: arredonda(l.banda.perda()), TetoCheio: arredonda(l.tetoCheio()),
		Espectadores: []estadoEspectador{},
	}
	for _, e := range l.espectadores() {
		e.medida.mu.Lock()
		el.Espectadores = append(el.Espectadores, estadoEspectador{
			ID: e.id[:6], Conectado: e.conectado.Load(), Rota: e.rota(), Segundos: int(time.Since(e.inicio).Seconds()),
			Mbps: arredonda(e.saida.valor()), Pacotes: e.saida.pacotes.Load(), ErrosEnvio: e.saida.erros.Load(),
			PerdaPct: arredonda(e.medida.perdaPct), Perdidos: e.medida.perdidos, RttMs: arredonda(e.medida.rttMs),
			JitterMs: arredonda(e.medida.jitterMs), PedeReenvio: e.medida.pedeReenvio, PedeQuadro: e.medida.pedeQuadro,
			ReenvioMbps: arredonda(e.reenvio.taxa.valor()), ReenvioNegado: e.reenvio.negados.Load(), QuadroNegado: e.medida.quadroNegado,
		})
		e.medida.mu.Unlock()
		el.SaidaMbps += e.saida.valor() + e.reenvio.taxa.valor()
	}
	el.SaidaMbps = arredonda(el.SaidaMbps)
	return el
}

// rota diz como o espectador chega: host é a rede de casa, srflx e prflx são pela internet.
func (e *espectador) rota() string {
	for _, envio := range e.pc.GetSenders() {
		if t := envio.Transport(); t != nil {
			if par, err := t.ICETransport().GetSelectedCandidatePair(); err == nil && par != nil {
				return par.Local.Typ.String() + "→" + par.Remote.Typ.String()
			}
		}
	}
	return ""
}
