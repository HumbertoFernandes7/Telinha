// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

var h265Programa = formato{nome: "H265", relogio: 90000, fmtp: h265}

// empacota corta uma imagem (NALs sem start code) em cargas RTP da RFC 7798: NAL inteiro ou FU.
func empacota(nals [][]byte) (cargas [][]byte) {
	const cabe = 1200 - 12
	for _, n := range nals {
		if len(n) <= cabe {
			cargas = append(cargas, n)
			continue
		}
		fu, resto := n[0]>>1&0x3F|0x80, n[2:]
		for len(resto) > 0 {
			c := min(len(resto), cabe-3)
			if c == len(resto) {
				fu |= 0x40
			}
			cargas = append(cargas, append([]byte{n[0]&0x81 | 49<<1, n[1], fu}, resto[:c]...))
			fu, resto = fu&0x3F, resto[c:]
		}
	}
	return cargas
}

// programa e o programa de captura de mentira: fala o mesmo protocolo. O relogio e a rede sao de quem o usa.
type programa struct {
	agora func() time.Time
	sai   func(d []byte)

	mu        sync.Mutex
	k         chaves
	esc, le   cipher.AEAD
	conta     uint64
	seq       uint16
	hora      uint32
	guardados [2048]struct {
		m    []byte
		saiu time.Time
	}
	rtt      time.Duration
	pedido   uint8               // o ultimo quadro-chave pedido
	resumos  map[uint32][32]byte // hora da imagem -> resumo
	chaves   int                 // quadros-chave mandados
	retorno  []byte              // o ultimo
	cobrados map[uint16]int
	reenvios int
	ecos     int
	tchaus   int
}

func (p *programa) usa(k chaves) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.k, p.esc, p.le = k, gcm(k.sobe), gcm(k.desce)
	p.resumos, p.cobrados = map[uint32][32]byte{}, map[uint16]int{}
}

func sela(k chaves, a cipher.AEAD, conta uint64, m []byte) []byte {
	d := make([]byte, tamCab, tamCab+len(m)+tamTag)
	binary.BigEndian.PutUint32(d, doPC<<24|k.sid)
	binary.BigEndian.PutUint64(d[4:], conta)
	n := nonce(k.salSobe, conta)
	return a.Seal(d, n[:], m, d)
}

// envia e chamada com p.mu tomado.
func (p *programa) envia(m []byte) {
	p.conta++
	p.sai(sela(p.k, p.esc, p.conta, m))
}

func (p *programa) manda(m ...byte) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.envia(m)
}

func (p *programa) sonda(escolhido bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	m := make([]byte, tamSonda)
	m[0] = mSonda
	if escolhido {
		m[1] |= sondaEscolhido
	}
	binary.BigEndian.PutUint16(m[2:], uint16(p.rtt.Milliseconds()))
	binary.BigEndian.PutUint32(m[4:], uint32(p.agora().UnixMilli()))
	if len(p.resumos) > 0 {
		m[1] |= sondaUltimo
		binary.BigEndian.PutUint16(m[8:], p.seq-1)
	}
	p.envia(m)
}

// imagem manda uma imagem. E quadro-chave quando e a primeira ou o servidor pediu.
func (p *programa) imagem(tamanho int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	corpo := make([]byte, tamanho)
	for i := range corpo {
		corpo[i] = byte(rand.Uint32())
	}
	nals := [][]byte{append([]byte{1 << 1, 1}, corpo...)}
	pedido := p.pedido
	if p.retorno != nil {
		pedido = p.retorno[1]
	}
	if len(p.resumos) == 0 || pedido != p.pedido {
		p.pedido = pedido
		p.chaves++
		nals = [][]byte{{32 << 1, 1, 0xAA}, {33 << 1, 1, 0xBB}, {34 << 1, 1, 0xCC}, append([]byte{19 << 1, 1}, append(corpo, corpo...)...)}
	}
	p.resumos[p.hora] = sha256.Sum256(bytes.Join(nals, nil))
	cargas := empacota(nals)
	for i, c := range cargas {
		m := make([]byte, 13, 13+len(c))
		m[0], m[1], m[2], m[12] = mVideo, 0x80, 96, 1
		if i == len(cargas)-1 {
			m[2] |= 0x80
		}
		binary.BigEndian.PutUint16(m[3:], p.seq)
		binary.BigEndian.PutUint32(m[5:], p.hora)
		m = append(m, c...)
		g := &p.guardados[p.seq%2048]
		g.m, g.saiu = m, p.agora()
		p.seq++
		p.envia(m)
	}
	p.hora += 1500
}

// chega trata um datagrama do servidor.
func (p *programa) chega(d []byte) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(d) < tamCab+tamTag+1 || binary.BigEndian.Uint32(d) != doServidor<<24|p.k.sid {
		return
	}
	n := nonce(p.k.salDesce, binary.BigEndian.Uint64(d[4:]))
	m, err := p.le.Open(nil, n[:], d[tamCab:], d[:tamCab])
	if err != nil {
		return
	}
	switch m[0] {
	case mEco:
		p.ecos++
		p.rtt = time.Duration(uint32(p.agora().UnixMilli())-binary.BigEndian.Uint32(m[4:])) * time.Millisecond
	case mTchauServidor:
		p.tchaus++
	case mRetorno:
		p.retorno = m
		for i := 24; i < len(m); i += 4 {
			for b, blp := uint16(0), uint32(binary.BigEndian.Uint16(m[i+2:]))<<1|1; b < 17; b++ {
				s := binary.BigEndian.Uint16(m[i:]) + b
				if blp>>b&1 == 0 {
					continue
				}
				p.cobrados[s]++
				g := &p.guardados[s%2048]
				if g.m == nil || binary.BigEndian.Uint16(g.m[3:]) != s || p.agora().Sub(g.saiu) < max(10*time.Millisecond, p.rtt/2) {
					continue
				}
				g.m[0], g.saiu = mReenvio, p.agora()
				p.reenvios++
				p.envia(g.m)
			}
		}
	}
}

// ve le o programa com a trava dele.
func (p *programa) ve(f func() bool) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return f()
}

// amigo monta as imagens com as regras do Chromium (h26x_packet_buffer.cc): comeca, e recomeca depois de um buraco, so
// num pacote com VPS; quadro-chave sem VPS, SPS e PPS nao vale.
type amigo struct {
	mu      sync.Mutex
	pacotes map[int64]*rtp.Packet
	prox    int64
	comecou bool
	hora    uint32
	resumos map[uint32][32]byte
	erros   []string
	pc      *webrtc.PeerConnection
}

