// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"cmp"
	"context"
	"crypto/ecdh"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
)

// Quem está na lista combina a live por um canal de dados WebRTC, com as mensagens de mensagem.go. Ele abre o canal com UM
// pedido pelos relays, o "ligar", fechado para a chave deste servidor e com a prova de quem ele é. Pelo relay só volta a
// resposta da conexão: o resto (chave do vídeo, lista, comandos) anda dentro do canal, que só abre para quem tem a chave do
// certificado que a prova cita.

const (
	nomeCanal          = "telinha-live"
	maxOfertaCanal     = 8 << 10
	maxCandidatosCanal = 12

	maxCanais            = 12 // somando os que ainda não abriram; num aparelho maior, 2 por espectador (reserva)
	maxCanaisPorConta    = 4  // abertos
	maxEsperando         = 8  // ligaram e ainda não abriram o canal
	maxEsperandoPorConta = 2
	maxRecentesPorConta  = 4                // enquanto todos chegaram há menos de tempoDeAbrir; os 2 mais novos são emprestados
	tempoDeAbrir         = 3 * time.Second  // é o que leva fechar a conexão
	maxFilaCanal         = 256 << 10        // respostas que a pessoa ainda não leu
	canalParado          = 10 * time.Minute // sem mensagem e sem live
	cadaVistoria         = time.Second

	// O pedido chega por vários relays, e o Telinha o repete: a resposta é sempre a mesma.
	maxGuardadas = 4096
	maxEnvios    = 4
	entreEnvios  = time.Second
)

var errSoDono = errors.New("só o dono do servidor pode")

// portaria é quem recebe as pessoas: confere a prova e a lista, e guarda os canais abertos.
type portaria struct {
	s     *servidor
	pasta string
	lista *acesso
	prova *conferente
	cotas *cotas
	quem  assinante // de quem são as respostas, para os relays
	agora func() time.Time

	pessoas *pessoas // quem usa o Telinha
	lotou   bool     // na última vistoria, a única que mexe aqui, não cabia mais uma live

	fechadura atomic.Pointer[fechadura] // troca com o servidor no ar
	disco     sync.Mutex                // um de cada vez lendo ou trocando o arquivo da chave

	mu     sync.Mutex // avisa a toma com servidor.mu na mão: nunca o contrário
	canais map[*canal]bool
	// O "uso" tem a memória dele: muitos, que quase não custam a quem manda, tirariam daqui o "ligar" já respondido, e uma cópia
	// velha dele voltaria a valer.
	guardadas, usos memoria
}

// canal é uma conexão desde que foi admitida, antes mesmo de abrir: assim quem sai da lista no meio do caminho também cai.
type canal struct {
	titular
	pc       *webrtc.PeerConnection
	dados    *webrtc.DataChannel // nil: ainda não abriu
	recentes ritmo
	usado    time.Time
}

// guardada é o que já foi respondido a um pedido.
type guardada struct {
	resposta []byte // já assinada; nil: ainda sem resposta, ou nunca terá
	em       time.Time
	envios   int
}

// memoria são os últimos pedidos já abertos, por chave de uso único.
type memoria struct {
	de    map[[32]byte]*guardada
	ordem [][32]byte // da mais velha para a mais nova
}

func novaMemoria() memoria { return memoria{de: map[[32]byte]*guardada{}} }

// guarda é chamada com portaria.mu tomado.
func (m *memoria) guarda(uso [32]byte, g *guardada) {
	if len(m.ordem) == maxGuardadas {
		delete(m.de, m.ordem[0])
		m.ordem = m.ordem[1:]
	}
	m.de[uso] = g
	m.ordem = append(m.ordem, uso)
}

func abrePortaria(s *servidor, pasta string, agora func() time.Time) (*portaria, error) {
	l, err := abrePreparada(pasta)
	if err != nil {
		return nil, err
	}
	p := &portaria{
		s: s, pasta: pasta, lista: l, agora: agora, cotas: novasCotas(), quem: novoAssinante(),
		canais: map[*canal]bool{}, guardadas: novaMemoria(), usos: novaMemoria(),
		prova: novoConferente(l.pode, abreChaves(pasta, agora).para, agora),
	}
	if err = p.releChave(); err != nil {
		return nil, err
	}
	l.mudou = p.corta
	p.pessoas = abrePessoas(pasta, agora)
	return p, nil
}

