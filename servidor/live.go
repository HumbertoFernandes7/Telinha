// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

const (
	// Um quadro completo pesa muito mais que os outros, e todos os espectadores recebem: no máximo um pedido por segundo.
	intervaloPLI = time.Second
	// Abaixo disto 1080p60 fica ruim demais: melhor recusar o próximo espectador (ele recebe direto de quem transmite).
	pisoMbps = 8
	// O que os cabecalhos somam ao video de cada amigo.
	cabecalhos = 1.1
)

// Por que uma live acabou ou um amigo saiu, com os nomes que vao nos avisos a quem transmite (mensagem.go).
const (
	fimEncerrada   = "encerrada"
	fimSemPrograma = "semPrograma"
	fimSemCanal    = "semCanal"
	fimAssumida    = "assumida"
	fimSemBanda    = "semBanda"
	fimNaoLiberado = "naoLiberado"

	saiuCaiu    = "caiu"
	saiuTrocado = "trocado"
	saiuTirado  = "tirado"
	saiuFraca   = "internetFraca"
)

var (
	errOcupado  = errors.New("não cabe mais uma live")
	errSemLive  = errors.New("nenhuma live no ar")
	errLotado   = errors.New("limite de espectadores atingido")
	errSemBanda = errors.New("o total de Mbps não comporta mais um espectador")
	errCodec    = errors.New("este espectador não aceita o codec da live")
)

type servidor struct {
	cfg    config
	mux    *ice.UniversalUDPMuxDefault
	desvio *desvio

	mu sync.Mutex // entrada e saída de live e de espectador
	// As que estão no ar, na ordem em que entraram. Como live.lista: trocada inteira, com s.mu, e pode ser lida sem trava.
	lives  atomic.Pointer[[]*live]
	numero int // quantas lives já entraram no ar; com s.mu

	balcao   balcao    // o que as mensagens de quem transmite guardam
	portaria *portaria // quem chega pelos relays; nil no modo de teste
}

// todas é a lista como está, e não espera quem a troca. O que se responde a quem transmite vem de liveDe e daConta.
func (s *servidor) todas() []*live {
	if v := s.lives.Load(); v != nil {
		return *v
	}
	return nil
}

// liveDe é a live de uma pessoa. No modo de teste a conta é a do ?conta= (http.go); sem ele, o titular é vazio. Espera s.mu: os avisos do fim saem com ela tomada,
// e uma resposta no meio deles ainda mostraria a live que eles dizem que acabou.
func (s *servidor) liveDe(t titular) *live {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, l := range s.todas() {
		if l.titular == t {
			return l
		}
	}
	return nil
}

// daConta é a live da conta, deste ou de outro PC dela. Sem nenhuma, o erro diz que também não cabe uma. Espera s.mu, como liveDe.
func (s *servidor) daConta(conta string) (*live, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, l := range s.todas() {
		if l.conta == conta {
			return l, nil
		}
	}
	if s.cabe(conta, 0) != nil {
		return nil, errOcupado
	}
	return nil, nil
}

// temLive diz se a pessoa está com uma live no ar. Não espera s.mu, e por isso serve a quem tem portaria.mu.
func (s *servidor) temLive(t titular) bool {
	return slices.ContainsFunc(s.todas(), func(l *live) bool { return l.titular == t })
}

// poeNoAr é a única porta de entrada da lista: uma live por conta, e só se couber. A live já vem pronta, porque dali em diante
// os outros a leem. `velha` é a que ela substitui, ou nil: a troca é de uma vez, para ninguém levar o lugar no meio, e quem chama
// encerra a velha depois. É chamada com s.mu tomado, e o primeiro teto dela sai daqui: antes de estar na lista, a conta das outras
// não a veria.
func (s *servidor) poeNoAr(l, velha *live) error {
	ficam := slices.DeleteFunc(slices.Clone(s.todas()), func(o *live) bool { return o == velha })
	if slices.ContainsFunc(ficam, func(o *live) bool { return o.conta == l.conta }) || s.cabe(l.conta, 0) != nil {
		return errOcupado
	}
	s.numero++
	l.numero = s.numero
	ficam = append(ficam, l)
	s.lives.Store(&ficam)
	s.avisaTetos()
	return nil
}

