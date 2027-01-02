// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"maps"
	"net"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/webrtc/v4"
)

// O servidor com o acesso ligado, e o lado do plugin em Go: o pedido "ligar" entra direto em portaria.liga, no lugar dos
// relays, e o resto passa por uma conexão de verdade em 127.0.0.1.

type bancada struct {
	t     testing.TB
	s     *servidor
	p     *portaria
	d     discordFalso
	pasta string
	passa atomic.Int64 // o relógio do servidor fica parado, e só anda por `anda`
}

// chaveDiscord é uma só para todas as bancadas: fazer uma RSA por teste pesa no processador e atrasa os outros.
var chaveDiscord = sync.OnceValue(func() *rsa.PrivateKey {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return k
})

// comAcesso liga um servidor em que só o dono e a Ana estão na lista.
func comAcesso(t testing.TB, muda ...func(*config)) *bancada {
	t.Helper()
	b := &bancada{t: t, d: discordFalso{chaveDiscord(), "k1"}, pasta: t.TempDir()}
	if _, err := prepara(b.pasta, idDono); err != nil {
		t.Fatal(err)
	}
	c := config{ip: net.IPv4(127, 0, 0, 1).To4(), maxEspectadores: 5, totalMbps: 45, liveMbps: 20, dados: b.pasta}
	for _, f := range muda {
		f(&c)
	}
	mux, desvio, err := abreMux(c.ip, 0)
	if err != nil {
		t.Fatal(err)
	}
	b.s = &servidor{cfg: c, mux: mux, desvio: desvio}
	inicio := time.Now()
	if b.p, err = abrePortaria(b.s, b.pasta, func() time.Time { return inicio.Add(time.Duration(b.passa.Load())) }); err != nil {
		t.Fatal(err)
	}
	b.s.portaria = b.p
	b.p.prova.chaves = com(nil, b.d).chaves // nada sai para o Discord de verdade
	if _, err = b.p.lista.libera(idAna, "Ana", time.Now()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		b.s.encerra("fim do teste")
		b.p.fechaOs(func(*canal) bool { return true })
		_ = mux.Close()
	})
	return b
}

func (b *bancada) anda(d time.Duration) { b.passa.Add(int64(d)) }

// abre põe um canal já aberto na mesa, um segundo depois do último, sem conexão nenhuma do outro lado.
func (b *bancada) abre(quem titular) *canal {
	b.t.Helper()
	b.anda(time.Second)
	c, err := b.p.reserva(quem)
	if err != nil {
		b.t.Fatal(err)
	}
	if !b.p.abriu(c, &webrtc.DataChannel{}) {
		b.t.Fatal("não abriu")
	}
	return c
}

func (b *bancada) canais() int {
	b.p.mu.Lock()
	defer b.p.mu.Unlock()
	return len(b.p.canais)
}

// cliente é o Discord de uma pessoa: o certificado que o plugin guarda e usa em toda conexão.
type cliente struct {
	id, imp string
	cert    webrtc.Certificate
}

func novoCliente(t testing.TB, id string) cliente {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	c, err := webrtc.GenerateCertificate(k)
	if err != nil {
		t.Fatal(err)
	}
	f, err := c.GetFingerprints()
	if err != nil {
		t.Fatal(err)
	}
	return cliente{id, strings.ToLower(strings.ReplaceAll(f[0].Value, ":", "")), *c}
}

func (c cliente) pc(t testing.TB, muda ...ajuste) *webrtc.PeerConnection {
	t.Helper()
	var aj webrtc.SettingEngine
	aj.SetIncludeLoopbackCandidate(true)
	aj.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	aj.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	aj.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	reg := &interceptor.Registry{}
	for _, f := range muda {
		f(&aj, reg)
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(aj), webrtc.WithInterceptorRegistry(reg)).
		NewPeerConnection(webrtc.Configuration{Certificates: []webrtc.Certificate{c.cert}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return pc
}

func ofertaCompleta(t testing.TB, pc *webrtc.PeerConnection) string {
	t.Helper()
	o, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pronto := webrtc.GatheringCompletePromise(pc)
	if err = pc.SetLocalDescription(o); err != nil {
		t.Fatal(err)
	}
	<-pronto
	return pc.LocalDescription().SDP
}

// ponta é o lado do plugin num canal.
type ponta struct {
	t    testing.TB
	pc   *webrtc.PeerConnection
	c    *webrtc.DataChannel
	oi   respostaMsg
	veio chan respostaMsg
	fim  chan struct{} // o canal fechou
	n    int
	live string // a que ele cita em entrar, tirar e encerrar

	mu     sync.Mutex
	avisos []campos
}

func (c cliente) ponta(t testing.TB, nome string, muda ...ajuste) *ponta {
	t.Helper()
	l := &ponta{t: t, pc: c.pc(t, muda...), veio: make(chan respostaMsg, 64), fim: make(chan struct{}), live: nomeLive}
	var err error
	if l.c, err = l.pc.CreateDataChannel(nome, nil); err != nil {
		t.Fatal(err)
	}
	l.c.OnMessage(func(x webrtc.DataChannelMessage) {
		var r respostaMsg
		if err := json.Unmarshal(x.Data, &r); err != nil {
			t.Errorf("veio %q", x.Data)
		}
		if r.Op != "aviso" {
			l.veio <- r
			return
		}
		var a campos
		_ = json.Unmarshal(x.Data, &a)
		l.mu.Lock()
		l.avisos = append(l.avisos, a)
		l.mu.Unlock()
	})
	l.c.OnClose(sync.OnceFunc(func() { close(l.fim) }))
	return l
}

func (l *ponta) aplica(r respostaMsg) {
	l.t.Helper()
	if r.Op != "ligou" {
		l.t.Fatalf("ligar: %s %q", r.Op, r.Motivo)
	}
	if err := l.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: r.Resposta}); err != nil {
		l.t.Fatal(err)
	}
}

func (l *ponta) espera() respostaMsg {
	l.t.Helper()
	select {
	case r := <-l.veio:
		return r
	case <-time.After(10 * time.Second):
		l.t.Fatal("o canal não respondeu")
		return respostaMsg{}
	}
}

// pede manda uma mensagem pelo canal e espera a resposta dela.
func (l *ponta) pede(op string, mais campos) respostaMsg {
	l.t.Helper()
	l.n++
	m := campos{"v": 1, "n": l.n, "op": op}
	if op == "entrar" || op == "tirar" || op == "encerrar" {
		m["live"] = l.live
	}
	maps.Copy(m, mais)
	b, _ := json.Marshal(m)
	if err := l.c.SendText(string(b)); err != nil {
		l.t.Fatalf("%s: %v", op, err)
	}
	r := l.espera()
	if r.N != l.n || r.V != 1 {
		l.t.Fatalf("%s: a resposta é de outro pedido: %d, esperava %d", op, r.N, l.n)
	}
	return r
}

func (l *ponta) ok(op string, mais campos) {
	l.t.Helper()
	if r := l.pede(op, mais); r.Op != "ok" {
		l.t.Errorf("%s: %s %q", op, r.Op, r.Motivo)
	}
}

func (l *ponta) erra(motivo, quem, op string, mais campos) {
	l.t.Helper()
	if r := l.pede(op, mais); r.Op != "erro" || r.Motivo != motivo || r.Quem != quem {
		l.t.Errorf("%s: %s %q quem %q, esperava o erro %q quem %q", op, r.Op, r.Motivo, r.Quem, motivo, quem)
	}
}

func (l *ponta) ouviu() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return textos(l.avisos)
}

func (l *ponta) esperaAvisos(quer ...string) {
	l.t.Helper()
	for prazo := time.Now().Add(5 * time.Second); time.Now().Before(prazo) && len(l.ouviu()) < len(quer); time.Sleep(5 * time.Millisecond) {
	}
	if v := l.ouviu(); !slices.Equal(v, quer) {
		l.t.Errorf("avisos: %v, esperava %v", v, quer)
	}
}

func (l *ponta) fechou(oque string) {
	l.t.Helper()
	select {
	case <-l.fim:
	case <-time.After(5 * time.Second):
		l.t.Errorf("%s: o canal continua aberto", oque)
	}
}

func (l *ponta) aberto() bool {
	select {
	case <-l.fim:
		return false
	default:
		return true
	}
}

// fio sela um pedido como o plugin, com uma chave nova.
func (b *bancada) fio(claro campos) (string, volta) {
	b.t.Helper()
	uso, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		b.t.Fatal(err)
	}
	nonce := make([]byte, 12)
	_, _ = rand.Read(nonce)
	texto, _ := json.Marshal(claro)
	return selaPedido(b.t, b.p.fechadura.Load().chave.PublicKey(), uso, nonce, string(texto))
}

// relay manda um pedido e abre a volta; Op vazio é silêncio.
func (b *bancada) relay(claro campos) (r respostaMsg) {
	b.t.Helper()
	fio, v := b.fio(claro)
	m := b.p.liga("relay-1", fio)
	if m == nil {
		return r
	}
	return v.le(b.t, doTopico(b.t, m, v.topico))
}

// doTopico confere que a mensagem aos relays vai para aquele tópico, e devolve o texto dela.
func doTopico(t testing.TB, m []byte, topico string) string {
	t.Helper()
	tipo, e := leEvento(m)
	if tipo != "EVENT" || e.topico() != topico {
		t.Errorf("a volta foi para outro tópico")
	}
	return e.Texto
}

func (v volta) le(t testing.TB, fio string) (r respostaMsg) {
	t.Helper()
	if err := json.Unmarshal([]byte(v.abreFio(t, fio)), &r); err != nil || r.V != 1 {
		t.Fatal(err)
	}
	return r
}

