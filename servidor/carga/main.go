// SPDX-License-Identifier: GPL-3.0-or-later

// carga mede o repasse sem navegador: um transmissor e N espectadores Pion contra um telinha-servidor que já está no ar.
// Os pacotes têm o tamanho e o ritmo de um H.265 1080p60, mas não são vídeo de verdade. Rodando no mesmo aparelho do
// servidor, mede o PROCESSADOR; o Wi-Fi não entra na conta. Só para Linux (lê o /proc).
package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/logging"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

const (
	cargaPacote = 1180 // bytes de vídeo por pacote, como o Chromium manda
	fps         = 60
	aquece      = 3 * time.Second // fora da conta
)

var (
	url, token    string
	espectadores  int
	mbps, tempMax float64
	tempo         time.Duration
	pid           int
	ipLocal       string
)

type medido struct {
	pacotes, faltou, repetidos atomic.Int64
	mu                         sync.Mutex
	atrasos                    []time.Duration
}

func main() {
	flag.StringVar(&url, "url", "http://127.0.0.1:8787", "endereço do servidor")
	flag.StringVar(&ipLocal, "ip", "", "IPv4 por onde estes pares mandam o vídeo")
	flag.IntVar(&espectadores, "espectadores", 2, "quantos assistem")
	flag.Float64Var(&mbps, "mbps", 20, "bitrate da live")
	flag.DurationVar(&tempo, "tempo", 40*time.Second, "duração da medição")
	flag.IntVar(&pid, "pid", 0, "processo do servidor, para medir só ele")
	flag.Float64Var(&tempMax, "temp-max", 60, "para tudo acima desta temperatura (°C)")
	flag.Parse()
	token = os.Getenv("TELINHA_TOKEN")
	if err := roda(); err != nil {
		fmt.Fprintln(os.Stderr, "erro:", err)
		os.Exit(1)
	}
}

func roda() error {
	var medindo atomic.Bool
	fim := make(chan struct{})
	plis, sai, err := transmissor(fim)
	if err != nil {
		return fmt.Errorf("transmissor: %w", err)
	}
	defer sai()
	todos := make([]*medido, espectadores)
	for i := range todos {
		todos[i] = &medido{}
		sai, err := espectador(todos[i], &medindo)
		if err != nil {
			return fmt.Errorf("espectador %d: %w", i+1, err)
		}
		defer sai()
	}
	time.Sleep(aquece)

	antes := leProc()
	medindo.Store(true)
	inicio := time.Now()
	var tempMaior, memMaior float64
	for time.Since(inicio) < tempo {
		time.Sleep(time.Second)
		tempMaior, memMaior = max(tempMaior, temperatura()), max(memMaior, memoriaMB())
		if tempMaior > tempMax {
			err = fmt.Errorf("parei: %.1f °C", tempMaior)
			break
		}
	}
	medindo.Store(false)
	passou := time.Since(inicio)
	depois := leProc()
	est := pegaEstado()
	close(fim)

	fmt.Printf("== %d x %g Mbps, %.0f s\n", espectadores, mbps, passou.Seconds())
	fmt.Printf("servidor: %.0f%% de 1 núcleo, %.0f MB, %.1f °C no máximo, %d PLIs recebidos\n",
		(depois.servidor-antes.servidor)/passou.Seconds(), memMaior, tempMaior, plis.Load())
	fmt.Print("núcleos (tudo que roda no aparelho, com este medidor):")
	for i := range depois.ocupado {
		fmt.Printf(" %.0f%%", 100*(depois.ocupado[i]-antes.ocupado[i])/max(1, depois.total[i]-antes.total[i]))
	}
	fmt.Println()
	for i, m := range todos {
		m.mu.Lock()
		slices.Sort(m.atrasos)
		q := func(p float64) float64 {
			if len(m.atrasos) == 0 {
				return 0
			}
			return float64(m.atrasos[int(p*float64(len(m.atrasos)-1))].Microseconds()) / 1000
		}
		n := m.pacotes.Load()
		fmt.Printf("espectador %d: %.1f Mbps, %d pacotes, %d faltaram (%.3f%%), %d repetidos, atraso do repasse p50 %.1f p99 %.1f máx %.1f ms\n",
			i+1, float64(n*cargaPacote*8)/1e6/passou.Seconds(), n, m.faltou.Load(), 100*float64(m.faltou.Load())/float64(max(1, n)), m.repetidos.Load(), q(.5), q(.99), q(1))
		m.mu.Unlock()
	}
	fmt.Println("estado:", est)
	return err
}

