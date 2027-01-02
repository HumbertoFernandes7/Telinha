// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/pion/rtcp"
)

// Recorte de uma oferta do Chromium: a ordem dos codecs, os dois perfis de H.265 e um RTX para cada vídeo.
var ofertaChromium = strings.ReplaceAll(`v=0
o=- 1 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=video 9 UDP/TLS/RTP/SAVPF 96 97 45 46 49 50 51 52 103 104
c=IN IP4 0.0.0.0
a=mid:0
a=extmap:4 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01
a=sendonly
a=rtpmap:96 VP8/90000
a=rtcp-fb:96 nack pli
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=rtpmap:45 AV1/90000
a=fmtp:45 level-idx=5;profile=0;tier=0
a=rtpmap:46 rtx/90000
a=fmtp:46 apt=45
a=rtpmap:49 H265/90000
a=rtcp-fb:49 nack pli
a=fmtp:49 level-id=180;profile-id=2;tier-flag=0;tx-mode=SRST
a=rtpmap:50 rtx/90000
a=fmtp:50 apt=49
a=rtpmap:51 H265/90000
a=rtcp-fb:51 nack pli
a=fmtp:51 level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST
a=rtpmap:52 rtx/90000
a=fmtp:52 apt=51
a=rtpmap:103 H264/90000
a=fmtp:103 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f
a=rtpmap:104 rtx/90000
a=fmtp:104 apt=103
m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtpmap:111 opus/48000/2
a=rtcp-fb:111 transport-cc
a=fmtp:111 minptime=10;useinbandfec=1
a=rtpmap:63 red/48000/2
a=fmtp:63 111/111
a=rtpmap:9 G722/8000
`, "\n", "\r\n")

func TestFiltraOferta(t *testing.T) {
	live := formato{nome: "H265", fmtp: h265}
	texto, video, audio, err := filtraOferta(ofertaChromium, func(f formato) bool { return mesmoFormato(live, f) })
	if err != nil {
		t.Fatal(err)
	}
	if video.pt != 51 || video.rtx != 52 || video.relogio != 90000 || video.fmtp != h265Recebe {
		t.Errorf("devia escolher o H.265 Main com os parâmetros da oferta: %+v", video)
	}
	if audio == nil || audio.pt != 111 || audio.canais != 2 || audio.mime() != "audio/opus" {
		t.Errorf("som: %+v", audio)
	}
	for _, quer := range []string{"m=video 9 UDP/TLS/RTP/SAVPF 51 52\r\n", "a=fmtp:52 apt=51", "a=rtcp-fb:51 nack pli", "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", "a=extmap:4 "} {
		if !strings.Contains(texto, quer) {
			t.Errorf("sumiu %q:\n%s", quer, texto)
		}
	}
	for _, nao := range []string{"VP8", "AV1", "H264", "profile-id=2", "red/", "G722", ":97 ", ":50 "} {
		if strings.Contains(texto, nao) {
			t.Errorf("sobrou %q:\n%s", nao, texto)
		}
	}
	// quem transmite: vale o primeiro da ordem dele que dê para repassar
	if _, video, _, _ = filtraOferta(ofertaChromium, repassavel); video.nome != "AV1" {
		t.Errorf("devia ser o AV1, o primeiro repassável: %+v", video)
	}
	if _, _, _, err = filtraOferta(ofertaChromium, func(formato) bool { return false }); !errors.Is(err, errSemVideo) {
		t.Errorf("sem codec aceito: %v", err)
	}
}

func TestEnderecos(t *testing.T) {
	for ip, aceito := range map[string]bool{
		"192.168.0.20": true, "10.1.2.3": true, "203.0.113.7": true,
		"127.0.0.1": false, "::1": false, "::ffff:127.0.0.1": false, "0.0.0.0": false, "::": false,
		"224.0.0.251": false, "239.1.1.1": false, "ff02::1": false, "255.255.255.255": false,
	} {
		if enderecoAceito(net.ParseIP(ip), false) != aceito {
			t.Errorf("%s: esperado %v", ip, aceito)
		}
	}
	if !enderecoAceito(net.ParseIP("127.0.0.1"), true) || enderecoAceito(net.ParseIP("0.0.0.0"), true) {
		t.Error("nos testes só o próprio aparelho passa a valer")
	}

	candidatos := func(n int) string {
		return ofertaChromium + strings.Repeat("a=candidate:1 1 udp 1 192.168.0.5 5000 typ host\r\n", n)
	}
	if _, _, _, err := filtraOferta(candidatos(maxCandidatos), repassavel); err != nil {
		t.Errorf("no limite: %v", err)
	}
	if _, _, _, err := filtraOferta(candidatos(maxCandidatos+1), repassavel); !errors.Is(err, errOferta) {
		t.Errorf("acima do limite: %v", err)
	}
}

