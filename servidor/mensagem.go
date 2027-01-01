// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Quem transmite combina a live por mensagens JSON: um pedido, uma resposta, e os avisos do que aconteceu no meio. As
// mensagens sao as mesmas qualquer que seja o cano; por ora, POST /mensagem no modo de teste.

const (
	maxMensagem      = 32 << 10
	maxOfertaAmigo   = 16 << 10
	maxRotas         = 6
	maxAvisos        = 64
	maxPorJanela     = 20 // mensagens a cada janelaMensagens; "tirar" e "encerrar" ficam de fora
	janelaMensagens  = 10 * time.Second
	semTransmissor   = 15 * time.Second // sem mensagem de quem transmite, a live acaba: ninguem mais consegue expulsar
	fmtpH265DaLive   = "profile-id=1;tier-flag=0;tx-mode=SRST"
	versaoMensagens  = 1
	maxAmigo, maxQue = 128, 64
)

var errVersao = errors.New("versão ou operação desconhecida")
var errMuitos = errors.New("pedidos demais")

type pedido struct {
	V       int      `json:"v"`
	N       int64    `json:"n"`
	Op      string   `json:"op"`
	Live    string   `json:"live"`
	Largura int      `json:"largura"`
	Altura  int      `json:"altura"`
	Fps     int      `json:"fps"`
	Rotas   []string `json:"rotas"`
	Retoma  bool     `json:"retoma"`
	Amigo   string   `json:"amigo"`
	Quem    string   `json:"quem"`
	Oferta  string   `json:"oferta"`
}

type campos = map[string]any

type balcao struct {
	porta sync.Mutex // um pedido que muda a live de cada vez: um "tirar" nao passa na frente do "entrar" que ja chegou

	mu       sync.Mutex
	live     *live       // a que um "iniciar" pos no ar
	nome     string      // o que o plugin sorteou para ela
	vigia    *time.Timer // encerra a live de quem parou de falar
	avisos   []campos
	recentes []time.Time
}

// avisa guarda um aviso para a proxima resposta. pares: chave, valor, chave, valor.
func (s *servidor) avisa(que string, pares ...string) {
	a := campos{"v": versaoMensagens, "op": "aviso", "que": que}
	for i := 0; i+1 < len(pares); i += 2 {
		a[pares[i]] = pares[i+1]
	}
	b := &s.balcao
	b.mu.Lock()
	defer b.mu.Unlock()
	b.avisos = append(b.avisos, a)
	b.avisos = b.avisos[max(0, len(b.avisos)-maxAvisos):]
}

func (s *servidor) mensagem(w http.ResponseWriter, r *http.Request) {
	if t, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";"); t != "application/json" {
		http.Error(w, "esperado application/json", http.StatusUnsupportedMediaType)
		return
	}
	corpo, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxMensagem))
	if err != nil {
		http.Error(w, "mensagem grande demais", http.StatusRequestEntityTooLarge)
		return
	}
	var p pedido
	if json.Unmarshal(corpo, &p) != nil {
		http.Error(w, "JSON inválido", http.StatusBadRequest)
		return
	}
	resposta, err := s.atende(p)
	if err != nil {
		motivo := motivoDoErro(err)
		if motivo == "" {
			log.Printf("%.*q falhou: %v", maxQue, p.Op, err)
			http.Error(w, "falhou no servidor", http.StatusInternalServerError)
			return
		}
		log.Printf("%.*q recusado: %s", maxQue, p.Op, motivo)
		resposta = campos{"op": "erro", "motivo": motivo}
	}
	resposta["v"], resposta["n"] = versaoMensagens, p.N
	s.balcao.mu.Lock()
	if len(s.balcao.avisos) > 0 {
		resposta["avisos"], s.balcao.avisos = s.balcao.avisos, nil
	}
	s.balcao.mu.Unlock()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(resposta)
}

func motivoDoErro(err error) string {
	for _, m := range []struct {
		err    error
		motivo string
	}{
		{errOcupado, "ocupado"}, {errSemLive, "semLive"}, {errLotado, "cheio"}, {errSemBanda, "semBanda"},
		{errCodec, "codec"}, {errSemVideo, "codec"}, {errOferta, "oferta"}, {errVersao, "versao"}, {errMuitos, "muitosPedidos"},
		{errSemProva, "semProva"}, {errProvaErrada, "provaErrada"}, {errProvaVencida, "provaVencida"}, {errRelogio, "relogio"},
		{errSemChaves, "semChaves"}, {errNaoLiberado, "naoLiberado"}, {errNaoGravou, "naoGravou"},
	} {
		if errors.Is(err, m.err) {
			return m.motivo
		}
	}
	return ""
}

// ouviu conta mais um sinal de vida de quem transmite e diz se o pedido cabe no limite.
func (s *servidor) ouviu(op string, agora time.Time) bool {
	b := &s.balcao
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.vigia != nil {
		b.vigia.Reset(semTransmissor)
	}
	if op == "tirar" || op == "encerrar" {
		return true
	}
	b.recentes = slices.DeleteFunc(b.recentes, func(t time.Time) bool { return agora.Sub(t) >= janelaMensagens })
	if len(b.recentes) >= maxPorJanela {
		return false
	}
	b.recentes = append(b.recentes, agora)
	return true
}