// cabe é a conta única da entrada, de live e de amigo, com quem chega já contado: a live da conta com n amigos, no lugar da que
// ela tiver, e as das outras. Cada live guarda ao menos um lugar, para não existir uma em que ninguém consegue entrar. Quem ainda
// está conectando também conta, e ninguém que já está sai para outro entrar. É chamada com s.mu tomado.
func (s *servidor) cabe(conta string, n int) error {
	amigos := []int{n}
	for _, l := range s.todas() {
		if l.conta != conta {
			amigos = append(amigos, len(l.espectadores()))
		}
	}
	if copias(amigos) > s.cfg.maxEspectadores {
		return errLotado
	}
	if s.cfg.nivel(amigos) < pisoMbps {
		return errSemBanda
	}
	return nil
}

// copias é quantas saem do aparelho, com estes amigos em cada live. A que está sem ninguém vale uma: o lugar que ela guarda.
func copias(amigos []int) (n int) {
	for _, a := range amigos {
		n += max(1, a)
	}
	return n
}

// nivel é quanto cada live pode mandar, com estes amigos em cada uma: o total dividido pelas cópias. O total já desconta o que uma
// live gasta do Wi-Fi para entrar, e cada uma além dela pesa pesoEntrada.
func (c config) nivel(amigos []int) float64 {
	return c.totalMbps / cabecalhos / (float64(copias(amigos)) + c.pesoEntrada*float64(len(amigos)-1))
}

// diz é o registro de uma live, com o número dela: com várias no ar, é o que separa uma da outra. Nunca ID do Discord, nome,
// IP nem o id da live.
func (l *live) diz(formato string, v ...any) {
	log.Printf("live %d: "+formato, append([]any{l.numero}, v...)...)
}

// entrada e por onde o video chega: o programa de captura (entradaUDP) ou o WHIP (entradaRTC).
type entrada interface {
	pedeQuadro() bool // false: o video ainda nao comecou, e ele comeca por um quadro completo
	teto(bps float64)
	fecha() // tambem tira a sessao do desvio
}

type entradaRTC struct {
	pc   *webrtc.PeerConnection
	ssrc atomic.Uint32 // do video; 0 = ainda nao comecou
}

func (e *entradaRTC) pedeQuadro() bool {
	ssrc := e.ssrc.Load()
	return ssrc != 0 && e.pc.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: ssrc}}) == nil
}

func (e *entradaRTC) teto(bps float64) {
	if ssrc := e.ssrc.Load(); ssrc != 0 {
		_ = e.pc.WriteRTCP([]rtcp.Packet{&rtcp.ReceiverEstimatedMaximumBitrate{Bitrate: float32(bps), SSRCs: []uint32{ssrc}}})
	}
}

func (e *entradaRTC) fecha() { _ = e.pc.Close() }

// numeracao e onde parou o RTP que sai para os amigos. Cada sessao do programa comeca em numero 0 e hora 0, e eles
// nunca podem ver isso recomecar.
type numeracao struct {
	mu   sync.Mutex
	em   time.Time // zero: nada saiu ainda
	seq  uint16
	hora uint32
}

// assume diz quanto somar a cada pacote da sessao que comeca agora. E um valor so por sessao, e nao tirado do primeiro
// pacote que chegar: ele pode nao ser o primeiro que saiu.
func (n *numeracao) assume(agora time.Time) (seq uint16, hora uint32) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.em.IsZero() {
		return 0, 0
	}
	return n.seq + 1, n.hora + uint32(max(1, agora.Sub(n.em).Milliseconds()))*90
}