func TestMesmoFormato(t *testing.T) {
	h264 := func(fmtp string) formato { return formato{nome: "H264", fmtp: fmtp} }
	for _, c := range []struct {
		a, b  formato
		igual bool
	}{
		{formato{nome: "H265", fmtp: h265}, formato{nome: "h265", fmtp: h265Recebe}, true},
		{formato{nome: "H265"}, formato{nome: "H265", fmtp: h265Recebe}, true}, // sem parâmetros: Main, SRST
		{formato{nome: "H265", fmtp: h265}, formato{nome: "H265", fmtp: "level-id=180;profile-id=2"}, false},
		{formato{nome: "H265"}, formato{nome: "AV1"}, false},
		{h264("packetization-mode=1;profile-level-id=640032"), h264("profile-level-id=64001F; packetization-mode=1"), true},
		{h264("packetization-mode=1;profile-level-id=640032"), h264("packetization-mode=1;profile-level-id=42001f"), false},
		{h264("packetization-mode=1;profile-level-id=42001f"), h264("profile-level-id=42001f"), false},
		{formato{nome: "AV1", fmtp: "level-idx=5;profile=0"}, formato{nome: "AV1"}, true},
		{formato{nome: "AV1", fmtp: "profile=1"}, formato{nome: "AV1"}, false},
	} {
		if mesmoFormato(c.a, c.b) != c.igual {
			t.Errorf("%+v x %+v: esperado %v", c.a, c.b, c.igual)
		}
	}
}

func TestSomaFmtp(t *testing.T) {
	sdp := "a=rtpmap:51 H265/90000\r\na=fmtp:51 level-id=123\r\na=rtpmap:9 X/1\r\n"
	if got := somaFmtp(sdp, 51, "level-id=93", "a=1"); got != "a=rtpmap:51 H265/90000\r\na=fmtp:51 level-id=123;a=1\r\na=rtpmap:9 X/1\r\n" {
		t.Errorf("com fmtp: %q", got)
	}
	if got := somaFmtp(sdp, 9, "a=1", "b=2"); !strings.HasSuffix(got, "a=rtpmap:9 X/1\r\na=fmtp:9 a=1;b=2\r\n") {
		t.Errorf("sem fmtp: %q", got)
	}
	if somaFmtp(sdp, 7, "a=1") != sdp {
		t.Error("codec que não existe: a SDP não pode mudar")
	}
}

func TestSequencia(t *testing.T) {
	var c sequencia
	passos := []struct {
		seq       uint16
		reenviado bool
		novo      bool
		perdidos  int64
	}{
		{65534, false, true, 0},
		{65535, false, true, 0},
		{2, false, true, 2}, // 0 e 1 não vieram, passando pela virada do contador
		{2, true, false, 2}, // reenvio de um que já chegou: o navegador testando a banda
		{1, true, true, 1},
		{1, true, false, 1},
		{0, false, true, 0}, // só atrasou
		{3, false, true, 0},
	}
	for _, p := range passos {
		if novo := c.novo(p.seq, p.reenviado); novo != p.novo || c.perdidos.Load() != p.perdidos {
			t.Errorf("seq %d: novo=%v perdidos=%d, esperado %v e %d", p.seq, novo, c.perdidos.Load(), p.novo, p.perdidos)
		}
	}
	if c.recuperados.Load() != 1 {
		t.Errorf("recuperados: %d", c.recuperados.Load())
	}
	c.novo(10000, false)
	if c.novo(10000-janelaSeq, false) {
		t.Error("um pacote mais velho que a janela não pode passar")
	}
}