func (a *amigo) recebe(p *rtp.Packet) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.comecou && len(a.pacotes) == 0 {
		a.prox = int64(p.SequenceNumber)
	}
	s := a.prox + int64(int16(p.SequenceNumber-uint16(a.prox)))
	if a.comecou && s < a.prox {
		return
	}
	a.pacotes[s] = p
	if p.Payload[0]>>1&0x3F == 32 {
		maps.DeleteFunc(a.pacotes, func(k int64, _ *rtp.Packet) bool { return k < s })
		a.prox, a.comecou = s, true
	}
	if !a.comecou {
		return
	}
	for fim := a.prox; a.pacotes[fim] != nil; fim++ {
		if a.pacotes[fim].Marker {
			a.monta(a.prox, fim)
			a.prox = fim + 1
		}
	}
}

func (a *amigo) monta(de, ate int64) {
	h := sha256.New()
	tem := map[byte]bool{}
	hora := a.pacotes[ate].Timestamp
	for i := de; i <= ate; i++ {
		c := a.pacotes[i].Payload
		if a.pacotes[i].Timestamp != hora {
			a.erros = append(a.erros, "duas horas na mesma imagem")
		}
		delete(a.pacotes, i)
		tipo := c[0] >> 1 & 0x3F
		if tipo == 49 {
			if tipo = c[2] & 0x3F; c[2]&0x80 != 0 {
				h.Write([]byte{c[0]&0x81 | tipo<<1, c[1]})
			}
			c = c[3:]
		}
		h.Write(c)
		tem[tipo] = true
	}
	if len(a.resumos) > 0 && int32(hora-a.hora) <= 0 {
		a.erros = append(a.erros, fmt.Sprintf("a hora voltou: %d depois de %d", hora, a.hora))
	}
	if tem[19] && !(tem[32] && tem[33] && tem[34]) {
		a.erros = append(a.erros, "quadro-chave sem VPS, SPS e PPS")
	}
	a.hora = hora
	a.resumos[hora] = [32]byte(h.Sum(nil))
}

// assiste le o video da faixa. Como o Chromium, 3 s sem imagem nova pedem quadro-chave: sem isso, um pacote que nao volta
// mais deixaria este amigo parado para sempre.
func (a *amigo) assiste(f *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
	n, ultima := 0, time.Now()
	for {
		p, _, err := f.ReadRTP()
		if err != nil {
			return
		}
		a.recebe(p)
		if v := a.n(); v != n {
			n, ultima = v, time.Now()
		} else if time.Since(ultima) > 3*time.Second {
			ultima = time.Now()
			_ = a.pc.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: uint32(f.SSRC())}})
		}
	}
}

func (a *amigo) n() int { a.mu.Lock(); defer a.mu.Unlock(); return len(a.resumos) }

// confere compara cada imagem que chegou com a que saiu.
func confere(t *testing.T, a *amigo, p *programa) {
	t.Helper()
	a.mu.Lock()
	defer a.mu.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(a.resumos) == 0 {
		t.Error("nenhuma imagem chegou")
	}
	for hora, r := range a.resumos {
		if p.resumos[hora] != r {
			t.Errorf("a imagem %d chegou diferente", hora)
		}
	}
	for _, e := range a.erros {
		t.Error(e)
	}
}

// ---- com relogio de mentira: dez segundos de live levam milesimos, e a mesma semente da sempre o mesmo resultado

var (
	inicioRede = time.Unix(1_800_000_000, 0)
	casaPC     = netip.MustParseAddrPort("192.168.0.10:52288")
	fora       = netip.MustParseAddrPort("203.0.113.7:41234")
)

type daqui struct { // uma mensagem do servidor
	ms   int
	tipo byte
	para netip.AddrPort
}

type rede struct {
	ms        int
	agenda    map[int][]func()
	sorte     *rand.Rand
	viagem    int // ms de cada lado
	treme     int // mais ate tantos ms, sorteados por pacote
	perde     func() bool
	e         *entradaUDP
	p         *programa
	a         *amigo
	seq       sequencia
	video     bool // 60 imagens por segundo
	parado    bool // nem sonda o PC manda
	saiu      []daqui
	desistiu  int
	caiuEm    int
	foiEmbora bool
}

func novaRede() *rede {
	r := &rede{agenda: map[int][]func(){}, sorte: rand.New(rand.NewPCG(1, 2)), viagem: 1, perde: func() bool { return false }}
	k := novasChaves()
	r.a = &amigo{pacotes: map[int64]*rtp.Packet{}, resumos: map[uint32][32]byte{}}
	r.p = &programa{agora: r.agora, sai: func(d []byte) { r.leva(func() { r.e.pacote(d, casaPC, r.agora()) }) }}
	r.p.usa(k)
	r.e = novaEntrada(k, []netip.AddrPort{casaPC, fora}, r.agora())
	r.e.manda = func(d []byte, para netip.AddrPort) {
		n := nonce(k.salDesce, binary.BigEndian.Uint64(d[4:]))
		m, _ := r.p.le.Open(nil, n[:], d[tamCab:], d[:tamCab])
		r.saiu = append(r.saiu, daqui{r.ms, m[0], para})
		if para == casaPC {
			r.leva(func() { r.p.chega(d) })
		}
	}
	r.e.recebe = func(p *rtp.Packet, reenvio bool, _ int) {
		if r.seq.novo(p.SequenceNumber, reenvio) { // como live.repassa
			r.a.recebe(p)
		}
	}
	r.e.desistiu = func() { r.desistiu++; r.e.pedeQuadro() }
	r.e.caiu = func(string) {
		if r.caiuEm == 0 {
			r.caiuEm = r.ms
		}
	}
	r.e.amigos = func() int { return 3 }
	r.e.sai = func() { r.foiEmbora = true }
	return r
}

func (r *rede) agora() time.Time { return inicioRede.Add(time.Duration(r.ms) * time.Millisecond) }

func (r *rede) leva(chega func()) {
	if r.perde() {
		return
	}
	ms := r.ms + r.viagem
	if r.treme > 0 {
		ms += r.sorte.IntN(r.treme + 1)
	}
	r.agenda[ms] = append(r.agenda[ms], chega)
}

func (r *rede) anda(ms int) {
	for range ms {
		r.ms++
		for _, f := range r.agenda[r.ms] {
			f()
		}
		delete(r.agenda, r.ms)
		if r.ms%10 == 0 {
			r.e.bate(r.agora())
		}
		if r.video && r.ms*60/1000 != (r.ms-1)*60/1000 {
			r.p.imagem(25000) // 12 Mbps
		}
		if r.ms%1000 == 0 && !r.parado {
			r.p.sonda(true)
		}
	}
}

