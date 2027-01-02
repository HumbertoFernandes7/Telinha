// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// O transporte do telinha-live.exe (C++) contra este servidor. `native-capture\build.cmd --test` faz o prova.exe: o mesmo
// transporte, com os mesmos comandos e avisos, e um video gravado no lugar da placa. Sem o exe (a CI daqui e Linux), pula.
const pastaExe = "../native-capture/bin/"

// gravado e um video H.265 imagem por imagem, com o resumo do que deve chegar ao amigo.
type gravado struct {
	arquivo string
	indice  map[[32]byte]int
	chave   map[int]bool // as que sao quadro-chave
	total   int
}

// leH265 separa o arquivo em imagens, por fora do que o programa faz. O que o programa tem de jogar fora (AUD, enchimento e
// SEI) nao entra no resumo, e o quadro-chave que veio sem VPS, SPS e PPS ganha os ultimos.
func leH265(t *testing.T, arquivo string) *gravado {
	t.Helper()
	b, err := os.ReadFile(arquivo)
	if err != nil {
		t.Fatal(err)
	}
	g := &gravado{arquivo: arquivo, indice: map[[32]byte]int{}, chave: map[int]bool{}}
	var imagem, cabecas [][]byte
	temFatia := false
	fecha := func() {
		if !temFatia {
			return
		}
		if tipo := imagem[0][0] >> 1 & 0x3F; tipo >= 16 && tipo <= 23 {
			imagem = append(slices.Clone(cabecas), imagem...)
		} else if tipo == 32 {
			cabecas = slices.Clone(imagem[:3])
		}
		g.chave[g.total] = imagem[0][0]>>1&0x3F == 32
		g.indice[sha256.Sum256(bytes.Join(imagem, nil))] = g.total
		g.total++
		imagem, temFatia = nil, false
	}
	inicio := []byte{0, 0, 1}
	for at := bytes.Index(b, inicio); at >= 0; {
		resto := b[at+3:]
		prox := bytes.Index(resto, inicio)
		nal := resto
		if prox >= 0 {
			nal = resto[:prox]
		}
		nal = bytes.TrimRight(nal, "\x00")
		tipo := nal[0] >> 1 & 0x3F
		if tipo >= 32 && tipo <= 35 || tipo < 32 && nal[2]&0x80 != 0 {
			fecha()
		}
		if tipo < 35 {
			imagem = append(imagem, nal)
			temFatia = temFatia || tipo < 32
		}
		if prox < 0 {
			break
		}
		at += 3 + prox
	}
	fecha()
	return g
}

// videoDeTeste inventa um video com os tamanhos que pegam na divisao dos pacotes: 1188 B e o maior NAL que vai inteiro, e 2372
// o maior que vai em dois pedacos. O transporte nao decodifica nada, entao o miolo pode ser sorteado.
func videoDeTeste(t *testing.T) *gravado {
	t.Helper()
	sorte := rand.New(rand.NewPCG(5, 6))
	var b []byte
	nal := func(tipo byte, tamanho int, primeiro bool) {
		if sorte.IntN(2) == 0 {
			b = append(b, 0)
		}
		b = append(b, 0, 0, 1, tipo<<1, 1)
		for i := 2; i < tamanho; i++ {
			c := byte(1 + sorte.IntN(255))
			if i == 2 {
				c = c&0x7F | 1
				if primeiro {
					c |= 0x80
				}
			}
			b = append(b, c)
		}
	}
	nal(35, 4, false)
	nal(32, 24, false)
	nal(33, 48, false)
	nal(34, 8, false)
	nal(39, 30, false)
	nal(19, 40000, true)
	tamanhos := []int{1187, 1188, 1189, 1190, 2372, 2373, 2375, 300, 3557, 3558, 12000, 25000}
	for i := range 60 {
		if i%3 == 0 {
			nal(35, 4, false)
		}
		tipo := byte(1)
		if i == 40 {
			tipo = 20 // quadro-chave sem VPS, SPS e PPS
		}
		nal(tipo, tamanhos[i%len(tamanhos)], true)
		switch i % 5 {
		case 1:
			nal(tipo, 1188, false) // duas fatias
		case 2:
			nal(38, 3000, false) // enchimento depois da imagem: nao vai, e a marca de fim fica na fatia
		case 3:
			nal(40, 20, false)
		}
	}
	arquivo := filepath.Join(t.TempDir(), "video.h265")
	if err := os.WriteFile(arquivo, b, 0o600); err != nil {
		t.Fatal(err)
	}
	g := leH265(t, arquivo)
	if g.total != 61 || len(g.indice) != 61 {
		t.Fatalf("%d imagens, %d diferentes", g.total, len(g.indice))
	}
	return g
}

// passou e um datagrama que a ponte viu, ja decifrado.
type passou struct {
	em    time.Time
	conta uint64
	m     []byte
	tam   int
}

func (p passou) tipo() byte   { return p.m[0] }
func (p passou) seq() uint16  { return binary.BigEndian.Uint16(p.m[3:]) }
func (p passou) fim() bool    { return p.m[2]&0x80 != 0 } // da imagem
func (p passou) hora() uint32 { return binary.BigEndian.Uint32(p.m[5:]) }

// nal diz o tipo do NAL que o pacote leva, inteiro ou em pedaco.
func (p passou) nal() byte {
	c := p.m[13:]
	if tipo := c[0] >> 1 & 0x3F; tipo != 49 {
		return tipo
	}
	return c[2] & 0x3F
}

// ponte fica entre o programa e o servidor, em 127.0.0.1: anota tudo que os dois mandam, e perde, cala ou repete.
type ponte struct {
	t        *testing.T
	pc, srv  *net.UDPConn
	programa atomic.Pointer[netip.AddrPort]
	perde    atomic.Uint32 // por mil, nos dois sentidos
	muda     atomic.Bool
	ataca    atomic.Bool // cada datagrama do servidor chega tambem repetido e mexido
	comeFim  atomic.Bool // o ultimo pacote de cada imagem se perde, menos no reenvio

	le, leSrv cipher.AEAD
	k         chaves
	mu        sync.Mutex
	doPC      []passou
	doSrv     []passou // so o que passou
}