func TestMedida(t *testing.T) {
	agora := time.Now()
	m := medida{}
	relatorio := &rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{
		{SSRC: 1, FractionLost: 255},
		{SSRC: 7, LastSequenceNumber: 9000, TotalLost: 12, Jitter: 180, LastSenderReport: ntp32(agora.Add(-150 * time.Millisecond)), Delay: 65536 / 10},
	}}
	if m.anota([]rtcp.Packet{relatorio}, 7, agora) {
		t.Error("um relatório não pede quadro completo")
	}
	if m.perdidos != 12 || m.jitterMs != 2 || m.rttMs < 49 || m.rttMs > 51 {
		t.Errorf("12 perdidos, jitter 2 ms e RTT 50 ms: %v %v %v", m.perdidos, m.jitterMs, m.rttMs)
	}
	relatorio.Reports[1].LastSequenceNumber, relatorio.Reports[1].TotalLost = 9400, 112
	m.anota([]rtcp.Packet{relatorio}, 7, agora)
	if perda, _, _ := m.resume(agora); perda != 25 || m.perdaPct != 25 {
		t.Errorf("100 perdidos em 400 são 25%%: %v %v", perda, m.perdaPct)
	}
	relatorio.Reports[1].LastSequenceNumber, relatorio.Reports[1].TotalLost = 9800, 1<<24-3
	if !m.anota([]rtcp.Packet{relatorio, &rtcp.FullIntraRequest{}, &rtcp.TransportLayerNack{Nacks: []rtcp.NackPair{{PacketID: 5, LostPackets: 3}}}}, 7, agora) {
		t.Error("o FIR pede quadro completo")
	}
	if m.perdidos != 0 || m.pedeReenvio != 3 || m.pedeQuadro != 1 {
		t.Errorf("perdidos negativos viram 0, 3 reenvios, 1 quadro: %v %v %v", m.perdidos, m.pedeReenvio, m.pedeQuadro)
	}
	if perda, _, _ := m.resume(agora); perda != 0 {
		t.Errorf("duplicados não são perda: %v", perda)
	}
}

func TestConfig(t *testing.T) {
	arquivo := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(arquivo, []byte(tokenTeste+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := func(v string) func(string) string { return func(string) string { return v } }
	ok := []string{"-ip", "192.168.0.50"}
	c, err := leConfig(append(ok, "-token-arquivo", arquivo), env(""))
	if err != nil || c.stun != "" || c.http != "127.0.0.1:8787" || c.maxEspectadores != 5 || c.pesoEntrada != 0.5 {
		t.Fatalf("%v %+v", err, c)
	}
	if d, err := leConfig(ok, env(tokenTeste)); err != nil || d.token != c.token {
		t.Errorf("o token da variável e o do arquivo são o mesmo: %v", err)
	}
	for _, args := range [][]string{
		{}, {"-ip", "0.0.0.0"}, {"-ip", "::"}, {"-ip", "casa"},
		{"-ip", "192.168.0.50", "-http", ":8787"}, {"-ip", "192.168.0.50", "-http", "0.0.0.0:8787"}, {"-ip", "192.168.0.50", "-http", "[::]:8787"},
		{"-ip", "192.168.0.50", "-http", "-"},
		{"-ip", "192.168.0.50", "-stun", "stun.exemplo.com"}, {"-ip", "192.168.0.50", "-stun", ":3478"},
		{"-ip", "192.168.0.50", "-total-mbps", "1"}, {"-ip", "192.168.0.50", "-total-mbps", "8.5"}, {"-ip", "192.168.0.50", "-max-espectadores", "0"},
		{"-ip", "192.168.0.50", "-peso-entrada", "-0.1"}, {"-ip", "192.168.0.50", "-peso-entrada", "NaN"}, {"-ip", "192.168.0.50", "-peso-entrada", "Inf"},
	} {
		if _, err := leConfig(args, env(tokenTeste)); err == nil {
			t.Errorf("devia recusar %v", args)
		}
	}
	if _, err := leConfig(append(ok, "-modo-teste", "-http", "-"), env(tokenTeste)); err != nil {
		t.Error(err)
	}
	if c, err := leConfig(append(ok, "-peso-entrada", "0"), env(tokenTeste)); err != nil || c.pesoEntrada != 0 {
		t.Errorf("no cabo: %v, peso %v", err, c.pesoEntrada)
	}
	if _, err := leConfig(ok, env("curto")); err == nil || strings.Contains(err.Error(), "curto") {
		t.Errorf("token curto: %v", err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(arquivo, 0o644)
		if _, err := leConfig(append(ok, "-token-arquivo", arquivo), env("")); err == nil {
			t.Error("um token que outros usuários leem devia ser recusado")
		}
		// o que o systemd entrega ao serviço (LoadCredential) sai com leitura do grupo por causa da ACL, e vale
		_ = os.Chmod(arquivo, 0o440)
		servico := func(pasta string) func(string) string {
			return func(nome string) string {
				if nome == "CREDENTIALS_DIRECTORY" {
					return pasta
				}
				return ""
			}
		}
		if d, err := leConfig(append(ok, "-token-arquivo", arquivo), servico(filepath.Dir(arquivo)+"/")); err != nil || d.token != c.token {
			t.Errorf("o token entregue pelo systemd devia valer: %v", err)
		}
		if _, err := leConfig(append(ok, "-token-arquivo", arquivo), servico(t.TempDir())); err == nil {
			t.Error("fora da pasta do systemd, o modo do arquivo continua valendo")
		}
	}
}