// liga abre o caminho e comeca o video.
func (r *rede) liga() *rede {
	r.p.sonda(true)
	r.anda(300) // da tempo de o RTT chegar ao servidor
	r.p.sonda(true)
	r.anda(300)
	r.video = true
	return r
}

// inteira transmite por `ms` e confere que chegou tudo, sem nenhum quadro-chave a mais.
func (r *rede) inteira(t *testing.T, ms int) {
	t.Helper()
	r.video = true
	r.anda(ms)
	r.video = false
	r.perde = func() bool { return false }
	r.anda(1500)
	confere(t, r.a, r.p)
	if r.a.n() != len(r.p.resumos) || r.e.perdidos != 0 || r.desistiu != 0 || r.p.chaves != 1 {
		t.Errorf("chegaram %d de %d imagens, %d pacotes dados por perdidos, %d pedidos de quadro-chave", r.a.n(), len(r.p.resumos), r.e.perdidos, r.desistiu)
	}
	if len(r.e.faltam) != 0 {
		t.Errorf("sobraram %d pacotes na lista do que falta", len(r.e.faltam))
	}
}

func TestEntradaPerda(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		nome                  string
		porMil, viagem, treme int
	}{
		{"1%, fora de ordem", 10, 1, 25}, {"5%, fora de ordem", 50, 1, 25}, {"10%, fora de ordem", 100, 1, 25},
		{"3%, RTT de 40 ms", 30, 20, 2}, {"3%, RTT de 100 ms", 30, 50, 2},
	} {
		t.Run(c.nome, func(t *testing.T) {
			r := novaRede()
			r.viagem, r.treme = c.viagem, c.treme
			r.liga()
			jogou := 0
			r.perde = func() bool {
				if r.sorte.IntN(1000) < c.porMil {
					jogou++
					return true
				}
				return false
			}
			r.inteira(t, 10_000)
			vezes := 0
			for _, n := range r.p.cobrados {
				vezes += n
			}
			t.Logf("%d datagramas jogados fora, %d pacotes cobrados, %d cobrancas, %d reenvios, espera %v", jogou, len(r.p.cobrados), vezes, r.p.reenvios, r.e.espera)
			if jogou < 100 {
				t.Errorf("so %d datagramas se perderam", jogou)
			}
			// cada um e cobrado de novo so depois de dar tempo de voltar
			if c.treme < 5 && vezes > len(r.p.cobrados)*13/10 {
				t.Errorf("%d cobrancas para %d pacotes", vezes, len(r.p.cobrados))
			}
		})
	}
}

// O Wi-Fi perde em rajada: de 10 a 50 pacotes seguidos, duas vezes por segundo.
func TestEntradaRajada(t *testing.T) {
	t.Parallel()
	for _, viagem := range []int{2, 20, 50} {
		t.Run(fmt.Sprintf("RTT de %d ms", 2*viagem), func(t *testing.T) {
			r := novaRede()
			r.viagem = viagem
			r.liga()
			proxima, faltam, rajadas := 0, 0, 0
			r.perde = func() bool {
				if r.ms >= proxima {
					proxima, faltam = r.ms+500, 10+r.sorte.IntN(41)
					rajadas++
				}
				faltam--
				return faltam >= 0
			}
			r.inteira(t, 10_000)
			if rajadas < 15 {
				t.Errorf("so %d rajadas", rajadas)
			}
		})
	}
}

// Numa live longa o numero passa de 65535 a cada minuto, e a hora passa de 2^32 em 13 horas.
func TestEntradaVirada(t *testing.T) {
	t.Parallel()
	r := novaRede()
	r.viagem = 10
	r.liga()
	r.video = false
	r.p.seq, r.p.hora, r.e.proximo = 65000, 1<<32-90_000, 65000
	r.perde = func() bool { return r.sorte.IntN(100) < 5 }
	r.inteira(t, 3000)
	if r.p.seq > 60000 || r.p.hora > 1<<31 {
		t.Errorf("nao virou: numero %d, hora %d", r.p.seq, r.p.hora)
	}
}

// A tela para logo depois de uma imagem cujo fim se perdeu: nao vem mais nenhum pacote que mostre o buraco.
func TestEntradaUltimaImagem(t *testing.T) {
	t.Parallel()
	r := novaRede().liga()
	r.anda(1000)
	r.video = false
	r.anda(50)
	chegaram := r.a.n()
	sobram := 15
	r.perde = func() bool { sobram--; return sobram < 0 } // os ultimos da imagem
	r.p.imagem(25000)
	r.perde = func() bool { return false }
	r.anda(40)
	if r.a.n() != chegaram {
		t.Fatal("o fim da imagem devia ter se perdido")
	}
	r.p.sonda(true)
	r.anda(40)
	if r.a.n() != chegaram+1 || r.desistiu != 0 {
		t.Errorf("a ultima imagem nao chegou: %d, antes %d", r.a.n(), chegaram)
	}
	confere(t, r.a, r.p)

	// uma sonda que chega atrasada, com um numero velho, nao mexe em nada
	r.e.mu.Lock()
	proximo := r.e.proximo
	r.e.avanca(proximo-5, r.agora())
	if r.e.proximo != proximo || len(r.e.faltam) != 0 {
		t.Errorf("o proximo foi de %d para %d, com %d faltando", proximo, r.e.proximo, len(r.e.faltam))
	}
	r.e.mu.Unlock()
}

// Com a mesma chave, uma SONDA de 1 byte derrubava o servidor.
func TestEntradaMensagemCurta(t *testing.T) {
	t.Parallel()
	r := novaRede()
	for n := 1; n < tamSonda; n++ {
		m := make([]byte, n)
		m[0] = mSonda
		r.p.manda(m...)
	}
	r.p.manda(mVideo)
	r.p.manda(mReenvio, 0x80, 96)
	r.p.manda(0x7F)
	r.anda(20)
	if r.p.ecos != 0 || len(r.e.faltam) != 0 {
		t.Errorf("%d ecos e %d pacotes faltando por causa de lixo", r.p.ecos, len(r.e.faltam))
	}
	r.p.sonda(false)
	r.anda(20)
	if r.p.ecos != 1 {
		t.Error("a sonda inteira ficou sem resposta")
	}
}