func (n *numeracao) saiu(seq uint16, hora uint32, agora time.Time) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.em.IsZero() || int16(seq-n.seq) > 0 {
		n.seq, n.hora, n.em = seq, hora, agora
	}
}

// titular é de quem é a live: a conta COM aquele certificado, e não o canal, que cai e volta. No modo de teste não há
// certificado, e a conta é vazia ou a de mentira do ?conta=.
type titular struct{ conta, certificado string }

// live é uma transmissão no ar: uma entrada e N saídas.
type live struct {
	s *servidor
	titular
	id     string  // a do programa tem o nome que o plugin sorteou
	ent    entrada // escrita uma vez, antes de a live aparecer para os outros
	video  formato
	audio  *formato
	inicio time.Time
	numero int                       // o dela no registro e no /estado, dado por poeNoAr
	ouvido atomic.Pointer[time.Time] // a última mensagem de quem transmite; quem confere é a vistoria (canal.go). nil no WHIP

	// A lista é trocada inteira a cada entrada e saída (com s.mu): o repasse lê sem trava, a cada pacote.
	lista atomic.Pointer[[]*espectador]

	entrada  taxa
	seq      sequencia // do vídeo
	numera   numeracao // do vídeo do programa
	banda    banda
	fim      chan struct{}
	encerrar sync.Once

	pliMu       sync.Mutex
	pliUltimo   time.Time
	pliAgendado bool
	plis        atomic.Uint64
}

// identidade e quem esta numa conexao. Vazia no WHEP, que nao diz.
type identidade struct {
	amigo     string // o peerId do Trystero
	quem      string // a conta do Discord
	impressao string // do certificado na oferta
}

// mesma diz se as duas conexoes sao do mesmo amigo. A mesma conta em dois PCs sao dois.
func (i identidade) mesma(o identidade) bool {
	return i.amigo != "" && i.amigo == o.amigo || i.quem != "" && i.quem == o.quem && i.impressao != "" && i.impressao == o.impressao
}

type espectador struct {
	identidade
	id           string
	pc           *webrtc.PeerConnection
	video, audio *webrtc.TrackLocalStaticRTP // audio == nil: live sem som, ou ele não pediu
	inicio       time.Time
	conectado    atomic.Bool
	saida        taxa
	reenvio      reenvio
	medida       medida
}

func novoID() string { return strings.ToLower(rand.Text()) }

func (l *live) espectadores() []*espectador { return *l.lista.Load() }

func (l *live) conectados() (n int) {
	for _, e := range l.espectadores() {
		if e.conectado.Load() {
			n++
		}
	}
	return n
}

// tetoMbps é quanto quem transmite pode mandar agora: o tetoCheio, ou menos enquanto a perda pedir (banda.go).
func (l *live) tetoMbps() float64 {
	if corte := l.banda.corte.Load(); corte > 0 {
		return min(l.tetoCheio(), float64(corte)/1e6)
	}
	return l.tetoCheio()
}

// tetoCheio é o total do servidor dividido por quem assiste, somando todas as lives, sem passar do teto da live.
func (l *live) tetoCheio() float64 {
	cheio, _ := l.tetos()
	return cheio
}

// tetos é o tetoCheio e o que ele seria sem as outras lives. Ao contrário de cabe, só conta quem já conectou: um amigo que tenta
// e não consegue não pode baixar a imagem de ninguém. Esta conta sempre, mesmo fora da lista: o último segundo dela pode rodar
// depois do fim.
func (l *live) tetos() (cheio, sozinha float64) {
	amigos := []int{l.conectados()}
	for _, o := range l.s.todas() {
		if o != l {
			amigos = append(amigos, o.conectados())
		}
	}
	c := l.s.cfg
	return min(c.liveMbps, c.nivel(amigos)), min(c.liveMbps, c.nivel(amigos[:1]))
}

