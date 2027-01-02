// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/stun/v4"
	"github.com/pion/webrtc/v4"
)

// Os testes usam o servidor de verdade (HTTP, ICE, DTLS e SRTP) em 127.0.0.1, com pares Pion no lugar dos navegadores.
// O que eles NÃO pegam é incompatibilidade com o Chromium: para isso existe a página de teste.

const (
	tokenTeste = "token-so-dos-testes-0123456789"
	h265       = "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST" // o que a RTX 3070 anuncia no Chromium
	h265Recebe = "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST"
)

var (
	quadroCompleto = []byte("quadro completo")
	codecsTeste    = map[string]webrtc.RTPCodecCapability{
		"H265":  {MimeType: webrtc.MimeTypeH265, ClockRate: 90000, SDPFmtpLine: h265},
		"H264":  {MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032"},
		"AV1":   {MimeType: webrtc.MimeTypeAV1, ClockRate: 90000, SDPFmtpLine: "level-idx=5;profile=0;tier=0"},
		"opus":  {MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1"},
		"H265r": {MimeType: webrtc.MimeTypeH265, ClockRate: 90000, SDPFmtpLine: h265Recebe},
	}
)

// noAr é a primeira live no ar, de quem for, ou nil.
func (s *servidor) noAr() *live {
	s.mu.Lock()
	defer s.mu.Unlock()
	if v := s.todas(); len(v) > 0 {
		return v[0]
	}
	return nil
}

// noEstado é a primeira live do /estado, ou nil.
func noEstado(s *servidor) *estadoLive {
	if v := s.estado().Lives; len(v) > 0 {
		return &v[0]
	}
	return nil
}

func sobe(t *testing.T, muda func(*config)) (*servidor, string) {
	t.Helper()
	c := config{ip: net.IPv4(127, 0, 0, 1).To4(), token: sha256.Sum256([]byte(tokenTeste)), maxEspectadores: 5, totalMbps: 45, liveMbps: 20, modoTeste: true}
	if muda != nil {
		muda(&c)
	}
	mux, desvio, err := abreMux(c.ip, 0)
	if err != nil {
		t.Fatal(err)
	}
	s := &servidor{cfg: c, mux: mux, desvio: desvio}
	web := httptest.NewServer(s.rotas())
	t.Cleanup(func() {
		s.encerra("fim do teste")
		web.Close()
		_ = mux.Close()
	})
	return s, web.URL
}

type ajuste func(*webrtc.SettingEngine, *interceptor.Registry)

// par é um navegador de mentira: os mesmos codecs, RTX e retornos, sem nenhum interceptador (o teste decide o que mandar).
func par(t *testing.T, muda []ajuste, codecs ...string) *webrtc.PeerConnection {
	t.Helper()
	m := &webrtc.MediaEngine{}
	for i, nome := range codecs {
		c, tipo, pt := codecsTeste[nome], webrtc.RTPCodecTypeVideo, webrtc.PayloadType(100+2*i)
		if nome == "opus" {
			tipo = webrtc.RTPCodecTypeAudio
		} else {
			c.RTCPFeedback = []webrtc.RTCPFeedback{{Type: "nack"}, {Type: "nack", Parameter: "pli"}, {Type: "goog-remb"}}
			rtx := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeRTX, ClockRate: 90000, SDPFmtpLine: fmt.Sprintf("apt=%d", pt)}
			if err := m.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: rtx, PayloadType: pt + 1}, tipo); err != nil {
				t.Fatal(err)
			}
		}
		if err := m.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: c, PayloadType: pt}, tipo); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: "urn:3gpp:video-orientation"}, webrtc.RTPCodecTypeVideo); err != nil {
		t.Fatal(err)
	}
	var aj webrtc.SettingEngine
	aj.SetIncludeLoopbackCandidate(true)
	aj.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	aj.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	aj.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	// Como o Chrome (conferido nele). Com os 64 do Pion, o pacote que volta tarde para o servidor so entraria aqui pelo RTX, que
	// tem limite.
	aj.SetSRTPReplayProtectionWindow(1024)
	reg := &interceptor.Registry{}
	for _, f := range muda {
		f(&aj, reg)
	}
	pc, err := webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(reg), webrtc.WithSettingEngine(aj)).
		NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return pc
}