// O PC manda primeiro: o servidor so sonda as rotas dele 500 ms depois, e para quando o PC escolhe o caminho.
func TestEntradaAbreCaminho(t *testing.T) {
	t.Parallel()
	sondas := func(r *rede, para netip.AddrPort) (ms []int) {
		for _, s := range r.saiu {
			if s.tipo == mSondaServidor && s.para == para {
				ms = append(ms, s.ms)
			}
		}
		return ms
	}
	r := novaRede()
	r.parado = true
	r.anda(16_000)
	a, b := sondas(r, casaPC), sondas(r, fora)
	if len(a) == 0 || !slices.Equal(a, b) {
		t.Fatalf("as duas rotas deviam receber igual: %d e %d", len(a), len(b))
	}
	if a[0] != 500 || a[len(a)-1] > 15_000 {
		t.Errorf("a primeira em %d ms e a ultima em %d ms", a[0], a[len(a)-1])
	}
	for i := 1; i < len(a); i++ {
		quer := 50
		if a[i-1] >= 1500 {
			quer = 200
		}
		if a[i]-a[i-1] != quer {
			t.Errorf("%d ms depois da de %d ms, esperado %d", a[i]-a[i-1], a[i-1], quer)
		}
	}

	r = novaRede()
	r.parado = true
	r.anda(700)
	r.p.sonda(false) // ainda testando: recebe o eco, e as sondas daqui continuam
	r.anda(100)
	n := len(sondas(r, casaPC))
	r.anda(100)
	if r.p.ecos != 1 || r.p.retorno != nil || len(sondas(r, casaPC)) == n {
		t.Errorf("antes de escolher: %d ecos, retorno %v, %d sondas", r.p.ecos, r.p.retorno, len(sondas(r, casaPC))-n)
	}
	r.p.sonda(true)
	r.anda(10)
	n = len(sondas(r, casaPC))
	r.anda(1000)
	if r.p.retorno == nil || len(sondas(r, casaPC)) != n {
		t.Error("depois de escolher, o retorno comeca e as sondas param")
	}
}

// 15 s sem nada do programa: a live acaba. Menos que isso, e so um engasgo.
func TestEntradaSome(t *testing.T) {
	t.Parallel()
	nunca := novaRede()
	nunca.parado = true
	nunca.anda(15_000)
	if nunca.caiuEm != 0 {
		t.Errorf("caiu em %d ms sem ninguem ligar", nunca.caiuEm)
	}
	nunca.anda(20)
	if nunca.caiuEm == 0 {
		t.Error("ninguem ligou em 15 s e a live continua")
	}

	r := novaRede().liga()
	r.anda(1000)
	r.video, r.parado = false, true
	r.anda(14_900)
	if r.caiuEm != 0 {
		t.Errorf("caiu em %d ms", r.caiuEm)
	}
	r.p.sonda(true) // deu sinal: a conta recomeca
	r.anda(14_900)
	if r.caiuEm != 0 {
		t.Errorf("caiu em %d ms mesmo com sinal no meio", r.caiuEm)
	}
	r.anda(200)
	if r.caiuEm == 0 {
		t.Error("15 s sem nada e a live continua")
	}
}

// O TCHAU acaba a sessao, e nao a live: ela espera os mesmos 15 s.
func TestEntradaTchau(t *testing.T) {
	t.Parallel()
	r := novaRede().liga()
	r.anda(500)
	r.video, r.parado = false, true
	r.p.manda(mTchau, 1)
	r.anda(10)
	if !r.foiEmbora || r.e.pedeQuadro() {
		t.Error("a sessao devia ter acabado")
	}
	n, v := len(r.saiu), r.e.recebidos
	mandaVideo(r, int(r.p.seq)) // atrasado na rede
	r.anda(14_900)
	if r.caiuEm != 0 || len(r.saiu) != n || r.e.recebidos != v {
		t.Errorf("depois do TCHAU: caiu em %d ms, %d mensagens", r.caiuEm, len(r.saiu)-n)
	}
	r.anda(200)
	if r.caiuEm == 0 {
		t.Error("15 s depois do TCHAU a live continua")
	}
}

func mandaVideo(r *rede, s int) {
	r.p.manda(mVideo, 0x80, 96, byte(s>>8), byte(s), 0, 0, 0, 0, 0, 0, 0, 1, 2, 1)
}

// Buraco de 512 ainda se remenda; de 513, so um quadro-chave conserta.
func TestEntradaBuracoGrande(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ pula, pedidos int }{{512, 0}, {513, 1}} {
		r := novaRede()
		r.p.sonda(true)
		r.anda(5)
		mandaVideo(r, 0)
		mandaVideo(r, 1+c.pula)
		r.anda(3)
		if r.desistiu != c.pedidos || int(r.e.quadro) != c.pedidos {
			t.Errorf("buraco de %d: %d pedidos de quadro-chave (numero %d), esperado %d", c.pula, r.desistiu, r.e.quadro, c.pedidos)
		}
		if c.pedidos == 1 && (len(r.e.faltam) != 0 || r.e.perdidos != uint16(c.pula)) {
			t.Errorf("buraco de %d: %d faltando, %d perdidos", c.pula, len(r.e.faltam), r.e.perdidos)
		}
	}
}

// Um pacote que nunca volta: em 400 ms o servidor desiste e pede um quadro-chave.
func TestEntradaDesiste(t *testing.T) {
	t.Parallel()
	r := novaRede()
	r.p.sonda(true)
	r.anda(5)
	mandaVideo(r, 0)
	mandaVideo(r, 2) // o 1 nunca saiu do PC de mentira: nao ha o que reenviar
	r.anda(395)
	if r.desistiu != 0 || r.e.perdidos != 0 {
		t.Fatalf("desistiu cedo: %d pedidos, %d perdidos", r.desistiu, r.e.perdidos)
	}
	r.anda(30)
	if r.desistiu != 1 || r.e.perdidos != 1 || len(r.e.faltam) != 0 || r.p.retorno[1] != 1 {
		t.Errorf("depois de 400 ms: %d pedidos, %d perdidos, %d faltando, numero %d", r.desistiu, r.e.perdidos, len(r.e.faltam), r.p.retorno[1])
	}
}

// Um pacote velho que chega atrasado por outro endereco nao puxa o caminho para tras.
func TestEntradaPacoteVelhoNaoMudaCaminho(t *testing.T) {
	t.Parallel()
	r := novaRede()
	velho := netip.MustParseAddrPort("192.168.0.10:40000")
	m := []byte{mVideo, 0x80, 96, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 1}
	a := sela(r.p.k, r.p.esc, 1, m)
	m2 := []byte{mVideo, 0x80, 96, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 2, 1}
	b := sela(r.p.k, r.p.esc, 2, m2)
	r.e.pacote(b, casaPC, r.agora())
	r.e.pacote(a, velho, r.agora())
	if r.e.destino != casaPC {
		t.Errorf("o caminho foi para %v", r.e.destino)
	}
}