// releChave passa a valer a chave do arquivo: o comando "endereco -novo" é outro processo. Quem só tem o endereço antigo não
// liga mais, e os canais abertos continuam.
func (p *portaria) releChave() error {
	p.disco.Lock()
	defer p.disco.Unlock()
	k, err := leChave(p.pasta)
	if err != nil {
		return err
	}
	if f := p.fechadura.Load(); f == nil || !f.chave.Equal(k) {
		p.tranca(k)
	}
	return nil
}

func (p *portaria) tranca(k *ecdh.PrivateKey) {
	if velha := p.fechadura.Swap(novaFechadura(k)); velha != nil {
		close(velha.trocada)
	}
}

func (p *portaria) trocaChave() (*ecdh.PrivateKey, error) {
	p.disco.Lock()
	defer p.disco.Unlock()
	k, err := novaChave(p.pasta)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errNaoGravou, err)
	}
	p.tranca(k)
	return k, nil
}

func (p *portaria) acompanha(ctx context.Context) {
	go acompanha(ctx, releAcesso, "a lista de acesso", p.lista.rele)
	go acompanha(ctx, releAcesso, "a chave do servidor", p.releChave)
	volta := time.NewTicker(cadaVistoria)
	defer volta.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-volta.C:
			p.vistoria()
		}
	}
}

// vistoria encerra a live de quem parou de falar e fecha o canal esquecido. O canal de quem está com a live no ar nunca fecha
// por parado. Acertar a hora do aparelho não conta: o Go mede a diferença pelo relógio que só anda para a frente.
func (p *portaria) vistoria() {
	agora := p.agora()
	// antes das lives: o canal de quem perde a dele agora ainda leva o aviso, e só fecha na vistoria seguinte
	p.fechaOs(func(c *canal) bool { return agora.Sub(c.usado) >= canalParado && !p.s.temLive(c.titular) })
	for _, l := range p.s.todas() {
		if agora.Sub(*l.ouvido.Load()) >= semTransmissor {
			l.encerra(fimSemCanal)
		}
	}
	// Um amigo que toma ou solta o último lugar também muda o que ouve quem não tem live (a conta vazia é ninguém). Daqui sai no
	// máximo um aviso por segundo.
	if _, err := p.s.daConta(""); (err != nil) != p.lotou {
		p.lotou = !p.lotou
		p.s.avisa("mudou", "live", "")
	}
}

// corta derruba quem saiu da lista: a live, na hora, e os canais.
func (p *portaria) corta() {
	for _, l := range p.s.todas() {
		if !p.lista.pode(l.conta) {
			l.encerra(fimNaoLiberado)
		}
	}
	// um segundo para o aviso do fim chegar; até lá, toda mensagem dela é recusada
	time.AfterFunc(time.Second, func() { p.fechaOs(func(c *canal) bool { return !p.lista.pode(c.conta) }) })
}

func (p *portaria) fechaOs(quais func(*canal) bool) {
	p.mu.Lock()
	var fecha []*canal
	for c := range p.canais {
		if quais(c) {
			fecha = append(fecha, c)
		}
	}
	p.mu.Unlock()
	for _, c := range fecha {
		p.fecha(c)
	}
}

func (p *portaria) fecha(c *canal) {
	p.mu.Lock()
	delete(p.canais, c)
	p.mu.Unlock()
	_ = c.pc.Close()
}

// solta tira um canal da mesa para outro entrar. Chamada com p.mu tomado: o lugar fica livre já, e fechar vem depois.
func (p *portaria) solta(c *canal) {
	delete(p.canais, c)
	go p.fecha(c)
}

// avisa manda um aviso aos canais de `quem`; vazio, a todos.
func (p *portaria) avisa(quem titular, a campos) {
	p.mu.Lock()
	var para []*canal
	for c := range p.canais {
		if c.dados != nil && (quem == titular{} || quem == c.titular) {
			para = append(para, c)
		}
	}
	p.mu.Unlock()
	for _, c := range para {
		c.manda(p, a)
	}
}

