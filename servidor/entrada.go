// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
)

// O programa de captura (telinha-live.exe) manda o video por UDP, na mesma porta dos amigos. Tudo em big-endian:
//
//	tipo (1) | sessao (3) | contador (8) | cifrado | tag (16)
//
// AES-128-GCM com uma chave por sentido. Os 12 primeiros bytes vao abertos e autenticados, e o nonce e sal | contador.
const (
	doPC, doServidor = 0xE1, 0xE2 // fora das faixas do STUN, do DTLS e do RTP (RFC 7983)
	tamCab, tamTag   = 12, 16

	// o primeiro byte do que esta cifrado
	mVideo, mReenvio, mSonda, mTchau               = 0x01, 0x02, 0x03, 0x04
	mEco, mRetorno, mSondaServidor, mTchauServidor = 0x81, 0x82, 0x83, 0x84

	// SONDA: tipo | sinais | rtt em ms (2) | hora do PC (4) | ultimo numero de video que saiu (2)
	tamSonda                    = 10
	sondaEscolhido, sondaUltimo = 1 << 0, 1 << 2

	// O PC manda primeiro. So depois disto o servidor sonda as rotas dele, para abrir o firewall daqui.
	esperaSonda = 500 * time.Millisecond
	// Sem nada do programa por esse tempo, a live acaba: ninguem mais consegue expulsar ninguem.
	semPrograma = 15 * time.Second
	cadaRetorno = 100 * time.Millisecond

	esperaMin   = 8 * time.Millisecond // um pacote so fora de ordem chega antes disto
	esperaMax   = 30 * time.Millisecond
	cobraMinimo = 20 * time.Millisecond
	desiste     = 400 * time.Millisecond
	maxFaltam   = 512 // buraco maior que isto nao se remenda
	maxPares    = 64
	maxJanela   = 2048
)

var errSessao = errors.New("sessão repetida")

// janela barra datagrama repetido: lembra dos ultimos 2048 contadores (RFC 6479).
type janela struct {
	maior uint64
	bits  [maxJanela/64 + 1]uint64
}

func (j *janela) aceita(c uint64) bool {
	const n = uint64(len(j.bits))
	if c > j.maior {
		de, ate := j.maior/64, c/64
		for i := de + 1; i <= ate && i <= de+n; i++ {
			j.bits[i%n] = 0
		}
		j.maior = c
	} else if j.maior-c >= maxJanela {
		return false
	}
	p, b := &j.bits[c/64%n], uint64(1)<<(c%64)
	if *p&b != 0 {
		return false
	}
	*p |= b
	return true
}

// chaves valem para uma sessao so: o contador recomeca, e repetir contador com a mesma chave quebra a cifra.
type chaves struct {
	sid               uint32
	sobe, desce       [16]byte
	salSobe, salDesce [4]byte
}

func novasChaves() (k chaves) {
	var sid [4]byte
	for _, b := range [][]byte{sid[1:], k.sobe[:], k.desce[:], k.salSobe[:], k.salDesce[:]} {
		_, _ = rand.Read(b) // nunca falha: sem sorteio, o Go derruba o programa
	}
	k.sid = binary.BigEndian.Uint32(sid[:])
	return k
}

func gcm(chave [16]byte) cipher.AEAD {
	b, _ := aes.NewCipher(chave[:]) // so falha com outro tamanho de chave
	a, _ := cipher.NewGCM(b)
	return a
}

func nonce(sal [4]byte, c uint64) (n [12]byte) {
	copy(n[:], sal[:])
	binary.BigEndian.PutUint64(n[4:], c)
	return n
}

type falta struct{ desde, cobrado time.Time }