// Pacote que so atrasou faz o servidor esperar mais antes de cobrar; sem isso, ele volta aos poucos.
func TestEntradaEspera(t *testing.T) {
	t.Parallel()
	r := novaRede()
	r.p.sonda(true)
	r.anda(10)
	seq := uint16(0)
	atrasado := func(tipo byte) {
		video := func(tipo byte, s uint16) {
			r.p.manda(tipo, 0x80, 96, byte(s>>8), byte(s), 0, 0, 0, 0, 0, 0, 0, 1, 2, 1)
		}
		video(mVideo, seq+1)
		r.anda(50)
		if r.p.cobrados[seq] == 0 {
			t.Fatalf("o pacote %d nao foi cobrado", seq)
		}
		video(tipo, seq)
		seq += 2
		r.anda(10)
	}
	atrasado(mReenvio)
	if r.e.espera != esperaMin {
		t.Errorf("o reenvio mudou a espera para %v", r.e.espera)
	}
	atrasado(mVideo)
	if r.e.espera != esperaMin+2*time.Millisecond {
		t.Errorf("espera de %v depois de um atrasado", r.e.espera)
	}
	for range 20 {
		atrasado(mVideo)
	}
	if r.e.espera != esperaMax {
		t.Errorf("espera de %v, o limite e %v", r.e.espera, esperaMax)
	}
	r.anda(10_000)
	if r.e.espera != esperaMax-2*time.Millisecond {
		t.Errorf("espera de %v depois de 10 s", r.e.espera)
	}
	r.anda(150_000)
	if r.e.espera != esperaMin {
		t.Errorf("espera de %v, o minimo e %v", r.e.espera, esperaMin)
	}
}

// Perda espalhada demais para um retorno so: o resto vai no seguinte, e nao so depois do intervalo de cobranca.
func TestEntradaMuitosBuracos(t *testing.T) {
	t.Parallel()
	r := novaRede()
	r.p.sonda(true)
	r.anda(9)
	for s := range 2000 {
		if s%20 != 0 {
			r.p.manda(mVideo, 0x80, 96, byte(s>>8), byte(s), 0, 0, 0, 0, 0, 0, 0, 1, 2, 1)
		}
	}
	r.anda(12)
	if n := len(r.p.cobrados); n != maxPares || r.p.cobrados[0] == 0 || r.p.cobrados[(maxPares-1)*20] == 0 {
		t.Errorf("o primeiro retorno leva os %d mais velhos, levou %d", maxPares, n)
	}
	r.anda(10)
	if n := len(r.p.cobrados); n != 100 {
		t.Errorf("cobrados %d de 100", n)
	}
	for s, n := range r.p.cobrados {
		if n != 1 {
			t.Errorf("o pacote %d foi cobrado %d vezes", s, n)
		}
	}
}

// Um pedido de quadro-chave e um numero que sobe. Visto fora de ordem, um pedido vira tres.
func TestEntradaPedeQuadro(t *testing.T) {
	t.Parallel()
	r := novaRede()
	if r.e.pedeQuadro() || r.e.quadro != 0 {
		t.Fatal("sem caminho nao ha a quem pedir, e o video ja comeca por um quadro-chave")
	}
	r.p.sonda(true)
	r.anda(2)

	var mu sync.Mutex
	var ordem []byte
	pediu := make(chan struct{})
	r.e.manda = func(d []byte, _ netip.AddrPort) {
		n := nonce(r.p.k.salDesce, binary.BigEndian.Uint64(d[4:]))
		m, _ := r.p.le.Open(nil, n[:], d[tamCab:], d[:tamCab])
		if m[1] == 0 { // alguem pede enquanto o retorno velho esta saindo
			go func() { r.e.pedeQuadro(); close(pediu) }()
			time.Sleep(20 * time.Millisecond)
		}
		mu.Lock()
		ordem = append(ordem, m[1])
		mu.Unlock()
	}
	r.e.teto(13_636_364)
	r.e.bate(r.agora())
	<-pediu
	if !bytes.Equal(ordem, []byte{0, 1}) {
		t.Errorf("os retornos sairam na ordem %v", ordem)
	}
}

func TestEntradaRetorno(t *testing.T) {
	t.Parallel()
	r := novaRede().liga()
	r.e.teto(13_636_364)
	r.anda(200)
	n := 0
	for _, s := range r.saiu {
		if s.tipo == mRetorno && s.ms > r.ms-100 {
			n++
		}
	}
	m := r.p.retorno
	if n != 1 || len(m) != 24 {
		t.Fatalf("%d retornos em 100 ms, o ultimo com %d bytes", n, len(m))
	}
	u32 := binary.BigEndian.Uint32
	if teto, maior, rec := u32(m[16:]), binary.BigEndian.Uint64(m[4:]), u32(m[12:]); teto != 13636 || m[22] != 3 || maior == 0 || uint64(rec) != maior {
		t.Errorf("teto %d, %d amigos, maior contador %d, %d recebidos", teto, m[22], maior, rec)
	}
}

func TestJanela(t *testing.T) {
	t.Parallel()
	var j janela
	for _, p := range []struct {
		c uint64
		q bool
	}{{1, true}, {1, false}, {3, true}, {2, true}, {2, false}, {3000, true}, {953, true}, {952, false}, {953, false}, {2999, true}, {1 << 40, true}, {3000, false}, {1<<40 - 2047, true}, {1<<40 - 2048, false}} {
		if j.aceita(p.c) != p.q {
			t.Errorf("%d: esperado %v", p.c, p.q)
		}
	}
	var k janela
	visto := map[uint64]bool{}
	sorte := rand.New(rand.NewPCG(1, 2))
	for range 200_000 {
		c := k.maior + 200 - min(k.maior+199, sorte.Uint64N(2600))
		novo := !visto[c] && (c > k.maior || k.maior-c < maxJanela)
		if k.aceita(c) != novo {
			t.Fatalf("contador %d com maior %d", c, k.maior)
		}
		visto[c] = true
	}
}

// Quem assiste nunca ve o RTP recomecar quando entra outra sessao do programa.
func TestNumeracao(t *testing.T) {
	t.Parallel()
	var n numeracao
	agora := time.Now()
	if seq, hora := n.assume(agora); seq != 0 || hora != 0 {
		t.Errorf("a primeira sessao comeca em 0: %d e %d", seq, hora)
	}
	n.saiu(65534, 1<<32-900, agora)
	n.saiu(65535, 1<<32-900, agora)
	n.saiu(65533, 1<<32-2400, agora.Add(time.Second)) // um reenvio nao puxa para tras
	if seq, hora := n.assume(agora.Add(20 * time.Millisecond)); seq != 0 || hora != 900 {
		t.Errorf("20 ms depois, passando da virada: %d e %d", seq, hora)
	}
	if _, hora := n.assume(agora); hora != 1<<32-900+90 {
		t.Errorf("no mesmo instante a hora ainda tem que subir: %d", hora)
	}
}