func pede(t *testing.T, metodo, url, token, corpo string) (int, string, http.Header) {
	t.Helper()
	req, err := http.NewRequest(metodo, url, strings.NewReader(corpo))
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if corpo != "" {
		req.Header.Set("Content-Type", "application/sdp")
	}
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return r.StatusCode, string(b), r.Header
}

// negocia faz a oferta do par e aplica a resposta. Devolve o código HTTP, a resposta (ou o erro) e o endereço para encerrar.
func negocia(t *testing.T, pc *webrtc.PeerConnection, url string) (int, string, string) {
	t.Helper()
	oferta, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pronto := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(oferta); err != nil {
		t.Fatal(err)
	}
	<-pronto
	codigo, corpo, h := pede(t, "POST", url, tokenTeste, pc.LocalDescription().SDP)
	if codigo == http.StatusCreated {
		if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: corpo}); err != nil {
			t.Fatal(err)
		}
	}
	return codigo, corpo, h.Get("Location")
}

type transmissor struct {
	pc       *webrtc.PeerConnection
	resposta string
	local    string
	plis     atomic.Int64
	remb     atomic.Uint64 // último teto recebido, em bps
	mu       sync.Mutex
	horaPLI  []time.Time
	cobrados map[uint16]int // quantas vezes o servidor cobrou cada pacote
}

// transmite manda um pacote de vídeo a cada `passo`. A cada PLI, o pacote seguinte é um "quadro completo".
func transmite(t *testing.T, url, codec string, passo time.Duration, muda ...ajuste) *transmissor {
	t.Helper()
	x := &transmissor{pc: par(t, muda, codec, "opus"), cobrados: map[uint16]int{}}
	video, _ := webrtc.NewTrackLocalStaticRTP(codecsTeste[codec], "video", "tela")
	audio, _ := webrtc.NewTrackLocalStaticRTP(codecsTeste["opus"], "audio", "tela")
	envio, err := x.pc.AddTrack(video)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := x.pc.AddTrack(audio); err != nil {
		t.Fatal(err)
	}
	var codigo int
	if codigo, x.resposta, x.local = negocia(t, x.pc, url+"/whip"); codigo != http.StatusCreated {
		t.Fatalf("whip: %d %s", codigo, x.resposta)
	}
	var completo atomic.Bool
	completo.Store(true)
	go func() {
		for {
			pacotes, _, err := envio.ReadRTCP()
			if err != nil {
				return
			}
			for _, p := range pacotes {
				switch p := p.(type) {
				case *rtcp.PictureLossIndication:
					x.mu.Lock()
					x.horaPLI = append(x.horaPLI, time.Now())
					x.mu.Unlock()
					x.plis.Add(1)
					completo.Store(true)
				case *rtcp.TransportLayerNack:
					x.mu.Lock()
					for i := range p.Nacks {
						for _, seq := range p.Nacks[i].PacketList() {
							x.cobrados[seq]++
						}
					}
					x.mu.Unlock()
				case *rtcp.ReceiverEstimatedMaximumBitrate:
					x.remb.Store(uint64(p.Bitrate))
				}
			}
		}
	}()
	fim := make(chan struct{})
	t.Cleanup(func() { close(fim) })
	go func() {
		relogio := time.NewTicker(passo)
		defer relogio.Stop()
		for n := uint32(0); ; n++ {
			select {
			case <-fim:
				return
			case <-relogio.C:
			}
			if x.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
				n--
				continue
			}
			carga := binary.BigEndian.AppendUint32(nil, n)
			if completo.Swap(false) {
				carga = append(carga, quadroCompleto...)
			}
			p := &rtp.Packet{Header: rtp.Header{Version: 2, Marker: true, SequenceNumber: uint16(n + 65000), Timestamp: n * 1500}, Payload: carga}
			_ = p.SetExtension(3, []byte{1}) // uma extensão de quem transmite, que não pode chegar em quem assiste
			_ = video.WriteRTP(p)
			if n%4 == 0 {
				_ = audio.WriteRTP(&rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: uint16(n / 4), Timestamp: n * 240}, Payload: []byte("som")})
			}
		}
	}()
	return x
}

