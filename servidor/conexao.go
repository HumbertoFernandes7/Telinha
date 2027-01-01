// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"errors"
	"fmt"
	"log"
	"net"
	"strings"
	"time"

	"github.com/pion/dtls/v3"
	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/interceptor/pkg/report"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
)

const (
	// Pacotes guardados por espectador para reenviar o que ele perdeu. A 20 Mbps são ~2 s de vídeo; o padrão do Pion
	// (1024) dá 0,5 s. Custa ~6 MB de memória por espectador.
	estoqueNack = 4096
	// De quanto em quanto tempo o servidor cobra de quem transmite os pacotes que faltaram. O padrão do Pion, 100 ms, já
	// seria metade do colchão de quem assiste. Poucas vezes: o Pion não dá por recebido o que volta pelo RTX, e cobra (e
	// recebe de novo) cada perda até o fim da conta.
	cobraNack    = 30 * time.Millisecond
	cobrancasMax = 3
	// Sem resposta por 5 s a conexão é dada como instável, e por 10 s como perdida.
	semContato = 5 * time.Second
	// Quem mandou a oferta e não conectou nesse tempo perde a vaga.
	prazoConectar = 15 * time.Second
	prazoSTUN     = time.Second
)

// abreMux abre a única porta UDP do servidor, só no endereço indicado: todos (quem transmite e quem assiste) passam por ela.
func abreMux(ip net.IP, porta int) (*ice.UniversalUDPMuxDefault, *desvio, error) {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: ip, Port: porta})
	if err != nil {
		return nil, nil, err
	}
	// um quadro completo chega como uma rajada de centenas de pacotes; o padrão do Linux (~200 KB) transborda
	_ = c.SetReadBuffer(4 << 20)
	_ = c.SetWriteBuffer(1 << 20)
	d := &desvio{UDPConn: c}
	return ice.NewUniversalUDPMuxDefault(ice.UniversalUDPMuxParams{
		UDPConn: d, Logger: logging.NewDefaultLoggerFactory().NewLogger("mux"),
	}), d, nil
}

// enderecoAceito filtra os endereços que vêm na oferta: o servidor manda pacotes para eles, e a oferta é de outra pessoa.
// Os da rede de casa valem, porque quem transmite pode estar nela. O próprio aparelho, só nos testes.
func enderecoAceito(ip net.IP, testes bool) bool {
	return !ip.IsUnspecified() && !ip.IsMulticast() && !ip.Equal(net.IPv4bcast) && (testes || !ip.IsLoopback())
}

// novaConexao monta uma conexão que só conhece os codecs dados. `entrada`: é a de quem transmite (o servidor recebe);
// senão, é a de quem assiste (o servidor envia), e `limite` é o do reenvio dele. Cada lado leva só o que usa.
func (s *servidor) novaConexao(entrada bool, video formato, audio *formato, limite *reenvio) (*webrtc.PeerConnection, error) {
	motor, reg := &webrtc.MediaEngine{}, &interceptor.Registry{}

	fb := []webrtc.RTCPFeedback{{Type: "nack"}, {Type: "nack", Parameter: "pli"}, {Type: "ccm", Parameter: "fir"}}
	if entrada {
		fb = append(fb, webrtc.RTCPFeedback{Type: "goog-remb"})
	}
	codecs := []webrtc.RTPCodecParameters{{RTPCodecCapability: video.capacidade(fb...), PayloadType: webrtc.PayloadType(video.pt)}}
	if video.rtx != 0 {
		codecs = append(codecs, webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType: webrtc.MimeTypeRTX, ClockRate: video.relogio, SDPFmtpLine: fmt.Sprintf("apt=%d", video.pt),
			},
			PayloadType: webrtc.PayloadType(video.rtx),
		})
	}
	for _, c := range codecs {
		if err := motor.RegisterCodec(c, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, err
		}
	}
	if audio != nil {
		c := webrtc.RTPCodecParameters{RTPCodecCapability: audio.capacidade(), PayloadType: webrtc.PayloadType(audio.pt)}
		if err := motor.RegisterCodec(c, webrtc.RTPCodecTypeAudio); err != nil {
			return nil, err
		}
	}

	if entrada {
		cobra, err1 := nack.NewGeneratorInterceptor(nack.GeneratorSize(1024), nack.GeneratorInterval(cobraNack),
			nack.GeneratorMaxNacksPerPacket(cobrancasMax))
		relata, err2 := report.NewReceiverInterceptor()
		if err := errors.Join(err1, err2); err != nil {
			return nil, err
		}
		reg.Add(cobra)
		reg.Add(relata)
		// é por este retorno (transport-cc) que o navegador descobre quanta banda tem até aqui
		if err := webrtc.ConfigureTWCCSender(motor, reg); err != nil {
			return nil, err
		}
	} else {
		reenvia, err1 := nack.NewResponderInterceptor(nack.ResponderSize(estoqueNack))
		relata, err2 := report.NewSenderInterceptor()
		if err := errors.Join(err1, err2); err != nil {
			return nil, err
		}
		// Sem RTX o repetido sai igual ao original, e não haveria como limitar: esse amigo fica sem reenvio. O limite vem
		// antes: o Pion põe por fora o que entra depois.
		if video.rtx != 0 {
			reg.Add(limite)
			reg.Add(reenvia)
		}
		reg.Add(relata)
	}

	aj := s.ajustes()
	aj.SetICETimeouts(semContato, semContato, 2*time.Second)
	// Com a resposta copiada a mao (-prazo-conectar), o amigo demora a comecar. O Pion desistiria em 10 s, e pararia de
	// testar o endereco dele depois de 7 tentativas: sao esses pacotes que mantem o firewall daqui aberto para a volta.
	if prazo := s.cfg.prazo(); !entrada && prazo > prazoConectar {
		aj.SetICETimeouts(semContato, prazo, 2*time.Second)
		aj.SetICEMaxBindingRequests(uint16(min(prazo/(200*time.Millisecond), 65535))) // o Pion testa a cada 200 ms
	}
	// AES de 128 bits primeiro: o Cortex-A53 faz em hardware, e cada pacote é cifrado de novo para cada espectador
	aj.SetSRTPProtectionProfiles(dtls.SRTP_AEAD_AES_128_GCM, dtls.SRTP_AES128_CM_HMAC_SHA1_80)

	return webrtc.NewAPI(webrtc.WithMediaEngine(motor), webrtc.WithInterceptorRegistry(reg), webrtc.WithSettingEngine(aj)).
		NewPeerConnection(webrtc.Configuration{})
}