func TestTeto(t *testing.T) {
	t.Parallel()
	l := &live{s: &servidor{cfg: config{totalMbps: 45, liveMbps: 20, maxEspectadores: 5}}}
	for n, quer := range []float64{20, 20, 20, 13.64, 10.23, 8.18} {
		lista := []*espectador{{}} // um que ainda nao conectou: nao recebe nada, e nao baixa o teto
		for range n {
			e := &espectador{}
			e.conectado.Store(true)
			lista = append(lista, e)
		}
		l.lista.Store(&lista)
		if v := arredonda(l.tetoMbps()); v != quer || l.conectados() != n {
			t.Errorf("%d amigos: %v Mbps, esperado %v", n, v, quer)
		}
	}
}

// Nada do que vem dentro da cifra pode derrubar o servidor nem encher a memoria. A entrada e uma lista de mensagens,
// cada uma com o tamanho na frente.
func FuzzMensagem(f *testing.F) {
	junta := func(ms ...[]byte) (b []byte) {
		for _, m := range ms {
			b = append(append(b, byte(len(m))), m...)
		}
		return b
	}
	video := func(tipo byte, seq uint16) []byte {
		return []byte{tipo, 0x80, 96, byte(seq >> 8), byte(seq), 0, 0, 0, 1, 0, 0, 0, 1, 2, 1, 7}
	}
	sonda := []byte{mSonda, sondaEscolhido | sondaUltimo, 0, 40, 1, 2, 3, 4, 0, 200}
	f.Add(junta([]byte{mSonda}))
	f.Add(junta(sonda, video(mVideo, 0), video(mVideo, 30), video(mReenvio, 5), sonda))
	f.Add(junta(sonda, video(mVideo, 511), video(mVideo, 1100), video(mVideo, 40000), []byte{mTchau, 1}, sonda))
	f.Add(junta([]byte{mVideo}, []byte{mReenvio, 0xBF, 96, 0, 0}, []byte{mVideo, 0xB0, 96, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0xFF}, []byte{mTchau}, []byte{0}, []byte{0x82}))
	k := chaves{sid: 7}
	pc := gcm(k.sobe)
	f.Fuzz(func(t *testing.T, b []byte) {
		agora := inicioRede
		e := novaEntrada(k, []netip.AddrPort{casaPC}, agora)
		e.manda = func(d []byte, _ netip.AddrPort) {
			if len(d) > tamCab+24+4*maxPares+tamTag {
				t.Errorf("mensagem de %d bytes", len(d))
			}
		}
		e.recebe = func(p *rtp.Packet, _ bool, _ int) { _ = bytes.Clone(p.Payload) }
		e.desistiu = func() { e.pedeQuadro() }
		e.caiu, e.sai, e.amigos = func(string) {}, func() {}, func() int { return 1 }
		for conta := uint64(1); len(b) > 0; conta++ {
			n := min(int(b[0]), len(b)-1)
			e.pacote(sela(k, pc, conta, b[1:1+n]), casaPC, agora)
			b = b[1+n:]
			agora = agora.Add(7 * time.Millisecond)
			e.bate(agora)
			if len(e.faltam) > maxFaltam {
				t.Fatalf("%d pacotes na lista do que falta", len(e.faltam))
			}
		}
	})
}

// ---- com o servidor de verdade: socket, desvio, Pion e um amigo

// fio liga o programa de mentira ao servidor, com uma rede que o teste estraga.
type fio struct {
	*programa
	c        atomic.Pointer[net.UDPConn]
	srv      netip.AddrPort
	perde    atomic.Uint32 // por mil, nos dois sentidos
	gravados [][]byte
	fim      chan struct{}
}

func (f *fio) abre(t *testing.T) {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	_ = c.SetReadBuffer(1 << 20)
	f.c.Store(c)
	go func() {
		b := make([]byte, 2000)
		for {
			n, _, err := c.ReadFromUDPAddrPort(b)
			if err != nil {
				return
			}
			if rand.Uint32N(1000) >= f.perde.Load() {
				f.chega(b[:n])
			}
		}
	}()
}

func (f *fio) rota() netip.AddrPort { return f.c.Load().LocalAddr().(*net.UDPAddr).AddrPort() }

// transmite manda 60 imagens por segundo, ~6 Mbps.
func (f *fio) transmite() {
	t := time.NewTicker(time.Second / 60)
	defer t.Stop()
	for {
		select {
		case <-f.fim:
			return
		case <-t.C:
			f.imagem(12000)
		}
	}
}

// espera e o espera contado em segundos de live (60 imagens mandadas), e nao de relogio: num PC ocupado o programa de
// mentira faz bem menos de 60 por segundo, e o prazo anda com ele.
func (f *fio) espera(t *testing.T, oque string, segundos int, ok func() bool) {
	t.Helper()
	mandou := func() (n int) { f.ve(func() bool { n = len(f.resumos); return true }); return n }
	for fim := mandou() + 60*segundos; !ok(); time.Sleep(10 * time.Millisecond) {
		if mandou() > fim {
			t.Fatalf("não aconteceu em %d s de live: %s", segundos, oque)
		}
	}
}