// cabo é a rede de um par, que o teste pode estragar.
type cabo struct {
	net.PacketConn
	cortado  atomic.Bool // nada mais sai, e ninguém é avisado
	perdendo atomic.Bool // um em cada 20 pacotes de vídeo não sai; o reenvio dele (RTX, outro PT) sai
	perdidos atomic.Int64
}

func (c *cabo) WriteTo(b []byte, para net.Addr) (int, error) {
	const ptVideo = 100 // o primeiro codec de par(); o cabeçalho RTP vai aberto mesmo no SRTP
	video := len(b) > 12 && b[0]>>6 == 2 && b[1]&0x7f == ptVideo
	if perde := video && c.perdendo.Load() && binary.BigEndian.Uint16(b[2:])%20 == 7; perde {
		c.perdidos.Add(1)
		return len(b), nil
	}
	if c.cortado.Load() {
		return len(b), nil
	}
	return c.PacketConn.WriteTo(b, para)
}

func novoCabo(t *testing.T) (*cabo, ajuste) {
	t.Helper()
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	fio := &cabo{PacketConn: c}
	mux := webrtc.NewICEUDPMux(nil, fio)
	t.Cleanup(func() { _ = mux.Close() })
	return fio, func(aj *webrtc.SettingEngine, _ *interceptor.Registry) { aj.SetICEUDPMux(mux) }
}

type assistente struct {
	pc              *webrtc.PeerConnection
	local, resposta string
	envio           *webrtc.RTPReceiver
	video, audio    atomic.Int64
	completos       atomic.Int64
	erro            atomic.Pointer[string]
	ssrc            atomic.Uint32
	mu              sync.Mutex
	vistos          map[uint16]int // quantas vezes cada pacote chegou
}

func assiste(t *testing.T, url string, codecs ...string) (*assistente, int, string) {
	t.Helper()
	a := &assistente{pc: par(t, nil, codecs...), vistos: map[uint16]int{}}
	for _, tipo := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo, webrtc.RTPCodecTypeAudio} {
		if _, err := a.pc.AddTransceiverFromKind(tipo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			t.Fatal(err)
		}
	}
	a.pc.OnTrack(func(f *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if f.Kind() == webrtc.RTPCodecTypeVideo {
			a.ssrc.Store(uint32(f.SSRC()))
		}
		for {
			p, _, err := f.ReadRTP()
			if err != nil {
				return
			}
			if f.Kind() == webrtc.RTPCodecTypeAudio {
				a.audio.Add(1)
				continue
			}
			if n := binary.BigEndian.Uint32(p.Payload); p.Extension || p.SequenceNumber != uint16(n+65000) || p.Timestamp != n*1500 || !p.Marker {
				m := fmt.Sprintf("pacote %d chegou mudado: %+v", n, p.Header)
				a.erro.Store(&m)
			}
			if bytes.HasSuffix(p.Payload, quadroCompleto) {
				a.completos.Add(1)
			}
			a.mu.Lock()
			a.vistos[p.SequenceNumber]++
			a.mu.Unlock()
			a.video.Add(1)
		}
	})
	codigo, resposta, local := negocia(t, a.pc, url+"/whep")
	a.local, a.resposta = local, resposta
	return a, codigo, resposta
}

func (a *assistente) manda(t *testing.T, p rtcp.Packet) {
	t.Helper()
	if err := a.pc.WriteRTCP([]rtcp.Packet{p}); err != nil {
		t.Fatal(err)
	}
}

func espera(t *testing.T, oque string, prazo time.Duration, ok func() bool) {
	t.Helper()
	for fim := time.Now().Add(prazo); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(fim) {
			t.Fatalf("não aconteceu em %v: %s", prazo, oque)
		}
	}
}