// transmite põe uma live no ar e devolve a resposta SDP.
func (s *servidor) transmite(de titular, oferta string) (id, resposta string, err error) {
	oferta, video, audio, err := filtraOferta(oferta, repassavel)
	if err != nil {
		return "", "", err
	}
	l := &live{s: s, titular: de, id: novoID(), video: video, audio: audio, inicio: time.Now(), fim: make(chan struct{})}
	l.lista.Store(&[]*espectador{})

	pc, err := s.novaConexao(true, video, audio, nil)
	if err != nil {
		return "", "", err
	}
	ent := &entradaRTC{pc: pc}
	l.ent = ent
	// a vaga é tomada antes da negociação: duas ofertas ao mesmo tempo não viram duas lives
	s.mu.Lock()
	err = s.poeNoAr(l, nil)
	s.mu.Unlock()
	if err != nil {
		ent.fecha()
		return "", "", err
	}
	defer func() {
		if err != nil {
			l.encerra("a negociação falhou")
		}
	}()

	pc.OnTrack(func(f *webrtc.TrackRemote, r *webrtc.RTPReceiver) { l.recebe(ent, f, r) })
	pc.OnConnectionStateChange(func(e webrtc.PeerConnectionState) {
		if e == webrtc.PeerConnectionStateFailed || e == webrtc.PeerConnectionStateClosed {
			l.encerra("quem transmite saiu")
		}
	})
	time.AfterFunc(s.cfg.prazo(), func() {
		if pc.ConnectionState() != webrtc.PeerConnectionStateConnected && l.entrada.pacotes.Load() == 0 {
			l.encerra("quem transmite não conectou")
		}
	})
	if err = aplica(pc, oferta); err != nil {
		return "", "", err
	}
	if resposta, err = s.responde(pc); err != nil {
		return "", "", err
	}
	// sem isto o WebRTC começa em 300 kbps e leva vários segundos para chegar na qualidade cheia
	teto := l.tetoMbps() * 1000
	resposta = somaFmtp(resposta, video.pt, fmt.Sprintf("x-google-start-bitrate=%.0f", teto/2), fmt.Sprintf("x-google-max-bitrate=%.0f", teto))
	if audio != nil {
		resposta = somaFmtp(resposta, audio.pt, "stereo=1", "sprop-stereo=1", "maxaveragebitrate=192000")
	}
	go l.mede()
	l.diz("no ar: %s (%s)", video.nome, video.fmtp)
	return l.id, resposta, nil
}

// inicia poe no ar uma live do programa de captura, no lugar da `velha` da mesma pessoa, se houver (poeNoAr). As chaves vao para
// ele por quem pediu a live, e `ouvido` e quando pediu.
func (s *servidor) inicia(de titular, velha *live, nome string, rotas []netip.AddrPort, video formato, ouvido time.Time) (*live, chaves, error) {
	k, agora := novasChaves(), time.Now()
	e := novaEntrada(k, rotas, agora)
	l := &live{s: s, titular: de, id: nome, ent: e, video: video, inicio: agora, fim: make(chan struct{})}
	l.lista.Store(&[]*espectador{})
	l.ouvido.Store(&ouvido)
	somaSeq, somaHora := l.numera.assume(agora)
	l.seq.comecou, l.seq.maior = true, somaSeq-1 // a sessao comeca no 0: o que faltar antes do primeiro a chegar e perda
	e.recebe = func(p *rtp.Packet, reenvio bool, bytes int) {
		p.SequenceNumber += somaSeq
		p.Timestamp += somaHora
		l.numera.saiu(p.SequenceNumber, p.Timestamp, time.Now())
		l.repassa(p, true, reenvio, bytes)
	}
	e.desistiu, e.amigos = l.pedeQuadroCompleto, l.conectados
	e.caiu = func(string) { l.encerra(fimSemPrograma) } // o texto que a entrada manda so tem esta causa

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.desvio.poe(e); err != nil {
		return nil, chaves{}, err
	}
	if err := s.poeNoAr(l, velha); err != nil {
		e.fecha()
		return nil, chaves{}, err
	}
	go e.roda()
	go l.mede()
	l.diz("no ar pelo programa de captura: %s (%s)", video.nome, video.fmtp)
	return l, k, nil
}