// api monta um par com porta própria e um buffer de recepção grande: uma perda aqui tem que ser culpa do servidor.
func api() (*webrtc.API, func(), error) {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(ipLocal)})
	if err != nil {
		return nil, nil, err
	}
	_ = c.SetReadBuffer(4 << 20)
	mux := webrtc.NewICEUDPMux(logging.NewDefaultLoggerFactory().NewLogger("carga"), c)
	m := &webrtc.MediaEngine{}
	for _, p := range []webrtc.RTPCodecParameters{
		{PayloadType: 100, RTPCodecCapability: codec}, {PayloadType: 101, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeRTX, ClockRate: 90000, SDPFmtpLine: "apt=100"}},
	} {
		if err := m.RegisterCodec(p, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, nil, err
		}
	}
	reg := &interceptor.Registry{}
	if err := errors.Join(webrtc.ConfigureNack(m, reg), webrtc.ConfigureRTCPReports(reg), webrtc.ConfigureTWCCHeaderExtensionSender(m, reg)); err != nil {
		return nil, nil, err
	}
	var aj webrtc.SettingEngine
	aj.SetICEUDPMux(mux)
	aj.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	aj.SetIncludeLoopbackCandidate(true)
	aj.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	return webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(reg), webrtc.WithSettingEngine(aj)), func() { _ = mux.Close() }, nil
}

var codec = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH265, ClockRate: 90000, SDPFmtpLine: "level-id=123;profile-id=1;tier-flag=0;tx-mode=SRST"}

func conecta(pc *webrtc.PeerConnection, caminho string) error {
	pronto := make(chan struct{})
	pc.OnConnectionStateChange(func(e webrtc.PeerConnectionState) {
		if e == webrtc.PeerConnectionStateConnected {
			close(pronto)
		}
	})
	oferta, err := pc.CreateOffer(nil)
	if err != nil {
		return err
	}
	coletou := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(oferta); err != nil {
		return err
	}
	<-coletou
	req, err := http.NewRequest("POST", url+caminho, strings.NewReader(pc.LocalDescription().SDP))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/sdp")
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	corpo, _ := io.ReadAll(r.Body)
	if r.StatusCode != http.StatusCreated {
		return fmt.Errorf("%s: %s", r.Status, corpo)
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: string(corpo)}); err != nil {
		return err
	}
	select {
	case <-pronto:
		return nil
	case <-time.After(10 * time.Second):
		return errors.New("não conectou em 10 s")
	}
}

// transmissor manda 60 quadros por segundo, cada um espalhado em rajadas de 2 ms, como o Chromium faz. Um quadro
// completo (a cada PLI) pesa 8 vezes mais.
func transmissor(fim chan struct{}) (*atomic.Int64, func(), error) {
	a, fecha, err := api()
	if err != nil {
		return nil, nil, err
	}
	pc, err := a.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, nil, err
	}
	sai := func() { _ = pc.Close(); fecha() }
	faixa, _ := webrtc.NewTrackLocalStaticRTP(codec, "video", "carga")
	envio, err := pc.AddTrack(faixa)
	if err != nil {
		return nil, sai, err
	}
	if err := conecta(pc, "/whip"); err != nil {
		sai()
		return nil, nil, err
	}
	var plis atomic.Int64
	var completo atomic.Bool
	go func() {
		for {
			pacotes, _, err := envio.ReadRTCP()
			if err != nil {
				return
			}
			for _, p := range pacotes {
				if _, ok := p.(*rtcp.PictureLossIndication); ok {
					plis.Add(1)
					completo.Store(true)
				}
			}
		}
	}()
	go func() {
		carga := make([]byte, cargaPacote)
		for i := range carga {
			carga[i] = byte(rand.Uint32())
		}
		carga[0], carga[1], carga[2] = 49<<1, 1, 1 // cabeçalho de fragmento do H.265 (RFC 7798, 4.4.3)
		porQuadro := mbps * 1e6 / 8 / fps / cargaPacote
		var seq uint16
		var sobra float64
		inicio := time.Now()
		for q := 0; ; q++ {
			select {
			case <-fim:
				return
			case <-time.After(time.Until(inicio.Add(time.Duration(q) * time.Second / fps))):
			}
			sobra += porQuadro
			n := int(sobra)
			sobra -= float64(n)
			if completo.Swap(false) {
				n *= 8
			}
			const rajadas = 5
			for i := range n {
				if i > 0 && i%max(1, (n+rajadas-1)/rajadas) == 0 {
					time.Sleep(2 * time.Millisecond)
				}
				binary.BigEndian.PutUint64(carga[3:], uint64(time.Now().UnixNano()))
				_ = faixa.WriteRTP(&rtp.Packet{Header: rtp.Header{Version: 2, Marker: i == n-1, SequenceNumber: seq, Timestamp: uint32(q * 1500)}, Payload: carga})
				seq++
			}
		}
	}()
	return &plis, sai, nil
}