// manda põe a mensagem na fila do canal, que no Pion não tem fim: quem pede sem ler encheria a memória do aparelho.
func (c *canal) manda(p *portaria, m campos) {
	if c.dados.BufferedAmount() > maxFilaCanal {
		go p.fecha(c) // sem esperar: avisa chega aqui com servidor.mu na mão
		return
	}
	b, _ := json.Marshal(m)
	_ = c.dados.SendText(string(b)) // falhou: o canal está fechando, e quem ligou abre outro
}

// liga atende um pedido, "ligar" ou "uso", como ele veio do relay, e devolve a mensagem a publicar neles. nil: silêncio. Pode
// demorar (a chave do Discord é buscada na hora), e pode ser chamada por vários relays ao mesmo tempo.
func (p *portaria) liga(relay, fio string) []byte {
	f := p.fechadura.Load()
	b, uso, ok := f.filtra(fio)
	if !ok {
		return nil
	}
	agora := p.agora()
	p.mu.Lock()
	if g := cmp.Or(p.guardadas.de[uso], p.usos.de[uso]); g != nil {
		defer p.mu.Unlock()
		if g.resposta == nil || g.envios == maxEnvios || agora.Sub(g.em) < entreEnvios {
			return nil
		}
		g.envios, g.em = g.envios+1, agora
		return g.resposta
	}
	if !p.cotas.abre(relay, agora) {
		p.mu.Unlock()
		return nil
	}
	// guardado só depois de aberto: senão uma cópia estragada, chegando antes, calaria o pedido de verdade
	claro, v, err := f.abre(b)
	if err != nil {
		p.mu.Unlock()
		return nil
	}
	g := &guardada{}
	if ehUso(claro) {
		p.usos.guarda(uso, g)
	} else {
		p.guardadas.guarda(uso, g)
	}
	p.mu.Unlock()

	r := p.recebe(claro)
	if r == nil {
		return nil
	}
	r["v"] = versaoMensagens
	texto, _ := json.Marshal(r)
	resposta := p.quem.publicacao(v.topico, v.sela(texto), p.agora())
	p.mu.Lock()
	defer p.mu.Unlock()
	g.resposta, g.em, g.envios = resposta, p.agora(), 1
	return resposta
}

// recebe faz do pedido aberto a resposta; nil é silêncio.
func (p *portaria) recebe(claro []byte) campos {
	if ehUso(claro) { // o outro pedido que vem pelos relays (pessoas.go)
		return p.recebeUso(claro)
	}
	resposta, err := p.admite(claro)
	if err == nil {
		log.Print("ligar aceito")
		return campos{"op": "ligou", "resposta": resposta}
	}
	motivo := motivoDoErro(err)
	if motivo == "" {
		log.Printf("ligar falhou: %v", err)
	}
	if motivo == "" || errors.Is(err, errAssinatura) || !p.cotas.recusa(p.agora()) {
		return nil
	}
	log.Printf("ligar recusado: %s", motivo)
	return campos{"op": "erro", "motivo": motivo}
}

// admite confere tudo do mais barato para o mais caro, e só então monta a conexão.
func (p *portaria) admite(claro []byte) (resposta string, err error) {
	var q struct {
		V                 int
		Op, Prova, Oferta string
	}
	if json.Unmarshal(claro, &q) != nil || q.V != versaoMensagens || q.Op != "ligar" {
		return "", errVersao
	}
	if len(q.Oferta) > maxOfertaCanal || strings.Count(q.Oferta, "a=candidate:") > maxCandidatosCanal {
		return "", errOferta
	}
	certificado, err := impressaoUnica(q.Oferta)
	if err != nil {
		return "", err
	}
	conta, err := p.prova.confere(q.Prova, "", certificado)
	if err != nil {
		return "", err
	}
	c, err := p.reserva(titular{conta, certificado})
	if err != nil {
		return "", err
	}
	if resposta, err = p.abre(c, q.Oferta); err != nil {
		p.fecha(c)
	}
	return resposta, err
}

