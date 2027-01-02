// SPDX-License-Identifier: GPL-3.0-or-later

// carga mede o repasse sem navegador: -lives transmissores, cada um com -espectadores, todos pares Pion, contra um
// telinha-servidor em -modo-teste que já está no ar. Os pacotes têm o tamanho e o ritmo de um H.265 1080p60, mas não são vídeo
// de verdade. No mesmo aparelho do servidor, mede o PROCESSADOR (lê o /proc); de outro aparelho, o Wi-Fi entra na conta e o
// processador e a memória do servidor ficam sem medir.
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
	quantas       int
	mbps, tempMax float64
	tempo         time.Duration
	pid           int
	ipLocal       string
)

// uma é o que se conta de cada live: o que o transmissor dela mandou e o que cada espectador dela recebeu.
type uma struct {
	conta          string // "" na primeira, como sem a opção; "?conta=2" em diante
	plis, enviados atomic.Int64
	todos          []*medido
}

type medido struct {
	pacotes, faltou, repetidos atomic.Int64
	mu                         sync.Mutex
	atrasos                    []time.Duration
}

func main() {
	flag.StringVar(&url, "url", "http://127.0.0.1:8787", "endereço do servidor")
	flag.StringVar(&ipLocal, "ip", "", "IPv4 por onde estes pares mandam o vídeo")
	flag.IntVar(&quantas, "lives", 1, "quantos transmitem ao mesmo tempo")
	flag.IntVar(&espectadores, "espectadores", 2, "quantos assistem cada live")
	flag.Float64Var(&mbps, "mbps", 20, "bitrate de cada live")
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
	lives := make([]*uma, quantas)
	for i := range lives {
		l := &uma{}
		if i > 0 {
			l.conta = fmt.Sprintf("?conta=%d", i+1)
		}
		sai, err := transmissor(l, fim, &medindo)
		if err != nil {
			return fmt.Errorf("transmissor %d: %w", i+1, err)
		}
		defer sai()
		lives[i] = l
	}
	for i, l := range lives {
		for j := range espectadores {
			m := &medido{}
			sai, err := espectador(l.conta, m, &medindo)
			if err != nil {
				return fmt.Errorf("live %d, espectador %d: %w", i+1, j+1, err)
			}
			defer sai()
			l.todos = append(l.todos, m)
		}
	}
	time.Sleep(aquece)

	var err error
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
	est, noServidor := pegaEstado()
	close(fim)

	fmt.Printf("== %d live(s), %d espectador(es) cada, %g Mbps cada, %.0f s\n", quantas, espectadores, mbps, passou.Seconds())
	if antes.servidor >= 0 && depois.servidor >= 0 {
		fmt.Printf("servidor: %.0f%% de 1 núcleo, %.0f MB, %.1f °C no máximo\n", (depois.servidor-antes.servidor)/passou.Seconds(), memMaior, tempMaior)
	} else {
		fmt.Println("servidor: processador e memória não medidos (precisa do -pid, no mesmo aparelho)")
	}
	if len(depois.ocupado) > 0 {
		fmt.Print("núcleos (tudo que roda no aparelho, com este medidor):")
		for i := range depois.ocupado {
			fmt.Printf(" %.0f%%", 100*(depois.ocupado[i]-antes.ocupado[i])/max(1, depois.total[i]-antes.total[i]))
		}
		fmt.Println()
	}
	mega := func(pacotes int64) float64 { return float64(pacotes*cargaPacote*8) / 1e6 / passou.Seconds() }
	var enviados, recebidos, faltaram int64
	var atrasos []time.Duration
	for i, l := range lives {
		enviados += l.enviados.Load()
		fmt.Printf("live %d: enviados %.1f Mbps, %d PLIs recebidos\n", i+1, mega(l.enviados.Load()), l.plis.Load())
		// o /estado lista as lives na ordem em que entraram: só casa com as daqui se nenhuma caiu nem havia outra
		if len(noServidor) == quantas {
			v := noServidor[i]
			fmt.Printf("  no servidor, no último segundo: entra %.1f Mbps, sai %.1f, teto %.1f; perda na entrada %.2f%%, %d perdidos, %d recuperados\n",
				v.Entrada, v.Saida, v.Teto, v.PerdaEntrada, v.Perdidos, v.Recuperados)
		}
		for j, m := range l.todos {
			m.mu.Lock()
			slices.Sort(m.atrasos)
			n, f := m.pacotes.Load(), m.faltou.Load()
			fmt.Printf("  espectador %d: %.1f Mbps, %d pacotes, %d faltaram (%.3f%%), %d repetidos, atraso %s\n",
				j+1, mega(n), n, f, pct(f, n), m.repetidos.Load(), quantis(m.atrasos))
			recebidos, faltaram, atrasos = recebidos+n, faltaram+f, append(atrasos, m.atrasos...)
			m.mu.Unlock()
		}
	}
	slices.Sort(atrasos)
	fmt.Printf("soma: enviados %.1f Mbps, recebidos %.1f Mbps, %d faltaram (%.3f%%), atraso %s\n",
		mega(enviados), mega(recebidos), faltaram, pct(faltaram, recebidos), quantis(atrasos))
	fmt.Println("estado:", est)
	if len(noServidor) != quantas && err == nil {
		err = fmt.Errorf("o servidor terminou com %d live(s), e não %d: veja o log dele (ele encerra quem passa de 1,5 vez o teto)", len(noServidor), quantas)
	}
	return err
}