func (b *bancada) ligar(prova, oferta string) respostaMsg {
	b.t.Helper()
	return b.relay(campos{"v": 1, "op": "ligar", "prova": prova, "oferta": oferta})
}

// liga abre o canal inteiro, com uma prova nova, e espera o oi.
func (b *bancada) liga(c cliente, muda ...ajuste) *ponta {
	b.t.Helper()
	l := c.ponta(b.t, nomeCanal, muda...)
	l.aplica(b.ligar(b.nova(c), ofertaCompleta(b.t, l.pc)))
	if l.oi = l.espera(); l.oi.Op != "oi" || l.oi.Versao != 1 || l.oi.Dono != idDono {
		b.t.Fatalf("esperava o oi, veio %+v", l.oi)
	}
	return l
}

// nova é a prova que o Discord acabou de dar a esta pessoa.
func (b *bancada) nova(c cliente) string { return b.d.prova(c.id, c.imp, nil) }

// transmite põe a live de `l` no ar, com o programa de mentira mandando imagem.
func (b *bancada) transmite(t *testing.T, l *ponta) *fio {
	t.Helper()
	f := novoFio(t)
	f.conecta(t, l.pede("iniciar", pedidoIniciar(campos{"live": l.live, "rotas": []string{f.rota().String()}})))
	go f.transmite()
	return f
}

// entraPelo traz um amigo pela mão de quem transmite e espera a imagem.
func entraPelo(t *testing.T, l *ponta, nome, conta string) *amigo {
	t.Helper()
	a, o := ofertaDeAmigo(t, "H265r")
	r := l.pede("entrar", campos{"amigo": nome, "quem": conta, "oferta": o})
	if r.Op != "entrou" || r.Amigo != nome {
		t.Fatalf("entrar: %s %q", r.Op, r.Motivo)
	}
	responde(t, a, r.Resposta)
	vendo(t, a)
	return a
}

// vendo confere que a imagem continua chegando.
func vendo(t *testing.T, a *amigo) {
	t.Helper()
	antes := a.n()
	espera(t, "imagem nova", 10*time.Second, func() bool { return a.n() > antes+5 })
}

func TestCanalTransmite(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	dono, ana := b.liga(novoCliente(t, idDono)), b.liga(novoCliente(t, idAna))
	if o := dono.oi; o.Live != "" || o.Max != 5 || o.TetoKbps != 20000 || o.Quem != "" {
		t.Errorf("oi sem live: %+v", o)
	}
	f := b.transmite(t, ana)
	bia := entraPelo(t, ana, "bia", idBia) // a Bia não está na lista: quem responde por ela é a Ana
	confere(t, bia, f.programa)

	if r := ana.pede("estado", nil); r.Op != "estado" || r.Live != nomeLive || r.Quem != "" {
		t.Errorf("estado de quem transmite: %+v", r)
	}
	if r := dono.pede("estado", nil); r.Op != "estado" || r.Live != "" || r.Quem != "" {
		t.Errorf("estado dos outros: %+v", r)
	}
	if outro := b.liga(novoCliente(t, idDono)); outro.oi.Live != "" || outro.oi.Quem != "" {
		t.Errorf("oi com a live de outra pessoa no ar: %+v", outro.oi)
	}
	ana.ok("tirar", campos{"amigo": "bia"})
	espera(t, "a conexão da Bia fechar", 3*time.Second, fechada(bia))
	ana.ok("encerrar", nil)
	ana.erra("semLive", "", "encerrar", nil) // de novo
	ana.esperaAvisos("mudou:"+nomeLive, "amigoEntrou:bia", "amigoSaiu:tirado:bia", "encerrada:encerrada", "mudou:")
	dono.esperaAvisos("mudou:"+nomeLive, "mudou:") // e nada do que é só de quem transmite
	if r := dono.pede("estado", nil); r.Live != "" || r.Quem != "" {
		t.Errorf("estado depois: %+v", r)
	}
}

// Com o STUN, quem transmite de fora de casa recebe também o endereço do servidor na internet. Sem ele, fica o da rede de casa.
func TestCanalRotas(t *testing.T) {
	t.Parallel()
	stun, _ := stunFalso(t, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 2), Port: 40123})
	for onde, publicas := range map[string][]string{stun: {"127.0.0.2:40123"}, "sem porta": nil} {
		b := comAcesso(t, func(c *config) { c.stun = onde })
		quer := append([]string{b.s.mux.LocalAddr().String()}, publicas...)
		if r := b.liga(novoCliente(t, idAna)).pede("iniciar", pedidoIniciar(nil)); !slices.Equal(r.Rotas, quer) {
			t.Errorf("com o STUN %q: %s, rotas %v, esperava %v", onde, r.Op, r.Rotas, quer)
		}
	}
}

func TestCanalMensagemErrada(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	ana := b.liga(novoCliente(t, idAna))
	ana.erra("versao", "", "estado", campos{"v": 2})
	ana.erra("versao", "", "dancar", nil)
	ana.erra("versao", "", "ligar", nil)
	ana.erra("semLive", "", "tirar", campos{"amigo": "x"})
	ana.erra("oferta", "", "iniciar", pedidoIniciar(campos{"live": "0123"}))
	ana.erra("oferta", "", "iniciar", pedidoIniciar(campos{"retoma": true}))
	if b.s.noAr() != nil {
		t.Error("começou uma live")
	}
	for _, ruim := range []string{"isto", "", "[]", `{"v":1,"n":5,"op":"encerrar","fps":"x"}`} {
		if err := ana.c.SendText(ruim); err != nil {
			t.Fatal(err)
		}
		if r := ana.espera(); r.Op != "erro" || r.Motivo != "versao" || r.N != 0 {
			t.Errorf("%q: %+v", ruim, r)
		}
	}
}

// 32 KB é o limite, dito na resposta do ligar. Quem não respeita perde o canal.
func TestCanalMensagemGrande(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	ana := c.ponta(t, nomeCanal)
	r := b.ligar(b.nova(c), ofertaCompleta(t, ana.pc))
	dito := "a=max-message-size:" + strconv.Itoa(maxMensagem)
	if !strings.Contains(r.Resposta, dito+"\r\n") {
		t.Fatal("a resposta não diz o limite")
	}
	r.Resposta = strings.Replace(r.Resposta, dito, "a=max-message-size:65536", 1)
	ana.aplica(r)
	ana.espera()
	if r := ana.pede("estado", campos{"x": strings.Repeat("x", maxMensagem-50)}); r.Op != "estado" {
		t.Errorf("%+v", r)
	}
	if err := ana.c.SendText(strings.Repeat("x", maxMensagem+1)); err != nil {
		t.Fatal(err)
	}
	ana.fechou("mensagem grande demais")
}

// ---- os ataques de atq_test.go

// O mesmo amigo entra duas vezes (refez a oferta) e depois é tirado: a primeira conexão não pode sobrar.
func TestAtaqueMesmoAmigoDuasVezes(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	ana := b.liga(novoCliente(t, idAna))
	b.transmite(t, ana)
	primeira := entraPelo(t, ana, "bia", idBia)
	segunda := entraPelo(t, ana, "bia", idBia)
	espera(t, "a primeira fechar", 3*time.Second, fechada(primeira))
	ana.ok("tirar", campos{"amigo": "bia"})
	espera(t, "a segunda fechar", 3*time.Second, fechada(segunda))
	if n := lugares(b.s); n != 0 {
		t.Errorf("sobraram %d conexões", n)
	}
}

// O dono tira a pessoa depois da prova e antes de o canal abrir.
func TestAtaqueTiradoComPedidoNoAr(t *testing.T) {
	t.Parallel()
	for nome, semCorte := range map[string]bool{"o corte derruba": false, "a conferência ao abrir barra": true} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			b := comAcesso(t)
			c := novoCliente(t, idAna)
			l := c.ponta(t, nomeCanal)
			r := b.ligar(b.nova(c), ofertaCompleta(t, l.pc))
			if semCorte {
				b.p.lista.mudou = nil
			}
			if _, err := b.p.lista.remove(idAna); err != nil {
				t.Fatal(err)
			}
			l.aplica(r)
			espera(t, "a conexão sair", 5*time.Second, func() bool { return b.canais() == 0 })
			select {
			case m := <-l.veio:
				t.Errorf("quem foi tirado recebeu %s", m.Op)
			case <-time.After(200 * time.Millisecond):
			}
		})
	}
}

// Só com o endereço e um ID da lista, alguém manda provas falsas sem parar. Quem assiste e os outros da lista não sentem.
func TestAtaqueEnxurrada(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	ana := b.liga(c)
	b.transmite(t, ana)
	estranho, falso := novoCliente(t, idDono), novoDiscord(t, "k1")
	of := ofertaCompleta(t, estranho.ponta(t, nomeCanal).pc)
	for i := range 15 {
		id := []string{idDono, idFora, idBia}[i%3]
		if r := b.ligar(falso.prova(id, estranho.imp, nil), of); r.Op != "" {
			t.Fatalf("a prova falsa %d teve resposta: %s %q", i, r.Op, r.Motivo)
		}
	}
	entraPelo(t, ana, "bia", idBia)
	b.liga(c) // prova nova, com a live no ar

	// esgotados os envelopes, nem quem está na lista é ouvido; dois por segundo voltam a passar
	for range 20 {
		b.ligar(falso.prova(idDono, estranho.imp, nil), of)
	}
	l := c.ponta(t, nomeCanal)
	oferta := ofertaCompleta(t, l.pc)
	if r := b.ligar(b.nova(c), oferta); r.Op != "" {
		t.Errorf("sem cota de abrir, respondeu %s", r.Op)
	}
	entraPelo(t, ana, "caio", "") // e assistir continua fora disso
	b.anda(time.Second)
	if r := b.ligar(b.nova(c), oferta); r.Op != "ligou" {
		t.Errorf("um segundo depois: %s %q", r.Op, r.Motivo)
	}
}