// encerra derruba a live e todos os espectadores. Pode ser chamada mais de uma vez.
func (l *live) encerra(motivo string) {
	l.encerrar.Do(func() {
		l.s.mu.Lock()
		ficam := slices.DeleteFunc(slices.Clone(l.s.todas()), func(x *live) bool { return x == l })
		l.s.lives.Store(&ficam)
		l.s.avisaTetos()
		todos := l.espectadores()
		l.lista.Store(&[]*espectador{})
		// ainda com a trava: um "iniciar" que ache a vaga livre ja os encontra na fila, e os limpa
		l.avisa("encerrada", "motivo", motivo)
		l.s.avisa("mudou", "live", "")
		l.s.mu.Unlock()
		close(l.fim)
		l.ent.fecha()
		for _, e := range todos {
			_ = e.pc.Close()
		}
		l.diz("encerrada: %s", motivo)
	})
}

// assiste põe mais um espectador na live e devolve a resposta SDP.
func (s *servidor) assiste(de titular, oferta string) (id, resposta string, err error) {
	return s.entra(s.liveDe(de), oferta, identidade{})
}

// entra e o assiste de quem se identificou: a conexao nova do mesmo amigo derruba a antiga. l pode ser nil, ou ter acabado.
func (s *servidor) entra(l *live, oferta string, quem identidade) (id, resposta string, err error) {
	s.mu.Lock()
	if !slices.Contains(s.todas(), l) {
		err = errSemLive
	} else {
		err = l.cabe(quem) // de novo em poe: aqui é só para não montar uma conexão à toa
	}
	s.mu.Unlock()
	if err != nil {
		return "", "", err
	}
	// A live do programa tem o nivel calculado do tamanho dela. A do WHIP traz o da placa que codifica, que nao diz
	// quanto o video pede de quem decodifica.
	_, programa := l.ent.(*entradaUDP)
	oferta, video, audio, err := filtraOferta(oferta, func(f formato) bool {
		return mesmoFormato(l.video, f) && (!programa || f.nivel() >= l.video.nivel())
	})
	if errors.Is(err, errSemVideo) {
		return "", "", fmt.Errorf("%w (%s)", errCodec, l.video.nome)
	} else if err != nil {
		return "", "", err
	}
	if l.audio == nil {
		audio = nil
	}

	e := &espectador{identidade: quem, id: novoID(), inicio: time.Now()}
	if e.pc, err = s.novaConexao(false, video, audio, &e.reenvio); err != nil {
		return "", "", err
	}
	defer func() {
		if err != nil {
			l.tira(e, "a negociação falhou")
		}
	}()
	// Uma faixa por espectador, e não uma só para todos: assim dá para contar o que foi para cada um.
	if e.video, err = l.novaFaixa(e, video); err != nil {
		return "", "", err
	}
	if audio != nil {
		if e.audio, err = l.novaFaixa(e, *audio); err != nil {
			return "", "", err
		}
	}
	e.pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		switch st {
		case webrtc.PeerConnectionStateConnected:
			// só agora ele consegue receber: um quadro completo pedido antes disto se perderia
			if !e.conectado.Swap(true) {
				l.diz("espectador %.6s conectado", e.id)
				if e.amigo != "" {
					l.avisa("amigoEntrou", "amigo", e.amigo)
				}
				s.avisaTetos()
				l.pedeQuadroCompleto()
			}
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			l.tira(e, "a conexão caiu")
		}
	})

	// antes de poe: uma oferta que o Pion recusa nao pode derrubar a conexao que o mesmo amigo ja tem
	if err = aplica(e.pc, oferta); err != nil {
		return "", "", err
	}
	if err = l.poe(e); err != nil {
		return "", "", err
	}
	time.AfterFunc(s.cfg.prazo(), func() {
		if !e.conectado.Load() {
			l.tira(e, "não conectou")
		}
	})
	if resposta, err = s.responde(e.pc); err != nil {
		s.mu.Lock()
		if !slices.Contains(s.todas(), l) { // o fim da live fechou a conexao no meio
			err = errSemLive
		}
		s.mu.Unlock()
	}
	return e.id, resposta, err
}