func novaPonte(t *testing.T, srv *net.UDPAddr) *ponte {
	t.Helper()
	p := &ponte{t: t}
	var err error
	if p.pc, err = net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}); err != nil {
		t.Fatal(err)
	}
	if p.srv, err = net.DialUDP("udp4", nil, srv); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.pc.Close(); _ = p.srv.Close() })
	_ = p.pc.SetReadBuffer(1 << 20)
	_ = p.srv.SetReadBuffer(1 << 20)
	return p
}

func (p *ponte) passa() bool { return !p.muda.Load() && rand.Uint32N(1000) >= p.perde.Load() }

func (p *ponte) anota(lista *[]passou, a cipher.AEAD, sal [4]byte, d []byte) (v passou) {
	conta := binary.BigEndian.Uint64(d[4:])
	n := nonce(sal, conta)
	m, err := a.Open(nil, n[:], d[tamCab:], d[:tamCab])
	if err != nil {
		p.t.Errorf("datagrama que nao abre: %v", err)
		return passou{m: []byte{0}}
	}
	v = passou{time.Now(), conta, m, len(d)}
	p.mu.Lock()
	*lista = append(*lista, v)
	p.mu.Unlock()
	return v
}

func (p *ponte) roda(k chaves) {
	p.k, p.le, p.leSrv = k, gcm(k.sobe), gcm(k.desce)
	go func() {
		b := make([]byte, 2000)
		for {
			n, de, err := p.pc.ReadFromUDPAddrPort(b)
			if err != nil {
				return
			}
			p.programa.Store(&de)
			v := p.anota(&p.doPC, p.le, k.salSobe, b[:n])
			if p.passa() && !(p.comeFim.Load() && v.tipo() == mVideo && v.fim()) {
				_, _ = p.srv.Write(b[:n])
			}
		}
	}()
	go func() {
		b := make([]byte, 2000)
		var eco []byte // o primeiro
		for {
			n, err := p.srv.Read(b)
			if err != nil {
				return
			}
			if !p.passa() {
				continue
			}
			p.anota(&p.doSrv, p.leSrv, k.salDesce, b[:n])
			if eco == nil && len(b[:n]) == tamCab+8+tamTag {
				eco = bytes.Clone(b[:n])
			}
			vezes := 1
			if p.ataca.Load() {
				vezes = 2
			}
			for range vezes {
				_, _ = p.pc.WriteToUDPAddrPort(b[:n], *p.programa.Load())
			}
			if vezes == 2 {
				_, _ = p.pc.WriteToUDPAddrPort(eco, *p.programa.Load())
				p.estraga(bytes.Clone(b[:n]))
			}
		}
	}()
}

// estraga manda ao programa o que alguem de fora poderia mandar: mexido, curto, de outra sessao, com outro contador e lixo.
func (p *ponte) estraga(d []byte) {
	for i := range 6 {
		m := bytes.Clone(d)
		switch i {
		case 0:
			m[len(m)-1] ^= 1
		case 1:
			binary.BigEndian.PutUint64(m[4:], 1<<40)
		case 2:
			m = m[:rand.IntN(len(m))]
		case 3:
			m[2] ^= 0xFF
		case 4:
			m = make([]byte, 1400)
			m[0] = doServidor
		case 5:
			m = nil
		}
		_, _ = p.pc.WriteToUDPAddrPort(m, *p.programa.Load())
	}
}

// forja cifra uma mensagem como so o servidor sabe, para o que o de hoje nunca manda. `conta`: depois da ultima dele.
func (p *ponte) forja(conta uint64, m []byte) []byte {
	srv := p.ve(&p.doSrv, func(passou) bool { return true })
	conta += srv[len(srv)-1].conta
	d := binary.BigEndian.AppendUint64(binary.BigEndian.AppendUint32(nil, doServidor<<24|p.k.sid), conta)
	n := nonce(p.k.salDesce, conta)
	return p.leSrv.Seal(d, n[:], m, d)
}

func (p *ponte) entrega(d []byte) { _, _ = p.pc.WriteToUDPAddrPort(d, *p.programa.Load()) }

// retorno copia o ultimo RETORNO do servidor, cobrando estes pacotes.
func (p *ponte) retorno(cobra ...uint16) []byte {
	r := p.ve(&p.doSrv, tipo(mRetorno))
	m := bytes.Clone(r[len(r)-1].m[:24])
	binary.BigEndian.PutUint16(m[2:], uint16(len(cobra)))
	for _, s := range cobra {
		m = binary.BigEndian.AppendUint32(m, uint32(s)<<16)
	}
	return m
}

func (p *ponte) ve(lista *[]passou, serve func(passou) bool) (r []passou) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, v := range *lista {
		if serve(v) {
			r = append(r, v)
		}
	}
	return r
}

func tipo(t byte) func(passou) bool { return func(p passou) bool { return p.tipo() == t } }

type aviso struct {
	em time.Time
	m  map[string]any
}

// programaReal e um processo que fala a lingua do telinha-live.exe, ligado ao servidor pela ponte.
type programaReal struct {
	t     *testing.T
	s     *servidor
	url   string
	l     *live
	k     chaves
	ponte *ponte
	mudo  *net.UDPConn // um endereco que nunca responde
	entra io.WriteCloser
	fim   chan struct{}
	err   error

	mu     sync.Mutex
	sobra  []byte
	texto  strings.Builder
	avisos []aviso
}

// Write recebe o stdout do programa.
func (p *programaReal) Write(b []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sobra = append(p.sobra, b...)
	for {
		i := bytes.IndexByte(p.sobra, '\n')
		if i < 0 {
			return len(b), nil
		}
		a := aviso{em: time.Now()}
		if err := json.Unmarshal(p.sobra[:i], &a.m); err != nil {
			p.t.Errorf("linha que nao e JSON: %q", p.sobra[:i])
		}
		if a.m["ev"] != "routes" { // os enderecos desta rede nao vao para o log do teste
			p.texto.Write(p.sobra[:i+1])
		}
		p.avisos = append(p.avisos, a)
		p.sobra = p.sobra[i+1:]
	}
}

// acha devolve os avisos de um tipo que tem aquele campo com aquele valor.
func (p *programaReal) acha(ev, campo string, valor any) (r []aviso) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, a := range p.avisos {
		if a.m["ev"] == ev && (campo == "" || a.m[campo] == valor) {
			r = append(r, a)
		}
	}
	return r
}