// liveUDP poe uma live do programa no ar, com o caminho aberto e sem video ainda.
func liveUDP(t *testing.T) (*servidor, string, *live, *fio) {
	t.Helper()
	s, url := sobe(t, nil)
	f := &fio{programa: &programa{agora: time.Now}, srv: s.mux.LocalAddr().(*net.UDPAddr).AddrPort(), fim: make(chan struct{})}
	t.Cleanup(func() { close(f.fim) })
	f.sai = func(d []byte) {
		if len(f.gravados) < 1500 {
			f.gravados = append(f.gravados, d)
		}
		if rand.Uint32N(1000) >= f.perde.Load() {
			_, _ = f.c.Load().WriteToUDPAddrPort(d, f.srv)
		}
	}
	f.abre(t)
	l, k, err := s.inicia(titular{}, nil, novoID(), []netip.AddrPort{f.rota()}, h265Programa, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	f.usa(k)
	f.abreCaminho(t)
	return s, url, l, f
}

// abreCaminho repete as sondas ate a resposta, como o programa de verdade. O prazo e o do servidor, que sem nenhuma desiste.
func (f *fio) abreCaminho(t *testing.T) {
	t.Helper()
	espera(t, "o eco", semPrograma, func() bool { f.sonda(false); return f.ve(func() bool { return f.ecos > 0 }) })
	espera(t, "o retorno", semPrograma, func() bool { f.sonda(true); return f.ve(func() bool { return f.retorno != nil }) })
}

func novoAmigo(t *testing.T, url string) *amigo {
	t.Helper()
	a := &amigo{pacotes: map[int64]*rtp.Packet{}, resumos: map[uint32][32]byte{}}
	// O programa de mentira devolve centenas de pacotes de uma vez, e o de verdade espalha: com o buffer de fabrica uma parte
	// se perderia aqui mesmo, e o reenvio tem limite.
	_, folgado := novoCaboRuim(t)
	a.pc = par(t, []ajuste{folgado, cobra(t)}, "AV1", "H265r")
	if _, err := a.pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	a.pc.OnTrack(a.assiste)
	if codigo, corpo, _ := negocia(t, a.pc, url+"/whep"); codigo != http.StatusCreated {
		t.Fatalf("whep: %d %s", codigo, corpo)
	}
	return a
}

func destino(l *live) netip.AddrPort {
	e := l.ent.(*entradaUDP)
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.destino
}

func sessoes(s *servidor) (n int) {
	s.desvio.sessoes.Range(func(any, any) bool { n++; return true })
	return n
}

func TestProgramaRepassa(t *testing.T) {
	t.Parallel()
	s, url, l, f := liveUDP(t)
	a := novoAmigo(t, url)
	go f.transmite()
	b := novoAmigo(t, url)
	espera(t, "imagem nos dois", 10*time.Second, func() bool { return min(a.n(), b.n()) > 30 })
	diz := func(amigos byte, kbps uint32) func() bool {
		return func() bool {
			return f.ve(func() bool { return f.retorno[22] == amigos && binary.BigEndian.Uint32(f.retorno[16:]) == kbps })
		}
	}
	espera(t, "o teto de 2 amigos", time.Second, diz(2, 20000))
	c := novoAmigo(t, url)
	espera(t, "o terceiro conectar", 10*time.Second, func() bool { return l.conectados() == 3 })
	espera(t, "o teto de 3 amigos, sem esperar a conta de cada segundo", 200*time.Millisecond, diz(3, 13636))
	espera(t, "imagem no terceiro", 10*time.Second, func() bool { return c.n() > 5 })
	_ = c.pc.Close()
	espera(t, "o teto voltar", 3*time.Second, diz(2, 20000))
	for _, x := range []*amigo{a, b, c} {
		confere(t, x, f.programa)
	}
	if e := noEstado(s); e.Perdidos != 0 || e.EntradaMbps == 0 {
		t.Errorf("/estado: %d perdidos, %v Mbps entrando", e.Perdidos, e.EntradaMbps)
	}
}

// Perda de 5% nos dois sentidos, com o numero passando de 65535 e a hora de 2^32.
func TestProgramaComPerda(t *testing.T) {
	t.Parallel()
	s, url, l, f := liveUDP(t)
	e := l.ent.(*entradaUDP)
	e.mu.Lock()
	e.proximo, l.seq.maior = 65000, 64999
	e.mu.Unlock()
	f.ve(func() bool { f.seq, f.hora = 65000, 1<<32-90_000; return true })
	a := novoAmigo(t, url)
	espera(t, "o amigo conectar", 10*time.Second, func() bool { return l.conectados() == 1 })
	f.perde.Store(50)
	go f.transmite()
	f.espera(t, "3 s de imagem", 10, func() bool { return a.n() > 180 })
	confere(t, a, f.programa)
	if e := noEstado(s); e.Recuperados == 0 {
		t.Error("nada foi recuperado")
	}
}

// Os primeiros pacotes da sessao se perdem e voltam por reenvio: a conta de perdas termina em 0, e nao negativa. O relogio
// e o do synctest: no de verdade, um PC ocupado passa dos 400 ms em que o servidor ainda cobra.
func TestProgramaPerdeOComeco(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		s := &servidor{cfg: config{totalMbps: 45, liveMbps: 20, maxEspectadores: 5}, desvio: &desvio{}}
		l, k, err := s.inicia(titular{}, nil, novoID(), []netip.AddrPort{casaPC}, h265Programa, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		rede := make(chan []byte, 1000)
		defer close(rede)
		go func() { // uma goroutine so, como a que le o socket
			for d := range rede {
				s.desvio.desvia(d, casaPC)
			}
		}()
		perde, perdidos := false, int64(0)
		p := &programa{agora: time.Now}
		p.sai = func(d []byte) {
			if perde {
				perdidos++
				return
			}
			rede <- d
		}
		e := l.ent.(*entradaUDP)
		e.mu.Lock()
		e.manda = func(d []byte, _ netip.AddrPort) { p.chega(d) }
		e.mu.Unlock()
		defer s.encerra("fim do teste")
		p.usa(k)
		p.sonda(true)
		for i := range 60 {
			p.ve(func() bool { perde = i < 6; return true }) // os primeiros 100 ms
			p.imagem(12000)
			time.Sleep(time.Second / 60)
		}
		synctest.Wait()
		if v, n := l.seq.recuperados.Load(), l.seq.perdidos.Load(); v != perdidos || n != 0 {
			t.Errorf("sumiram %d: %d recuperados, %d perdidos", perdidos, v, n)
		}
	})
}

// 700 ms sem nada passar: cabe no que o servidor ainda cobra, e a imagem volta sozinha.
func TestProgramaBuraco(t *testing.T) {
	t.Parallel()
	_, url, _, f := liveUDP(t)
	a := novoAmigo(t, url)
	go f.transmite()
	espera(t, "imagem", 10*time.Second, func() bool { return a.n() > 30 })
	f.perde.Store(1000)
	time.Sleep(700 * time.Millisecond)
	f.perde.Store(0)
	n := a.n()
	f.espera(t, "a imagem voltar", 2, func() bool { return a.n() > n+5 })
	confere(t, a, f.programa)
}

// O roteador trocou a porta do PC no meio: o servidor segue o pacote mais novo.
func TestProgramaTrocaPorta(t *testing.T) {
	t.Parallel()
	_, url, l, f := liveUDP(t)
	a := novoAmigo(t, url)
	go f.transmite()
	espera(t, "imagem", 10*time.Second, func() bool { return a.n() > 10 })
	velha := f.c.Load()
	f.abre(t)
	_ = velha.Close()
	f.ve(func() bool { f.retorno = nil; return true })
	n := a.n()
	f.espera(t, "imagem e retorno pela porta nova", 2, func() bool {
		return a.n() > n+30 && f.ve(func() bool { return f.retorno != nil })
	})
	if destino(l) != f.rota() {
		t.Error("o servidor nao seguiu a porta nova")
	}
	confere(t, a, f.programa)
}