// reserva toma um lugar para quem já provou quem é.
func (p *portaria) reserva(t titular) (*canal, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var dela, todos []*canal // os que ainda esperam
	for c := range p.canais {
		if c.dados == nil {
			todos = append(todos, c)
			if c.conta == t.conta {
				dela = append(dela, c)
			}
		}
	}
	// com a casa cheia entram o dono, que é quem pode tirar os outros, e quem perdeu o canal com a live no ar
	passa := p.lista.ehDono(t.conta) || p.s.temLive(t)
	// Recusar deixaria a pessoa de fora enquanto alguém repetisse cópias de provas, da dela ou das de outros. Mas quem acabou de
	// chegar não sai: pode ser ela, ainda fechando a conexão, e as cópias vêm logo atrás.
	parado := func(l []*canal) *canal {
		if len(l) > 0 {
			if c := slices.MinFunc(l, maisParado); p.agora().Sub(c.usado) >= tempoDeAbrir {
				return c
			}
		}
		return nil
	}
	var sai *canal
	if len(dela) >= maxEsperandoPorConta {
		if sai = parado(dela); sai == nil && len(dela) >= maxRecentesPorConta {
			return nil, errMuitos
		}
	}
	if sai == nil && !passa && (len(todos) >= maxEsperando || len(p.canais) >= max(maxCanais, 2*p.s.cfg.maxEspectadores)) {
		if sai = parado(todos); sai == nil && len(dela) < maxEsperandoPorConta {
			// quem ainda não tem os 2 dela toma um dos emprestados, mesmo recente: senão as cópias de só 2 contas enchem a espera.
			// O mais novo deles: o mais parado pode ser o pedido de quem acabou de ligar, com as cópias vindo logo atrás
			quantos := map[string]int{}
			for _, c := range todos {
				quantos[c.conta]++
			}
			todos = slices.DeleteFunc(todos, func(c *canal) bool { return quantos[c.conta] <= maxEsperandoPorConta })
			if len(todos) > 0 {
				sai = slices.MaxFunc(todos, maisParado)
			}
		}
		if sai == nil {
			return nil, errMuitos
		}
	}
	if sai != nil {
		p.solta(sai)
	}
	pc, err := p.s.conexaoDeCanal()
	if err != nil {
		return nil, err
	}
	c := &canal{titular: t, pc: pc, usado: p.agora()}
	p.canais[c] = true
	return c, nil
}

// abre responde à oferta. Quem copiou a prova de outra pessoa para aqui: o DTLS não fecha sem a chave do certificado dela.
func (p *portaria) abre(c *canal, oferta string) (string, error) {
	c.pc.OnConnectionStateChange(func(e webrtc.PeerConnectionState) {
		if e == webrtc.PeerConnectionStateFailed || e == webrtc.PeerConnectionStateClosed {
			p.fecha(c)
		}
	})
	c.pc.OnDataChannel(func(d *webrtc.DataChannel) {
		if d.Label() != nomeCanal || !p.abriu(c, d) { // outro nome: a conexão foi feita para outra coisa (a sala do Trystero)
			p.fecha(c)
			return
		}
		d.OnOpen(func() {
			log.Print("canal aberto")
			c.manda(p, p.oi(c))
		})
		d.OnClose(func() { p.fecha(c) })
		d.OnMessage(func(m webrtc.DataChannelMessage) {
			if r := p.responde(c, m.Data); r != nil {
				c.manda(p, r)
			}
		})
	})
	time.AfterFunc(p.s.cfg.prazo(), func() {
		p.mu.Lock()
		aberto := c.dados != nil
		p.mu.Unlock()
		if !aberto {
			p.fecha(c)
		}
	})
	if err := aplica(c.pc, oferta); err != nil {
		return "", err
	}
	return p.s.responde(c.pc)
}

// abriu põe o canal para valer, um só por conexão, e pergunta de novo pela lista: o dono pode ter tirado a pessoa depois da
// prova. Só aqui, com o certificado provado pelo DTLS, ele pode custar outro canal da mesma pessoa.
func (p *portaria) abriu(c *canal, d *webrtc.DataChannel) bool {
	p.mu.Lock()
	primeiro := c.dados == nil
	if primeiro {
		c.dados = d
		p.abreLugar(c)
	}
	p.mu.Unlock()
	return primeiro && p.lista.pode(c.conta)
}

