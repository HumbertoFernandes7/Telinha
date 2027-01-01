// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/stun/v4"
	"github.com/pion/webrtc/v4"
)

const nomeLive = "0123456789abcdef"

type respostaMsg struct {
	V        int      `json:"v"`
	N        int      `json:"n"`
	Op       string   `json:"op"`
	Motivo   string   `json:"motivo"`
	Live     string   `json:"live"`
	Max      int      `json:"max"`
	TetoKbps int      `json:"tetoKbps"`
	Amigos   int      `json:"maxAmigos"`
	Rotas    []string `json:"rotas"`
	Sid      uint32   `json:"sid"`
	Sobe     string   `json:"sobe"`
	Desce    string   `json:"desce"`
	SalSobe  string   `json:"salSobe"`
	SalDesce string   `json:"salDesce"`
	Amigo    string   `json:"amigo"`
	Resposta string   `json:"resposta"`
	Avisos   []campos `json:"avisos"`

	// so pelo canal
	Quem      string     `json:"quem"`
	Versao    int        `json:"versao"`
	Dono      string     `json:"dono"`
	Endereco  string     `json:"endereco"`
	Liberados []liberado `json:"liberados"`
	Pessoas   []pessoa   `json:"pessoas"`
	Mais      bool       `json:"mais"`
}

func mensagemCrua(t *testing.T, url, token, tipo, corpo string) (int, []byte) {
	t.Helper()
	req, _ := http.NewRequest("POST", url+"/mensagem", strings.NewReader(corpo))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", tipo)
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return r.StatusCode, b
}

// fala manda uma mensagem, com v e n, e confere que a resposta e do mesmo pedido.
func fala(t *testing.T, url, op string, mais campos) respostaMsg {
	t.Helper()
	m := campos{"v": 1, "n": 7, "op": op}
	for k, v := range mais {
		m[k] = v
	}
	corpo, _ := json.Marshal(m)
	codigo, b := mensagemCrua(t, url, tokenTeste, "application/json", string(corpo))
	var r respostaMsg
	if err := json.Unmarshal(b, &r); codigo != http.StatusOK || err != nil || r.V != 1 || r.N != 7 {
		t.Fatalf("%s: %d %v %s", op, codigo, err, b)
	}
	return r
}

func erra(t *testing.T, url, motivo, op string, mais campos) {
	t.Helper()
	if r := fala(t, url, op, mais); r.Op != "erro" || r.Motivo != motivo {
		t.Errorf("%s %v: %s %q, esperado o erro %q", op, mais, r.Op, r.Motivo, motivo)
	}
}

// avisos vira "que:motivo:amigo:live", na ordem em que vieram.
func avisos(r respostaMsg) []string { return textos(r.Avisos) }

func textos(avisos []campos) (v []string) {
	for _, a := range avisos {
		t := fmt.Sprint(a["que"])
		for _, k := range []string{"motivo", "amigo", "live"} {
			if x, tem := a[k]; tem {
				t += fmt.Sprintf(":%v", x)
			}
		}
		v = append(v, t)
	}
	return v
}

func pedidoIniciar(mais campos) campos {
	m := campos{"live": nomeLive, "largura": 1920, "altura": 1080, "fps": 60, "kbps": 12000, "rotas": []string{}}
	for k, v := range mais {
		m[k] = v
	}
	return m
}

// comPrograma faz o iniciar com o programa de mentira.
func comPrograma(t *testing.T, url string) (*fio, respostaMsg) {
	t.Helper()
	f := novoFio(t)
	r := fala(t, url, "iniciar", pedidoIniciar(campos{"rotas": []string{f.rota().String()}}))
	f.conecta(t, r)
	return f, r
}

func novoFio(t *testing.T) *fio {
	t.Helper()
	f := &fio{programa: &programa{agora: time.Now}, fim: make(chan struct{})}
	f.abre(t)
	return f
}