func TestRepassa(t *testing.T) {
	for _, codec := range []string{"H265", "H264", "AV1"} {
		t.Run(codec, func(t *testing.T) {
			s, url := sobe(t, nil)
			x := transmite(t, url, codec, 5*time.Millisecond)
			quer := codecsTeste[codec].SDPFmtpLine
			if !strings.Contains(x.resposta, quer+";x-google-start-bitrate=10000;x-google-max-bitrate=20000") {
				t.Errorf("a resposta não devolveu os parâmetros da oferta (%s):\n%s", quer, x.resposta)
			}
			// quem assiste anuncia outro nível de H.265, e outros codecs antes: tem que sair o da live
			lista := []string{"AV1", "H264", "H265r", "opus"}
			a, codigo, corpo := assiste(t, url, lista...)
			b, _, _ := assiste(t, url, lista...)
			if codigo != http.StatusCreated {
				t.Fatalf("whep: %d %s", codigo, corpo)
			}
			if n := strings.Count(corpo, "a=rtpmap:") - strings.Count(corpo, "rtx/90000"); n != 2 || !strings.Contains(corpo, " "+codec+"/90000") {
				t.Errorf("a resposta devia ter só %s e Opus:\n%s", codec, corpo)
			}
			espera(t, "vídeo e som nos dois", 10*time.Second, func() bool {
				return min(a.video.Load(), b.video.Load()) > 100 && min(a.audio.Load(), b.audio.Load()) > 20
			})
			for _, e := range []*assistente{a, b} {
				if m := e.erro.Load(); m != nil {
					t.Error(*m)
				}
			}
			// O quadro completo vai num pacote só, que um PC ocupado pode perder: quem não o viu pede, como o Chromium. Que o
			// servidor pede sozinho para quem entra, e não esquece o pedido, é com TestEntraNoMeio e TestPLILimitado.
			espera(t, "quadro completo nos dois", 10*time.Second, func() bool {
				for _, e := range []*assistente{a, b} {
					if e.completos.Load() == 0 {
						e.manda(t, &rtcp.PictureLossIndication{MediaSSRC: e.ssrc.Load()})
					}
				}
				time.Sleep(200 * time.Millisecond)
				return min(a.completos.Load(), b.completos.Load()) > 0
			})
			espera(t, "estado com os dois medidos", 5*time.Second, func() bool {
				l := noEstado(s)
				return l != nil && len(l.Espectadores) == 2 && l.EntradaMbps > 0 && l.Espectadores[0].Mbps > 0 && l.Espectadores[1].Rota == "host→host"
			})
		})
	}
}

func TestPLILimitado(t *testing.T) {
	s, url := sobe(t, nil)
	x := transmite(t, url, "H265", 5*time.Millisecond)
	l := s.noAr()
	a, _, _ := assiste(t, url, "H265r", "opus")
	b, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "vídeo nos dois", 10*time.Second, func() bool { return min(a.video.Load(), b.video.Load()) > 10 })

	antes := x.plis.Load()
	inicio := time.Now()
	for time.Since(inicio) < 2500*time.Millisecond { // todo mundo pedindo ao mesmo tempo; o limite de cada um vem antes (podeQuadro)
		l.pedeQuadroCompleto()
		time.Sleep(20 * time.Millisecond)
	}
	ultimo := x.plis.Load()
	// 2,5 s: no máximo 3 no meio e 1 já agendado
	if n := ultimo - antes; n < 2 || n > 4 {
		t.Errorf("%d PLIs em 2,5 s, esperado de 2 a 4", n)
	}
	// o pedido que chegou dentro do intervalo não se perde: sai no fim dele
	espera(t, "o pedido agendado", 2*time.Second, func() bool { return x.plis.Load() > ultimo })
	x.mu.Lock()
	defer x.mu.Unlock()
	for i := 1; i < len(x.horaPLI); i++ {
		if d := x.horaPLI[i].Sub(x.horaPLI[i-1]); d < 900*time.Millisecond {
			t.Errorf("dois PLIs com %v de intervalo", d)
		}
	}
}

func TestEntraNoMeio(t *testing.T) {
	_, url := sobe(t, nil)
	x := transmite(t, url, "H265", 5*time.Millisecond)
	a, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "o primeiro assistindo", 10*time.Second, func() bool { return a.video.Load() > 200 })
	time.Sleep(intervaloPLI)
	antes := x.plis.Load()
	b, _, _ := assiste(t, url, "H265r", "opus") // não manda PLI nenhum: quem pede é o servidor
	espera(t, "quadro completo para quem entrou no meio", 3*time.Second, func() bool { return b.completos.Load() > 0 })
	if x.plis.Load() == antes {
		t.Error("quem transmite não recebeu o pedido")
	}
}