func comDoisPontos(h string) string {
	var v []string
	for i := 0; i < len(h); i += 2 {
		v = append(v, h[i:i+2])
	}
	return strings.ToUpper(strings.Join(v, ":"))
}

// copiaDe é a oferta de quem esteve na call com `c` e guardou a prova: leva a impressão dela, e falta a chave do certificado.
func (b *bancada) copiaDe(c cliente) (*ponta, string) {
	b.t.Helper()
	ladrao := novoCliente(b.t, c.id)
	l := ladrao.ponta(b.t, nomeCanal)
	return l, strings.ReplaceAll(ofertaCompleta(b.t, l.pc), comDoisPontos(ladrao.imp), comDoisPontos(c.imp))
}

// copiasDe põe as pessoas na lista, e devolve quem manda uma cópia da prova de cada uma.
func (b *bancada) copiasDe(ids ...string) (manda func()) {
	b.t.Helper()
	var provas, copias []string
	for _, id := range ids {
		if _, err := b.p.lista.libera(id, "x", time.Now()); err != nil {
			b.t.Fatal(err)
		}
		outro := novoCliente(b.t, id)
		_, copia := b.copiaDe(outro)
		provas, copias = append(provas, b.nova(outro)), append(copias, copia)
	}
	return func() {
		for i := range ids {
			b.ligar(provas[i], copias[i])
		}
	}
}

// A cópia da prova ocupa um lugar por pouco tempo, e nunca abre o canal.
func TestAtaqueCopia(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	ana := b.liga(c)
	prova := b.nova(c)
	ladrao, copia := b.copiaDe(c)
	r := b.ligar(prova, copia)
	_, outra := b.copiaDe(c)
	for range maxRecentesPorConta {
		b.ligar(prova, outra)
	}
	if n := b.canais() - 1; n != maxRecentesPorConta {
		t.Errorf("as cópias ocupam %d lugares", n)
	}
	ladrao.aplica(r) // esta tenta conectar; as outras só ocupam o lugar
	espera(t, "a cópia perder o lugar", 20*time.Second, func() bool { return b.canais() <= maxRecentesPorConta })
	if len(ladrao.veio) != 0 {
		t.Error("a cópia abriu o canal")
	}
	if r := ana.pede("estado", nil); r.Op != "estado" {
		t.Errorf("o canal da Ana: %s %q", r.Op, r.Motivo)
	}
	b.anda(tempoDeAbrir)
	b.liga(c)
}

// As cópias da prova do dono, mandadas antes dele e sem parar de chegar, não o deixam de fora: o pedido novo toma o lugar da mais
// velha.
func TestAtaqueCopiaNaFrente(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idDono)
	_, copia := b.copiaDe(c)
	prova := b.nova(c)
	for range 3 {
		for range maxEsperandoPorConta {
			if r := b.ligar(prova, copia); r.Op != "ligou" {
				t.Fatalf("a cópia: %s %q", r.Op, r.Motivo)
			}
		}
		b.anda(time.Second)
		_ = b.liga(c).pc.Close()
		espera(t, "o canal do dono sair", 5*time.Second, func() bool { return b.canais() <= maxEsperandoPorConta })
		b.anda(10 * time.Second)
	}
}

// Cópias das provas de outras pessoas enchem a espera. Passados 3 s, a Ana, que não tem nada com isso, toma o lugar da mais velha.
func TestAtaqueCopiasDeOutros(t *testing.T) {
	t.Parallel()
	for _, copiados := range [][]string{{idBia, "444444444444444444"}, {idBia, "444444444444444444", "555555555555555555"}} {
		b := comAcesso(t)
		c := novoCliente(t, idAna)
		of := ofertaCompleta(t, c.ponta(t, nomeCanal).pc)
		manda := b.copiasDe(copiados...)
		for volta := range 3 {
			for range maxRecentesPorConta {
				manda()
			}
			if n := b.canais(); n != maxEsperando {
				t.Fatalf("cópias de %d pessoas, volta %d: ocupam %d lugares, e o teste quer a espera cheia", len(copiados), volta+1, n)
			}
			b.anda(tempoDeAbrir)
			if r := b.ligar(b.nova(c), of); r.Op != "ligou" {
				t.Errorf("cópias de %d pessoas, volta %d: a Ana ouve %q %q", len(copiados), volta+1, r.Op, r.Motivo)
			}
			b.p.fechaOs(func(*canal) bool { return true })
			b.anda(10 * time.Second) // todos vêm pelo mesmo relay, e a cota dele se refaz
		}
	}
}

// As cópias das provas de outras duas pessoas, 4 de cada a cada 3 s, deixam a espera sempre cheia e sem ninguém parado. A Ana
// entra na primeira tentativa, no lugar de uma das que passam de 2 por conta.
func TestAtaqueCopiasNoRitmo(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	of := ofertaCompleta(t, c.ponta(t, nomeCanal).pc)
	manda := b.copiasDe(idBia, "444444444444444444")
	for volta := range 3 {
		for range maxRecentesPorConta {
			manda()
		}
		if n := b.canais(); n != maxEsperando {
			t.Fatalf("volta %d: as cópias ocupam %d lugares, e o teste quer a espera cheia", volta+1, n)
		}
		b.anda(tempoDeAbrir / 2)
		if r := b.ligar(b.nova(c), of); r.Op != "ligou" {
			t.Errorf("volta %d: a Ana ouve %q %q", volta+1, r.Op, r.Motivo)
		}
		b.p.fechaOs(func(c *canal) bool { return c.conta == idAna })
		b.anda(tempoDeAbrir / 2)
	}
}

// O pedido passa nos relays à vista de todos, e as cópias da prova vêm logo atrás: a Ana abre o canal na primeira tentativa.
func TestAtaqueCopiaLogoAtras(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	_, copia := b.copiaDe(c)
	prova, l := b.nova(c), c.ponta(t, nomeCanal)
	r := b.ligar(prova, ofertaCompleta(t, l.pc))
	for range 2 * maxRecentesPorConta {
		b.anda(100 * time.Millisecond)
		b.ligar(prova, copia)
	}
	l.aplica(r)
	if r = l.espera(); r.Op != "oi" {
		t.Errorf("esperava o oi, veio %+v", r)
	}
}

// As cópias da prova dela e da Bia vêm logo atrás do pedido e enchem a espera, e a de uma terceira conta toma um lugar emprestado:
// sai o mais novo deles, e nunca o pedido de quem acabou de ligar, que é o mais parado.
func TestAtaqueCopiasTiramQuemLigou(t *testing.T) {
	t.Parallel()
	for nome, id := range map[string]string{"Ana": idAna, "dono": idDono} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			b := comAcesso(t)
			c := novoCliente(t, id)
			_, copia := b.copiaDe(c)
			bia, terceira := b.copiasDe(idBia), b.copiasDe("444444444444444444")
			prova, l := b.nova(c), c.ponta(t, nomeCanal)
			dela := func() { b.ligar(prova, copia) }
			r := b.ligar(prova, ofertaCompleta(t, l.pc))
			for _, manda := range []func(){dela, bia, dela, bia, dela, bia, bia} {
				b.anda(100 * time.Millisecond)
				manda()
			}
			if n := b.canais(); n != maxEsperando {
				t.Fatalf("ocupam %d lugares, e o teste quer a espera cheia", n)
			}
			b.anda(100 * time.Millisecond)
			terceira()
			l.aplica(r)
			if r = l.espera(); r.Op != "oi" {
				t.Errorf("esperava o oi, veio %+v", r)
			}
		})
	}
}

// O ID de quem está na lista é público. Provas falsas com ele, sem parar, não calam a pessoa, nem quando o servidor reinicia.
func TestAtaqueIdAlheio(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c, estranho, falso := novoCliente(t, idAna), novoCliente(t, idAna), novoDiscord(t, "k1")
	ofAna, of := ofertaCompleta(t, c.ponta(t, nomeCanal).pc), ofertaCompleta(t, estranho.ponta(t, nomeCanal).pc)
	for _, quando := range []string{"antes de reiniciar", "depois de reiniciar"} {
		for i := range 6 {
			for range 9 {
				if r := b.ligar(falso.prova(idAna, estranho.imp, nil), of); r.Op != "" {
					t.Errorf("a prova falsa teve resposta: %s %q", r.Op, r.Motivo)
				}
			}
			if r := b.ligar(b.nova(c), ofAna); r.Op != "ligou" {
				t.Errorf("a Ana, %s, na tentativa %d: %q %q", quando, i+1, r.Op, r.Motivo)
			}
			b.anda(5 * time.Second)
		}
		b.p.fechaOs(func(*canal) bool { return true })
		p, err := abrePortaria(b.s, b.pasta, b.p.agora)
		if err != nil {
			t.Fatal(err)
		}
		p.prova.chaves = b.p.prova.chaves
		b.p, b.s.portaria = p, p
	}
}

