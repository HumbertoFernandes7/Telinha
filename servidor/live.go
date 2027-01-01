// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"log"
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
)

var (
	errOcupado  = errors.New("já tem uma live no ar")
	errSemLive  = errors.New("nenhuma live no ar")
	errLotado   = errors.New("limite de espectadores atingido")
	errSemBanda = errors.New("o total de Mbps não comporta mais um espectador")
	errCodec    = errors.New("este espectador não aceita o codec da live")
)

type servidor struct {
	cfg config
	mux *ice.UniversalUDPMuxDefault

	mu   sync.Mutex // troca da live e entrada/saída de espectador
	live *live
}

// live é uma transmissão no ar: uma entrada e N saídas.
type live struct {
	s      *servidor
	id     string
	pc     *webrtc.PeerConnection
	video  formato
	audio  *formato
	inicio time.Time

	// A lista é trocada inteira a cada entrada e saída (com s.mu): o repasse lê sem trava, a cada pacote.
	lista atomic.Pointer[[]*espectador]

	ssrcVideo atomic.Uint32
	entrada   taxa
	seq       sequencia // do vídeo
	fim       chan struct{}
	encerrar  sync.Once

	pliMu       sync.Mutex
	pliUltimo   time.Time
	pliAgendado bool
	plis        atomic.Uint64
}

type espectador struct {
	id           string
	pc           *webrtc.PeerConnection
	video, audio *webrtc.TrackLocalStaticRTP // audio == nil: live sem som, ou ele não pediu
	inicio       time.Time
	conectado    atomic.Bool
	saida        taxa
	medida       medida
}

func novoID() string { return strings.ToLower(rand.Text()) }

func (l *live) espectadores() []*espectador { return *l.lista.Load() }

// tetoMbps é quanto quem transmite pode mandar: o total do servidor dividido por quem assiste, sem passar do teto da live.
func (l *live) tetoMbps() float64 {
	return min(l.s.cfg.liveMbps, l.s.cfg.totalMbps/float64(max(1, len(l.espectadores()))))
}

// transmite põe uma live no ar e devolve a resposta SDP.
func (s *servidor) transmite(oferta string) (id, resposta string, err error) {
	oferta, video, audio, err := filtraOferta(oferta, repassavel)
	if err != nil {
		return "", "", err
	}
	l := &live{s: s, id: novoID(), video: video, audio: audio, inicio: time.Now(), fim: make(chan struct{})}
	l.lista.Store(&[]*espectador{})

	// a vaga é tomada antes da negociação: duas ofertas ao mesmo tempo não viram duas lives
	s.mu.Lock()
	if s.live != nil {
		s.mu.Unlock()
		return "", "", errOcupado
	}
	if l.pc, err = s.novaConexao(true, video, audio); err != nil {
		s.mu.Unlock()
		return "", "", err
	}
	s.live = l
	s.mu.Unlock()
	defer func() {
		if err != nil {
			l.encerra("a negociação falhou")
		}
	}()

	l.pc.OnTrack(l.recebe)
	l.pc.OnConnectionStateChange(func(e webrtc.PeerConnectionState) {
		if e == webrtc.PeerConnectionStateFailed || e == webrtc.PeerConnectionStateClosed {
			l.encerra("quem transmite saiu")
		}
	})
	time.AfterFunc(prazoConectar, func() {
		if l.pc.ConnectionState() != webrtc.PeerConnectionStateConnected && l.entrada.pacotes.Load() == 0 {
			l.encerra("quem transmite não conectou")
		}
	})
	if resposta, err = s.responde(l.pc, oferta); err != nil {
		return "", "", err
	}
	// sem isto o WebRTC começa em 300 kbps e leva vários segundos para chegar na qualidade cheia
	teto := l.tetoMbps() * 1000
	resposta = somaFmtp(resposta, video.pt, fmt.Sprintf("x-google-start-bitrate=%.0f", teto/2), fmt.Sprintf("x-google-max-bitrate=%.0f", teto))
	if audio != nil {
		resposta = somaFmtp(resposta, audio.pt, "stereo=1", "sprop-stereo=1", "maxaveragebitrate=192000")
	}
	go l.mede()
	log.Printf("live no ar: %s (%s)", video.nome, video.fmtp)
	return l.id, resposta, nil
}

// encerra derruba a live e todos os espectadores. Pode ser chamada mais de uma vez.
func (l *live) encerra(motivo string) {
	l.encerrar.Do(func() {
		l.s.mu.Lock()
		if l.s.live == l {
			l.s.live = nil
		}
		todos := l.espectadores()
		l.lista.Store(&[]*espectador{})
		l.s.mu.Unlock()
		close(l.fim)
		_ = l.pc.Close()
		for _, e := range todos {
			_ = e.pc.Close()
		}
		log.Printf("live encerrada: %s", motivo)
	})
}