// conecta liga o programa de mentira com o que veio no "pronto".
func (f *fio) conecta(t *testing.T, r respostaMsg) {
	t.Helper()
	if r.Op != "pronto" || len(r.Rotas) == 0 {
		t.Fatalf("iniciar: %+v", r)
	}
	k := chaves{sid: r.Sid}
	for _, c := range []struct {
		texto string
		para  []byte
	}{{r.Sobe, k.sobe[:]}, {r.Desce, k.desce[:]}, {r.SalSobe, k.salSobe[:]}, {r.SalDesce, k.salDesce[:]}} {
		if b, err := hex.DecodeString(c.texto); err != nil || copy(c.para, b) != len(c.para) || len(b) != len(c.para) {
			t.Fatalf("chave de %d letras", len(c.texto))
		}
	}
	f.srv = netip.MustParseAddrPort(r.Rotas[0])
	f.sai = func(d []byte) { _, _ = f.c.Load().WriteToUDPAddrPort(d, f.srv) }
	f.usa(k)
	f.sonda(false)
	espera(t, "o eco", 2*time.Second, func() bool { return f.ve(func() bool { return f.ecos > 0 }) })
	f.sonda(true)
	go func() {
		for {
			select {
			case <-f.fim:
				return
			case <-time.After(time.Second):
				f.sonda(true)
			}
		}
	}()
	t.Cleanup(func() { close(f.fim) })
}

// oferta prepara um amigo Pion que so recebe video.
func ofertaDeAmigo(t *testing.T, codec string, muda ...ajuste) (*amigo, string) {
	t.Helper()
	a := &amigo{pacotes: map[int64]*rtp.Packet{}, resumos: map[uint32][32]byte{}}
	a.pc = par(t, muda, codec)
	if _, err := a.pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	a.pc.OnTrack(func(f *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			p, _, err := f.ReadRTP()
			if err != nil {
				return
			}
			a.recebe(p)
		}
	})
	o, err := a.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pronto := webrtc.GatheringCompletePromise(a.pc)
	if err := a.pc.SetLocalDescription(o); err != nil {
		t.Fatal(err)
	}
	<-pronto
	return a, a.pc.LocalDescription().SDP
}

func responde(t *testing.T, a *amigo, sdp string) {
	t.Helper()
	if err := a.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		t.Fatal(err)
	}
}

func entra(t *testing.T, url, nome string) (*amigo, respostaMsg) {
	t.Helper()
	a, o := ofertaDeAmigo(t, "H265r")
	r := fala(t, url, "entrar", campos{"amigo": nome, "quem": "conta-" + nome, "oferta": o})
	if r.Op != "entrou" || r.Amigo != nome {
		t.Fatalf("entrar: %+v", r)
	}
	responde(t, a, r.Resposta)
	return a, r
}

func fechada(a *amigo) func() bool {
	return func() bool {
		e := a.pc.ConnectionState()
		return e == webrtc.PeerConnectionStateClosed || e == webrtc.PeerConnectionStateFailed
	}
}

func lugares(s *servidor) int {
	s.mu.Lock()
	l := s.live
	s.mu.Unlock()
	if l == nil {
		return -1
	}
	return len(l.espectadores())
}

func conectados(s *servidor) int {
	s.mu.Lock()
	l := s.live
	s.mu.Unlock()
	if l == nil {
		return -1
	}
	return l.conectados()
}

