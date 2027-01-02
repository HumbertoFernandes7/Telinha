// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
)

//go:embed pagina.html
var pagina []byte

// Uma oferta do Chrome com todos os codecs tem uns 10 KB.
const maxOferta = 128 << 10

// rotas: a página não pede token (não tem segredo nenhum nela); todo o resto pede. Fora do modo de teste sobra o /estado.
func (s *servidor) rotas() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /estado", s.comToken(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(s.estado())
	}))
	if !s.cfg.modoTeste {
		return m
	}
	m.HandleFunc("POST /mensagem", s.comToken(s.mensagem))
	m.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		h := w.Header()
		h.Set("Content-Type", "text/html; charset=utf-8")
		h.Set("Cache-Control", "no-store")
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; "+
			"style-src 'unsafe-inline'; connect-src 'self'; media-src blob: mediastream:; frame-ancestors 'none'")
		_, _ = w.Write(pagina)
	})
	m.HandleFunc("POST /whip", s.comToken(s.recebeOferta("/whip/", s.transmite)))
	m.HandleFunc("POST /whep", s.comToken(s.recebeOferta("/whep/", s.assiste)))
	m.HandleFunc("DELETE /whip/{id}", s.comToken(func(w http.ResponseWriter, r *http.Request) {
		responde404(w, !s.paraLive(r.PathValue("id")))
	}))
	m.HandleFunc("DELETE /whep/{id}", s.comToken(func(w http.ResponseWriter, r *http.Request) {
		responde404(w, !s.paraEspectador(r.PathValue("id")))
	}))
	return m
}

func responde404(w http.ResponseWriter, nao bool) {
	if nao {
		http.Error(w, "não existe", http.StatusNotFound)
	}
}

func (s *servidor) comToken(segue http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		resumo := sha256.Sum256([]byte(token)) // comparar os resumos leva o mesmo tempo para qualquer token
		if !ok || subtle.ConstantTimeCompare(resumo[:], s.cfg.token[:]) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "token errado", http.StatusUnauthorized)
			return
		}
		segue(w, r)
	}
}

// recebeOferta é o miolo igual do WHIP e do WHEP: oferta no corpo, resposta no corpo, endereço para encerrar no Location.
// O ?conta=2 faz de conta que é outra pessoa, para haver várias lives no modo de teste, o único em que estas rotas existem.
func (s *servidor) recebeOferta(caminho string, negocia func(de titular, oferta string) (id, resposta string, err error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if t, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";"); t != "application/sdp" {
			http.Error(w, "esperado application/sdp", http.StatusUnsupportedMediaType)
			return
		}
		oferta, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxOferta))
		if err != nil {
			http.Error(w, "oferta grande demais", http.StatusRequestEntityTooLarge)
			return
		}
		id, resposta, err := negocia(titular{conta: r.URL.Query().Get("conta")}, string(oferta))
		if err != nil {
			log.Printf("%s recusado: %v", strings.Trim(caminho, "/"), err)
			http.Error(w, err.Error(), codigoDoErro(err))
			return
		}
		w.Header().Set("Content-Type", "application/sdp")
		w.Header().Set("Location", caminho+id)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, resposta)
	}
}

func codigoDoErro(err error) int {
	switch {
	case errors.Is(err, errSemLive):
		return http.StatusNotFound
	case errors.Is(err, errOcupado):
		return http.StatusConflict
	case errors.Is(err, errLotado), errors.Is(err, errSemBanda):
		return http.StatusServiceUnavailable
	case errors.Is(err, errCodec), errors.Is(err, errSemVideo):
		return http.StatusNotAcceptable
	case errors.Is(err, errOferta):
		return http.StatusBadRequest
	}
	return http.StatusInternalServerError
}

func (s *servidor) paraLive(id string) bool {
	for _, l := range s.todas() {
		if l.id == id {
			l.encerra("quem transmite parou")
			return true
		}
	}
	return false
}

func (s *servidor) paraEspectador(id string) bool {
	for _, l := range s.todas() {
		lista := l.espectadores()
		if i := slices.IndexFunc(lista, func(e *espectador) bool { return e.id == id }); i >= 0 {
			l.tira(lista[i], "parou de assistir")
			return true
		}
	}
	return false
}

// encerra acaba com todas as lives: o servidor vai parar.
func (s *servidor) encerra(motivo string) {
	s.mu.Lock()
	todas := s.todas()
	s.mu.Unlock()
	for _, l := range todas {
		l.encerra(motivo)
	}
}