// pct é quanto faltou do que devia ter chegado.
func pct(faltaram, chegaram int64) float64 {
	return 100 * float64(faltaram) / float64(max(1, chegaram+faltaram))
}

// quantis resume os atrasos, que já vêm em ordem.
func quantis(a []time.Duration) string {
	q := func(p float64) float64 {
		if len(a) == 0 {
			return 0
		}
		return float64(a[int(p*float64(len(a)-1))].Microseconds()) / 1000
	}
	return fmt.Sprintf("p50 %.1f p99 %.1f máx %.1f ms", q(.5), q(.99), q(1))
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
func transmissor(l *uma, fim chan struct{}, medindo *atomic.Bool) (func(), error) {
	a, fecha, err := api()
	if err != nil {
		return nil, err
	}
	pc, err := a.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, err
	}
	sai := func() { _ = pc.Close(); fecha() }
	faixa, _ := webrtc.NewTrackLocalStaticRTP(codec, "video", "carga")
	envio, err := pc.AddTrack(faixa)
	if err != nil {
		sai()
		return nil, err
	}
	if err := conecta(pc, "/whip"+l.conta); err != nil {
		sai()
		return nil, err
	}
	var completo atomic.Bool
	go func() {
		for {
			pacotes, _, err := envio.ReadRTCP()
			if err != nil {
				return
			}
			for _, p := range pacotes {
				if _, ok := p.(*rtcp.PictureLossIndication); ok {
					l.plis.Add(1)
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
				err := faixa.WriteRTP(&rtp.Packet{Header: rtp.Header{Version: 2, Marker: i == n-1, SequenceNumber: seq, Timestamp: uint32(q * 1500)}, Payload: carga})
				if err == nil && medindo.Load() {
					l.enviados.Add(1)
				}
				seq++
			}
		}
	}()
	return sai, nil
}

func espectador(conta string, m *medido, medindo *atomic.Bool) (func(), error) {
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
	if err := conecta(pc, "/whep"+conta); err != nil {
		sai()
		return nil, err
	}
	return sai, nil
}

type noEstado struct {
	Entrada      float64 `json:"entrada_mbps"`
	Saida        float64 `json:"saida_mbps"`
	Teto         float64 `json:"teto_mbps"`
	PerdaEntrada float64 `json:"perda_entrada_pct"`
	Perdidos     int64   `json:"perdidos"`
	Recuperados  int64   `json:"recuperados"`
}

// pegaEstado devolve o /estado como veio e as lives dele.
func pegaEstado() (string, []noEstado) {
	req, _ := http.NewRequest("GET", url+"/estado", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		return err.Error(), nil
	}
	defer r.Body.Close()
	b, err := io.ReadAll(r.Body)
	var v struct{ Lives []noEstado }
	if err := errors.Join(err, json.Unmarshal(b, &v)); err != nil {
		return err.Error(), nil
	}
	return strings.TrimSpace(string(b)), v.Lives
}

// ---- /proc

type proc struct {
	servidor       float64 // % de 1 núcleo vezes segundos; negativo: não deu para ler
	ocupado, total []float64
}

func leProc() (p proc) {
	p.servidor = -1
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