// A primeira live inteira pelas mensagens: um remetente em Go transmite por iniciar, e um espectador Pion recebe.
func TestMensagemTransmite(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	if r := fala(t, url, "estado", nil); r.Op != "estado" || r.Live != "" || r.Max != 5 || r.TetoKbps != 20000 {
		t.Errorf("estado sem live: %+v", r)
	}
	f, r := comPrograma(t, url)
	if r.Amigos != 5 || r.TetoKbps != 20000 || r.Rotas[0] != s.mux.LocalAddr().String() {
		t.Errorf("pronto: %d amigos, teto %d, rotas %d", r.Amigos, r.TetoKbps, len(r.Rotas))
	}
	if v := avisos(r); !slices.Equal(v, []string{"mudou:" + nomeLive}) {
		t.Errorf("avisos do iniciar: %v", v)
	}
	a, e := entra(t, url, "ana")
	// a resposta repete o fmtp do amigo, nao o da live
	if !strings.Contains(e.Resposta, h265Recebe) {
		t.Errorf("a resposta nao repetiu o fmtp do amigo:\n%s", e.Resposta)
	}
	espera(t, "ana conectar", 10*time.Second, func() bool { return conectados(s) == 1 })
	go f.transmite()
	espera(t, "imagem", 10*time.Second, func() bool { return a.n() > 30 })
	confere(t, a, f.programa)
	est := fala(t, url, "estado", nil)
	if v := avisos(est); est.Live != nomeLive || !slices.Equal(v, []string{"amigoEntrou:ana"}) {
		t.Errorf("estado: live %q, avisos %v", est.Live, v)
	}
	if v := avisos(fala(t, url, "estado", nil)); len(v) != 0 {
		t.Errorf("o aviso veio duas vezes: %v", v)
	}
	tirou := fala(t, url, "tirar", campos{"amigo": "ana"})
	if v := avisos(tirou); tirou.Op != "ok" || !slices.Equal(v, []string{"amigoSaiu:tirado:ana"}) {
		t.Errorf("tirar: %s, avisos %v", tirou.Op, v)
	}
	espera(t, "a conexao de ana fechar", 3*time.Second, fechada(a))
	fim := fala(t, url, "encerrar", nil)
	if v := avisos(fim); fim.Op != "ok" || !slices.Equal(v, []string{"encerrada:encerrada", "mudou:"}) {
		t.Errorf("encerrar: %s, avisos %v", fim.Op, v)
	}
	if s.estado().Live != nil {
		t.Error("a live continua")
	}
	if r := fala(t, url, "encerrar", nil); r.Op != "ok" {
		t.Errorf("encerrar sem live: %+v", r)
	}
}

func TestMensagemIniciarAssume(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	comPrograma(t, url)
	a, _ := entra(t, url, "ana")
	espera(t, "ana conectar", 10*time.Second, func() bool { return conectados(s) == 1 })
	r := fala(t, url, "iniciar", pedidoIniciar(campos{"live": "fedcba9876543210"}))
	// o aviso do fim da antiga nao pode ser lido como se fosse da nova
	if v := avisos(r); r.Op != "pronto" || !slices.Equal(v, []string{"mudou:fedcba9876543210"}) {
		t.Errorf("iniciar outra vez: %s %s, avisos %v", r.Op, r.Motivo, v)
	}
	espera(t, "ana ser desligada", 3*time.Second, fechada(a))
	if e := fala(t, url, "estado", nil); e.Live != "fedcba9876543210" || s.estado().Live == nil {
		t.Errorf("estado: %q", e.Live)
	}
}