// Quem não provou quem é não descobre quem está na lista: o que ele ouve, e quando cala, é igual para todo ID.
func TestAtaqueOraculo(t *testing.T) {
	t.Parallel()
	falso := novoDiscord(t, "k1")
	ouve := func(id string) (v []string) {
		b := comAcesso(t)
		sonda, curioso := novoCliente(t, id), novoCliente(t, idFora)
		of := ofertaCompleta(t, sonda.ponta(t, nomeCanal).pc)
		ofCurioso := ofertaCompleta(t, curioso.ponta(t, nomeCanal).pc)
		manda := func(token, oferta string) { r := b.ligar(token, oferta); v = append(v, r.Op+r.Motivo) }
		manda("", of)
		manda(falso.prova(id, sonda.imp, campos{"aud": "x"}), of)
		manda(falso.prova(id, sonda.imp, campos{"exp": 1}), of)
		manda(falso.prova(id, sonda.imp, campos{"iat": 1e12}), of)
		manda(falso.prova(id, impOutra, nil), of)
		manda(discordFalso{falso.k, "k9"}.prova(id, sonda.imp, nil), of)
		for range 4 {
			manda(falso.prova(id, sonda.imp, nil), of)
		}
		for range 5 { // com uma conta de verdade dá para ver quantas recusas sobraram: também não pode contar nada
			manda(b.nova(curioso), ofCurioso)
		}
		return v
	}
	fora := ouve(idBia)
	quer := []string{"errosemProva", "erroprovaErrada", "erroprovaVencida", "errorelogio", "erroprovaErrada", "errosemChaves",
		"", "", "", "", "erronaoLiberado", "erronaoLiberado", "erronaoLiberado", "erronaoLiberado", ""}
	if !slices.Equal(fora, quer) {
		t.Errorf("quem está fora ouve %q, esperava %q", fora, quer)
	}
	for _, id := range []string{idDono, idAna} {
		if v := ouve(id); !slices.Equal(v, fora) {
			t.Errorf("perguntando por alguém da lista: %q; por alguém de fora: %q", v, fora)
		}
	}
}

// Quem provou quem é e não está na lista fica sabendo, até acabarem as recusas do minuto.
func TestLigarForaDaLista(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idFora)
	of := ofertaCompleta(t, c.ponta(t, nomeCanal).pc)
	prova := b.nova(c)
	for i := range 12 {
		r := b.ligar(prova, of)
		if quer := i < 10; (r.Motivo == "naoLiberado") != quer || (r.Op == "") == quer {
			t.Errorf("recusa %d: %s %q", i+1, r.Op, r.Motivo)
		}
	}
	if b.canais() != 0 {
		t.Error("montou uma conexão para quem está fora")
	}
}

// Cada endereço da oferta vira pacotes que o servidor manda: são contados antes de montar qualquer conexão.
func TestAtaqueEnderecos(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	l := c.ponta(t, nomeCanal)
	var pacotes atomic.Int32
	var linhas []string
	for i := range maxCandidatosCanal + 1 {
		u, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		defer u.Close()
		go func() {
			for lixo := make([]byte, 2000); ; pacotes.Add(1) {
				if _, err := u.Read(lixo); err != nil {
					return
				}
			}
		}()
		linhas = append(linhas, fmt.Sprintf("a=candidate:%d 1 udp 2130706431 127.0.0.1 %d typ host", i+1, u.LocalAddr().(*net.UDPAddr).Port))
	}
	sem := slices.DeleteFunc(strings.Split(ofertaCompleta(t, l.pc), "\r\n"), func(s string) bool { return strings.HasPrefix(s, "a=candidate:") })
	onde := slices.IndexFunc(sem, func(s string) bool { return strings.HasPrefix(s, "a=ice-ufrag:") })
	com := func(n int) string { return strings.Join(slices.Insert(slices.Clone(sem), onde, linhas[:n]...), "\r\n") }

	if r := b.ligar(b.nova(c), com(maxCandidatosCanal+1)); r.Motivo != "oferta" || b.canais() != 0 {
		t.Errorf("com %d endereços: %s %q", maxCandidatosCanal+1, r.Op, r.Motivo)
	}
	time.Sleep(500 * time.Millisecond)
	if n := pacotes.Load(); n != 0 {
		t.Errorf("a oferta recusada soltou %d pacotes", n)
	}
	if r := b.ligar(b.nova(c), com(maxCandidatosCanal)); r.Op != "ligou" {
		t.Errorf("com %d endereços: %s %q", maxCandidatosCanal, r.Op, r.Motivo)
	}
	espera(t, "os testes de rota de uma oferta boa", 3*time.Second, func() bool { return pacotes.Load() > 0 })

	outro := novoCliente(t, idAna)
	for nome, o := range map[string]string{
		"duas impressões": strings.Replace(com(1), "a=ice-ufrag:", "a=fingerprint:sha-256 "+comDoisPontos(outro.imp)+"\r\na=ice-ufrag:", 1),
		"grande demais":   com(1) + "a=x:" + strings.Repeat("x", maxOfertaCanal) + "\r\n",
		"sem SDP":         "a=fingerprint:sha-256 " + comDoisPontos(c.imp) + "\r\n",
		"vazia":           "",
	} {
		if r := b.ligar(b.nova(c), o); r.Motivo != "oferta" {
			t.Errorf("%s: %s %q", nome, r.Op, r.Motivo)
		}
	}
}

func TestLigarVersao(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	for _, q := range []campos{{"v": 2, "op": "ligar"}, {"v": 1, "op": "estado"}, {"op": "ligar"}, {"v": "1", "op": "ligar"}} {
		if r := b.relay(q); r.Op != "erro" || r.Motivo != "versao" {
			t.Errorf("%v: %s %q", q, r.Op, r.Motivo)
		}
	}
}

// ---- a live é da conta com aquele certificado

// O canal cai e o programa segue mandando. 14 s calado, e outro canal da mesma pessoa continua a live; 16 s, ela acaba.
func TestCanalCaido(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	dono, ana := b.liga(novoCliente(t, idDono)), b.liga(c)
	b.transmite(t, ana)
	bia := entraPelo(t, ana, "bia", idBia)
	ana.ok("tirar", campos{"amigo": "ninguem"}) // a última coisa que o servidor ouve deste canal
	l := b.s.noAr()
	segue := func(oque string) {
		t.Helper()
		if b.p.vistoria(); b.s.noAr() != l {
			t.Fatalf("%s: a live acabou", oque)
		}
		vendo(t, bia)
	}
	_ = ana.pc.Close()
	espera(t, "o canal sair", 5*time.Second, func() bool { return b.canais() == 1 })
	segue("o canal caiu")
	b.anda(14 * time.Second)
	segue("14 s calado")

	ana = b.liga(c)
	if ana.oi.Live != nomeLive || ana.oi.Quem != "" {
		t.Errorf("o canal novo vê a live como de outro: %+v", ana.oi)
	}
	if r := ana.pede("estado", nil); r.Live != nomeLive || r.Quem != "" {
		t.Errorf("estado: %+v", r)
	}
	b.anda(14 * time.Second)
	segue("14 s depois do sinal do canal novo")
	caio := entraPelo(t, ana, "caio", "")
	ana.esperaAvisos("amigoEntrou:caio") // e nenhum de que algo mudou
	dono.pede("estado", nil)
	dono.pede("tirar", campos{"amigo": "caio"}) // mensagem de outra pessoa não segura a live

	b.anda(16 * time.Second)
	dono.pede("estado", nil)
	b.p.vistoria()
	if b.s.noAr() != nil {
		t.Fatal("16 s calado e a live continua")
	}
	ana.esperaAvisos("amigoEntrou:caio", "encerrada:semCanal", "mudou:")
	dono.esperaAvisos("mudou:"+nomeLive, "mudou:")
	espera(t, "os amigos saírem", 3*time.Second, func() bool { return fechada(bia)() && fechada(caio)() })
}

// A conexão do canal aguenta um engasgo do Wi-Fi maior que os 10 s de uma conexão de vídeo.
func TestCanalAguentaEngasgo(t *testing.T) {
	if testing.Short() {
		t.Skip("leva ~13 s")
	}
	t.Parallel()
	b := comAcesso(t)
	cabo, ajuste := novoCabo(t)
	ana := b.liga(novoCliente(t, idAna), ajuste)
	cabo.cortado.Store(true)
	time.Sleep(12 * time.Second)
	cabo.cortado.Store(false)
	if r := ana.pede("estado", nil); r.Op != "estado" || b.canais() != 1 {
		t.Errorf("depois de 12 s sem rede: %s, %d canais", r.Op, b.canais())
	}
}

// Com o relógio 11 minutos à frente: o canal de quem transmite não fecha por parado, e o esquecido fecha aos 10.
func TestCanalRelogioAdiantado(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	dono, mudo, ana := b.liga(novoCliente(t, idDono)), b.liga(c), b.liga(c) // `mudo` é outro canal de quem transmite
	b.transmite(t, ana)
	bia := entraPelo(t, ana, "bia", idBia)
	l := b.s.noAr()
	for s := 5; s <= 11*60; s += 5 { // o sinal de vida do plugin
		b.anda(5 * time.Second)
		if r := ana.pede("estado", nil); r.Op != "estado" {
			t.Fatalf("aos %d s: %s %q", s, r.Op, r.Motivo)
		}
		if b.p.vistoria(); b.s.noAr() != l {
			t.Fatalf("aos %d s a live acabou", s)
		}
		if s == 595 && !dono.aberto() {
			t.Error("o canal parado fechou antes de 10 min")
		}
	}
	dono.fechou("10 min parado")
	if !mudo.aberto() {
		t.Error("o canal parado de quem está com a live no ar fechou")
	}
	vendo(t, bia)
	// de uma vez só, com quem transmite falando em seguida
	b.anda(11 * time.Minute)
	ana.ok("tirar", campos{"amigo": "ninguem"})
	if b.p.vistoria(); b.s.noAr() != l || !ana.aberto() {
		t.Error("o salto do relógio derrubou a live ou o canal")
	}
	if outro := b.liga(c); outro.oi.Live != nomeLive {
		t.Error("com o relógio adiantado, a prova não serve para ligar")
	}
	// sem live, este também é esquecido
	ana.ok("encerrar", nil)
	b.anda(canalParado)
	b.p.vistoria()
	ana.fechou("parado sem live")
}