func (p *programaReal) esperaAviso(prazo time.Duration, ev, campo string, valor any) aviso {
	p.t.Helper()
	limite := time.Now().Add(prazo)
	for time.Now().Before(limite) {
		if a := p.acha(ev, campo, valor); len(a) > 0 {
			return a[0]
		}
		time.Sleep(5 * time.Millisecond)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.t.Fatalf("nao veio %s %s=%v em %v. Veio:\n%s", ev, campo, valor, prazo, p.texto.String())
	return aviso{}
}

func (p *programaReal) comando(c string) {
	p.t.Helper()
	if _, err := io.WriteString(p.entra, c+"\n"); err != nil {
		p.t.Error(err)
	}
}

// abre liga o programa e poe a live no ar, sem mandar o connect ainda.
func abre(t *testing.T, muda func(*config), exe string, args ...string) *programaReal {
	t.Helper()
	exe = pastaExe + exe
	if _, err := os.Stat(exe); err != nil {
		t.Skip("falta compilar: native-capture\\build.cmd --test")
	}
	p := &programaReal{t: t, fim: make(chan struct{})}
	p.s, p.url = sobe(t, muda)
	p.ponte = novaPonte(t, p.s.mux.LocalAddr().(*net.UDPAddr))
	p.mudo, _ = net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	c := exec.Command(filepath.FromSlash(exe), args...)
	c.Stdout = p
	p.entra, _ = c.StdinPipe()
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { p.err = c.Wait(); close(p.fim) }()
	t.Cleanup(func() { _ = p.entra.Close(); _ = c.Process.Kill(); <-p.fim; _ = p.mudo.Close() })

	lista := p.esperaAviso(5*time.Second, "routes", "", nil).m["list"].(string)
	porta := uint16(0)
	for _, r := range strings.Split(lista, ",") {
		rota, err := netip.ParseAddrPort(r)
		if err != nil || rota.Addr().IsLoopback() || rota.Addr().IsLinkLocalUnicast() || porta != 0 && rota.Port() != porta {
			t.Fatal("rota que nao serve")
		}
		porta = rota.Port()
	}
	if strings.Count(lista, ",") > 5 {
		t.Error("mais de 6 rotas")
	}
	casa := netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), porta)
	p.ponte.programa.Store(&casa)
	var err error
	if p.l, p.k, err = p.s.inicia(titular{}, nil, novoID(), []netip.AddrPort{p.ponte.srv.LocalAddr().(*net.UDPAddr).AddrPort()}, h265Programa, time.Now()); err != nil {
		t.Fatal(err)
	}
	p.ponte.roda(p.k)
	return p
}

func (p *programaReal) connect(rotas ...net.Addr) string {
	var r []string
	for _, a := range rotas {
		r = append(r, a.String())
	}
	k := p.k
	return fmt.Sprintf(`{"cmd":"connect","sid":%d,"up":"%x","down":"%x","upsalt":"%x","downsalt":"%x","routes":"%s"}`,
		k.sid, k.sobe, k.desce, k.salSobe, k.salDesce, strings.Join(r, ","))
}

// liga abre o programa de prova e espera o caminho. A primeira rota nunca responde.
func liga(t *testing.T, muda func(*config), args ...string) *programaReal {
	t.Helper()
	p := abre(t, muda, "prova.exe", args...)
	p.comando(p.connect(p.mudo.LocalAddr(), p.ponte.pc.LocalAddr()))
	p.esperaAviso(3*time.Second, "net", "state", "connected")
	return p
}

// acaba espera o programa sair e confere o que vale para toda live: numeracao, pacotes, chaves, sondas e o fim.
func (p *programaReal) acaba(prazo time.Duration, motivo string) {
	t := p.t
	t.Helper()
	select {
	case <-p.fim:
	case <-time.After(prazo):
		t.Fatalf("o programa nao saiu em %v", prazo)
	}
	if p.err != nil {
		t.Errorf("codigo de saida: %v", p.err)
	}
	if fins := p.acha("end", "", nil); len(fins) != 1 || fins[0].m["reason"] != motivo {
		t.Errorf("fim: %v, esperado %s", fins, motivo)
	}
	if n := len(p.acha("net", "state", "bye")); n > 1 {
		t.Errorf("avisou %d vezes que o servidor encerrou", n)
	}
	p.mu.Lock()
	texto := p.texto.String()
	p.mu.Unlock()
	for _, segredo := range []any{p.k.sobe, p.k.desce, p.k.salSobe, p.k.salDesce} {
		if strings.Contains(strings.ToLower(texto), fmt.Sprintf("%x", segredo)) {
			t.Error("chave no stdout")
		}
	}
	if strings.Contains(texto, "127.0.0.1") {
		t.Error("endereco do servidor no stdout")
	}

	time.Sleep(50 * time.Millisecond) // o que ainda estava no socket da ponte
	var conta uint64
	var seq int
	var hora uint32
	var escolheu bool
	fimImagem, aberto := true, false // aberto: falta pedaco do NAL
	for _, v := range p.ponte.ve(&p.ponte.doPC, func(passou) bool { return true }) {
		if v.conta <= conta { // pula os que foram para o endereco mudo
			t.Fatalf("contador %d depois de %d", v.conta, conta)
		}
		conta = v.conta
		if v.tipo() == mSonda {
			if len(v.m) != tamSonda {
				t.Fatalf("SONDA de %d bytes", len(v.m))
			}
			escolheu = escolheu || v.m[1]&sondaEscolhido != 0
			if ultimo := binary.BigEndian.Uint16(v.m[8:]); v.m[1]&sondaUltimo != 0 != (seq > 0) || seq > 0 && ultimo != uint16(seq-1) {
				t.Errorf("SONDA com ultimo %d (sinais %b) depois de %d pacotes", ultimo, v.m[1], seq)
			}
		}
		if v.tipo() == mReenvio && int16(v.seq()-uint16(seq)) >= 0 {
			t.Fatalf("reenvio do pacote %d, e so sairam %d", v.seq(), seq)
		}
		if v.tipo() != mVideo {
			continue
		}
		nal, carga := v.nal(), v.m[13:]
		switch {
		case !escolheu:
			t.Fatal("video antes de o caminho abrir")
		case v.seq() != uint16(seq):
			t.Fatalf("pacote %d depois de %d: a numeracao tem buraco", v.seq(), seq-1)
		case seq == 0 && nal != 32:
			t.Fatalf("o primeiro pacote leva o NAL %d, e nao o VPS", nal)
		case v.m[1] != 0x80 || v.m[2]&0x7F != 96 || binary.BigEndian.Uint32(v.m[9:]) != 1:
			t.Fatalf("cabecalho RTP % x", v.m[1:13])
		case v.tam > 1229:
			t.Fatalf("datagrama de %d bytes", v.tam)
		case nal >= 35:
			t.Fatalf("NAL %d, que o amigo nao usa", nal)
		case carga[0]>>1&0x3F == 49 && carga[2]>>6 == 3:
			t.Fatal("pedaco que e comeco e fim")
		case seq > 0 && int32(v.hora()-hora) < 0 || fimImagem && seq > 0 && v.hora() == hora:
			t.Fatalf("hora %d depois de %d", v.hora(), hora)
		}
		pedaco := carga[0]>>1&0x3F == 49
		if v.hora() != hora {
			aberto = false // a fila foi largada no meio da imagem
		}
		if comeca := !pedaco || carga[2]&0x80 != 0; comeca == aberto {
			t.Fatalf("pacote %d: pedaco fora do lugar", v.seq())
		}
		if aberto = pedaco && carga[2]&0x40 == 0; aberto && v.fim() {
			t.Fatalf("pacote %d: a imagem acabou no meio de um NAL", v.seq())
		}
		hora, fimImagem = v.hora(), v.fim()
		seq++
	}
}