// Um iniciar ou um entrar errado nao mexe na live que esta no ar.
func TestMensagemErros(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	_, o := ofertaDeAmigo(t, "H265r")
	erra(t, url, "versao", "estado", campos{"v": 2})
	erra(t, url, "versao", "dancar", nil)
	erra(t, url, "versao", "lista", nil)
	erra(t, url, "semLive", "entrar", campos{"amigo": "ana", "oferta": o})
	erra(t, url, "semLive", "tirar", campos{"amigo": "ana"})
	erra(t, url, "semLive", "reassumir", campos{"live": nomeLive})
	comPrograma(t, url)
	s.balcao.mu.Lock()
	s.balcao.recentes = nil // o limite de mensagens tem o teste dele
	s.balcao.mu.Unlock()
	erra(t, url, "semLive", "iniciar", pedidoIniciar(campos{"retoma": true}))
	for _, mau := range []campos{
		{"live": "0123"}, {"live": "zzzzzzzzzzzzzzzz"}, {"largura": 0}, {"altura": 9000}, {"fps": 0}, {"largura": 7680, "altura": 4320},
		{"rotas": []string{"isto"}}, {"rotas": []string{"192.168.0.1:0"}}, {"rotas": slices.Repeat([]string{"192.168.0.1:5000"}, 7)},
	} {
		erra(t, url, "oferta", "iniciar", pedidoIniciar(mau))
	}
	s.balcao.mu.Lock()
	s.balcao.recentes = nil
	s.balcao.mu.Unlock()
	candidato := "a=candidate:1 1 udp 1 192.168.0.5 5000 typ host\r\n"
	sem := o[:strings.Index(o, "a=candidate:")]
	for _, mau := range []campos{
		{"amigo": "", "oferta": o},
		{"amigo": strings.Repeat("a", maxAmigo+1), "oferta": o},
		{"amigo": "ana", "oferta": "isto não é SDP"},
		{"amigo": "ana", "oferta": ""},
		{"amigo": "ana", "oferta": "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n"},
		{"amigo": "ana", "oferta": sem + strings.Repeat(candidato, maxCandidatosAmigo+1)},
		{"amigo": "ana", "oferta": o + "a=x:" + strings.Repeat("a", maxOfertaAmigo) + "\r\n"},
	} {
		erra(t, url, "oferta", "entrar", mau)
	}
	// a live e 1080p60 (123): quem anuncia 120 nao decodifica
	codecsTeste["H265baixo"] = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH265, ClockRate: 90000, SDPFmtpLine: strings.Replace(h265Recebe, "180", "120", 1)}
	for _, codec := range []string{"H265baixo", "H264"} {
		_, fraco := ofertaDeAmigo(t, codec)
		erra(t, url, "codec", "entrar", campos{"amigo": "ana", "oferta": fraco})
	}
	erra(t, url, "oferta", "tirar", nil)
	if e := fala(t, url, "estado", nil); e.Live != nomeLive || lugares(s) != 0 {
		t.Errorf("a live %q, com %d lugares ocupados", e.Live, lugares(s))
	}
}

func TestMensagemSemLugar(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		motivo string
		muda   func(*config)
	}{
		{"cheio", func(c *config) { c.maxEspectadores = 1 }},
		{"semBanda", func(c *config) { c.totalMbps = 2*pisoMbps*cabecalhos - 0.1 }},
	} {
		t.Run(c.motivo, func(t *testing.T) {
			s, url := sobe(t, c.muda)
			comPrograma(t, url)
			a, _ := entra(t, url, "ana")
			espera(t, "a primeira conectar", 10*time.Second, func() bool { return conectados(s) == 1 })
			_, o := ofertaDeAmigo(t, "H265r")
			erra(t, url, c.motivo, "entrar", campos{"amigo": "bia", "oferta": o})
			// a conexao nova da mesma pessoa cabe: a antiga sai antes da conta
			b, _ := entra(t, url, "ana")
			espera(t, "a antiga fechar", 3*time.Second, fechada(a))
			espera(t, "a nova conectar", 10*time.Second, func() bool { return conectados(s) == 1 })
			if fechada(b)() || lugares(s) != 1 {
				t.Errorf("%d lugares ocupados", lugares(s))
			}
		})
	}
}

// O mesmo amigo refaz a oferta sem ter fechado a antiga: um lugar so, e o teto nao cai.
func TestMensagemAmigoReconecta(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	f, _ := comPrograma(t, url)
	a, _ := entra(t, url, "ana")
	b, _ := entra(t, url, "bia")
	c, _ := entra(t, url, "caio")
	espera(t, "os tres", 10*time.Second, func() bool { return conectados(s) == 3 })
	fala(t, url, "estado", nil)
	b2, r := entra(t, url, "bia")
	espera(t, "a velha fechar", 3*time.Second, fechada(b))
	espera(t, "a nova conectar", 10*time.Second, func() bool { return conectados(s) == 3 })
	if v := append(avisos(r), avisos(fala(t, url, "estado", nil))...); lugares(s) != 3 || !slices.Equal(v, []string{"amigoSaiu:trocado:bia", "amigoEntrou:bia"}) {
		t.Errorf("%d lugares, avisos %v", lugares(s), v)
	}
	espera(t, "o teto de 3", time.Second, func() bool {
		return f.ve(func() bool { return f.retorno != nil && f.retorno[22] == 3 })
	})
	// tirar leva tudo daquele amigo, e so dele
	fala(t, url, "tirar", campos{"amigo": "bia"})
	espera(t, "a nova de bia fechar", 3*time.Second, fechada(b2))
	if lugares(s) != 2 || fechada(a)() || fechada(c)() {
		t.Errorf("sobraram %d lugares", lugares(s))
	}
}

