// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"errors"
	"fmt"
	"net"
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
	// seria metade do colchão de quem assiste.
	cobraNack    = 30 * time.Millisecond
	cobrancasMax = 10
	// Sem resposta por 5 s a conexão é dada como instável, e por 10 s como perdida.
	semContato = 5 * time.Second
	// Quem mandou a oferta e não conectou nesse tempo perde a vaga.
	prazoConectar = 15 * time.Second
)

// abreMux abre a única porta UDP do servidor, só no endereço indicado: todos (quem transmite e quem assiste) passam por ela.
func abreMux(ip net.IP, porta int) (ice.UDPMux, error) {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: ip, Port: porta})
	if err != nil {
		return nil, err
	}
	// um quadro completo chega como uma rajada de centenas de pacotes; o padrão do Linux (~200 KB) transborda
	_ = c.SetReadBuffer(4 << 20)
	_ = c.SetWriteBuffer(1 << 20)
	return webrtc.NewICEUDPMux(logging.NewDefaultLoggerFactory().NewLogger("mux"), c), nil
}

// novaConexao monta uma conexão que só conhece os codecs dados. `entrada`: é a de quem transmite (o servidor recebe);
// senão, é a de quem assiste (o servidor envia). Cada lado leva só o que usa.
func (s *servidor) novaConexao(entrada bool, video formato, audio *formato) (*webrtc.PeerConnection, error) {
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
		reg.Add(reenvia)
		reg.Add(relata)
	}

	var aj webrtc.SettingEngine
	aj.SetICEUDPMux(s.mux)
	aj.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	aj.SetIncludeLoopbackCandidate(s.cfg.ip.IsLoopback()) // só nos testes
	// o mDNS do Pion abriria a porta 5353 em todas as interfaces; a página pede o microfone para o Chrome dar o IP real
	aj.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	aj.SetICETimeouts(semContato, semContato, 2*time.Second)
	// AES de 128 bits primeiro: o Cortex-A53 faz em hardware, e cada pacote é cifrado de novo para cada espectador
	aj.SetSRTPProtectionProfiles(dtls.SRTP_AEAD_AES_128_GCM, dtls.SRTP_AES128_CM_HMAC_SHA1_80)

	return webrtc.NewAPI(webrtc.WithMediaEngine(motor), webrtc.WithInterceptorRegistry(reg), webrtc.WithSettingEngine(aj)).
		NewPeerConnection(webrtc.Configuration{})
}

// responde aplica a oferta e devolve a resposta já com os endereços do servidor (sem trickle: é uma ida e uma volta).
func responde(pc *webrtc.PeerConnection, oferta string) (string, error) {
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: oferta}); err != nil {
		return "", fmt.Errorf("%w: %w", errOferta, err)
	}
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
	return pc.LocalDescription().SDP, nil
}