func TestReenvia(t *testing.T) {
	_, url := sobe(t, nil)
	transmite(t, url, "H265", 500*time.Microsecond)
	a, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "um estoque maior que o padrão do Pion", 30*time.Second, func() bool { return a.video.Load() > 3000 })
	a.mu.Lock()
	var maior uint16
	for s := range a.vistos {
		if int16(s-maior) > 0 || maior == 0 {
			maior = s
		}
	}
	a.mu.Unlock()
	pedido := maior - 2500 // ainda no estoque de 4096, já fora do de 1024
	a.manda(t, &rtcp.TransportLayerNack{MediaSSRC: a.ssrc.Load(), Nacks: []rtcp.NackPair{{PacketID: pedido}}})
	espera(t, "o reenvio", 3*time.Second, func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.vistos[pedido] == 2
	})
}

// O que se perde entre quem transmite e o servidor volta pelo RTX e chega uma vez só a quem assiste, mesmo cobrado (e
// reenviado) mais de uma vez.
func TestPerdaNaEntrada(t *testing.T) {
	s, url := sobe(t, nil)
	fio, noCabo := novoCabo(t)
	reenvia, err := nack.NewResponderInterceptor()
	if err != nil {
		t.Fatal(err)
	}
	x := transmite(t, url, "H265", 5*time.Millisecond, noCabo, func(_ *webrtc.SettingEngine, r *interceptor.Registry) { r.Add(reenvia) })
	a, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "vídeo", 10*time.Second, func() bool { return a.video.Load() > 50 })
	antes := a.video.Load()
	fio.perdendo.Store(true)
	espera(t, "400 pacotes com perda", 10*time.Second, func() bool { return a.video.Load() > antes+400 })
	fio.perdendo.Store(false)
	time.Sleep((cobrancasMax + 7) * cobraNack) // as últimas cobranças, com folga para aparecerem as que não deviam existir

	perdidos := fio.perdidos.Load()
	x.mu.Lock()
	if perdidos < 15 || int64(len(x.cobrados)) != perdidos {
		t.Errorf("%d pacotes perdidos, %d cobrados", perdidos, len(x.cobrados))
	}
	for seq, vezes := range x.cobrados {
		if vezes > cobrancasMax {
			t.Errorf("o pacote %d foi cobrado %d vezes, o limite é %d", seq, vezes, cobrancasMax)
		}
	}
	x.mu.Unlock()

	a.mu.Lock()
	defer a.mu.Unlock()
	var menor, maior uint16
	primeiro := true
	for seq, vezes := range a.vistos {
		if vezes != 1 {
			t.Errorf("o pacote %d chegou %d vezes", seq, vezes)
		}
		if primeiro || int16(seq-menor) < 0 {
			menor = seq
		}
		if primeiro || int16(seq-maior) > 0 {
			maior = seq
		}
		primeiro = false
	}
	if faltam := int(maior-menor) + 1 - len(a.vistos); faltam != 0 {
		t.Errorf("faltaram %d pacotes em quem assiste", faltam)
	}
	if l := noEstado(s); l.Perdidos != 0 || l.Recuperados != perdidos {
		t.Errorf("/estado: %d perdidos e %d recuperados, esperado 0 e %d", l.Perdidos, l.Recuperados, perdidos)
	}
}

// trocaPT faz um pacote de vídeo sair com um PT que ninguém combinou.
type trocaPT struct {
	interceptor.NoOp
	proximo atomic.Bool
}

func (i *trocaPT) NewInterceptor(string) (interceptor.Interceptor, error) { return i, nil }

func (i *trocaPT) BindLocalStream(info *interceptor.StreamInfo, w interceptor.RTPWriter) interceptor.RTPWriter {
	return interceptor.RTPWriterFunc(func(h *rtp.Header, b []byte, a interceptor.Attributes) (int, error) {
		if strings.HasPrefix(info.MimeType, "video/") && i.proximo.CompareAndSwap(true, false) {
			h.PayloadType = 99
		}
		return w.Write(h, b, a)
	})
}