func (s *servidor) atende(p pedido) (campos, error) {
	dentro := s.ouviu(p.Op, time.Now())
	switch {
	case p.V != versaoMensagens:
		return nil, errVersao
	case !dentro:
		return nil, errMuitos
	}
	if p.Op == "estado" {
		return s.situacao(), nil
	}
	s.balcao.porta.Lock()
	defer s.balcao.porta.Unlock()
	switch p.Op {
	case "iniciar":
		return s.iniciar(p)
	case "entrar":
		return s.entrar(p)
	case "tirar":
		return s.tirar(p)
	case "encerrar":
		s.encerra(fimEncerrada)
		return campos{"op": "ok"}, nil
	case "reassumir": // a retomada ainda nao existe: nao ha live que se possa reassumir
		return nil, errSemLive
	}
	return nil, errVersao
}

// situacao e a resposta do "estado".
func (s *servidor) situacao() campos {
	s.mu.Lock()
	l := s.live
	s.mu.Unlock()
	nome, teto := "", s.cfg.liveMbps
	if l != nil {
		nome, teto = l.id, l.tetoMbps()
		s.balcao.mu.Lock()
		if s.balcao.live == l {
			nome = s.balcao.nome
		}
		s.balcao.mu.Unlock()
	}
	return campos{"op": "estado", "live": nome, "max": s.cfg.maxEspectadores, "tetoKbps": int(teto * 1000)}
}

func (s *servidor) iniciar(p pedido) (campos, error) {
	// tudo e conferido antes de mexer na live que esta no ar
	if b, err := hex.DecodeString(p.Live); err != nil || len(b) != 8 {
		return nil, errOferta
	}
	if p.Largura < 1 || p.Largura > 8192 || p.Altura < 1 || p.Altura > 8192 || p.Fps < 1 || p.Fps > 240 || len(p.Rotas) > maxRotas {
		return nil, errOferta
	}
	nivel := nivelPara(p.Largura, p.Altura, p.Fps)
	if nivel == 0 {
		return nil, errOferta
	}
	var rotas []netip.AddrPort
	for _, texto := range p.Rotas {
		r, err := netip.ParseAddrPort(texto)
		if err != nil || r.Port() == 0 {
			return nil, errOferta
		}
		if r.Addr().Is4() && enderecoAceito(net.IP(r.Addr().AsSlice()), s.cfg.ip.IsLoopback()) {
			rotas = append(rotas, r)
		}
	}
	if p.Retoma {
		return nil, errSemLive
	}

	s.encerra(fimAssumida) // sem conta, quem pede e sempre o dono da live que esta no ar
	l, k, err := s.inicia(rotas, formato{nome: "H265", relogio: 90000, fmtp: "level-id=" + strconv.Itoa(nivel) + ";" + fmtpH265DaLive})
	if err != nil {
		return nil, err
	}
	b := &s.balcao
	b.mu.Lock()
	if b.vigia != nil {
		b.vigia.Stop()
	}
	b.live, b.nome = l, p.Live
	b.vigia = time.AfterFunc(semTransmissor, func() { l.encerra(fimSemCanal) })
	b.avisos = nil // os da live anterior nao podem ser lidos como desta
	b.mu.Unlock()
	s.avisa("mudou", "live", p.Live)
	return campos{
		"op": "pronto", "rotas": s.minhasRotas(), "sid": k.sid,
		"sobe": hex.EncodeToString(k.sobe[:]), "desce": hex.EncodeToString(k.desce[:]),
		"salSobe": hex.EncodeToString(k.salSobe[:]), "salDesce": hex.EncodeToString(k.salDesce[:]),
		"tetoKbps": int(l.tetoMbps() * 1000), "maxAmigos": s.cfg.maxEspectadores,
	}, nil
}

// minhasRotas sao os enderecos do video: o da rede de casa e, com STUN, o da internet.
func (s *servidor) minhasRotas() []string {
	rotas := []string{s.mux.LocalAddr().String()}
	if s.cfg.stun == "" {
		return rotas
	}
	c, err := s.enderecoPublico()
	if err != nil {
		log.Printf("sem o endereço público (STUN): %v", err)
		return rotas
	}
	return append(rotas, net.JoinHostPort(c.Address(), strconv.Itoa(c.Port())))
}

func (s *servidor) entrar(p pedido) (campos, error) {
	if p.Amigo == "" || len(p.Amigo) > maxAmigo || len(p.Quem) > maxAmigo || len(p.Oferta) > maxOfertaAmigo ||
		strings.Count(p.Oferta, "a=candidate:") > maxCandidatosAmigo ||
		!strings.Contains(p.Oferta, "m=video ") { // sem video nenhum o defeito e da oferta, nao do codec do amigo
		return nil, errOferta
	}
	_, resposta, err := s.entra(p.Oferta, identidade{amigo: p.Amigo, quem: p.Quem, impressao: impressao(p.Oferta)})
	if err != nil {
		return nil, err
	}
	return campos{"op": "entrou", "amigo": p.Amigo, "resposta": resposta}, nil
}

func (s *servidor) tirar(p pedido) (campos, error) {
	if p.Amigo == "" {
		return nil, errOferta
	}
	s.mu.Lock()
	l := s.live
	s.mu.Unlock()
	if l == nil {
		return nil, errSemLive
	}
	for _, e := range l.espectadores() {
		if e.amigo == p.Amigo {
			l.tira(e, saiuTirado)
		}
	}
	return campos{"op": "ok"}, nil
}