const outraLive = "fedcba9876543210"

// Dois canais da mesma pessoa: o velho engasga, e pelo novo ela já está em outra live. O que atrasou fala da anterior, e não
// pode derrubar a de agora nem mexer em quem assiste.
func TestCanalLiveAntiga(t *testing.T) {
	t.Parallel()
	b := comAcesso(t, func(c *config) { c.prazoConectar = time.Minute }) // a Bia nunca conecta: aqui só importa o lugar dela
	c := novoCliente(t, idAna)
	velho, novo := b.liga(c), b.liga(c)
	_, o := ofertaDeAmigo(t, "H265r")
	recusa := func(live any) {
		t.Helper()
		velho.erra("semLive", "", "entrar", campos{"live": live, "amigo": "caio", "oferta": o})
		velho.erra("semLive", "", "tirar", campos{"live": live, "amigo": "bia"})
		velho.erra("semLive", "", "encerrar", campos{"live": live})
	}
	recusa(nomeLive) // nenhuma no ar
	recusa("")
	velho.pede("iniciar", pedidoIniciar(nil))
	novo.pede("iniciar", pedidoIniciar(campos{"live": outraLive}))
	novo.live = outraLive
	novo.pede("entrar", campos{"amigo": "bia", "oferta": o})
	l := b.s.noAr()
	if l == nil || l.id != outraLive || lugares(b.s) != 1 {
		t.Fatal("a Bia não entrou na live de agora")
	}
	for _, live := range []any{nomeLive, "", nil} {
		recusa(live)
		if b.s.noAr() != l || lugares(b.s) != 1 {
			t.Fatalf("citando a live %v, mexeu na de agora", live)
		}
	}
	velho.ok("encerrar", campos{"live": outraLive}) // de qualquer canal dela, falando da live certa
	if b.s.noAr() != nil {
		t.Error("a live continua")
	}
}

func TestContaAlheia(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	if _, err := b.p.lista.libera(idBia, "Bia", time.Now()); err != nil {
		t.Fatal(err)
	}
	certo := novoCliente(t, idAna)
	ana := b.liga(certo)
	b.transmite(t, ana)
	caio := entraPelo(t, ana, "caio", "")
	l := b.s.noAr()
	_, o := ofertaDeAmigo(t, "H265r")
	intacta := func(quem string, x *ponta) {
		t.Helper()
		x.erra("semLive", "", "entrar", campos{"live": nomeLive, "amigo": "intruso", "oferta": o})
		x.erra("semLive", "", "tirar", campos{"live": nomeLive, "amigo": "caio"})
		x.erra("semLive", "", "encerrar", campos{"live": nomeLive})
		if b.s.liveDe(l.titular) != l || acabou(l) || len(l.espectadores()) != 1 {
			t.Fatalf("%s mexeu na live", quem)
		}
	}
	// a mesma conta com outro certificado: uma live por conta, e ela ouve que é dela mesma
	x := b.liga(novoCliente(t, idAna))
	if x.oi.Live != nomeLive || x.oi.Quem != idAna {
		t.Errorf("o oi do outro PC: live %q de %q", x.oi.Live, x.oi.Quem)
	}
	x.erra("ocupado", idAna, "iniciar", pedidoIniciar(campos{"live": outraLive}))
	intacta("o outro PC", x)
	if v := x.ouviu(); len(v) != 0 {
		t.Errorf("o outro PC ouviu avisos da live: %v", v)
	}
	for _, c := range []struct{ nome, id string }{{"outra conta", idBia}, {"o dono do servidor", idDono}} {
		x := b.liga(novoCliente(t, c.id))
		if x.oi.Live != "" || x.oi.Quem != "" {
			t.Errorf("%s: o oi mostra a live %q de %q", c.nome, x.oi.Live, x.oi.Quem)
		}
		intacta(c.nome, x)
		// com a live dela no ar, também não
		if r := x.pede("iniciar", pedidoIniciar(campos{"live": outraLive})); r.Op != "pronto" {
			t.Fatalf("%s: iniciar: %s %q", c.nome, r.Op, r.Motivo)
		}
		intacta(c.nome+", transmitindo,", x)
		x.ok("encerrar", campos{"live": outraLive})
		x.esperaAvisos("mudou:"+outraLive, "encerrada:encerrada", "mudou:")
	}
	vendo(t, caio)
	das := []string{"mudou:" + nomeLive, "amigoEntrou:caio", "mudou:" + outraLive, "mudou:", "mudou:" + outraLive, "mudou:"}
	ana.esperaAvisos(das...)

	// de outro canal com o certificado certo, a mesma pessoa manda, e um iniciar novo assume
	outro := b.liga(certo)
	outro.live, ana.live = outraLive, outraLive
	if r := outro.pede("iniciar", pedidoIniciar(campos{"live": outraLive})); r.Op != "pronto" {
		t.Fatalf("assumir: %s %q", r.Op, r.Motivo)
	}
	espera(t, "o amigo da live antiga sair", 3*time.Second, fechada(caio))
	outro.esperaAvisos("encerrada:assumida", "mudou:", "mudou:"+outraLive)
	ana.esperaAvisos(append(das, "encerrada:assumida", "mudou:", "mudou:"+outraLive)...)
	ana.ok("encerrar", nil)
	if b.s.noAr() != nil {
		t.Error("a pessoa não conseguiu encerrar a própria live de outro canal")
	}
}

// Quem sai da lista no meio perde a live e os canais, seja pela mensagem do dono ou pelo comando no aparelho. A de outra pessoa,
// no ar ao mesmo tempo, segue.
func TestSaiuDaLista(t *testing.T) {
	t.Parallel()
	for nome, tira := range map[string]func(t *testing.T, b *bancada, dono *ponta){
		"pela mensagem": func(_ *testing.T, _ *bancada, dono *ponta) { dono.ok("remover", campos{"id": idAna}) },
		"pelo comando": func(t *testing.T, b *bancada, _ *ponta) {
			if err := comando([]string{"remover", "-dados", b.pasta, idAna}, &strings.Builder{}, usuarioComum); err != nil {
				t.Fatal(err)
			}
			if err := b.p.lista.rele(); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			b := comAcesso(t)
			c := novoCliente(t, idAna)
			dono, ana, outro := b.liga(novoCliente(t, idDono)), b.liga(c), b.liga(novoCliente(t, idAna))
			dono.live = outraLive
			doDono := b.transmite(t, dono)
			caio := entraPelo(t, dono, "caio", "")
			f := b.transmite(t, ana)
			bia := entraPelo(t, ana, "bia", idBia)
			tira(t, b, dono)
			if v := b.s.todas(); len(v) != 1 || v[0].conta != idDono {
				t.Errorf("sobraram %d lives", len(v))
			}
			ana.erra("naoLiberado", "", "iniciar", pedidoIniciar(nil)) // o canal ainda está fechando
			ana.fechou("a pessoa saiu da lista")
			outro.fechou("o outro PC dela")
			espera(t, "a amiga sair e o programa ouvir o fim", 3*time.Second, func() bool {
				return fechada(bia)() && f.ve(func() bool { return f.tchaus == 3 })
			})
			ana.esperaAvisos("mudou:"+outraLive, "mudou:"+nomeLive, "amigoEntrou:bia", "encerrada:naoLiberado", "mudou:")
			if r := b.ligar(b.nova(c), ofertaCompleta(t, c.ponta(t, nomeCanal).pc)); r.Motivo != "naoLiberado" {
				t.Errorf("voltando: %s %q", r.Op, r.Motivo)
			}
			if r := dono.pede("estado", nil); r.Live != outraLive || b.canais() != 1 {
				t.Errorf("sobraram %d canais, live %q", b.canais(), r.Live)
			}
			vendo(t, caio)
			confere(t, caio, doDono.programa)
			dono.esperaAvisos("mudou:"+outraLive, "amigoEntrou:caio", "mudou:"+nomeLive, "mudou:")
		})
	}
}

// A lista é só para transmitir: sair dela não tira ninguém de uma live que está assistindo.
func TestSairDaListaNaoTiraQuemAssiste(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	dono := b.liga(novoCliente(t, idDono))
	dono.ok("liberar", campos{"id": idBia, "nome": "Bia"})
	b.transmite(t, dono)
	bia := entraPelo(t, dono, "bia", idBia)
	dono.ok("remover", campos{"id": idBia})
	dono.ok("remover", campos{"id": idDono}) // o dono nunca sai
	time.Sleep(1500 * time.Millisecond)      // o corte dos canais leva 1 s
	vendo(t, bia)
	if !dono.aberto() {
		t.Error("o dono perdeu o canal")
	}
}