// Um pacote de um codec que não foi combinado se perde sozinho, sem levar a live junto.
func TestPacoteDeOutroCodec(t *testing.T) {
	_, url := sobe(t, nil)
	troca := &trocaPT{}
	transmite(t, url, "H265", 5*time.Millisecond, func(_ *webrtc.SettingEngine, r *interceptor.Registry) { r.Add(troca) })
	a, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "vídeo", 10*time.Second, func() bool { return a.video.Load() > 20 })
	troca.proximo.Store(true)
	espera(t, "o pacote estranho sair", time.Second, func() bool { return !troca.proximo.Load() })
	antes := a.video.Load()
	espera(t, "o vídeo continuar", 3*time.Second, func() bool { return a.video.Load() > antes+100 })
}

// stunFalso responde sempre o mesmo endereço público e guarda de onde veio a pergunta.
func stunFalso(t *testing.T, publico *net.UDPAddr) (string, *atomic.Pointer[string]) {
	t.Helper()
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	var origem atomic.Pointer[string]
	go func() {
		buf := make([]byte, 1500)
		for {
			n, de, err := c.ReadFrom(buf)
			if err != nil {
				return
			}
			pergunta := &stun.Message{Raw: buf[:n]}
			if pergunta.Decode() != nil {
				continue
			}
			quem := de.String()
			origem.Store(&quem)
			if r, err := stun.Build(pergunta, stun.BindingSuccess, &stun.XORMappedAddress{IP: publico.IP, Port: publico.Port}, stun.Fingerprint); err == nil {
				_, _ = c.WriteTo(r.Raw, de)
			}
		}
	}()
	return c.LocalAddr().String(), &origem
}

func TestSTUN(t *testing.T) {
	t.Run("ligado", func(t *testing.T) {
		endereco, origem := stunFalso(t, &net.UDPAddr{IP: net.IPv4(203, 0, 113, 7), Port: 40123})
		s, url := sobe(t, func(c *config) { c.stun = endereco })
		x := transmite(t, url, "H265", 5*time.Millisecond)
		a, _, _ := assiste(t, url, "H265r", "opus")
		local := s.mux.LocalAddr().(*net.UDPAddr)
		quer := fmt.Sprintf(" 203.0.113.7 40123 typ srflx raddr 127.0.0.1 rport %d\r\n", local.Port)
		for _, r := range []string{x.resposta, a.resposta} {
			if strings.Count(r, quer) != 1 || !strings.Contains(r, fmt.Sprintf(" 127.0.0.1 %d typ host", local.Port)) {
				t.Errorf("faltou o endereço público ou o da casa:\n%s", r)
			}
		}
		if q := origem.Load(); q == nil || *q != local.String() {
			t.Errorf("a pergunta ao STUN tem que sair pela porta do vídeo (%v): %v", local, q)
		}
		espera(t, "vídeo", 10*time.Second, func() bool { return a.video.Load() > 20 })
	})
	t.Run("fora do ar", func(t *testing.T) {
		mudo, err := net.ListenPacket("udp4", "127.0.0.1:0") // existe, mas não responde
		if err != nil {
			t.Fatal(err)
		}
		defer mudo.Close()
		_, url := sobe(t, func(c *config) { c.stun = mudo.LocalAddr().String() })
		x := transmite(t, url, "H265", 5*time.Millisecond)
		a, _, _ := assiste(t, url, "H265r", "opus")
		if strings.Contains(x.resposta, "srflx") {
			t.Errorf("endereço público inventado:\n%s", x.resposta)
		}
		espera(t, "a rede de casa continuar", 10*time.Second, func() bool { return a.video.Load() > 20 })
	})
}

func TestEspectadorSai(t *testing.T) {
	s, url := sobe(t, nil)
	transmite(t, url, "H265", 5*time.Millisecond)
	a, _, _ := assiste(t, url, "H265r", "opus")
	b, _, _ := assiste(t, url, "H265r", "opus")
	c, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "vídeo nos três", 10*time.Second, func() bool { return min(a.video.Load(), b.video.Load(), c.video.Load()) > 10 })
	if codigo, _, _ := pede(t, "DELETE", url+a.local, tokenTeste, ""); codigo != http.StatusOK {
		t.Errorf("sair pelo WHEP: %d", codigo)
	}
	if codigo, _, _ := pede(t, "DELETE", url+a.local, tokenTeste, ""); codigo != http.StatusNotFound {
		t.Errorf("sair duas vezes: %d", codigo)
	}
	_ = b.pc.Close() // fechou a aba
	espera(t, "sobrar só um", 3*time.Second, func() bool { return len(noEstado(s).Espectadores) == 1 })
	antes := c.video.Load()
	espera(t, "quem ficou continua recebendo", 3*time.Second, func() bool { return c.video.Load() > antes+50 })
}