// escolhidas sao as sondas com o caminho aberto.
func (p *programaReal) escolhidas() []passou {
	return p.ponte.ve(&p.ponte.doPC, func(v passou) bool { return v.tipo() == mSonda && v.m[1]&sondaEscolhido != 0 })
}

// paradas conta as que dizem que a tela parou.
func paradas(sondas []passou) (n int) {
	for _, v := range sondas {
		n += int(v.m[1] >> 1 & 1)
	}
	return n
}

// tchaus conta os TCHAU do programa.
func (p *programaReal) tchaus() int { return len(p.ponte.ve(&p.ponte.doPC, tipo(mTchau))) }

// imagens devolve o numero, no video gravado, de cada imagem que o amigo recebeu, na ordem. Falha se alguma chegou diferente.
func imagens(t *testing.T, a *amigo, g *gravado) (r []int) {
	t.Helper()
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, e := range a.erros {
		t.Error(e)
	}
	for _, hora := range slices.Sorted(maps.Keys(a.resumos)) {
		i, ok := g.indice[a.resumos[hora]]
		if !ok {
			t.Fatalf("a imagem da hora %d chegou diferente do que saiu", hora)
		}
		r = append(r, i)
	}
	if len(r) == 0 {
		t.Fatal("nenhuma imagem chegou")
	}
	return r
}

// seguidas conta as vezes em que o video nao seguiu nem recomecou de um quadro-chave.
func seguidas(r []int, g *gravado) (buracos int) {
	for i := 1; i < len(r); i++ {
		if r[i] != (r[i-1]+1)%g.total && !g.chave[r[i]] {
			buracos++
		}
	}
	return buracos
}

func (p *programaReal) chavesMandadas() int {
	return len(p.ponte.ve(&p.ponte.doPC, func(v passou) bool { return v.tipo() == mVideo && v.nal() == 32 }))
}

// Sem perda: o que chega e igual ao que saiu, imagem por imagem, e os avisos do programa sao os combinados.
func TestInteropInteiro(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo)
	a := novoAmigo(t, p.url)
	espera(t, "duas voltas no video", 10*time.Second, func() bool { return a.n() > 2*g.total })
	p.comando(p.connect(p.ponte.pc.LocalAddr()))
	p.esperaAviso(time.Second, "error", "text", "connect repetido: um por programa")
	n := p.acha("stats", "viewers", 1.0)
	if len(n) == 0 {
		t.Fatal("nenhum stats com o amigo")
	}
	if u := n[len(n)-1].m; u["rtt"].(float64) < 1 || u["resent"] != 0.0 || u["cap"] != 20000.0 || u["kbps"].(float64) < 1000 {
		t.Errorf("stats: %v", u)
	}
	for _, a := range p.acha("stats", "", nil) { // as sondas das rotas que nao respondem nao sao perda
		if a.m["loss"] != 0.0 {
			t.Errorf("perda de %v%% sem perda nenhuma", a.m["loss"])
		}
	}
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	r := imagens(t, a, g)
	if b := seguidas(r, g); b != 0 {
		t.Errorf("%d saltos no video: %v", b, r)
	}
	if e := noEstado(p.s); e == nil || e.Perdidos != 0 || e.Recuperados != 0 {
		t.Errorf("/estado: %+v", e)
	}
	video := p.ponte.ve(&p.ponte.doPC, tipo(mVideo))
	pri, ult := video[0], video[len(video)-1]
	if d := ult.em.Sub(pri.em) - time.Duration(ult.hora()-pri.hora())*time.Second/90000; d.Abs() > 200*time.Millisecond {
		t.Errorf("a hora do video andou %v a menos que o relogio", d)
	}
	// o quadro-chave de 40 KB nao sai de uma vez: a 2,5 vezes os 12 Mbps ele leva 11 ms
	var levou []time.Duration
	for i := 0; i < len(video); {
		j, bytes := i, 0
		for ; j < len(video) && video[j].hora() == video[i].hora(); j++ {
			bytes += video[j].tam
		}
		if bytes > 35000 {
			levou = append(levou, video[j-1].em.Sub(video[i].em))
		}
		i = j
	}
	slices.Sort(levou)
	if meio := levou[len(levou)/2]; meio < 7*time.Millisecond || meio > 30*time.Millisecond {
		t.Errorf("o quadro-chave saiu em %v, esperado perto de 11ms", levou)
	}
	if p.tchaus() != 3 || sessoes(p.s) != 0 {
		t.Errorf("%d TCHAU, %d sessoes abertas", p.tchaus(), sessoes(p.s))
	}
	if n := p.acha("awake", "", nil); len(n) != 1 || n[0].m["on"] != 1.0 {
		t.Errorf("PC proibido de suspender: %v", n)
	}
	if fora := p.ponte.ve(&p.ponte.doPC, func(v passou) bool { return v.tipo() == mSonda && v.m[1]&1 == 0 }); len(fora) > 3 {
		t.Errorf("%d sondas de procura depois de achar o caminho", len(fora))
	}
}