// Repetido, mexido, de outra sessao, com contador inventado ou curto: nada passa, e o servidor nao responde.
func TestProgramaAtaque(t *testing.T) {
	t.Parallel()
	s, url, l, f := liveUDP(t)
	a := novoAmigo(t, url)
	go f.transmite()
	espera(t, "imagem", 10*time.Second, func() bool { return a.n() > 30 })
	var gravados [][]byte
	f.ve(func() bool { gravados = slices.Clone(f.gravados); return true })
	c, err := net.DialUDP("udp4", nil, s.mux.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for i, d := range gravados {
		_, _ = c.Write(d)
		m := bytes.Clone(d)
		switch i % 4 {
		case 0:
			m[len(m)-1] ^= 1
		case 1:
			binary.BigEndian.PutUint64(m[4:], 1<<40+uint64(i))
		case 2:
			m = m[:min(len(m), i%40)]
		case 3:
			m[2] ^= 0xFF
		}
		_, _ = c.Write(m)
	}
	_ = c.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	if n, err := c.Read(make([]byte, 2000)); err == nil {
		t.Errorf("o servidor respondeu %d bytes a quem nao tem a chave", n)
	}
	if destino(l) != f.rota() {
		t.Error("o servidor passou a responder para outro endereco")
	}

	// Quem transmite outra live tem as chaves da propria, e o sid da vizinha vai aberto no pacote: nem assim ele entra nela.
	outra, ks, err := s.inicia(titular{"bia", ""}, nil, outraLive, nil, h265Programa, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	sonda := make([]byte, tamSonda)
	sonda[0], sonda[1] = mSonda, sondaEscolhido
	com := func(k chaves, sid uint32) []byte {
		k.sid = sid
		return sela(k, gcm(k.sobe), 1<<30, sonda)
	}
	var kf chaves
	f.ve(func() bool { kf = f.k; return true })
	for _, d := range [][]byte{com(kf, ks.sid), com(ks, kf.sid), com(ks, ks.sid)} { // so a ultima vale
		_, _ = c.Write(d)
	}
	e := outra.ent.(*entradaUDP)
	espera(t, "a sonda certa chegar", 3*time.Second, func() bool { return destino(outra).IsValid() })
	if n := e.chegou.pacotes.Load(); n != 1 {
		t.Errorf("%d pacotes contados na outra live, e so um tinha a chave dela", n)
	}
	if destino(l) != f.rota() {
		t.Error("a chave da outra live mudou o endereco desta")
	}
	n := a.n()
	f.espera(t, "a live seguir", 2, func() bool { return a.n() > n+30 })
	confere(t, a, f.programa)
}

// O programa deu TCHAU: o amigo continua ligado, esperando ele voltar, e em 15 s a live acaba.
func TestProgramaDaTchau(t *testing.T) {
	t.Parallel()
	s, url, l, f := liveUDP(t)
	a := novoAmigo(t, url)
	go f.transmite()
	espera(t, "imagem", 10*time.Second, func() bool { return a.n() > 10 })
	f.manda(mTchau, 1)
	espera(t, "a sessao sair do desvio", time.Second, func() bool { return sessoes(s) == 0 })
	time.Sleep(200 * time.Millisecond)
	if v := noEstado(s); v == nil || len(v.Espectadores) != 1 || a.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
		t.Fatal("o TCHAU derrubou a live")
	}
	l.ent.(*entradaUDP).bate(time.Now().Add(semPrograma - time.Second))
	if noEstado(s) == nil {
		t.Error("a live acabou antes dos 15 s")
	}
	l.ent.(*entradaUDP).bate(time.Now().Add(semPrograma + time.Second))
	if noEstado(s) != nil {
		t.Error("a live nao acabou")
	}
}

// No modo de teste, uma live por vez, venha de onde vier; ao encerrar, o programa e avisado e a sessao sai do desvio.
func TestProgramaVaga(t *testing.T) {
	t.Parallel()
	s, url, l, f := liveUDP(t)
	if _, _, err := s.inicia(titular{}, nil, novoID(), nil, h265Programa, time.Now()); !errors.Is(err, errOcupado) {
		t.Errorf("segunda live do programa: %v", err)
	}
	if codigo, _, _ := negocia(t, comVideo(t), url+"/whip"); codigo != http.StatusConflict {
		t.Errorf("WHIP com o programa no ar: %d", codigo)
	}
	l.encerra("fim")
	espera(t, "o TCHAU do servidor", time.Second, func() bool { return f.ve(func() bool { return f.tchaus == 3 }) })
	if n := sessoes(s); n != 0 {
		t.Errorf("%d sessoes no desvio depois de encerrar", n)
	}
	if codigo, _, _ := negocia(t, comVideo(t), url+"/whip"); codigo != http.StatusCreated {
		t.Errorf("WHIP depois de encerrar: %d", codigo)
	}
	if _, _, err := s.inicia(titular{}, nil, novoID(), nil, h265Programa, time.Now()); !errors.Is(err, errOcupado) {
		t.Errorf("programa com o WHIP no ar: %v", err)
	}
	if n := sessoes(s); n != 0 {
		t.Errorf("%d sessoes no desvio de uma live recusada", n)
	}
}

// As chaves sao outras a cada sessao, e a mesma sessao nao entra duas vezes.
func TestChaves(t *testing.T) {
	t.Parallel()
	a, b := novasChaves(), novasChaves()
	if a == b || a.sobe == a.desce || a.salSobe == a.salDesce || a.sobe == [16]byte{} || a.sid>>24 != 0 {
		t.Error("chaves repetidas ou vazias")
	}
	d := &desvio{}
	e := novaEntrada(a, nil, time.Now())
	if err := d.poe(e); err != nil {
		t.Fatal(err)
	}
	if err := d.poe(novaEntrada(a, nil, time.Now())); !errors.Is(err, errSessao) {
		t.Errorf("sessao repetida: %v", err)
	}
	e.sai()
	if err := d.poe(novaEntrada(a, nil, time.Now())); err != nil {
		t.Errorf("depois de sair: %v", err)
	}
	e.sai() // de novo: nao pode levar a que entrou no lugar
	if n := sessoes(&servidor{desvio: d}); n != 1 {
		t.Errorf("%d sessoes", n)
	}
}