func TestTransmissorCai(t *testing.T) {
	s, url := sobe(t, nil)
	x := transmite(t, url, "H265", 5*time.Millisecond)
	a, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "vídeo", 10*time.Second, func() bool { return a.video.Load() > 10 })
	_ = x.pc.Close()
	espera(t, "a live sumir", 3*time.Second, func() bool { return noEstado(s) == nil })
	espera(t, "quem assiste ser avisado", 3*time.Second, func() bool {
		e := a.pc.ConnectionState()
		return e == webrtc.PeerConnectionStateClosed || e == webrtc.PeerConnectionStateFailed
	})
	if _, codigo, _ := assiste(t, url, "H265r", "opus"); codigo != http.StatusNotFound {
		t.Errorf("assistir sem live: %d", codigo)
	}
	// a vaga fica livre para voltar
	transmite(t, url, "H265", 5*time.Millisecond)
	b, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "vídeo na live nova", 10*time.Second, func() bool { return b.video.Load() > 10 })
}

// O Wi-Fi de quem transmite caiu: quem percebe é o ICE, em 10 s, e todos são liberados.
func TestTransmissorSomeSemAvisar(t *testing.T) {
	if testing.Short() {
		t.Skip("leva ~11 s")
	}
	t.Parallel()
	s, url := sobe(t, nil)
	fio, noCabo := novoCabo(t)
	transmite(t, url, "H265", 5*time.Millisecond, noCabo)
	a, _, _ := assiste(t, url, "H265r", "opus")
	espera(t, "vídeo", 10*time.Second, func() bool { return a.video.Load() > 10 })
	fio.cortado.Store(true)
	inicio := time.Now()
	espera(t, "a live ser encerrada", 2*semContato+4*time.Second, func() bool { return noEstado(s) == nil })
	if d := time.Since(inicio); d < semContato {
		t.Errorf("encerrou em %v: um soluço do Wi-Fi não pode derrubar a live", d)
	}
	espera(t, "quem assiste ser avisado", 3*time.Second, func() bool {
		e := a.pc.ConnectionState()
		return e == webrtc.PeerConnectionStateClosed || e == webrtc.PeerConnectionStateFailed
	})
}

// Quem mandou a oferta e nunca conectou não segura a vaga.
func TestTransmissorNuncaConecta(t *testing.T) {
	if testing.Short() {
		t.Skip("leva ~10 s")
	}
	t.Parallel()
	s, url := sobe(t, nil)
	oferta, err := comVideo(t).CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if codigo, corpo, _ := pede(t, "POST", url+"/whip", tokenTeste, oferta.SDP); codigo != http.StatusCreated {
		t.Fatalf("whip: %d %s", codigo, corpo)
	}
	espera(t, "a vaga ser liberada", prazoConectar+3*time.Second, func() bool { return noEstado(s) == nil })
}

func TestTokenErrado(t *testing.T) {
	s, url := sobe(t, nil)
	for _, r := range []struct{ metodo, caminho string }{
		{"POST", "/whip"}, {"POST", "/whep"}, {"DELETE", "/whip/x"}, {"DELETE", "/whep/x"}, {"GET", "/estado"},
	} {
		for _, token := range []string{"", "errado", tokenTeste + "x", tokenTeste[1:]} {
			codigo, corpo, _ := pede(t, r.metodo, url+r.caminho, token, "v=0")
			if codigo != http.StatusUnauthorized || strings.Contains(corpo, tokenTeste) {
				t.Errorf("%s %s com o token %q: %d %q", r.metodo, r.caminho, token, codigo, corpo)
			}
		}
	}
	if noEstado(s) != nil {
		t.Error("entrou uma live sem token")
	}
	codigo, corpo, h := pede(t, "GET", url+"/", "", "")
	if codigo != http.StatusOK || !strings.Contains(corpo, "Telinha") || !strings.Contains(h.Get("Content-Security-Policy"), "default-src 'none'") {
		t.Errorf("a página devia abrir sem token: %d", codigo)
	}
	codigo, corpo, _ = pede(t, "GET", url+"/estado", tokenTeste, "")
	var e estado
	if err := json.Unmarshal([]byte(corpo), &e); codigo != http.StatusOK || err != nil || !strings.Contains(corpo, `"lives":[]`) || e.Lugares != 0 || e.Limites.TotalMbps != 45 {
		t.Errorf("/estado: %d %v %s", codigo, err, corpo)
	}
}