// A mesma conta com o mesmo certificado e o mesmo PC, mesmo com outro peerId. Dois PCs da mesma conta sao dois.
func TestMensagemMesmaContaMesmoCertificado(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	comPrograma(t, url)
	_, o := ofertaDeAmigo(t, "H265r")
	_, outro := ofertaDeAmigo(t, "H265r")
	for _, c := range []struct {
		amigo, quem, oferta string
		lugares             int
	}{
		{"peer1", "conta", o, 1}, {"peer2", "conta", o, 1}, {"peer3", "conta", outro, 2}, {"peer4", "", outro, 3}, {"peer5", "outra", outro, 4},
	} {
		if r := fala(t, url, "entrar", campos{"amigo": c.amigo, "quem": c.quem, "oferta": c.oferta}); r.Op != "entrou" || lugares(s) != c.lugares {
			t.Errorf("%s: %s %s, %d lugares, esperado %d", c.amigo, r.Op, r.Motivo, lugares(s), c.lugares)
		}
	}
}

func TestMensagemLimite(t *testing.T) {
	t.Parallel()
	_, url := sobe(t, nil)
	comPrograma(t, url) // 1 mensagem
	for range maxPorJanela - 1 {
		if r := fala(t, url, "estado", nil); r.Op != "estado" {
			t.Fatalf("dentro do limite: %+v", r)
		}
	}
	erra(t, url, "muitosPedidos", "estado", nil)
	_, o := ofertaDeAmigo(t, "H265r")
	erra(t, url, "muitosPedidos", "entrar", campos{"amigo": "ana", "oferta": o})
	// expulsar e parar nunca esperam
	for range 3 {
		if r := fala(t, url, "tirar", campos{"amigo": "ana"}); r.Op != "ok" {
			t.Fatalf("tirar: %+v", r)
		}
	}
	if r := fala(t, url, "encerrar", nil); r.Op != "ok" {
		t.Fatalf("encerrar: %+v", r)
	}
}

func TestMensagemFilaDeAvisos(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	for i := range maxAvisos + 5 {
		s.avisa("amigoEntrou", "amigo", strconv.Itoa(i))
	}
	v := avisos(fala(t, url, "estado", nil))
	if len(v) != maxAvisos || v[0] != "amigoEntrou:5" || v[len(v)-1] != "amigoEntrou:68" {
		t.Errorf("%d avisos, de %v a %v", len(v), v[:1], v[len(v)-1:])
	}
}

func TestMensagemHTTP(t *testing.T) {
	t.Parallel()
	_, url := sobe(t, nil)
	const ok = `{"v":1,"n":1,"op":"estado"}`
	for _, c := range []struct {
		token, tipo, corpo string
		codigo             int
	}{
		{"errado", "application/json", ok, http.StatusUnauthorized},
		{tokenTeste, "text/plain", ok, http.StatusUnsupportedMediaType},
		{tokenTeste, "application/json", "isto", http.StatusBadRequest},
		{tokenTeste, "application/json", ok + strings.Repeat(" ", maxMensagem), http.StatusRequestEntityTooLarge},
		{tokenTeste, "application/json; charset=utf-8", ok, http.StatusOK},
	} {
		if codigo, b := mensagemCrua(t, url, c.token, c.tipo, c.corpo); codigo != c.codigo {
			t.Errorf("%s %d bytes: %d %s", c.tipo, len(c.corpo), codigo, bytes.TrimSpace(b))
		}
	}
}