// entradaUDP e uma sessao do programa de captura.
type entradaUDP struct {
	sid          uint32
	le, escreve  cipher.AEAD
	salLe, salEs [4]byte
	conta        atomic.Uint64
	chegou       taxa // tudo o que veio com a chave, e nao so o video (entraDemais)
	rotas        []netip.AddrPort
	inicio       time.Time
	fim          chan struct{}
	fecha1       sync.Once

	// Preenchidas antes de a sessao receber o primeiro datagrama.
	manda    func([]byte, netip.AddrPort)
	sai      func()                                       // tira a sessao do desvio
	recebe   func(p *rtp.Packet, reenvio bool, bytes int) // roda na goroutine que le o socket
	desistiu func()                                       // um pacote nao voltou: so um quadro-chave conserta
	caiu     func(motivo string)
	amigos   func() int

	mu        sync.Mutex
	jan       janela
	destino   netip.AddrPort
	conectou  bool // o PC escolheu o caminho
	acabou    bool // um dos lados deu TCHAU
	ultimo    time.Time
	rtt       time.Duration
	recebidos uint32
	proximo   uint16 // o proximo numero esperado; cada sessao comeca em 0
	faltam    map[uint16]falta
	perdidos  uint16
	espera    time.Duration // quanto um pacote pode atrasar antes de ser cobrado
	esperaEm  time.Time     // a ultima mudanca dela
	quadro    uint8
	tetoKbps  uint32
	retornoEm time.Time
	sondaEm   time.Time
}

func novaEntrada(k chaves, rotas []netip.AddrPort, agora time.Time) *entradaUDP {
	return &entradaUDP{
		sid: k.sid, le: gcm(k.sobe), escreve: gcm(k.desce), salLe: k.salSobe, salEs: k.salDesce,
		rotas: rotas, inicio: agora, ultimo: agora, fim: make(chan struct{}),
		rtt: 50 * time.Millisecond, faltam: map[uint16]falta{}, espera: esperaMin, esperaEm: agora,
	}
}

// envia cifra e manda uma mensagem. O contador e atomico: nunca se repete, venha de onde vier.
func (e *entradaUDP) envia(msg []byte, para netip.AddrPort) {
	c := e.conta.Add(1)
	d := make([]byte, tamCab, tamCab+len(msg)+tamTag)
	binary.BigEndian.PutUint32(d, doServidor<<24|e.sid)
	binary.BigEndian.PutUint64(d[4:], c)
	n := nonce(e.salEs, c)
	e.manda(e.escreve.Seal(d, n[:], msg, d), para)
}

// pacote trata um datagrama desta sessao. Roda na goroutine que le o socket: o repasse sai daqui, sem fila.
func (e *entradaUDP) pacote(d []byte, de netip.AddrPort, agora time.Time) {
	c := binary.BigEndian.Uint64(d[4:])
	n := nonce(e.salLe, c)
	m, err := e.le.Open(d[tamCab:tamCab], n[:], d[tamCab:], d[:tamCab])
	if err != nil {
		return
	}
	e.mu.Lock()
	if e.acabou || !e.jan.aceita(c) {
		e.mu.Unlock()
		return
	}
	e.chegou.soma(len(d)) // ate o que nao serve. O repetido nao: quem o grava no caminho acabaria com a live dos outros
	if len(m) == 0 || m[0] == mSonda && len(m) < tamSonda {
		e.mu.Unlock()
		return
	}
	e.recebidos++
	e.ultimo = agora
	// O caminho e o do pacote mais novo: o roteador pode trocar a porta no meio. A sonda de quem ainda testa as rotas nao conta.
	if c == e.jan.maior && (m[0] != mSonda || m[1]&sondaEscolhido != 0) {
		e.destino, e.conectou = de, true
	}
	buraco := false
	switch m[0] {
	case mSonda:
		if v := binary.BigEndian.Uint16(m[2:]); v != 0 {
			e.rtt = time.Duration(v) * time.Millisecond
		}
		if m[1]&sondaUltimo != 0 { // com a tela parada, e so por aqui que se descobre que o fim da ultima imagem se perdeu
			buraco = e.avanca(binary.BigEndian.Uint16(m[8:])+1, agora)
		}
		e.mu.Unlock()
		e.envia([]byte{mEco, 0, 0, 0, m[4], m[5], m[6], m[7]}, de)
	case mTchau: // acaba a sessao, e nao a live: o programa pode estar so reabrindo
		e.acabou = true
		e.mu.Unlock()
		e.sai()
	case mVideo, mReenvio:
		var p rtp.Packet
		if p.Unmarshal(m[1:]) != nil {
			e.mu.Unlock()
			return
		}
		buraco = e.anota(p.SequenceNumber, m[0] == mReenvio, agora)
		e.mu.Unlock()
		e.recebe(&p, m[0] == mReenvio, len(d))
	default:
		e.mu.Unlock()
	}
	if buraco {
		e.desistiu()
	}
}

