// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// Quem usa o Telinha, para o dono achar na lista quem ele quer liberar. Uma vez por dia o Telinha de cada pessoa manda um
// "uso", pelos mesmos relays do "ligar" e com a mesma prova. Fica guardado o que está em `pessoa`, e mais nada: o LEIA-ME diz
// isso a todo mundo. O nome é o que a própria pessoa diz ter: serve para ler, e nunca decide nada.

const (
	arquivoPessoas = "pessoas.json"
	maxPessoas     = 20000      // só para o disco não encher: cheio, quem é novo não entra, e ninguém sai
	maxUsuario     = 32         // o maior nome de usuário do Discord
	maxUsosPorDia  = 5          // por pessoa: cada um lê o arquivo, e pode gravar
	maxPeloCanal   = 64<<10 - 1 // bytes por mensagem a quem não diz quanto aceita
)

var (
	errPessoasRuim  = errors.New(arquivoPessoas + " com defeito")
	errPessoasCheia = fmt.Errorf("já são %d pessoas (%w)", maxPessoas, errNaoGravou)
)

// O dia é o do calendário do dono. Em UTC, quem joga à noite apareceria no dia seguinte.
var brasilia = time.FixedZone("BRT", -3*60*60)

var leArquivo = os.ReadFile // para os testes entrarem no meio da leitura

type pessoa struct {
	ID    string `json:"id"`
	Nome  string `json:"nome"`
	Visto string `json:"visto"` // o último dia de uso: AAAA-MM-DD
}

// pessoas é o histórico de quem já usou o Telinha: ninguém sai sozinho. Lê o arquivo a cada vez, sem cópia na memória.
type pessoas struct {
	arquivo string
	agora   func() time.Time

	mu     sync.Mutex     // um de cada vez gravando ou pondo o arquivo ruim de lado
	hoje   string         // o dia do que vem abaixo
	usos   map[string]int // quantos de cada pessoa
	avisou bool           // o log já disse que não cabe mais ninguém
}

// abrePessoas nunca falha: sem esta lista, o servidor faz todo o resto.
func abrePessoas(pasta string, agora func() time.Time) *pessoas {
	// o que gravaInteiro deixa se o servidor morrer no meio dele: ali há nomes, e ninguém sabe que o arquivo existe
	arquivos, _ := os.ReadDir(pasta)
	for _, a := range arquivos {
		if strings.HasPrefix(a.Name(), "."+arquivoPessoas+"-") {
			_ = os.Remove(filepath.Join(pasta, a.Name()))
		}
	}
	g := &pessoas{arquivo: filepath.Join(pasta, arquivoPessoas), agora: agora}
	g.lista() // o arquivo ruim aparece no log já ao ligar
	return g
}

func dia(t time.Time) string { return t.In(brasilia).Format(time.DateOnly) }

func ordena(ps []pessoa) {
	slices.SortFunc(ps, func(a, b pessoa) int { return cmp.Or(cmp.Compare(b.Visto, a.Visto), cmp.Compare(a.ID, b.ID)) })
}