func TestLimites(t *testing.T) {
	_, url := sobe(t, func(c *config) { c.maxEspectadores = 3; c.totalMbps = 30 })
	x := transmite(t, url, "H265", 5*time.Millisecond)

	if codigo, _, _ := negocia(t, comVideo(t), url+"/whip"); codigo != http.StatusConflict {
		t.Errorf("segunda live: %d", codigo)
	}
	if _, codigo, corpo := assiste(t, url, "H264", "AV1", "opus"); codigo != http.StatusNotAcceptable {
		t.Errorf("sem o codec da live: %d %s", codigo, corpo)
	}
	// o teto de quem transmite cai conforme entra gente: 20, 13,6 e 9,1 (30 menos os cabeçalhos, dividido)
	for i, teto := range []uint64{20e6, 13_636_364, 9_090_909} {
		a, codigo, corpo := assiste(t, url, "H265r", "opus")
		if codigo != http.StatusCreated {
			t.Fatalf("espectador %d: %d %s", i+1, codigo, corpo)
		}
		espera(t, "vídeo", 10*time.Second, func() bool { return a.video.Load() > 10 })
		espera(t, fmt.Sprintf("teto de %d", teto), 3*time.Second, func() bool {
			v := x.remb.Load()
			return v > teto*99/100 && v <= teto
		})
	}
	if _, codigo, corpo := assiste(t, url, "H265r", "opus"); codigo != http.StatusServiceUnavailable || !strings.Contains(corpo, errLotado.Error()) {
		t.Errorf("quarto espectador: %d %s", codigo, corpo)
	}
	// lotado, a oferta nem é lida
	if codigo, corpo, _ := pede(t, "POST", url+"/whep", tokenTeste, "isto não é SDP"); codigo != http.StatusServiceUnavailable {
		t.Errorf("a lotação devia ser conferida primeiro: %d %s", codigo, corpo)
	}
}

func TestTotalDeMbps(t *testing.T) {
	// sem contar os cabeçalhos, caberiam três
	_, url := sobe(t, func(c *config) { c.totalMbps = 3*pisoMbps + 1 })
	transmite(t, url, "H265", 5*time.Millisecond)
	assiste(t, url, "H265r", "opus")
	assiste(t, url, "H265r", "opus")
	if _, codigo, corpo := assiste(t, url, "H265r", "opus"); codigo != http.StatusServiceUnavailable || !strings.Contains(corpo, errSemBanda.Error()) {
		t.Errorf("terceiro espectador: %d %s", codigo, corpo)
	}
}

func comVideo(t *testing.T) *webrtc.PeerConnection {
	pc := par(t, nil, "H265")
	video, _ := webrtc.NewTrackLocalStaticRTP(codecsTeste["H265"], "video", "tela")
	if _, err := pc.AddTrack(video); err != nil {
		t.Fatal(err)
	}
	return pc
}

func TestOfertaRuim(t *testing.T) {
	_, url := sobe(t, nil)
	for _, c := range []struct {
		corpo  string
		codigo int
	}{
		{"isto não é SDP", http.StatusBadRequest},
		{strings.Repeat("a", maxOferta+1), http.StatusRequestEntityTooLarge},
		{"v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n", http.StatusNotAcceptable},
		{ofertaChromium + strings.Repeat("a=candidate:1 1 udp 1 192.168.0.5 5000 typ host\r\n", maxCandidatos+1), http.StatusBadRequest},
	} {
		if codigo, corpo, _ := pede(t, "POST", url+"/whip", tokenTeste, c.corpo); codigo != c.codigo {
			t.Errorf("esperado %d, veio %d %s", c.codigo, codigo, corpo)
		}
	}
	if codigo, _, _ := negocia(t, comVideo(t), url+"/whip"); codigo != http.StatusCreated {
		t.Errorf("uma oferta ruim não pode prender a vaga da live: %d", codigo)
	}
}