// novaFaixa cria a faixa de saída de um espectador e passa a ler os retornos (RTCP) dela. A leitura é obrigatória: é
// ela que faz o NACK do Pion funcionar.
func (l *live) novaFaixa(e *espectador, f formato) (*webrtc.TrackLocalStaticRTP, error) {
	tipo := "audio"
	if f.video() {
		tipo = "video"
	}
	faixa, err := webrtc.NewTrackLocalStaticRTP(f.capacidade(), tipo, "telinha")
	if err != nil {
		return nil, err
	}
	envio, err := e.pc.AddTrack(faixa)
	if err != nil {
		return nil, err
	}
	ssrc := uint32(envio.GetParameters().Encodings[0].SSRC)
	go func() {
		for {
			pacotes, _, err := envio.ReadRTCP()
			if err != nil {
				return
			}
			if f.video() && e.medida.anota(pacotes, ssrc, time.Now()) {
				l.pedeQuadroCompleto()
			}
		}
	}()
	return faixa, nil
}

// cabe diz se entra mais um espectador, sem contar a conexao velha dele, que vai sair. É chamada com s.mu tomado.
func (l *live) cabe(quem identidade) error {
	n := 1
	for _, e := range l.espectadores() {
		if !e.mesma(quem) {
			n++
		}
	}
	return l.s.cabe(l.conta, n)
}

// poe confere os limites e põe o espectador na lista, no lugar das conexoes antigas do mesmo amigo.
func (l *live) poe(e *espectador) error {
	l.s.mu.Lock()
	if !slices.Contains(l.s.todas(), l) {
		l.s.mu.Unlock()
		return errSemLive
	}
	if err := l.cabe(e.identidade); err != nil {
		l.s.mu.Unlock()
		return err
	}
	var fica, sai []*espectador
	for _, x := range l.espectadores() {
		if x.mesma(e.identidade) {
			sai = append(sai, x)
		} else {
			fica = append(fica, x)
		}
	}
	nova := append(fica, e)
	l.lista.Store(&nova)
	if len(sai) > 0 {
		l.s.avisaTetos()
	}
	l.s.mu.Unlock()
	for _, x := range sai {
		_ = x.pc.Close()
		l.despede(x, saiuTrocado)
	}
	return nil
}

func (l *live) tira(e *espectador, motivo string) {
	l.s.mu.Lock()
	lista := l.espectadores()
	i := slices.Index(lista, e)
	if i >= 0 {
		nova := slices.Delete(slices.Clone(lista), i, i+1)
		l.lista.Store(&nova)
		l.s.avisaTetos()
	}
	l.s.mu.Unlock()
	_ = e.pc.Close()
	if i >= 0 {
		l.despede(e, motivo)
	}
}

// despede registra a saida. O que nao tiver um motivo proprio e, para quem transmite, uma conexao que caiu.
func (l *live) despede(e *espectador, motivo string) {
	l.diz("espectador %.6s saiu: %s", e.id, motivo)
	if motivo != saiuTirado && motivo != saiuTrocado && motivo != saiuFraca {
		motivo = saiuCaiu
	}
	if e.amigo != "" {
		l.avisa("amigoSaiu", "amigo", e.amigo, "motivo", motivo)
	}
}

