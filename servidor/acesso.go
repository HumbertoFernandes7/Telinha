// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
)

const (
	arquivoAcesso = "acesso.json"
	maxLiberados  = 100
	maxNome       = 64
	releAcesso    = 2 * time.Second
)

var errNaoGravou = errors.New("a lista não foi gravada")

type liberado struct {
	ID    string    `json:"id"`
	Nome  string    `json:"nome"` // só para gente ler; quem manda é o ID
	Desde time.Time `json:"desde"`
}

type listaAcesso struct {
	V         int        `json:"v"`
	Dono      string     `json:"dono"`
	Liberados []liberado `json:"liberados"`
}

func (l *listaAcesso) onde(id string) int {
	return slices.IndexFunc(l.Liberados, func(p liberado) bool { return p.ID == id })
}

func (l *listaAcesso) valida() error {
	switch {
	case l.V != 1:
		return fmt.Errorf("versão %d desconhecida", l.V)
	case !reID.MatchString(l.Dono):
		return errors.New("o dono não é um ID do Discord (17 a 20 números)")
	case len(l.Liberados) > maxLiberados:
		return fmt.Errorf("a lista passa de %d pessoas", maxLiberados)
	}
	for i, p := range l.Liberados {
		if !reID.MatchString(p.ID) {
			return fmt.Errorf("a pessoa %d não tem um ID do Discord (17 a 20 números)", i+1)
		}
		if l.onde(p.ID) != i {
			return fmt.Errorf("a pessoa %d está repetida", i+1)
		}
	}
	return nil
}

// acesso é a lista de quem usa o servidor. Arquivo ruim nunca vira "todo mundo pode": ao ligar, o servidor não liga; já
// ligado, fica valendo a última lista boa.
type acesso struct {
	arquivo string
	// Chamada a cada lista nova, venha do arquivo ou de uma mensagem: é a hora de derrubar quem saiu. nil: ninguém quer saber.
	mudou func()
	atual atomic.Pointer[listaAcesso] // nunca nil, e nunca mexida depois de guardada aqui

	disco sync.Mutex // um de cada vez lendo ou gravando
	lido  []byte     // o que o arquivo tinha na última vez
}