// conexaoDeCanal monta a de quem liga para transmitir: só o canal de dados, sem vídeo nem som. Ela espera 15 s sem contato,
// porque um engasgo do Wi-Fi não pode custar outro pedido pelos relays.
func (s *servidor) conexaoDeCanal() (*webrtc.PeerConnection, error) {
	aj := s.ajustes()
	aj.SetICETimeouts(semContato, 2*semContato, 2*time.Second)
	aj.SetSCTPMaxMessageSize(maxMensagem)
	// vazios de propósito: sem eles, o Pion poria os codecs e os interceptadores de costume
	return webrtc.NewAPI(webrtc.WithMediaEngine(&webrtc.MediaEngine{}), webrtc.WithInterceptorRegistry(&interceptor.Registry{}),
		webrtc.WithSettingEngine(aj)).NewPeerConnection(webrtc.Configuration{})
}

// ajustes é o que toda conexão tem: a porta única, só IPv4, e nada para endereço que não se aceita.
func (s *servidor) ajustes() (aj webrtc.SettingEngine) {
	aj.SetICEUDPMux(s.mux.UDPMuxDefault)
	aj.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	testes := s.cfg.ip.IsLoopback()
	aj.SetIncludeLoopbackCandidate(testes)
	aj.SetRemoteIPFilter(func(ip net.IP) bool { return enderecoAceito(ip, testes) })
	// O mDNS do Pion abriria a porta 5353 em todas as interfaces. Sem ele, um endereço .local na oferta é ignorado, e a
	// conexão só fecha se o pacote do navegador conseguir entrar: no G5S o firewall barra. Por isso a página pede o
	// microfone, e o Chrome passa a dar o IP.
	aj.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	return aj
}

func aplica(pc *webrtc.PeerConnection, oferta string) error {
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: oferta}); err != nil {
		return fmt.Errorf("%w: %w", errOferta, err)
	}
	return nil
}

// responde devolve a resposta à oferta aplicada, já com os endereços do servidor (sem trickle: é uma ida e uma volta).
func (s *servidor) responde(pc *webrtc.PeerConnection) (string, error) {
	pronto := webrtc.GatheringCompletePromise(pc)
	resposta, err := pc.CreateAnswer(nil)
	if err != nil {
		return "", err
	}
	if err := pc.SetLocalDescription(resposta); err != nil {
		return "", err
	}
	select {
	case <-pronto:
	case <-time.After(3 * time.Second):
		return "", errors.New("o servidor não achou o próprio endereço de rede")
	}
	return s.somaEnderecoPublico(pc.LocalDescription().SDP), nil
}

// somaEnderecoPublico põe na resposta o endereço com que o roteador mostra a porta do servidor na internet (srflx),
// quando há um STUN configurado. O Pion abriria outra porta para isso; aqui a pergunta sai pelo mesmo socket do vídeo.
// Ele também não precisa saber desse endereço: os testes de rota saem da porta local do mesmo jeito (RFC 8445, 6.1.2.4),
// e são eles que abrem o caminho no roteador para o amigo entrar.
func (s *servidor) somaEnderecoPublico(resposta string) string {
	if s.cfg.stun == "" {
		return resposta
	}
	c, err := s.enderecoPublico()
	if err != nil {
		log.Printf("sem o endereço público (STUN): %v", err) // a rede de casa continua funcionando
		return resposta
	}
	return strings.Replace(resposta, "a=candidate:", "a=candidate:"+c.Marshal()+"\r\na=candidate:", 1)
}

func (s *servidor) enderecoPublico() (ice.Candidate, error) {
	servidorSTUN, err := net.ResolveUDPAddr("udp4", s.cfg.stun)
	if err != nil {
		return nil, err
	}
	publico, err := s.mux.GetXORMappedAddr(servidorSTUN, prazoSTUN) // o Pion guarda a resposta por 25 s
	if err != nil {
		return nil, err
	}
	local := s.mux.LocalAddr().(*net.UDPAddr)
	return ice.NewCandidateServerReflexive(&ice.CandidateServerReflexiveConfig{
		Network: "udp4", Address: publico.IP.String(), Port: publico.Port, Component: ice.ComponentRTP,
		RelAddr: local.IP.String(), RelPort: local.Port,
	})
}