func TestSemModoTeste(t *testing.T) {
	t.Parallel()
	_, url := sobe(t, func(c *config) { c.modoTeste = false })
	for _, r := range []struct{ metodo, caminho string }{
		{"POST", "/mensagem"}, {"POST", "/whip"}, {"POST", "/whep"}, {"DELETE", "/whip/x"}, {"DELETE", "/whep/x"}, {"GET", "/"},
	} {
		if codigo, _, _ := pede(t, r.metodo, url+r.caminho, tokenTeste, ""); codigo != http.StatusNotFound {
			t.Errorf("%s %s: %d", r.metodo, r.caminho, codigo)
		}
	}
	if codigo, _, _ := pede(t, "GET", url+"/estado", tokenTeste, ""); codigo != http.StatusOK {
		t.Errorf("/estado: %d", codigo)
	}

	base := []string{"-ip", "192.168.0.110"}
	env := func(string) string { return tokenTeste }
	c, err := leConfig(base, env)
	if err != nil || c.modoTeste || c.prazo() != prazoConectar {
		t.Errorf("padrao: %v, modo de teste %v, prazo %v", err, c.modoTeste, c.prazo())
	}
	c, err = leConfig(append(base, "-modo-teste", "-prazo-conectar", "180s"), env)
	if err != nil || !c.modoTeste || c.prazo() != 3*time.Minute {
		t.Errorf("modo de teste: %v, %v, prazo %v", err, c.modoTeste, c.prazo())
	}
	for _, mau := range [][]string{
		{"-prazo-conectar", "180s"}, {"-modo-teste", "-prazo-conectar", "0s"}, {"-modo-teste", "-http", "192.168.0.110:8787"},
		{"-modo-teste", "-http", "127.0.0.2:8787"},
	} {
		if _, err := leConfig(append(base, mau...), env); err == nil {
			t.Errorf("%v devia ser recusado", mau)
		}
	}
}

func TestNivelEImpressao(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ largura, altura, fps, nivel int }{
		{1280, 720, 30, 93}, {1280, 720, 60, 120}, {1920, 1080, 30, 120}, {1920, 1080, 60, 123}, {2560, 1440, 30, 150},
		{2560, 1440, 60, 150}, {3440, 1440, 60, 153}, {3840, 2160, 120, 0},
	} {
		if n := nivelPara(c.largura, c.altura, c.fps); n != c.nivel {
			t.Errorf("%dx%d a %d: nivel %d, esperado %d", c.largura, c.altura, c.fps, n, c.nivel)
		}
	}
	if n := (formato{fmtp: "profile-id=1"}).nivel(); n != 93 {
		t.Errorf("sem level-id vale %d", n)
	}
	if v := impressao("v=0\r\na=fingerprint:sha-256 AB:CD\r\na=x\r\n"); v != "sha-256 ab:cd" || impressao("v=0") != "" {
		t.Errorf("impressao %q", v)
	}
}

// 14 s sem mensagem de quem transmite a live segue; 16 s, ela acaba. O programa continua mandando o tempo todo.
func TestMensagemSilencio(t *testing.T) {
	if testing.Short() {
		t.Skip("leva ~16 s")
	}
	t.Parallel()
	t.Run("quem transmite calou", func(t *testing.T) {
		t.Parallel()
		s, url := sobe(t, nil)
		comPrograma(t, url)
		time.Sleep(14 * time.Second)
		if s.estado().Live == nil {
			t.Fatal("acabou antes de 14 s")
		}
		fala(t, url, "estado", nil) // deu sinal: a conta recomeca
		time.Sleep(14 * time.Second)
		if s.estado().Live == nil {
			t.Fatal("acabou mesmo com sinal no meio")
		}
		time.Sleep(2 * time.Second)
		if s.estado().Live != nil {
			t.Fatal("16 s sem mensagem e a live continua")
		}
		if v := avisos(fala(t, url, "estado", nil)); !slices.Equal(v, []string{"encerrada:semCanal", "mudou:"}) {
			t.Errorf("avisos: %v", v)
		}
	})
	t.Run("o programa sumiu", func(t *testing.T) {
		t.Parallel()
		s, url := sobe(t, nil)
		v := avisos(fala(t, url, "iniciar", pedidoIniciar(nil))) // ninguem liga o programa
		espera(t, "a live acabar", semPrograma+3*time.Second, func() bool {
			time.Sleep(time.Second)
			v = append(v, avisos(fala(t, url, "estado", nil))...)
			return s.estado().Live == nil && len(v) > 2
		})
		if !slices.Equal(v, []string{"mudou:" + nomeLive, "encerrada:semPrograma", "mudou:"}) {
			t.Errorf("avisos: %v", v)
		}
	})
}