// Perda de 3% nos dois sentidos: tudo volta a tempo, sem quadro-chave a mais, e o reenvio nao passa da parte dele.
func TestInteropPerda(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo)
	a := novoAmigo(t, p.url)
	espera(t, "imagem", 5*time.Second, func() bool { return a.n() > 10 })
	p.ponte.perde.Store(30)
	n := a.n()
	espera(t, "4 s com perda", 10*time.Second, func() bool { return a.n() > n+240 })
	u := p.acha("stats", "", nil)
	p.ponte.perde.Store(0)
	time.Sleep(500 * time.Millisecond)
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	r := imagens(t, a, g)
	if b := seguidas(r, g); b != 0 {
		t.Errorf("%d saltos no video", b)
	}
	if e := noEstado(p.s); e.Perdidos != 0 || e.Recuperados == 0 {
		t.Errorf("perdidos %d, recuperados %d", e.Perdidos, e.Recuperados)
	}
	if m := u[len(u)-1].m; m["resent"].(float64) == 0 || m["loss"].(float64) < 0.5 || m["loss"].(float64) > 8 {
		t.Errorf("stats: perda %v%%, %v reenvios", m["loss"], m["resent"])
	}
	s := p.escolhidas()
	var cada []time.Duration
	for i := 1; i < len(s); i++ {
		cada = append(cada, s[i].em.Sub(s[i-1].em))
	}
	slices.Sort(cada)
	if len(cada) == 0 || cada[len(cada)/2] < 900*time.Millisecond || cada[len(cada)/2] > 1300*time.Millisecond {
		t.Errorf("sondas a cada %v, esperado 1s", cada)
	}
	if n := paradas(s[1:]); n > 1 {
		t.Errorf("%d sondas com a tela parada, a 60 quadros por segundo", n)
	}
}

// Tudo se perde por um tempo, com a taxa baixa: o servidor cobra muito, e o reenvio fica em 25% dela.
func TestInteropLimiteDoReenvio(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo, "--kbps", "4000")
	espera(t, "video", 5*time.Second, func() bool { return len(p.ponte.ve(&p.ponte.doPC, tipo(mVideo))) > 200 })
	p.ponte.perde.Store(400)
	time.Sleep(3 * time.Second)
	p.ponte.perde.Store(0)
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	re := p.ponte.ve(&p.ponte.doPC, tipo(mReenvio))
	pior := 0
	for i := range re { // em qualquer segundo: 25% de 4000 kbps, mais o que pode sair de uma vez e um pacote
		soma := 0
		for j := i; j < len(re) && re[j].em.Sub(re[i].em) < time.Second; j++ {
			soma += len(re[j].m)
		}
		pior = max(pior, soma)
	}
	if limite := 4000*1000/8/4*5/4 + 1201; pior > limite || pior < limite/2 {
		t.Errorf("reenvio de %d bytes no pior segundo, e o limite e %d", pior, limite)
	}
}

// 4 s sem nada passar, com a fila cheia: o programa avisa, para de mandar, procura em todas as rotas e volta do primeiro
// numero que nunca saiu, com quadro-chave.
func TestInteropSilencio(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo)
	a := novoAmigo(t, p.url)
	espera(t, "imagem", 5*time.Second, func() bool { return a.n() > 30 })
	p.comando(`{"cmd":"bitrate","kbps":1000}`) // o video passa de 2,5 vezes isto: a fila cresce
	p.esperaAviso(time.Second, "bitrate", "kbps", 1000.0)
	p.ponte.muda.Store(true)
	calou := time.Now()
	mudo := p.esperaAviso(5*time.Second, "net", "state", "silent").em
	if d := mudo.Sub(calou); d < 2800*time.Millisecond || d > 4*time.Second {
		t.Errorf("avisou o silencio em %v", d)
	}
	p.comando(`{"cmd":"bitrate","kbps":12000}`)
	time.Sleep(time.Second)
	tudo := p.ponte.ve(&p.ponte.doPC, func(v passou) bool { return v.em.After(mudo.Add(20 * time.Millisecond)) })
	for _, v := range tudo {
		if v.tipo() != mSonda || v.m[1]&sondaEscolhido != 0 {
			t.Fatalf("no silencio saiu % x", v.m[:min(len(v.m), 10)])
		}
	}
	if len(tudo) < 4 || len(tudo) > 7 {
		t.Errorf("%d sondas em 1 s de silencio, esperadas 5", len(tudo))
	}
	n := a.n()
	p.ponte.muda.Store(false)
	p.esperaAviso(time.Second, "net", "state", "back")
	volta := time.Now()
	espera(t, "a imagem voltar", 2*time.Second, func() bool { return a.n() > n+60 })
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop") // a numeracao sem buraco e conferida aqui
	depois := p.ponte.ve(&p.ponte.doPC, func(v passou) bool { return v.tipo() == mVideo && v.em.After(mudo.Add(20*time.Millisecond)) })
	if nal := depois[0].nal(); nal != 32 || depois[0].em.Sub(volta) > 100*time.Millisecond {
		t.Errorf("voltou com o NAL %d, %v depois", nal, depois[0].em.Sub(volta))
	}
	imagens(t, a, g)
	var ligado []any
	for _, x := range p.acha("awake", "", nil) {
		ligado = append(ligado, x.m["on"])
	}
	if fmt.Sprint(ligado) != "[1 0 1]" {
		t.Errorf("proibido de suspender: %v, esperado so enquanto ligado", ligado)
	}
}

// O servidor some: 3 s e o programa segura, 15 s e ele sai, sem ninguem mandar.
func TestInteropServidorSome(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo)
	p.ponte.muda.Store(true)
	calou := time.Now()
	p.esperaAviso(18*time.Second, "net", "state", "lost")
	if d := time.Since(calou); d < 14500*time.Millisecond || d > 17*time.Second {
		t.Errorf("desistiu em %v", d)
	}
	p.acaba(time.Second, "server-gone")
	if len(p.acha("net", "state", "silent")) != 1 || len(p.acha("net", "state", "back")) != 0 {
		t.Error("avisos do silencio")
	}
}