// Sai da lista no instante em que a live começa: o corte passou antes de ela existir.
func TestSaiuDaListaAoIniciar(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	ana := b.liga(novoCliente(t, idAna))
	b.s.balcao.portaDe(idAna).Lock() // o iniciar passa pela lista e para aqui
	veio := make(chan respostaMsg, 1)
	go func() { veio <- ana.pede("iniciar", pedidoIniciar(nil)) }()
	espera(t, "o iniciar chegar", 3*time.Second, func() bool {
		b.p.mu.Lock()
		defer b.p.mu.Unlock()
		for c := range b.p.canais {
			return len(c.recentes) == 1
		}
		return false
	})
	time.Sleep(50 * time.Millisecond)
	if _, err := b.p.lista.remove(idAna); err != nil {
		t.Fatal(err)
	}
	b.s.balcao.portaDe(idAna).Unlock()
	<-veio
	espera(t, "a live de quem saiu acabar", 500*time.Millisecond, func() bool { return b.s.noAr() == nil })
}

// ---- o dono

func TestCanalSoODono(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	dono, ana := b.liga(novoCliente(t, idDono)), b.liga(novoCliente(t, idAna))
	antes := b.p.fechadura.Load().topico
	for _, op := range []string{"lista", "liberar", "remover", "trocarEndereco"} {
		ana.erra("soDono", "", op, campos{"id": idAna, "nome": "x"})
	}
	if noArquivo(t, b.pasta) != idDono+" "+idAna || b.p.fechadura.Load().topico != antes {
		t.Fatal("quem não é dono mudou alguma coisa")
	}
	dono.ok("liberar", campos{"id": idBia, "nome": " Bia\x1b[31m"})
	dono.ok("liberar", campos{"id": idBia, "nome": "de novo"})
	dono.erra("oferta", "", "liberar", campos{"id": "123", "nome": "x"})
	dono.erra("oferta", "", "remover", nil)
	r := dono.pede("lista", nil)
	if len(r.Liberados) != 2 || r.Liberados[0].ID != idAna || r.Liberados[1].ID != idBia || r.Liberados[1].Nome != "Bia[31m" || r.Liberados[1].Desde.IsZero() {
		t.Errorf("lista: %+v", r.Liberados)
	}
	b.liga(novoCliente(t, idBia))
	dono.ok("remover", campos{"id": idBia})
	dono.ok("remover", campos{"id": idAna})
	// sem ninguém, sai [], e não null
	if r = dono.pede("lista", nil); r.Liberados == nil || len(r.Liberados) != 0 {
		t.Errorf("lista vazia: %#v", r.Liberados)
	}

	poeArquivo(t, b.pasta, arquivoAcesso, "x")
	dono.erra("naoGravou", "", "liberar", campos{"id": idBia, "nome": "Bia"})
	if b.p.lista.pode(idBia) {
		t.Error("valeu sem gravar")
	}
	if err := os.RemoveAll(b.pasta); err != nil {
		t.Fatal(err)
	}
	dono.erra("naoGravou", "", "trocarEndereco", nil)
	if b.p.fechadura.Load().topico != antes {
		t.Error("o endereço trocou sem gravar: depois de religar, ninguém ligaria mais")
	}
}

// Trocar o endereço vale na hora, e quem já está no canal continua.
func TestTrocarEndereco(t *testing.T) {
	t.Parallel()
	for nome, troca := range map[string]func(t *testing.T, b *bancada, dono *ponta) string{
		"pela mensagem": func(_ *testing.T, _ *bancada, dono *ponta) string {
			r := dono.pede("trocarEndereco", nil)
			if r.Op != "endereco" {
				dono.t.Fatalf("%s %q", r.Op, r.Motivo)
			}
			return r.Endereco
		},
		"pelo comando": func(t *testing.T, b *bancada, _ *ponta) string {
			var saida strings.Builder
			if err := comando([]string{"endereco", "-dados", b.pasta, "-novo"}, &saida, usuarioComum); err != nil {
				t.Fatal(err)
			}
			if err := b.p.releChave(); err != nil {
				t.Fatal(err)
			}
			return strings.TrimSpace(saida.String())
		},
	} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			b := comAcesso(t)
			c := novoCliente(t, idAna)
			dono, ana := b.liga(novoCliente(t, idDono)), b.liga(c)
			b.transmite(t, ana)
			of := ofertaCompleta(t, c.ponta(t, nomeCanal).pc)
			velho, _ := b.fio(campos{"v": 1, "op": "ligar", "prova": b.nova(c), "oferta": of})
			antes := b.p.fechadura.Load()

			endereco := troca(t, b, dono)
			agora := b.p.fechadura.Load()
			if endereco != escreveEndereco(agora.chave.PublicKey()) || agora.topico == antes.topico {
				t.Fatalf("o endereço novo (%s) não é o que vale", endereco)
			}
			if k, err := leChave(b.pasta); err != nil || !k.Equal(agora.chave) {
				t.Fatal("o arquivo ficou com outra chave", err)
			}
			if b.p.liga("relay-1", velho) != nil {
				t.Error("o endereço antigo ainda responde")
			}
			b.liga(c)
			if r := ana.pede("estado", nil); r.Live != nomeLive || r.Quem != "" {
				t.Errorf("o canal aberto perdeu a live: %+v", r)
			}

			// arquivo estragado: fica a última chave boa
			poeArquivo(t, b.pasta, arquivoChave, "x")
			if b.p.releChave() == nil || b.p.fechadura.Load() != agora {
				t.Error("a chave estragada valeu")
			}
		})
	}
}

// Com o servidor no ar, os dois arquivos são relidos e a vistoria roda.
func TestPortariaAcompanha(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	ana := b.liga(novoCliente(t, idAna))
	ctx, para := context.WithCancel(context.Background())
	defer para()
	go b.p.acompanha(ctx)
	terminal := t.TempDir()
	k, err := novaChave(terminal)
	if err != nil {
		t.Fatal(err)
	}
	texto, err := os.ReadFile(terminal + "/" + arquivoChave)
	if err != nil {
		t.Fatal(err)
	}
	poeArquivo(t, b.pasta, arquivoChave, string(texto))
	poeArquivo(t, b.pasta, arquivoAcesso, strings.Replace(listaBoa, idAna, idBia, 1))
	espera(t, "a chave e a lista novas valerem", 5*time.Second, func() bool {
		return b.p.fechadura.Load().chave.Equal(k) && b.p.lista.pode(idBia) && !b.p.lista.pode(idAna)
	})
	ana.fechou("saiu da lista")
	bia := b.liga(novoCliente(t, idBia))
	b.anda(canalParado)
	bia.fechou("esquecido")
}

// ---- limites

func TestCanalLimiteDeMensagens(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	ana, outro := b.liga(c), b.liga(c)
	if r := ana.pede("iniciar", pedidoIniciar(nil)); r.Op != "pronto" {
		t.Fatal(r.Motivo)
	}
	for range maxPorJanela - 1 {
		if r := ana.pede("estado", nil); r.Op != "estado" {
			t.Fatalf("dentro do limite: %q", r.Motivo)
		}
	}
	ana.erra("muitosPedidos", "", "estado", nil)
	// expulsar nunca espera, e o limite é de cada canal
	for range 3 {
		ana.ok("tirar", campos{"amigo": "bia"})
	}
	if r := outro.pede("estado", nil); r.Op != "estado" {
		t.Errorf("o outro canal: %q", r.Motivo)
	}
	b.anda(janelaMensagens)
	if r := ana.pede("estado", nil); r.Op != "estado" {
		t.Errorf("10 s depois: %q", r.Motivo)
	}
	for range maxPorJanela {
		ana.pede("estado", nil)
	}
	ana.ok("encerrar", nil)
}