// Quem nunca conecta perde a vaga no prazo, e quem transmite fica sabendo.
func TestMensagemNaoConectou(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, func(c *config) { c.prazoConectar = time.Second })
	comPrograma(t, url)
	_, o := ofertaDeAmigo(t, "H265r")
	fala(t, url, "entrar", campos{"amigo": "ana", "oferta": o})
	espera(t, "a vaga sair", 3*time.Second, func() bool { return lugares(s) == 0 })
	var v []string // a vaga sai antes de o aviso ser guardado
	espera(t, "o aviso", 3*time.Second, func() bool {
		v = append(v, avisos(fala(t, url, "estado", nil))...)
		return len(v) > 0
	})
	if !slices.Equal(v, []string{"amigoSaiu:caiu:ana"}) {
		t.Errorf("avisos: %v", v)
	}
}

// Com a resposta copiada a mao, o amigo so comeca depois dos 10 s em que o Pion desistiria.
func TestPrazoLongoEsperaOAmigo(t *testing.T) {
	if testing.Short() {
		t.Skip("leva ~12 s")
	}
	t.Parallel()
	s, url := sobe(t, func(c *config) { c.prazoConectar = 30 * time.Second })
	comPrograma(t, url)
	a, o := ofertaDeAmigo(t, "H265r")
	r := fala(t, url, "entrar", campos{"amigo": "ana", "oferta": o})
	time.Sleep(12 * time.Second)
	fala(t, url, "estado", nil)
	responde(t, a, r.Resposta)
	espera(t, "conectar depois de 12 s", 8*time.Second, func() bool { return conectados(s) == 1 })
}

// E os testes do servidor nao param: sao eles que abrem o firewall daqui para o endereco do amigo.
func TestPrazoLongoInsisteNoEndereco(t *testing.T) {
	t.Parallel()
	_, url := sobe(t, func(c *config) { c.prazoConectar = 30 * time.Second })
	comPrograma(t, url)
	mudo, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer mudo.Close()
	porta := mudo.LocalAddr().(*net.UDPAddr).Port
	_, o := ofertaDeAmigo(t, "H265r")
	linhas := slices.DeleteFunc(strings.Split(o, "\r\n"), func(l string) bool { return strings.HasPrefix(l, "a=candidate:") })
	i := slices.IndexFunc(linhas, func(l string) bool { return strings.HasPrefix(l, "a=mid:") })
	linhas = slices.Insert(linhas, i+1, fmt.Sprintf("a=candidate:1 1 udp 2130706431 127.0.0.1 %d typ host", porta))
	fala(t, url, "entrar", campos{"amigo": "ana", "oferta": strings.Join(linhas, "\r\n")})
	_ = mudo.SetReadDeadline(time.Now().Add(6 * time.Second))
	inicio, depois, b := time.Now(), 0, make([]byte, 1500)
	for depois < 3 {
		n, _, err := mudo.ReadFrom(b)
		if err != nil {
			t.Fatalf("depois de 4 s chegaram so %d testes de rota", depois)
		}
		if stun.IsMessage(b[:n]) && time.Since(inicio) > 4*time.Second {
			depois++
		}
	}
}

// aoFechar roda um passo do teste no meio do fim de uma live, quando ela ja saiu do ar.
type aoFechar struct {
	entrada
	antes func()
}

func (a aoFechar) fecha() {
	a.antes()
	a.entrada.fecha()
}