// Nenhuma rota responde: procura a cada 50 ms no primeiro segundo e a cada 200 ms depois, e sai em 15 s sem codificar nada.
func TestInteropNadaResponde(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := abre(t, nil, "prova.exe", g.arquivo)
	p.ponte.muda.Store(true)
	p.comando(p.connect(p.mudo.LocalAddr(), p.ponte.pc.LocalAddr()))
	comecou := time.Now()
	espera(t, "a primeira sonda", time.Second, func() bool { return len(p.ponte.ve(&p.ponte.doPC, tipo(mSonda))) > 0 })
	time.Sleep(3*time.Second - time.Since(comecou))
	tres := time.Now()
	sondas := p.ponte.ve(&p.ponte.doPC, tipo(mSonda))
	ultimo := len(p.ponte.ve(&p.ponte.doPC, func(v passou) bool { return v.em.After(tres.Add(-time.Second)) }))
	if len(sondas) < 22 || len(sondas) > 32 || ultimo < 4 || ultimo > 6 {
		t.Errorf("%d sondas em 3 s, %d no ultimo, esperadas 30 e 5", len(sondas), ultimo)
	}
	p.esperaAviso(15*time.Second, "net", "state", "lost")
	if d := time.Since(comecou); d < 14500*time.Millisecond || d > 17*time.Second {
		t.Errorf("desistiu em %v", d)
	}
	p.acaba(time.Second, "server-gone")
	if fim := p.acha("end", "", nil)[0].m; fim["encoded"] != 0.0 {
		t.Errorf("codificou %v imagens sem servidor", fim["encoded"])
	}
}

// O PC so conhece um endereco que nao responde, mas o servidor o procura depois de 500 ms: a resposta abre o caminho, e depois de
// um silencio e por ele que o programa volta.
func TestInteropServidorProcura(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := abre(t, nil, "prova.exe", g.arquivo)
	p.comando(p.connect(p.mudo.LocalAddr()))
	p.esperaAviso(3*time.Second, "net", "state", "connected")
	a := novoAmigo(t, p.url)
	espera(t, "imagem", 5*time.Second, func() bool { return a.n() > 10 })
	p.ponte.muda.Store(true)
	p.esperaAviso(5*time.Second, "net", "state", "silent")
	p.ponte.muda.Store(false)
	p.esperaAviso(time.Second, "net", "state", "back")
	n := a.n()
	espera(t, "a imagem voltar", 2*time.Second, func() bool { return a.n() > n+10 })
	_ = p.entra.Close() // quem abriu o programa morreu
	fechou := time.Now()
	p.acaba(time.Second, "stop")
	if d := time.Since(fechou); d > 500*time.Millisecond {
		t.Errorf("saiu %v depois de o stdin fechar", d)
	}
	if p.tchaus() != 3 {
		t.Errorf("%d TCHAU", p.tchaus())
	}
	imagens(t, a, g)
}

// O servidor encerrou: o programa sai na hora, sem responder.
func TestInteropServidorEncerra(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo)
	p.l.encerra("fim")
	p.esperaAviso(time.Second, "net", "state", "bye")
	p.acaba(time.Second, "server-bye")
	if p.tchaus() != 0 {
		t.Errorf("%d TCHAU para quem ja saiu", p.tchaus())
	}
}

// A thread do codificador trava 150 ms a cada imagem, e um em cada cinco pacotes se perde: o reenvio nao espera por ela.
func TestInteropCodificadorOcupado(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo, "--busy", "150")
	p.ponte.perde.Store(200)
	time.Sleep(4 * time.Second)
	p.ponte.perde.Store(0)
	time.Sleep(600 * time.Millisecond)
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	// o primeiro pedido de cada pacote que chegou ao programa, e quanto ele levou para sair de novo
	re := p.ponte.ve(&p.ponte.doPC, tipo(mReenvio))
	pediu := map[uint16]time.Time{}
	var demora []time.Duration
	for _, v := range p.ponte.ve(&p.ponte.doSrv, tipo(mRetorno)) {
		for i := 24; i < len(v.m); i += 4 {
			for b, blp := uint16(0), uint32(binary.BigEndian.Uint16(v.m[i+2:]))<<1|1; b < 17; b++ {
				s := binary.BigEndian.Uint16(v.m[i:]) + b
				if _, ja := pediu[s]; blp>>b&1 == 0 || ja {
					continue
				}
				pediu[s] = v.em
				for _, r := range re {
					if r.seq() == s && !r.em.Before(v.em) {
						demora = append(demora, r.em.Sub(v.em))
						break
					}
				}
			}
		}
	}
	slices.Sort(demora)
	if len(demora) < 10 || demora[len(demora)*3/4] > 50*time.Millisecond {
		t.Errorf("%d reenvios, e levaram %v", len(demora), demora)
	}
	if e := noEstado(p.s); e == nil || e.Perdidos != 0 {
		t.Errorf("/estado: %+v", e)
	}
}

// O teto do servidor segura a taxa pedida e a devolve quando folga.
func TestInteropTeto(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, func(c *config) { c.totalMbps = 22 }, g.arquivo) // 20 para um amigo, 10 para dois
	novoAmigo(t, p.url)
	b := novoAmigo(t, p.url)
	p.esperaAviso(5*time.Second, "bitrate", "kbps", 10000.0)
	p.comando(`{"cmd":"bitrate","kbps":11000}`)
	espera(t, "o pedido ficar no teto", time.Second, func() bool { return len(p.acha("bitrate", "kbps", 10000.0)) == 2 })
	_ = b.pc.Close()
	p.esperaAviso(5*time.Second, "bitrate", "kbps", 11000.0)
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	if n := len(p.acha("bitrate", "", nil)); n != 3 {
		t.Errorf("a taxa mudou %d vezes", n)
	}
}