func espectador(m *medido, medindo *atomic.Bool) (func(), error) {
	a, fecha, err := api()
	if err != nil {
		return nil, err
	}
	pc, err := a.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, err
	}
	sai := func() { _ = pc.Close(); fecha() }
	if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		return nil, err
	}
	pc.OnTrack(func(f *webrtc.TrackRemote, r *webrtc.RTPReceiver) {
		go func() {
			for {
				if _, _, err := r.ReadRTCP(); err != nil {
					return
				}
			}
		}()
		buf := make([]byte, 1600)
		var p rtp.Packet
		var maior uint16
		primeiro := true
		for {
			n, _, err := f.Read(buf)
			if err != nil {
				return
			}
			if p.Unmarshal(buf[:n]) != nil || len(p.Payload) < 11 {
				continue
			}
			avanco := int16(p.SequenceNumber - maior)
			if primeiro || avanco > 0 {
				maior = p.SequenceNumber
			}
			if medindo.Load() && !primeiro {
				atraso := time.Since(time.Unix(0, int64(binary.BigEndian.Uint64(p.Payload[3:]))))
				switch {
				case avanco > 0:
					m.faltou.Add(int64(avanco) - 1)
				case avanco < 0:
					m.faltou.Add(-1) // veio no reenvio
				default:
					m.repetidos.Add(1)
				}
				m.pacotes.Add(1)
				m.mu.Lock()
				m.atrasos = append(m.atrasos, atraso)
				m.mu.Unlock()
			}
			primeiro = false
		}
	})
	if err := conecta(pc, "/whep"); err != nil {
		sai()
		return nil, err
	}
	return sai, nil
}

func pegaEstado() string {
	req, _ := http.NewRequest("GET", url+"/estado", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		return err.Error()
	}
	defer r.Body.Close()
	var v any
	_ = json.NewDecoder(r.Body).Decode(&v)
	b, _ := json.Marshal(v)
	return string(b)
}

// ---- /proc

type proc struct {
	servidor       float64 // % de 1 núcleo vezes segundos
	ocupado, total []float64
}

func leProc() (p proc) {
	if b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil {
		c := strings.Fields(string(b[strings.LastIndexByte(string(b), ')')+1:]))
		usuario, _ := strconv.ParseFloat(c[11], 64)
		sistema, _ := strconv.ParseFloat(c[12], 64)
		p.servidor = usuario + sistema // em 1/100 de segundo, ou seja, já em "% de 1 núcleo"
	}
	b, _ := os.ReadFile("/proc/stat")
	for l := range strings.Lines(string(b)) {
		c := strings.Fields(l)
		if len(c) < 9 || !strings.HasPrefix(c[0], "cpu") || c[0] == "cpu" {
			continue
		}
		var total float64
		v := make([]float64, 8)
		for i := range v {
			v[i], _ = strconv.ParseFloat(c[i+1], 64)
			total += v[i]
		}
		p.total = append(p.total, total)
		p.ocupado = append(p.ocupado, total-v[3]-v[4]) // tira o ocioso e a espera de disco
	}
	return p
}

func memoriaMB() float64 {
	b, _ := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	for l := range strings.Lines(string(b)) {
		if v, ok := strings.CutPrefix(l, "VmRSS:"); ok {
			kb, _ := strconv.ParseFloat(strings.Fields(v)[0], 64)
			return kb / 1024
		}
	}
	return 0
}

// temperatura é a do ponto mais quente do aparelho.
func temperatura() (maior float64) {
	zonas, _ := filepath.Glob("/sys/class/thermal/thermal_zone*/temp")
	for _, z := range zonas {
		b, _ := os.ReadFile(z)
		v, _ := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
		maior = max(maior, v/1000)
	}
	return maior
}