// anota fecha o buraco que este pacote tapa, ou abre o que ele revela. E chamada com e.mu tomado, como avanca.
func (e *entradaUDP) anota(seq uint16, reenvio bool, agora time.Time) (buraco bool) {
	if int16(seq-e.proximo) >= 0 {
		buraco = e.avanca(seq, agora)
		e.proximo = seq + 1
		return buraco
	}
	if f, ok := e.faltam[seq]; ok {
		delete(e.faltam, seq)
		if !reenvio && !f.cobrado.IsZero() { // so estava atrasado: a cobranca foi a toa
			e.espera, e.esperaEm = min(e.espera+2*time.Millisecond, esperaMax), agora
		}
	}
	return false
}

// avanca marca como faltando tudo do proximo esperado ate antes de `ate`. true: o buraco e grande demais para cobrar.
func (e *entradaUDP) avanca(ate uint16, agora time.Time) bool {
	n := int(int16(ate - e.proximo))
	if n <= 0 {
		return false
	}
	if n += len(e.faltam); n > maxFaltam {
		e.perdidos += uint16(n)
		clear(e.faltam)
		e.proximo = ate
		return true
	}
	for ; e.proximo != ate; e.proximo++ {
		e.faltam[e.proximo] = falta{desde: agora}
	}
	return false
}

func (e *entradaUDP) roda() {
	t := time.NewTicker(10 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-e.fim:
			return
		case agora := <-t.C:
			e.bate(agora)
		}
	}
}

// bate abre o caminho, cobra o que falta, manda o retorno e percebe quando o programa sumiu.
func (e *entradaUDP) bate(agora time.Time) {
	e.mu.Lock()
	if agora.Sub(e.ultimo) > semPrograma {
		e.mu.Unlock()
		e.caiu("o programa de captura sumiu")
		return
	}
	if e.acabou || !e.conectou {
		if !e.acabou {
			e.sonda(agora)
		}
		e.mu.Unlock()
		return
	}
	if e.espera > esperaMin && agora.Sub(e.esperaEm) >= 5*time.Second {
		e.espera, e.esperaEm = e.espera-time.Millisecond, agora
	}
	pares, desistiu := e.cobra(agora)
	if len(pares) > 0 || !agora.Before(e.retornoEm) {
		e.retornoEm = agora.Add(cadaRetorno)
		e.envia(e.retorno(pares), e.destino)
	}
	e.mu.Unlock()
	if desistiu {
		e.desistiu()
	}
}

// sonda manda um pacote para cada rota do PC: a cada 50 ms no primeiro segundo, e depois a cada 200 ms. E chamada com
// e.mu tomado, como cobra e retorno.
func (e *entradaUDP) sonda(agora time.Time) {
	idade := agora.Sub(e.inicio) - esperaSonda
	if idade < 0 || idade > semPrograma-esperaSonda || agora.Before(e.sondaEm) {
		return
	}
	passo := 50 * time.Millisecond
	if idade >= time.Second {
		passo = 200 * time.Millisecond
	}
	e.sondaEm = agora.Add(passo)
	for _, r := range e.rotas {
		e.envia([]byte{mSondaServidor}, r)
	}
}

// cobra escolhe o que pedir de novo, do mais velho para o mais novo, e larga o que passou do prazo.
func (e *entradaUDP) cobra(agora time.Time) (pares []rtcp.NackPair, desistiu bool) {
	intervalo := max(cobraMinimo, e.rtt*5/4)
	var seqs []uint16
	for s, f := range e.faltam {
		switch {
		case agora.Sub(f.desde) > desiste:
			delete(e.faltam, s)
			e.perdidos++
			desistiu = true
		case agora.Sub(f.desde) >= e.espera && agora.Sub(f.cobrado) >= intervalo:
			seqs = append(seqs, s)
		}
	}
	slices.SortFunc(seqs, func(a, b uint16) int { return int(int16(a - b)) })
	pares = rtcp.NackPairsFromSequenceNumbers(seqs)
	pares = pares[:min(len(pares), maxPares)] // o que nao coube nao foi cobrado: vai no proximo
	for i := range pares {
		pares[i].Range(func(s uint16) bool {
			e.faltam[s] = falta{desde: e.faltam[s].desde, cobrado: agora}
			return true
		})
	}
	return pares, desistiu
}