// O codificador passa muito da taxa: a fila enche, e largada inteira e o video recomeca sem o servidor ver buraco.
func TestInteropFilaCheia(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo, "--kbps", "1000", "--fps", "400")
	a := novoAmigo(t, p.url)
	espera(t, "a fila ser largada no meio de uma imagem, duas vezes", 15*time.Second, func() bool {
		cortes, antes := 0, passou{}
		for _, v := range p.ponte.ve(&p.ponte.doPC, tipo(mVideo)) {
			if antes.m != nil && !antes.fim() && v.hora() != antes.hora() {
				cortes++
			}
			antes = v
		}
		return cortes > 1
	})
	video := p.ponte.ve(&p.ponte.doPC, tipo(mVideo))
	proximo := video[len(video)-1].seq() + 1
	p.ponte.entrega(p.ponte.forja(40, p.ponte.retorno(proximo+50, proximo+100, proximo+150))) // ainda na fila: nao sai antes da vez
	n := a.n()
	espera(t, "imagem depois do corte", 5*time.Second, func() bool { return a.n() > n+5 })
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	if b := seguidas(imagens(t, a, g), g); b != 0 {
		t.Errorf("%d recomecos sem quadro-chave", b)
	}
	if e := noEstado(p.s); e.Perdidos != 0 {
		t.Errorf("o servidor deu %d pacotes por perdidos", e.Perdidos)
	}
}

// Tela parada, 4 imagens por segundo, e o fim de cada uma se perde: a sonda conta ao servidor qual foi o ultimo pacote, sem
// esperar a proxima imagem. Com um quadro-chave a cada 10 s, o amigo que entra so ve logo se o pedido dele chegar ao codificador.
func TestInteropTelaParada(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo, "--fps", "4")
	p.ponte.comeFim.Store(true)
	espera(t, "o quadro-chave do comeco", 2*time.Second, func() bool { return p.chavesMandadas() == 1 })
	a := novoAmigo(t, p.url)
	espera(t, "o amigo conectar", 5*time.Second, func() bool { return p.l.conectados() == 1 })
	espera(t, "o quadro-chave que ele pede", 1500*time.Millisecond, func() bool { return p.chavesMandadas() == 2 })
	espera(t, "mais imagens", 5*time.Second, func() bool { return a.n() > 10 })
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	if b := seguidas(imagens(t, a, g), g); b != 0 {
		t.Errorf("%d saltos no video", b)
	}
	if e := noEstado(p.s); e.Perdidos != 0 {
		t.Errorf("%d pacotes perdidos", e.Perdidos)
	}
	voltou := map[uint16]time.Time{}
	for _, v := range p.ponte.ve(&p.ponte.doPC, tipo(mReenvio)) {
		if _, ja := voltou[v.seq()]; !ja {
			voltou[v.seq()] = v.em
		}
	}
	fins := p.ponte.ve(&p.ponte.doPC, func(v passou) bool { return v.tipo() == mVideo && v.fim() })
	for _, v := range fins[1 : len(fins)-1] { // a primeira pode ter passado, e a ultima nao teve tempo
		if em, ok := voltou[v.seq()]; !ok || em.Sub(v.em) > 200*time.Millisecond {
			t.Errorf("o fim da imagem voltou %v depois (%v)", em.Sub(v.em), ok)
		}
	}
	if s := p.escolhidas(); paradas(s) < len(s)-1 {
		t.Errorf("%d de %d sondas com a tela parada", paradas(s), len(s))
	}
}

// Repetido, mexido, curto, de outra sessao, lixo: nada muda no programa.
func TestInteropAtaque(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo)
	p.ponte.ataca.Store(true)
	a := novoAmigo(t, p.url)
	espera(t, "imagem", 10*time.Second, func() bool { return a.n() > 150 })
	p.comando(`{"cmd":"stop"}`)
	p.acaba(2*time.Second, "stop")
	if b := seguidas(imagens(t, a, g), g); b != 0 {
		t.Errorf("%d saltos no video", b)
	}
	// uma volta do video leva um quadro-chave; os outros sao o do comeco e os que o servidor pediu
	voltas := a.n()/g.total + 1
	if n := p.chavesMandadas(); n > 1+int(p.l.plis.Load())+2*voltas {
		t.Errorf("%d quadros-chave para %d pedidos", n, p.l.plis.Load())
	}
	for _, a := range p.acha("stats", "", nil) { // o eco velho, aceito de novo, diria que a viagem leva segundos
		if a.m["rtt"].(float64) > 800 {
			t.Errorf("rtt de %v ms", a.m["rtt"])
		}
	}
	if len(p.acha("net", "", nil)) != 1 {
		t.Errorf("avisos: %v", p.acha("net", "", nil))
	}
}

// Mensagens autenticas que o servidor de hoje nunca manda assim: o mesmo pacote cobrado duas vezes seguidas, mensagem curta,
// RETORNO velho depois do novo, e uma rajada de TCHAU.
func TestInteropForjada(t *testing.T) {
	t.Parallel()
	g := videoDeTeste(t)
	p := liga(t, nil, g.arquivo, "--fps", "4") // assim, nos primeiros 10 s so o comeco e quadro-chave
	espera(t, "o quadro-chave do comeco", 2*time.Second, func() bool { return p.chavesMandadas() == 1 })
	ultima := uint64(1000) // com isto na frente, o que o servidor de verdade manda fica velho demais
	manda := func(m []byte) {
		ultima += 100
		p.ponte.entrega(p.ponte.forja(ultima, m))
	}
	reenvios := func() int { return len(p.ponte.ve(&p.ponte.doPC, tipo(mReenvio))) }

	// o mesmo pacote nao sai de novo em menos de 10 ms, nem de meio RTT
	time.Sleep(100 * time.Millisecond)
	manda(p.ponte.retorno(3, 3))
	espera(t, "o reenvio", time.Second, func() bool { return reenvios() > 0 })
	s := p.escolhidas()
	sonda := s[len(s)-1]
	saiu := binary.BigEndian.Uint32(sonda.m[4:]) + uint32(time.Since(sonda.em).Milliseconds()) - 1000
	manda(binary.BigEndian.AppendUint32([]byte{mEco, 0, 0, 0}, saiu)) // RTT de 1 s
	time.Sleep(50 * time.Millisecond)
	manda(p.ponte.retorno(3))
	time.Sleep(50 * time.Millisecond)
	if n := reenvios(); n != 1 {
		t.Errorf("o pacote cobrado 3 vezes seguidas saiu de novo %d vezes", n)
	}
	time.Sleep(500 * time.Millisecond)
	manda(p.ponte.retorno(3))
	espera(t, "o segundo reenvio", time.Second, func() bool { return reenvios() == 2 })

	// o pedido de quadro-chave e o teto sao os do RETORNO mais novo, e o curto nao vale
	pede := func(pedidos byte, teto uint32) []byte {
		m := p.ponte.retorno()
		m[1] += pedidos
		binary.BigEndian.PutUint32(m[16:], teto)
		return m
	}
	manda([]byte{mEco, 0, 0, 0, 1})
	manda(pede(1, 8000))
	p.ponte.entrega(p.ponte.forja(ultima-10, pede(2, 5000)))
	manda(pede(3, 3000)[:23])
	curta := time.Now()
	espera(t, "o stats de depois", 2*time.Second, func() bool {
		n := p.acha("stats", "", nil)
		return len(n) > 0 && n[len(n)-1].em.Sub(curta) > 800*time.Millisecond // o quadro-chave leva ate duas imagens, 500 ms
	})
	if n := p.acha("bitrate", "", nil); len(n) != 1 || n[0].m["kbps"] != 8000.0 {
		t.Errorf("taxas: %v, esperado so 8000", n)
	}
	if n := p.chavesMandadas(); n != 2 {
		t.Errorf("%d quadros-chave, esperados o do comeco e o pedido", n)
	}
	for _, a := range p.acha("stats", "", nil) {
		if a.m["rtt"].(float64) > 1500 {
			t.Errorf("rtt de %v ms", a.m["rtt"])
		}
	}

	// cobrancas do que nunca saiu ocupam o programa enquanto os TCHAU chegam: quando ele for ler, ha varios esperando
	cheio := p.ponte.retorno(make([]uint16, 64)...)
	for i := 24; i < len(cheio); i += 4 {
		binary.BigEndian.PutUint32(cheio[i:], 20000<<16|0xFFFF)
	}
	var rajada [][]byte
	for i := range uint64(40) {
		m := cheio
		if i >= 20 {
			m = []byte{mTchauServidor, 0}
		}
		rajada = append(rajada, p.ponte.forja(ultima+100+i, m))
	}
	for _, d := range rajada {
		p.ponte.entrega(d)
	}
	p.acaba(time.Second, "server-bye") // confere que o aviso saiu uma vez so
}