func TestCanalLugares(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	id := func(n int) titular { return titular{"4000000000000000" + strconv.Itoa(10+n), "x"} }
	reserva := func(quer bool, quem titular) *canal {
		t.Helper()
		c, err := b.p.reserva(quem)
		if (err == nil) != quer {
			t.Errorf("%s: %v", quem.conta, err)
		}
		return c
	}
	abre := func() {
		b.p.mu.Lock()
		defer b.p.mu.Unlock()
		for c := range b.p.canais {
			c.dados = &webrtc.DataChannel{}
		}
	}
	confere := func(oque string, quer int, saiu *canal) {
		t.Helper()
		b.p.mu.Lock()
		defer b.p.mu.Unlock()
		if len(b.p.canais) != quer || b.p.canais[saiu] {
			t.Errorf("%s: %d lugares, e o que tinha de sair está: %v", oque, len(b.p.canais), b.p.canais[saiu])
		}
	}
	a := reserva(true, id(0))
	b.anda(tempoDeAbrir)
	segundo := reserva(true, id(0))
	b.anda(time.Millisecond)
	terceiro := reserva(true, id(0))
	confere("2 por pessoa, o novo no lugar do mais velho", 2, a)
	b.anda(time.Millisecond)
	for range 2 {
		reserva(true, titular{id(0).conta, "outro certificado"}) // a conta é que vale
	}
	b.anda(tempoDeAbrir - 3*time.Millisecond)
	reserva(false, id(0))
	confere("quem chegou há menos de 3 s não sai, e ela usa até 4", 4, nil)
	b.anda(time.Millisecond)
	reserva(true, id(0))
	confere("3 s depois, o novo no lugar do mais velho", 4, segundo)
	for i := range 4 {
		reserva(true, id(1+i))
	}
	b.anda(time.Millisecond)
	reserva(true, id(0))
	confere("quem troca de lugar não ocupa outro", 8, terceiro)
	for range 2 {
		reserva(true, id(5)) // no lugar dos que passam de 2 na primeira
	}
	reserva(false, id(6)) // 8 no total, e ninguém passa de 2

	// o dono e quem está com a live no ar entram mesmo assim, e cada um com os 2 dele
	noAr := id(6)
	b.poeLive(&live{titular: noAr})
	defer b.poeLive(nil)
	reserva(false, titular{noAr.conta, "outro certificado"})
	for i, quem := range []titular{{idDono, "x"}, noAr} {
		primeiro := reserva(true, quem)
		b.anda(tempoDeAbrir)
		reserva(true, quem)
		reserva(true, quem)
		confere("de "+quem.conta, 10+2*i, primeiro)
	}
	abre() // abertos não contam como esperando
	b.p.fechaOs(func(c *canal) bool { return c.conta == id(0).conta || c.conta == id(5).conta })
	for i := range 4 {
		reserva(true, id(10+i))
	}
	reserva(false, id(20)) // 12 canais
	reserva(false, titular{noAr.conta, "outro certificado"})
	reserva(true, noAr)
	reserva(true, titular{idDono, "x"})
	if b.canais() != maxCanais+2 {
		t.Errorf("%d canais", b.canais())
	}
	ana := novoCliente(t, idAna)
	if r := b.ligar(b.nova(ana), ofertaCompleta(t, ana.ponta(t, nomeCanal).pc)); r.Motivo != "muitosPedidos" {
		t.Errorf("quem chega com a casa cheia ouve %q %q", r.Op, r.Motivo)
	}

	// com a espera cheia, sai o mais parado de qualquer conta, se já passou de 3 s
	b.p.fechaOs(func(*canal) bool { return true })
	velho := reserva(true, id(0))
	b.anda(time.Millisecond)
	for _, n := range []int{1, 1, 1, 1, 2, 3, 3} {
		reserva(true, id(n))
	}
	reserva(false, id(3)) // já tem os 2 dela
	b.anda(tempoDeAbrir - time.Millisecond)
	reserva(false, id(1)) // já tem os 4 dela
	confere("todos recentes, ou o limite da conta", 8, nil)
	reserva(true, id(3)) // os 2 dela são recentes: sai o de outra conta
	confere("o mais parado de outra conta", 8, velho)

	// todos recentes: quem tem menos de 2 fica com o mais novo de quem passou de 2, e não com o mais novo de todos
	b.p.fechaOs(func(*canal) bool { return true })
	velho = reserva(true, id(0))
	b.anda(time.Millisecond)
	for range 2 {
		reserva(true, id(1))
	}
	b.anda(time.Millisecond)
	emprestado := reserva(true, id(1))
	b.anda(time.Millisecond)
	for _, n := range []int{2, 2, 3, 3} {
		reserva(true, id(n))
	}
	reserva(true, id(4))
	confere("o que passa de 2 é emprestado", 8, emprestado)
	reserva(false, id(4)) // ninguém mais passa de 2
	b.anda(tempoDeAbrir - 3*time.Millisecond)
	reserva(true, id(4))
	confere("3 s depois, o mais parado de todos", 8, velho)
}

// Num aparelho que atende mais gente cabem mais canais: 2 por espectador.
func TestCanaisDoAparelhoMaior(t *testing.T) {
	t.Parallel()
	b := comAcesso(t, func(c *config) { c.maxEspectadores = 10 })
	for i := range 21 {
		c, err := b.p.reserva(titular{strconv.Itoa(i), "x"})
		if (err == nil) != (i < 20) {
			t.Fatalf("o canal %d: %v", i+1, err)
		}
		if err == nil {
			b.p.mu.Lock()
			c.dados = &webrtc.DataChannel{} // aberto: não conta como esperando
			b.p.mu.Unlock()
		}
	}
}

// Uma pessoa só não ocupa os 12: o quinto canal dela fecha outro, e nunca o de quem está com a live no ar.
func TestCanaisPorPessoa(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	var canais []*ponta
	for range maxCanaisPorConta {
		canais = append(canais, b.liga(c))
		b.anda(10 * time.Second)
	}
	canais[0].pede("estado", nil) // o mais velho falou agora: o segundo é o mais parado
	b.anda(time.Second)
	if r := b.ligar(b.nova(c), ofertaCompleta(t, c.ponta(t, nomeCanal).pc)); r.Op != "ligou" {
		t.Fatalf("%s %q", r.Op, r.Motivo)
	}
	if b.canais() != maxCanaisPorConta+1 {
		t.Error("o pedido que ainda não abriu o canal fechou um: qualquer cópia da prova faria isso")
	}
	quinto := b.liga(c)
	canais[1].fechou("o quinto canal")
	for i, l := range []*ponta{canais[0], canais[2], canais[3], quinto} {
		if r := l.pede("estado", nil); r.Op != "estado" {
			t.Errorf("o canal %d: %s %q", i, r.Op, r.Motivo)
		}
	}
}

func TestQuemDaLugar(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	daLive, outroPC := titular{idAna, "o da live"}, titular{idAna, "o de outro PC"}
	b.poeLive(&live{titular: daLive})
	defer b.poeLive(nil)
	confere := func(oque string, quer int, ficam ...*canal) {
		t.Helper()
		b.p.mu.Lock()
		defer b.p.mu.Unlock()
		for i, c := range ficam {
			if !b.p.canais[c] {
				t.Errorf("%s: o %d saiu", oque, i+1)
			}
		}
		if len(b.p.canais) != quer {
			t.Errorf("%s: %d canais, esperava %d", oque, len(b.p.canais), quer)
		}
	}
	dono := b.abre(titular{idDono, "x"})
	live := b.abre(daLive)
	esperando, err := b.p.reserva(outroPC) // ainda não abriu: não conta, e não sai
	if err != nil {
		t.Fatal(err)
	}
	for i := range 2 * maxCanaisPorConta {
		ultimo := b.abre(outroPC)
		confere("outro PC abrindo sem parar", 2+min(2+i, maxCanaisPorConta), dono, live, esperando, ultimo)
	}
	for range maxCanaisPorConta {
		ultimo := b.abre(daLive)
		confere("o da live abrindo", 2+maxCanaisPorConta, dono, live, esperando, ultimo)
		b.p.mu.Lock()
		live.usado = b.p.agora() // é por este que a pessoa fala
		b.p.mu.Unlock()
	}
}

// naoLe é alguém da lista que abre o canal e não lê nada: o que o servidor manda fica na fila dele.
func (b *bancada) naoLe(c cliente) (pede func(string) error, daqui *canal) {
	b.t.Helper()
	pc := c.pc(b.t, func(aj *webrtc.SettingEngine, _ *interceptor.Registry) {
		aj.DetachDataChannels()
		aj.SetSCTPMaxReceiveBufferSize(4096)
	})
	d, err := pc.CreateDataChannel(nomeCanal, nil)
	if err != nil {
		b.t.Fatal(err)
	}
	abriu := make(chan struct{})
	d.OnOpen(func() { close(abriu) })
	r := b.ligar(b.nova(c), ofertaCompleta(b.t, pc))
	if r.Op != "ligou" {
		b.t.Fatalf("%s %q", r.Op, r.Motivo)
	}
	if err = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: r.Resposta}); err != nil {
		b.t.Fatal(err)
	}
	select {
	case <-abriu:
	case <-time.After(10 * time.Second):
		b.t.Fatal("o canal não abriu")
	}
	cru, err := d.Detach()
	if err != nil {
		b.t.Fatal(err)
	}
	for fim := time.Now().Add(10 * time.Second); daqui == nil && time.Now().Before(fim); time.Sleep(time.Millisecond) {
		b.p.mu.Lock()
		for x := range b.p.canais {
			if x.certificado == c.imp && x.dados != nil {
				daqui = x
			}
		}
		b.p.mu.Unlock()
	}
	if daqui == nil {
		b.t.Fatal("o canal não abriu do lado do servidor")
	}
	return func(m string) error { _, err := cru.WriteDataChannel([]byte(m), true); return err }, daqui
}

func (b *bancada) temCanal(c *canal) bool {
	b.p.mu.Lock()
	defer b.p.mu.Unlock()
	return b.p.canais[c]
}

// Pedir sem ler a resposta encheria a memória do aparelho, e o sistema mataria o servidor com a live de outra pessoa no ar.
func TestAtaqueNaoLe(t *testing.T) {
	t.Parallel()
	t.Run("respostas", func(t *testing.T) {
		t.Parallel()
		b := comAcesso(t)
		pede, c := b.naoLe(novoCliente(t, idAna))
		for b.temCanal(c) {
			for range 100 {
				if pede(`{"v":1,"op":"tirar","amigo":"x"}`) != nil {
					break // o canal fechou
				}
			}
			time.Sleep(time.Millisecond) // o servidor responde mais devagar do que este laço pede
			if n := c.dados.BufferedAmount(); n > maxFilaCanal+maxMensagem {
				t.Fatalf("%d KB de respostas paradas, e o canal continua aberto", n>>10)
			}
		}
	})
	t.Run("avisos", func(t *testing.T) {
		t.Parallel()
		b := comAcesso(t)
		dono := b.liga(novoCliente(t, idDono))
		_, c := b.naoLe(novoCliente(t, idAna))
		enche := func(ate uint64) {
			for texto := strings.Repeat("x", 8<<10); c.dados.BufferedAmount() <= ate; {
				if err := c.dados.SendText(texto); err != nil {
					t.Fatal(err)
				}
			}
		}
		enche(maxFilaCanal / 2)
		b.s.avisa("um")
		dono.esperaAvisos("um")
		if !b.temCanal(c) {
			t.Fatal("quem está só atrasado perdeu o canal")
		}
		enche(maxFilaCanal)
		b.s.avisa("dois")
		espera(t, "o canal de quem não lê fechar", 5*time.Second, func() bool { return !b.temCanal(c) })
		dono.esperaAvisos("um", "dois")
	})
}