// A live acaba sozinha enquanto chega um iniciar: o "encerrada" dela nao pode ser lido como se fosse da nova.
func TestMensagemFimNaoCaiNaFilaDaNova(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	fala(t, url, "iniciar", pedidoIniciar(nil))
	var nova respostaMsg
	s.mu.Lock()
	l := s.live
	l.ent = aoFechar{l.ent, func() {
		nova = fala(t, url, "iniciar", pedidoIniciar(campos{"live": "fedcba9876543210"}))
	}}
	s.mu.Unlock()
	l.encerra(fimSemPrograma)
	v := append(avisos(nova), avisos(fala(t, url, "estado", nil))...)
	if !slices.Equal(v, []string{"mudou:fedcba9876543210"}) {
		t.Errorf("avisos: %v", v)
	}
}

func TestMensagemRotasFiltradas(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	s.cfg.ip = net.IPv4(192, 0, 2, 1) // fora do modo de teste, o proprio aparelho tambem nao vale
	r := fala(t, url, "iniciar", pedidoIniciar(campos{"rotas": []string{
		"224.0.0.1:5000", "255.255.255.255:9", "0.0.0.0:1", "[::1]:5", "127.0.0.1:5000", "192.168.0.5:5000",
	}}))
	if r.Op != "pronto" {
		t.Fatalf("iniciar: %s %s", r.Op, r.Motivo)
	}
	s.mu.Lock()
	rotas := s.live.ent.(*entradaUDP).rotas
	s.mu.Unlock()
	if want := []netip.AddrPort{netip.MustParseAddrPort("192.168.0.5:5000")}; !slices.Equal(rotas, want) {
		t.Errorf("rotas: %v", rotas)
	}
}

// Uma oferta que o Pion recusa nao derruba a conexao boa que o mesmo amigo ja tem.
func TestMensagemOfertaRuimNaoDerrubaABoa(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	comPrograma(t, url)
	a, _ := entra(t, url, "ana")
	espera(t, "ana conectar", 10*time.Second, func() bool { return conectados(s) == 1 })
	fala(t, url, "estado", nil)
	_, o := ofertaDeAmigo(t, "H265r")
	for _, falta := range []string{"a=fingerprint:", "a=ice-ufrag:"} {
		ruim := strings.Join(slices.DeleteFunc(strings.Split(o, "\r\n"), func(l string) bool { return strings.HasPrefix(l, falta) }), "\r\n")
		r := fala(t, url, "entrar", campos{"amigo": "ana", "oferta": ruim})
		if v := avisos(r); r.Motivo != "oferta" || len(v) != 0 || lugares(s) != 1 || fechada(a)() {
			t.Errorf("sem %s: %s %q, %d lugares, avisos %v", falta, r.Op, r.Motivo, lugares(s), v)
		}
	}
}

// A live acaba no meio de um entrar: o motivo e semLive, e nao oferta ruim nem erro do servidor.
func TestMensagemEntrarNoFimDaLive(t *testing.T) {
	t.Parallel()
	s, url := sobe(t, nil)
	comPrograma(t, url)
	_, o := ofertaDeAmigo(t, "H265r")
	quem := identidade{amigo: "ana"}
	if _, _, err := s.entra(o, quem); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	l := s.live
	s.mu.Unlock()
	velha := l.espectadores()[0]

	// com a fila de avisos presa, a conexao nova para depois de entrar na lista, ao avisar a saida da velha
	s.balcao.mu.Lock()
	fim := make(chan error, 1)
	go func() {
		_, _, err := s.entra(o, quem)
		fim <- err
	}()
	var nova *espectador
	for prazo := time.Now().Add(3 * time.Second); nova == nil && time.Now().Before(prazo); time.Sleep(time.Millisecond) {
		if v := l.espectadores(); len(v) == 1 && v[0] != velha {
			nova = v[0]
		}
	}
	if nova == nil {
		s.balcao.mu.Unlock()
		t.Fatal("a conexao nova nao entrou")
	}
	// o que o encerra faz com ela
	s.mu.Lock()
	s.live = nil
	s.mu.Unlock()
	_ = nova.pc.Close()
	s.balcao.mu.Unlock()
	if err := <-fim; !errors.Is(err, errSemLive) {
		t.Errorf("entrar: %v", err)
	}
	l.encerra(fimSemPrograma)
}