// assiste põe mais um espectador na live e devolve a resposta SDP.
func (s *servidor) assiste(oferta string) (id, resposta string, err error) {
	s.mu.Lock()
	l := s.live
	if l == nil {
		err = errSemLive
	} else {
		err = l.cabe() // de novo em poe: aqui é só para não montar uma conexão à toa
	}
	s.mu.Unlock()
	if err != nil {
		return "", "", err
	}
	oferta, video, audio, err := filtraOferta(oferta, func(f formato) bool { return mesmoFormato(l.video, f) })
	if errors.Is(err, errSemVideo) {
		return "", "", fmt.Errorf("%w (%s)", errCodec, l.video.nome)
	} else if err != nil {
		return "", "", err
	}
	if l.audio == nil {
		audio = nil
	}

	e := &espectador{id: novoID(), inicio: time.Now()}
	if e.pc, err = s.novaConexao(false, video, audio); err != nil {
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
				log.Printf("espectador %.6s conectado", e.id)
				l.pedeQuadroCompleto()
			}
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			l.tira(e, "a conexão caiu")
		}
	})

	if err = l.poe(e); err != nil {
		return "", "", err
	}
	time.AfterFunc(prazoConectar, func() {
		if !e.conectado.Load() {
			l.tira(e, "não conectou")
		}
	})
	resposta, err = s.responde(e.pc, oferta)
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

// cabe diz se entra mais um espectador. É chamada com s.mu tomado.
func (l *live) cabe() error {
	n := len(l.espectadores())
	if n >= l.s.cfg.maxEspectadores {
		return errLotado
	}
	if l.s.cfg.totalMbps/float64(n+1) < pisoMbps {
		return errSemBanda
	}
	return nil
}

// poe confere os limites e põe o espectador na lista.
func (l *live) poe(e *espectador) error {
	l.s.mu.Lock()
	defer l.s.mu.Unlock()
	if l.s.live != l {
		return errSemLive
	}
	if err := l.cabe(); err != nil {
		return err
	}
	nova := append(slices.Clone(l.espectadores()), e)
	l.lista.Store(&nova)
	l.avisaTeto()
	return nil
}

func (l *live) tira(e *espectador, motivo string) {
	l.s.mu.Lock()
	lista := l.espectadores()
	i := slices.Index(lista, e)
	if i >= 0 {
		nova := slices.Delete(slices.Clone(lista), i, i+1)
		l.lista.Store(&nova)
		l.avisaTeto()
	}
	l.s.mu.Unlock()
	_ = e.pc.Close()
	if i >= 0 {
		log.Printf("espectador %.6s saiu: %s", e.id, motivo)
	}
}

// recebe lê uma faixa de quem transmite e repassa pacote por pacote, sem esperar o quadro inteiro.
func (l *live) recebe(faixa *webrtc.TrackRemote, receptor *webrtc.RTPReceiver) {
	video := faixa.Kind() == webrtc.RTPCodecTypeVideo
	if video {
		l.ssrcVideo.Store(uint32(faixa.SSRC()))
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
		l.entrada.soma(n)
		if video && !l.seq.novo(p.SequenceNumber, extra.Get(webrtc.AttributeRtxSsrc) != nil) {
			continue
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

// pedeQuadroCompleto manda um PLI a quem transmite, no máximo um por segundo. Um pedido que chega antes da hora não é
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
	ssrc := l.ssrcVideo.Load()
	if ssrc == 0 {
		return // o vídeo ainda não começou, e ele começa por um quadro completo
	}
	l.pliUltimo = time.Now()
	if l.pc.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: ssrc}}) == nil {
		l.plis.Add(1)
	}
}

// avisaTeto diz a quem transmite quanto pode mandar (REMB). É o que mantém o total dentro do limite do Wi-Fi quando
// entra mais um, sem renegociar nada.
func (l *live) avisaTeto() {
	if ssrc := l.ssrcVideo.Load(); ssrc != 0 {
		_ = l.pc.WriteRTCP([]rtcp.Packet{&rtcp.ReceiverEstimatedMaximumBitrate{
			Bitrate: float32(l.tetoMbps() * 1e6), SSRCs: []uint32{ssrc},
		}})
	}
}

// mede fecha a conta de Mbps a cada segundo e repete o teto, que pode ter se perdido no caminho.
func (l *live) mede() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	antes := time.Now()
	for {
		select {
		case <-l.fim:
			return
		case agora := <-t.C:
			passou := agora.Sub(antes)
			antes = agora
			l.entrada.fecha(passou)
			for _, e := range l.espectadores() {
				e.saida.fecha(passou)
			}
			l.avisaTeto()
		}
	}
}