// retorno monta a mensagem 0x82, o que o PC sabe da live.
func (e *entradaUDP) retorno(pares []rtcp.NackPair) []byte {
	m := make([]byte, 24, 24+4*len(pares))
	m[0], m[1] = mRetorno, e.quadro
	binary.BigEndian.PutUint16(m[2:], uint16(len(pares)))
	binary.BigEndian.PutUint64(m[4:], e.jan.maior)
	binary.BigEndian.PutUint32(m[12:], e.recebidos)
	binary.BigEndian.PutUint32(m[16:], e.tetoKbps)
	binary.BigEndian.PutUint16(m[20:], e.perdidos)
	m[22] = uint8(min(e.amigos(), 255))
	for _, p := range pares {
		m = binary.BigEndian.AppendUint16(m, p.PacketID)
		m = binary.BigEndian.AppendUint16(m, uint16(p.LostPackets))
	}
	return m
}

// pedeQuadro sobe o numero do pedido, que vai em todo retorno: se este se perder, o proximo sai em ate 100 ms.
func (e *entradaUDP) pedeQuadro() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.conectou || e.acabou {
		return false
	}
	e.quadro++
	// com a trava, como em bate: um retorno velho que saisse depois deste pareceria outro pedido
	e.envia(e.retorno(nil), e.destino)
	return true
}

func (e *entradaUDP) teto(bps float64) {
	e.mu.Lock()
	e.tetoKbps = uint32(bps / 1000)
	e.mu.Unlock()
}

func (e *entradaUDP) fecha() {
	e.fecha1.Do(func() {
		close(e.fim)
		e.sai()
		e.mu.Lock()
		defer e.mu.Unlock()
		for i := 0; i < 3 && e.conectou && !e.acabou; i++ {
			e.envia([]byte{mTchauServidor, 0}, e.destino)
		}
		e.acabou = true
	})
}

// desvio fica entre o socket e o Pion: o que comeca com 0xE1 e do programa de captura e nem chega nele.
type desvio struct {
	*net.UDPConn
	sessoes sync.Map // sid -> *entradaUDP
}

var _ ice.AddrPortReaderWriter = (*desvio)(nil) // sem isto o Pion leria pelo ReadFrom, por fora do desvio

func (d *desvio) ReadFromAddrPort(b []byte) (int, netip.AddrPort, error) {
	for {
		n, de, err := d.ReadFromUDPAddrPort(b)
		if err != nil || !d.desvia(b[:n], de) {
			return n, de, err
		}
	}
}

func (d *desvio) WriteToAddrPort(b []byte, para netip.AddrPort) (int, error) {
	return d.WriteToUDPAddrPort(b, para)
}

// desvia diz se o datagrama era do programa. Curto demais ou de sessao desconhecida: some calado.
func (d *desvio) desvia(b []byte, de netip.AddrPort) bool {
	if len(b) == 0 || b[0] != doPC {
		return false
	}
	if len(b) > tamCab+tamTag {
		if e, ok := d.sessoes.Load(binary.BigEndian.Uint32(b) & 0xFFFFFF); ok {
			e.(*entradaUDP).pacote(b, netip.AddrPortFrom(de.Addr().Unmap(), de.Port()), time.Now())
		}
	}
	return true
}

func (d *desvio) poe(e *entradaUDP) error {
	e.manda = func(b []byte, para netip.AddrPort) { _, _ = d.WriteToUDPAddrPort(b, para) }
	e.sai = func() { d.sessoes.CompareAndDelete(e.sid, e) }
	if _, tem := d.sessoes.LoadOrStore(e.sid, e); tem {
		return errSessao
	}
	return nil
}