// O telinha-live.exe de verdade, com a placa: TELINHA_FONTE diz o que capturar (screen@0,0 ou window:<n>), e TELINHA_SEGUNDOS
// por quanto tempo. O video que ele grava tem de ser igual ao que o amigo recebe.
func TestInteropPlaca(t *testing.T) {
	fonte := os.Getenv("TELINHA_FONTE")
	if fonte == "" {
		t.Skip("so com TELINHA_FONTE")
	}
	dura, _ := time.ParseDuration(os.Getenv("TELINHA_SEGUNDOS") + "s")
	arquivo := filepath.Join(t.TempDir(), "saiu.h265")
	p := abre(t, nil, "telinha-live.exe", "--source", fonte, "--server", "--stats", "--out", arquivo)
	time.Sleep(5 * time.Second) // sem connect nada e codificado, e isso nao pode parecer codificador travado
	p.comando(p.connect(p.mudo.LocalAddr(), p.ponte.pc.LocalAddr()))
	p.esperaAviso(3*time.Second, "net", "state", "connected")
	a := novoAmigo(t, p.url)
	time.Sleep(max(dura, 5*time.Second))
	p.ponte.muda.Store(true)
	p.esperaAviso(4*time.Second, "net", "state", "silent")
	time.Sleep(5 * time.Second)
	n := a.n()
	p.ponte.muda.Store(false)
	p.esperaAviso(time.Second, "net", "state", "back")
	espera(t, "a imagem voltar", 2*time.Second, func() bool { return a.n() > n })
	time.Sleep(2 * time.Second)
	p.comando(`{"cmd":"stop"}`)
	p.acaba(5*time.Second, "stop") // em 3 s ele se mata com codigo 1, se o driver travar
	if p.tchaus() != 3 {
		t.Errorf("%d TCHAU", p.tchaus())
	}
	imagens(t, a, leH265(t, arquivo))
	p.mu.Lock()
	defer p.mu.Unlock()
	t.Logf("o amigo recebeu %d imagens\n%s", a.n(), p.texto.String())
}

// Um programa de teste que nao compila, ou que morre antes do fim, tem de derrubar o build.cmd: ele saia com codigo 0, e a falha
// passava por sucesso.
func TestBuildAvisaFalha(t *testing.T) {
	t.Parallel()
	if _, err := os.Stat(os.Getenv("ProgramFiles(x86)") + `\Microsoft Visual Studio\Installer\vswhere.exe`); err != nil {
		t.Skip("so com o Visual Studio")
	}
	const quebrado = "#error de proposito\n"
	for nome, caso := range map[string]struct{ arquivo, texto string }{
		"inteiro":                {},
		"programa nao compila":   {"test/test-window.cpp", quebrado},
		"shader nao compila":     {"src/nv12.hlsl", quebrado},
		"teste morre no meio":    {"test/test-unit.cpp", "int wmain() { return static_cast<int>(0xC0000005); }\n"},
		"teste acusa um defeito": {"test/test-unit.cpp", "int wmain() { return 1; }\n"},
	} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			pasta := t.TempDir()
			escreve := func(arquivo, texto string) {
				if err := os.WriteFile(filepath.Join(pasta, arquivo), []byte(texto), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			for _, sub := range []string{"src", "test"} {
				_ = os.Mkdir(filepath.Join(pasta, sub), 0o700)
			}
			for _, f := range []string{"build.cmd", "src/nv12.hlsl", "src/bgra.hlsl", "src/telinha-live.rc"} {
				b, err := os.ReadFile(filepath.Join("../native-capture", f))
				if err != nil {
					t.Fatal(err)
				}
				escreve(f, string(b))
			}
			for _, f := range []string{"control", "converter", "encoder", "gpu", "hevc", "images", "json", "link", "options", "stats", "transport"} {
				escreve("src/"+f+".cpp", "")
			}
			for _, f := range []string{"src/main", "test/test-window", "test/test-unit", "test/prova"} {
				escreve(f+".cpp", "int wmain() { return 0; }\n")
			}
			if caso.arquivo != "" {
				escreve(caso.arquivo, caso.texto)
			}
			saida, err := exec.Command("cmd", "/c", filepath.Join(pasta, "build.cmd"), "--test").CombinedOutput()
			if (err != nil) != (caso.arquivo != "") {
				t.Errorf("%v\n%s", err, saida)
			}
		})
	}
}