// Quem liga e não abre o canal, ou abre outra coisa, perde o lugar.
func TestCanalQueNaoAbre(t *testing.T) {
	t.Parallel()
	b := comAcesso(t, func(c *config) { c.prazoConectar = time.Second })
	c := novoCliente(t, idAna)
	l := c.ponta(t, nomeCanal)
	if r := b.ligar(b.nova(c), ofertaCompleta(t, l.pc)); r.Op != "ligou" || b.canais() != 1 {
		t.Fatalf("%s, %d canais", r.Op, b.canais())
	}
	espera(t, "perder o lugar", 3*time.Second, func() bool { return b.canais() == 0 })

	b.s.cfg.prazoConectar = time.Minute
	sala := c.ponta(t, "sala do Trystero")
	sala.aplica(b.ligar(b.nova(c), ofertaCompleta(t, sala.pc)))
	sala.fechou("canal com outro nome")
	espera(t, "sair da tabela", 3*time.Second, func() bool { return b.canais() == 0 })

	ana := b.liga(c)
	if _, err := ana.pc.CreateDataChannel(nomeCanal, nil); err != nil {
		t.Fatal(err)
	}
	ana.fechou("um segundo canal na mesma conexão")

	ana = b.liga(c)
	_ = ana.c.Close()
	espera(t, "o canal que o plugin fechou sair", 3*time.Second, func() bool { return b.canais() == 0 })
}

// O mesmo pedido chega por vários relays, e o plugin o repete: uma conexão só, e a mesma resposta no máximo 4 vezes.
func TestLigarRepetido(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	fio, v := b.fio(campos{"v": 1, "op": "ligar", "prova": b.nova(c), "oferta": ofertaCompleta(t, c.ponta(t, nomeCanal).pc)})

	// uma cópia estragada no caminho, que passa no filtro, não toma o lugar da boa
	ruim := fio[:len(fio)-1] + map[bool]string{true: "A", false: "Q"}[fio[len(fio)-1] != 'A']
	if b.p.liga("relay-1", ruim) != nil {
		t.Fatal("a cópia estragada teve resposta")
	}
	var voltas sync.Map
	var todos sync.WaitGroup
	for i := range 8 {
		todos.Go(func() {
			if m := b.p.liga("relay-"+strconv.Itoa(i), fio); m != nil {
				voltas.Store(i, string(m))
			}
		})
	}
	todos.Wait()
	var unica string
	n := 0
	voltas.Range(func(_, x any) bool { unica = x.(string); n++; return true })
	if n != 1 || b.canais() != 1 {
		t.Fatalf("8 cópias ao mesmo tempo: %d respostas e %d conexões", n, b.canais())
	}
	if r := v.le(t, doTopico(t, []byte(unica), v.topico)); r.Op != "ligou" {
		t.Errorf("%s %q", r.Op, r.Motivo)
	}
	for i, passo := range []struct {
		espera   time.Duration
		responde bool
	}{{900 * time.Millisecond, false}, {100 * time.Millisecond, true}, {0, false}, {1500 * time.Millisecond, true}, {time.Second, true}, {time.Minute, false}, {time.Hour, false}} {
		b.anda(passo.espera)
		// a mesma até na assinatura: repetir não custa outra conta
		if m := b.p.liga("relay-1", fio); (m != nil) != passo.responde || m != nil && string(m) != unica {
			t.Errorf("repetição %d: respondeu %v", i+1, m != nil)
		}
	}
	if b.canais() != 1 {
		t.Errorf("%d conexões", b.canais())
	}

	// o silêncio também é guardado: as cópias não gastam outra conta
	falso := novoDiscord(t, "k1")
	fio, _ = b.fio(campos{"v": 1, "op": "ligar", "prova": falso.prova(idAna, c.imp, nil), "oferta": ofertaCompleta(t, c.ponta(t, nomeCanal).pc)})
	contas := 0
	chaves := b.p.prova.chaves
	b.p.prova.chaves = func(kid string) []*rsa.PublicKey { contas++; return chaves(kid) }
	for range 5 {
		b.anda(2 * time.Second)
		if b.p.liga("relay-1", fio) != nil {
			t.Error("a prova falsa teve resposta")
		}
	}
	if contas != 1 {
		t.Errorf("as 5 cópias custaram %d conferências", contas)
	}
}

func TestLigarGuardaAsUltimas(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	b.p.mu.Lock()
	defer b.p.mu.Unlock()
	for i := range maxGuardadas + 10 {
		b.p.guardadas.guarda([32]byte{byte(i), byte(i >> 8)}, &guardada{})
	}
	if g := b.p.guardadas; len(g.de) != maxGuardadas || len(g.ordem) != maxGuardadas || g.de[[32]byte{9}] != nil || g.de[[32]byte{10}] == nil {
		t.Errorf("%d guardadas, %d na ordem", len(g.de), len(g.ordem))
	}
}

// ---- ligar o servidor

// Com o acesso ligado, nada a mais atende por HTTP.
func TestAcessoSemHTTP(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	for _, caminho := range []string{"/mensagem", "/ligar", "/whip", "/whep", "/"} {
		for _, metodo := range []string{"GET", "POST"} {
			r, _ := http.NewRequest(metodo, caminho, nil)
			if _, rota := b.s.rotas().(*http.ServeMux).Handler(r); rota != "" {
				t.Errorf("%s %s atende como %q", metodo, caminho, rota)
			}
		}
	}
}

func TestConfigAcesso(t *testing.T) {
	t.Parallel()
	env := func(string) string { return tokenTeste }
	for dados, args := range map[string][]string{pastaDados: {}, "x": {"-dados", "x"}, "": {"-modo-teste"}} {
		c, err := leConfig(append([]string{"-ip", "192.168.0.50"}, args...), env)
		if err != nil || c.dados != dados {
			t.Errorf("%v: %q %v", args, c.dados, err)
		}
	}
	if _, err := leConfig([]string{"-ip", "192.168.0.50", "-modo-teste", "-dados", "x"}, env); err == nil || !strings.Contains(err.Error(), "-dados") {
		t.Error("o modo de teste convive com o acesso:", err)
	}
	// pasta que não serve: o servidor não liga, e diz por quê
	pasta := t.TempDir()
	c := config{ip: net.IPv4(127, 0, 0, 1), http: "127.0.0.1:0", dados: pasta}
	if err := roda(c); err == nil || !strings.Contains(err.Error(), "prepara") {
		t.Error("sem preparar:", err)
	}
	poeArquivo(t, pasta, arquivoAcesso, listaBoa)
	if err := roda(c); err == nil {
		t.Error("ligou sem a chave")
	}
	poeArquivo(t, pasta, arquivoChave, "x")
	if err := roda(c); err == nil {
		t.Error("ligou com a chave estragada")
	}
}

// Nada que alguém da lista mande pelo canal mexe na live de outra pessoa nem na lista.
func FuzzCanal(f *testing.F) {
	b := comAcesso(f)
	if _, err := b.p.lista.libera(idBia, "Bia", time.Now()); err != nil {
		f.Fatal(err)
	}
	ana := titular{idAna, "certificado da Ana"}
	l, _, err := b.s.inicia(ana, nil, "da Ana", nil, formato{nome: "H265", relogio: 90000, fmtp: h265}, time.Now())
	if err != nil {
		f.Fatal(err)
	}
	l.ent.(*entradaUDP).caiu = func(string) {} // sem programa, ela acabaria no meio do fuzz
	c := &canal{titular: titular{idBia, "certificado da Bia"}}
	lista := fmt.Sprint(b.p.lista.lista())
	topico := b.p.fechadura.Load().topico
	iniciar, _ := json.Marshal(pedidoIniciar(campos{"v": 1, "n": 3, "op": "iniciar", "live": outraLive}))
	for _, s := range []string{
		string(iniciar), `{"v":1,"n":1,"op":"estado"}`, `{"v":1,"op":"tirar","amigo":"x"}`, `{"v":1,"op":"encerrar"}`,
		`{"v":1,"op":"encerrar","live":"` + l.id + `"}`, `{"v":1,"op":"encerrar","live":"` + outraLive + `"}`, `{"V":1,"OP":"encerrar"}`,
		`{"v":1,"op":"entrar","amigo":"x","quem":"` + idAna + `","oferta":"v=0\r\nm=video 9\r\n"}`, `{"v":1,"op":"remover","id":"` + idAna + `"}`,
		`{"v":1,"op":"liberar","id":"` + idFora + `","nome":"x"}`, `{"v":1,"op":"trocarEndereco"}`, `{"v":1,"op":"lista"}`, `{"v":1,"op":"reassumir","retoma":true}`,
		`null`, `{`, ``, `{"v":1e99}`,
	} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, m []byte) {
		b.anda(time.Second)
		r := b.p.responde(c, m)
		if r["v"] != versaoMensagens || !slices.Contains([]any{"erro", "estado", "pronto", "entrou", "ok"}, r["op"]) {
			t.Errorf("%q: respondeu %v", m, r["op"])
		}
		if quem, tem := r["quem"]; tem || r["live"] == l.id { // o nome da dela o plugin nunca sorteia
			t.Errorf("%q: mostrou a live %v de %v", m, r["live"], quem)
		}
		if r["op"] == "erro" && r["motivo"] == "" {
			t.Errorf("%q: erro sem motivo", m)
		}
		if b.s.liveDe(ana) != l || len(l.espectadores()) != 0 || fmt.Sprint(b.p.lista.lista()) != lista || b.p.fechadura.Load().topico != topico {
			t.Fatalf("%q mexeu no que é de outra pessoa", m)
		}
	})
}