func abreAcesso(pasta string) (*acesso, error) {
	s := &acesso{arquivo: filepath.Join(pasta, arquivoAcesso)}
	if err := s.rele(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *acesso) ehDono(id string) bool { return id != "" && id == s.atual.Load().Dono }

// pode: é perguntada ao admitir, quando o DTLS fecha e em cada iniciar e entrar, porque a lista muda com a live no ar.
func (s *acesso) pode(id string) bool { return s.ehDono(id) || s.atual.Load().onde(id) >= 0 }

func (s *acesso) lista() listaAcesso {
	l := *s.atual.Load()
	l.Liberados = slices.Clone(l.Liberados)
	return l
}

// rele passa a valer o que está no arquivo: os comandos do terminal e o editor de texto também escrevem nele.
func (s *acesso) rele() error {
	s.disco.Lock()
	nova, err := s.le()
	s.disco.Unlock()
	s.avisa(nova)
	return err
}

// le compara o conteúdo, e não a hora do arquivo: trocar um ID por outro não muda o tamanho, e a hora pode não andar.
func (s *acesso) le() (nova bool, err error) {
	b, err := leProtegido(s.arquivo)
	if err != nil || (s.lido != nil && bytes.Equal(b, s.lido)) {
		return false, err
	}
	l := &listaAcesso{}
	// campo com o nome errado ("liberado") também é arquivo ruim: senão a lista viraria vazia e todo mundo sairia
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err = d.Decode(l); err == nil {
		if _, resto := d.Token(); resto != io.EOF {
			err = errors.New("sobrou texto depois do fim")
		} else {
			err = l.valida()
		}
	}
	if err != nil {
		return false, fmt.Errorf("%s: %w", s.arquivo, err)
	}
	if l.Liberados == nil {
		l.Liberados = []liberado{} // na resposta "lista" sai [], e não null
	}
	for i := range l.Liberados {
		l.Liberados[i].Nome = limpaNome(l.Liberados[i].Nome)
	}
	s.lido = b
	s.atual.Store(l)
	return true, nil
}

func (s *acesso) avisa(nova bool) {
	if nova && s.mudou != nil {
		s.mudou()
	}
}

// acompanha rele um arquivo de tempos em tempos, até o contexto acabar. Um defeito vai para o log uma vez, não a cada volta.
func acompanha(ctx context.Context, cada time.Duration, oque string, rele func() error) {
	volta := time.NewTicker(cada)
	defer volta.Stop()
	defeito := ""
	for {
		select {
		case <-ctx.Done():
			return
		case <-volta.C:
		}
		agora := ""
		if err := rele(); err != nil {
			agora = err.Error()
		}
		if agora != defeito && agora != "" {
			log.Printf("%s com defeito, continua valendo a última boa: %s", oque, agora)
		} else if agora != defeito {
			log.Printf("%s: consertada", oque)
		}
		defeito = agora
	}
}

// muda grava a lista nova e só depois ela passa a valer: se o disco falhar, nada muda. Parte sempre do que está no arquivo,
// e recusa se ele estiver ruim: gravar por cima desfaria calado o que o dono acabou de editar à mão.
func (s *acesso) muda(f func(*listaAcesso) bool) (mudou bool, err error) {
	nova := false
	s.disco.Lock()
	solta, err := travaPasta(filepath.Dir(s.arquivo))
	if err == nil {
		if nova, err = s.le(); err == nil {
			l := s.lista()
			if mudou = f(&l); mudou {
				err = s.grava(&l)
			}
		}
		solta()
	}
	s.disco.Unlock()
	if err != nil {
		mudou, err = false, fmt.Errorf("%w: %w", errNaoGravou, err)
	}
	s.avisa(nova || mudou)
	return mudou, err
}

func (s *acesso) grava(l *listaAcesso) error {
	if err := l.valida(); err != nil {
		return err
	}
	b, err := json.MarshalIndent(l, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if err = gravaInteiro(s.arquivo, b); err != nil {
		return err
	}
	s.lido = b
	s.atual.Store(l)
	return nil
}

// criaAcesso faz a primeira lista: só o dono.
func criaAcesso(pasta, dono string) error {
	return (&acesso{arquivo: filepath.Join(pasta, arquivoAcesso)}).grava(&listaAcesso{V: 1, Dono: dono, Liberados: []liberado{}})
}

// libera devolve false quando a pessoa já estava na lista.
func (s *acesso) libera(id, nome string, agora time.Time) (bool, error) {
	return s.muda(func(l *listaAcesso) bool {
		if l.onde(id) >= 0 {
			return false
		}
		l.Liberados = append(l.Liberados, liberado{ID: id, Nome: limpaNome(nome), Desde: agora.UTC().Truncate(time.Second)})
		return true
	})
}

// remove devolve false quando a pessoa não estava na lista. Derrubar as conexões dela é de quem ouve `mudou`.
func (s *acesso) remove(id string) (bool, error) {
	return s.muda(func(l *listaAcesso) bool {
		i := l.onde(id)
		if i >= 0 {
			l.Liberados = slices.Delete(l.Liberados, i, i+1)
		}
		return i >= 0
	})
}

func (s *acesso) trocaDono(id string) (bool, error) {
	return s.muda(func(l *listaAcesso) bool {
		antes := l.Dono
		l.Dono = id
		return id != antes
	})
}

// limpaNome: o nome é escolhido por outra pessoa e aparece no terminal do dono. Nada de controle nem de texto sem fim.
func limpaNome(n string) string {
	r := []rune(strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsPrint(r) {
			return r
		}
		return -1
	}, n)))
	return string(r[:min(len(r), maxNome)])
}

// leProtegido lê um arquivo que só o usuário do servidor pode ler e mudar.
func leProtegido(arquivo string) ([]byte, error) {
	info, err := os.Stat(arquivo)
	if err != nil {
		return nil, err
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("outros usuários conseguem ler ou mudar o arquivo: chmod 600 %s", arquivo)
	}
	return os.ReadFile(arquivo)
}

// Os passos que os testes fazem falhar.
var (
	sincroniza = (*os.File).Sync
	renomeia   = os.Rename
)

// gravaInteiro: arquivo ao lado, fsync, troca de nome, fsync da pasta. Queda de luz deixa o conteúdo velho ou o novo,
// nunca um pedaço.
func gravaInteiro(arquivo string, b []byte) error {
	pasta := filepath.Dir(arquivo)
	t, err := os.CreateTemp(pasta, "."+filepath.Base(arquivo)+"-*") // já nasce 0600
	if err != nil {
		return err
	}
	_, err = t.Write(b)
	if err == nil {
		err = sincroniza(t)
	}
	if err = errors.Join(err, t.Close()); err == nil {
		err = renomeia(t.Name(), arquivo)
	}
	if err != nil {
		_ = os.Remove(t.Name())
		return err
	}
	// daqui em diante o arquivo novo já está lá: dizer que não gravou seria mentira. No Windows, pasta não tem fsync
	if d, err := os.Open(pasta); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