// lePessoas devolve quem está no arquivo, de quem usou por último para quem usou há mais tempo.
func lePessoas(arquivo string) ([]pessoa, error) {
	b, err := leArquivo(arquivo)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	var l struct {
		V       int      `json:"v"`
		Pessoas []pessoa `json:"pessoas"`
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	err = d.Decode(&l)
	_, resto := d.Token()
	// o erro não diz o que achou: ele vai para o log, e ali não entra ID nem nome
	if err != nil || resto != io.EOF || l.V != 1 {
		return nil, errPessoasRuim
	}
	vistas := map[string]bool{}
	for i, p := range l.Pessoas {
		if _, err = time.Parse(time.DateOnly, p.Visto); err != nil || !reID.MatchString(p.ID) || vistas[p.ID] {
			return nil, errPessoasRuim
		}
		vistas[p.ID], l.Pessoas[i].Nome = true, limpaUsuario(p.Nome)
	}
	ordena(l.Pessoas)
	return l.Pessoas, nil
}

func limpaUsuario(n string) string {
	r := []rune(limpaNome(n))
	return strings.TrimSpace(string(r[:min(len(r), maxUsuario)]))
}

// le é chamada com g.mu tomado. Arquivo ruim é posto de lado, e a lista recomeça vazia. Ali está o histórico: nunca por cima de
// outro já guardado.
func (g *pessoas) le() ([]pessoa, error) {
	ps, err := lePessoas(g.arquivo)
	if errors.Is(err, errPessoasRuim) {
		para := g.arquivo + ".ruim"
		for n := 2; ; n++ {
			if _, err = os.Lstat(para); err != nil {
				break
			}
			para = fmt.Sprint(g.arquivo, ".ruim", n)
		}
		if err = renomeia(g.arquivo, para); err == nil {
			log.Printf("%v: guardado como %s, e a lista de quem usa o Telinha recomeça vazia", errPessoasRuim, filepath.Base(para))
		}
	}
	return ps, err
}

// emDia troca por hoje o dia que ainda não chegou, de quando o relógio daqui esteve adiantado.
func emDia(ps []pessoa, agora time.Time) []pessoa {
	hoje := dia(agora)
	r := []pessoa{} // na resposta "lista" sai [], e não null
	for _, p := range ps {
		p.Visto = min(p.Visto, hoje)
		r = append(r, p)
	}
	return r
}

// lista não espera quem está gravando, que num disco lento prenderia o canal do dono: a troca de nome mostra o arquivo velho ou
// o novo, sempre inteiro. Só para pôr o ruim de lado ela toma a trava, e lê de novo: outro pode já ter feito isso.
func (g *pessoas) lista() []pessoa {
	ps, err := lePessoas(g.arquivo)
	if errors.Is(err, errPessoasRuim) {
		g.mu.Lock()
		ps, err = g.le()
		g.mu.Unlock()
	}
	if err != nil {
		log.Printf("sem a lista de quem usa o Telinha: %v", err)
	}
	return emDia(ps, g.agora())
}

// anota só grava se algo mudou. O limite por pessoa vem antes de ler: quem tem uma prova boa pode repetir o uso, ou trocar de
// nome, sem parar, e com muita gente o arquivo custa mais que a assinatura.
func (g *pessoas) anota(id, nome string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	agora := g.agora()
	nova := pessoa{id, nome, dia(agora)}
	if g.hoje != nova.Visto {
		g.hoje, g.usos, g.avisou = nova.Visto, map[string]int{}, false
	}
	if g.usos[id]++; g.usos[id] > maxUsosPorDia {
		return errMuitos
	}
	ps, err := g.le()
	if err != nil {
		return fmt.Errorf("%w: %w", errNaoGravou, err)
	}
	if slices.Contains(ps, nova) {
		return nil
	}
	ps = emDia(ps, agora)
	if onde := slices.IndexFunc(ps, func(p pessoa) bool { return p.ID == id }); onde >= 0 {
		ps[onde] = nova
	} else if len(ps) < maxPessoas {
		ps = append(ps, nova)
	} else {
		if !g.avisou {
			g.avisou = true
			log.Printf("quem usa o Telinha: %v, e quem é novo não entra mais", errPessoasCheia)
		}
		return errPessoasCheia
	}
	ordena(ps)
	b, err := json.MarshalIndent(campos{"v": 1, "pessoas": ps}, "", "  ")
	if err == nil {
		err = gravaInteiro(g.arquivo, append(b, '\n'))
	}
	if err != nil {
		return fmt.Errorf("%w: %w", errNaoGravou, err)
	}
	return nil
}

func ehUso(claro []byte) bool {
	var q struct{ Op string }
	return json.Unmarshal(claro, &q) == nil && q.Op == "uso"
}

// recebeUso responde igual a quem está na lista e a quem não está. nil é silêncio, nos mesmos casos do ligar.
func (p *portaria) recebeUso(claro []byte) campos {
	err := p.anotaUso(claro)
	if err == nil {
		return campos{"op": "anotado"} // sem linha no log: a hora do uso não fica em lugar nenhum
	}
	if errors.Is(err, errAssinatura) || !p.cotas.recusa(p.agora()) {
		return nil
	}
	if !errors.Is(err, errPessoasCheia) { // anota já disse, uma vez por dia
		log.Printf("uso recusado: %v", err)
	}
	return campos{"op": "erro", "motivo": motivoDoErro(err)}
}

func (p *portaria) anotaUso(claro []byte) error {
	var q struct {
		V                      int
		Prova, Impressao, Nome string
	}
	if json.Unmarshal(claro, &q) != nil || q.V != versaoMensagens {
		return errVersao
	}
	nome := limpaUsuario(q.Nome)
	if nome == "" {
		return fmt.Errorf("sem nome de usuário (%w)", errOferta)
	}
	c := *p.prova // a mesma conferência do ligar, e a mesma vez de fazer a conta RSA, mas sem a lista
	c.pode = func(string) bool { return true }
	id, err := c.confere(q.Prova, "", q.Impressao)
	if err != nil {
		return err
	}
	return p.pessoas.anota(id, nome)
}

// quemUsa é o que uma mensagem "lista" leva ao dono: quem vem depois do ID `depois`, menos ele, até onde cabe. Passando do que o
// outro lado aceita, nada chegaria. `mais` diz que sobrou gente, e o último ID daqui é o `depois` da parte seguinte. A ordem é a
// dos IDs, a única em que ninguém muda de lugar, e se perde, entre uma parte e outra.
func (p *portaria) quemUsa(l listaAcesso, depois string) (r []pessoa, mais bool) {
	r = slices.DeleteFunc(semDono(p.pessoas.lista(), l.Dono), func(x pessoa) bool { return comparaID(x.ID, depois) <= 0 })
	slices.SortFunc(r, func(a, b pessoa) int { return comparaID(a.ID, b.ID) })
	b, _ := json.Marshal(l.Liberados)
	cabe := maxPeloCanal - 100 - len(b) // 100: o resto da mensagem
	for i, x := range r {
		b, _ = json.Marshal(x)
		if cabe -= len(b) + 1; cabe < 0 {
			return r[:i], true
		}
	}
	return r, false
}

// comparaID põe os IDs na ordem dos números; vazio vem antes de todos.
func comparaID(a, b string) int { return cmp.Or(cmp.Compare(len(a), len(b)), cmp.Compare(a, b)) }

func semDono(ps []pessoa, dono string) []pessoa {
	return slices.DeleteFunc(ps, func(p pessoa) bool { return p.ID == dono })
}

// escrevePessoas é a parte do comando lista. Ele só lê: quem conserta o arquivo é o servidor.
func escrevePessoas(pasta, dono string, agora time.Time) string {
	ps, err := lePessoas(filepath.Join(pasta, arquivoPessoas))
	if err != nil {
		return fmt.Sprintf("\nusam o Telinha: %v", err)
	}
	if ps = semDono(emDia(ps, agora), dono); len(ps) == 0 {
		return ""
	}
	var t strings.Builder
	fmt.Fprintf(&t, "\nusam o Telinha: %d (até %d)", len(ps), maxPessoas)
	for _, p := range ps {
		fmt.Fprintf(&t, "\n  %-20s  %s  %s", p.ID, p.Visto, p.Nome)
	}
	return t.String()
}