func maisParado(a, b *canal) int { return a.usado.Compare(b.usado) }

// abreLugar fecha o que passa do limite de canais da pessoa: o que está há mais tempo sem dizer nada, e um que fale pela live
// dela só quando todos falam. Chamada com p.mu tomado.
func (p *portaria) abreLugar(novo *canal) {
	var outros, daLive []*canal
	for c := range p.canais {
		switch {
		case c == novo || c.dados == nil || c.conta != novo.conta:
		case p.s.temLive(c.titular):
			daLive = append(daLive, c)
		default:
			outros = append(outros, c)
		}
	}
	if len(outros)+len(daLive) < maxCanaisPorConta {
		return
	}
	if len(outros) == 0 {
		outros = daLive
	}
	p.solta(slices.MinFunc(outros, maisParado))
}

// oi é a primeira mensagem: quem é o dono e o que a pessoa tem no ar.
func (p *portaria) oi(c *canal) campos {
	r, _ := p.s.situacao(c.titular) // lotado também: sem o oi, o plugin não abre o canal
	r["v"], r["op"], r["versao"], r["dono"] = versaoMensagens, "oi", versaoMensagens, p.lista.lista().Dono
	return r
}

// responde trata uma mensagem do canal. nil é um defeito daqui: quem pediu fica sem resposta, como no 500 do modo de teste.
func (p *portaria) responde(c *canal, b []byte) campos {
	agora := p.agora()
	var q pedido
	if json.Unmarshal(b, &q) != nil {
		q = pedido{} // não deu para ler: sai como versão desconhecida
	}
	r, err := p.atende(c, q, agora)
	if err != nil {
		motivo := motivoDoErro(err)
		if motivo == "" {
			log.Printf("%.*q falhou: %v", maxQue, q.Op, err)
			return nil
		}
		r = campos{"op": "erro", "motivo": motivo}
	}
	r["v"], r["n"] = versaoMensagens, q.N
	return r
}

func (p *portaria) atende(c *canal, q pedido, agora time.Time) (campos, error) {
	if !p.lista.pode(c.conta) {
		return nil, errNaoLiberado
	}
	p.mu.Lock()
	c.usado = agora
	dentro := c.recentes.mensagem(q.Op, agora)
	p.mu.Unlock()
	if l := p.s.liveDe(c.titular); l != nil {
		l.ouvido.Store(&agora)
	}
	switch {
	case q.V != versaoMensagens:
		return nil, errVersao
	case !dentro:
		return nil, errMuitos
	case q.Retoma: // outro canal da mesma pessoa já continua a live: não há o que retomar
		return nil, errOferta
	}
	switch q.Op {
	case "lista", "liberar", "remover", "trocarEndereco":
		if !p.lista.ehDono(c.conta) {
			return nil, errSoDono
		}
		return p.comanda(q, agora)
	}
	r, err := p.s.despacha(c.titular, q, agora)
	if q.Op == "iniciar" && !p.lista.pode(c.conta) { // saiu da lista enquanto a live começava
		p.corta()
	}
	return r, err
}

// comanda é o que só o dono faz.
func (p *portaria) comanda(q pedido, agora time.Time) (campos, error) {
	switch q.Op {
	case "lista":
		if q.Depois != "" && !reID.MatchString(q.Depois) {
			return nil, errOferta
		}
		l := p.lista.lista()
		ps, mais := p.quemUsa(l, q.Depois)
		r := campos{"op": "lista", "liberados": l.Liberados, "pessoas": ps}
		if mais {
			r["mais"] = true
		}
		return r, nil
	case "trocarEndereco":
		k, err := p.trocaChave()
		if err != nil {
			return nil, err
		}
		return campos{"op": "endereco", "endereco": escreveEndereco(k.PublicKey())}, nil
	}
	if !reID.MatchString(q.ID) {
		return nil, errOferta
	}
	var err error
	if q.Op == "liberar" {
		_, err = p.lista.libera(q.ID, q.Nome, agora)
	} else {
		_, err = p.lista.remove(q.ID)
	}
	return campos{"op": "ok"}, err
}