// recebe lê uma faixa de quem transmite e repassa pacote por pacote, sem esperar o quadro inteiro.
func (l *live) recebe(ent *entradaRTC, faixa *webrtc.TrackRemote, receptor *webrtc.RTPReceiver) {
	video := faixa.Kind() == webrtc.RTPCodecTypeVideo
	if video {
		ent.ssrc.Store(uint32(faixa.SSRC()))
		l.avisaTeto()
	}
	go func() { // sem esta leitura o Pion não vê os relatórios de quem transmite, e o navegador fica sem o RTT
		lixo := make([]byte, 1500)
		for {
			if _, _, err := receptor.Read(lixo); err != nil {
				return
			}
		}
	}()

	buf := make([]byte, 1600)
	var p rtp.Packet
	for {
		n, extra, err := faixa.Read(buf)
		if errors.Is(err, webrtc.ErrCodecNotFound) {
			continue // um pacote de um codec que não foi combinado: só ele se perde. Qualquer outro erro é o fim da faixa
		}
		if err != nil {
			return
		}
		if p.Unmarshal(buf[:n]) != nil {
			continue
		}
		l.repassa(&p, video, extra.Get(webrtc.AttributeRtxSsrc) != nil, n)
	}
}

// repassa manda um pacote a todos os que assistem. Cada faixa tem uma goroutine so que chama.
func (l *live) repassa(p *rtp.Packet, video, reenviado bool, bytes int) {
	l.entrada.soma(bytes)
	if video && !l.seq.novo(p.SequenceNumber, reenviado) {
		return
	}
	// Cabeçalho novo só com o que interessa. As extensões de origem ficam de fora: os números delas foram combinados
	// com quem transmite, e para quem assiste podem querer dizer outra coisa. O número de sequência é o original, e
	// por isso um pacote recuperado entra no lugar certo.
	sai := rtp.Packet{
		Header: rtp.Header{
			Version: 2, Marker: p.Marker, SequenceNumber: p.SequenceNumber, Timestamp: p.Timestamp,
		},
		Payload: p.Payload,
	}
	for _, e := range l.espectadores() {
		if e.conectado.Load() {
			e.manda(&sai, video)
		}
	}
}

func (e *espectador) manda(p *rtp.Packet, video bool) {
	faixa := e.audio
	if video {
		faixa = e.video
	}
	if faixa == nil {
		return
	}
	if err := faixa.WriteRTP(p); err != nil {
		e.saida.erros.Add(1)
		return
	}
	e.saida.soma(p.MarshalSize())
}

// pedeQuadroCompleto pede a quem transmite, no máximo uma vez por segundo. Um pedido que chega antes da hora não é
// descartado, fica para o fim do intervalo: senão quem acabou de entrar esperaria até insistir.
func (l *live) pedeQuadroCompleto() {
	l.pliMu.Lock()
	defer l.pliMu.Unlock()
	if l.pliAgendado {
		return
	}
	falta := intervaloPLI - time.Since(l.pliUltimo)
	if falta <= 0 {
		l.mandaPLI()
		return
	}
	l.pliAgendado = true
	time.AfterFunc(falta, func() {
		l.pliMu.Lock()
		defer l.pliMu.Unlock()
		l.pliAgendado = false
		l.mandaPLI()
	})
}

// mandaPLI é chamada com pliMu tomado.
func (l *live) mandaPLI() {
	if l.ent.pedeQuadro() {
		l.pliUltimo = time.Now()
		l.plis.Add(1)
	}
}

// avisaTeto diz a quem transmite quanto pode mandar. É o que mantém o total dentro do limite do Wi-Fi quando entra mais
// um, sem renegociar nada.
func (l *live) avisaTeto() { l.ent.teto(l.tetoMbps() * 1e6) }

// avisaTetos é para quando muda quem assiste ou quem está no ar: a parte de cada live depende de todas.
func (s *servidor) avisaTetos() {
	for _, l := range s.todas() {
		l.avisaTeto()
	}
}

// mede chama segundo (banda.go) enquanto a live durar.
func (l *live) mede() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	antes := time.Now()
	for {
		select {
		case <-l.fim:
			return
		case agora := <-t.C:
			l.segundo(agora, agora.Sub(antes))
			antes = agora
		}
	}
}
