// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const listaBoa = `{"v":1,"dono":"` + idDono + `","liberados":[{"id":"` + idAna + `","nome":"Ana","desde":"2027-01-01T03:00:00Z"}]}`

func poeArquivo(t *testing.T, pasta, nome, texto string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(pasta, nome), []byte(texto), 0o600); err != nil {
		t.Fatal(err)
	}
}

func comLista(t *testing.T) (pasta string, l *acesso) {
	t.Helper()
	pasta = t.TempDir()
	poeArquivo(t, pasta, arquivoAcesso, listaBoa)
	l, err := abreAcesso(pasta)
	if err != nil {
		t.Fatal(err)
	}
	return pasta, l
}

// noArquivo diz quem está na lista gravada: o dono e os outros, separados por espaço.
func noArquivo(t *testing.T, pasta string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(pasta, arquivoAcesso))
	var l listaAcesso
	if err != nil || json.Unmarshal(b, &l) != nil || l.valida() != nil {
		t.Fatalf("lista gravada não serve: %v\n%s", err, b)
	}
	ids := []string{l.Dono}
	for _, p := range l.Liberados {
		ids = append(ids, p.ID)
	}
	return strings.Join(ids, " ")
}

var listasRuins = map[string]string{
	"vazia":                  "",
	"cortada no meio":        listaBoa[:len(listaBoa)-20],
	"só espaço":              "\n",
	"null":                   "null",
	"objeto vazio":           "{}",
	"lista no lugar":         "[]",
	"sem dono":               `{"v":1,"liberados":[{"id":"` + idAna + `"}]}`,
	"dono vazio":             `{"v":1,"dono":""}`,
	"dono número":            `{"v":1,"dono":` + idDono + `}`,
	"versão do futuro":       strings.Replace(listaBoa, `"v":1`, `"v":2`, 1),
	"asterisco":              strings.Replace(listaBoa, idAna, "*", 1),
	"ID vazio":               strings.Replace(listaBoa, idAna, "", 1),
	"ID curto":               strings.Replace(listaBoa, idAna, idAna[:16], 1),
	"ID com quebra de linha": strings.Replace(listaBoa, idAna, idAna+`\n`, 1),
	"repetida":               strings.Replace(listaBoa, `"liberados":[`, `"liberados":[{"id":"`+idAna+`"},`, 1),
	"sobra depois do fim":    listaBoa + "x",
	"duas listas":            listaBoa + listaBoa,
	"campo com nome errado":  strings.Replace(listaBoa, `"liberados"`, `"liberado"`, 1),
}

func TestListaRuimNaoLiga(t *testing.T) {
	pasta := t.TempDir()
	if l, err := abreAcesso(pasta); l != nil || !errors.Is(err, os.ErrNotExist) {
		t.Fatal("sem arquivo", l, err)
	}
	for nome, ruim := range listasRuins {
		poeArquivo(t, pasta, arquivoAcesso, ruim)
		if l, err := abreAcesso(pasta); l != nil || err == nil {
			t.Errorf("%s: ligou", nome)
		}
	}
}

// Com o servidor no ar, o arquivo estraga: ninguém entra por causa disso, e ninguém sai.
func TestListaRuimMantemABoa(t *testing.T) {
	pasta, l := comLista(t)
	l.mudou = func() { t.Error("avisou uma lista que não vale") }
	confere := func(nome string) {
		t.Helper()
		if l.rele() == nil {
			t.Errorf("%s: não reclamou", nome)
		}
		if !l.pode(idDono) || !l.pode(idAna) || l.pode(idFora) || l.pode("") || l.pode("*") || l.ehDono(idAna) || l.ehDono("") {
			t.Errorf("%s: mudou quem pode", nome)
		}
		// mudar agora apagaria a edição do dono: recusa, e o arquivo fica como ele deixou
		if mudou, err := l.libera(idBia, "Bia", time.Now()); mudou || !errors.Is(err, errNaoGravou) || l.pode(idBia) {
			t.Errorf("%s: liberou por cima do arquivo ruim (%v)", nome, err)
		}
	}
	for nome, ruim := range listasRuins {
		poeArquivo(t, pasta, arquivoAcesso, ruim)
		confere(nome)
		if b, _ := os.ReadFile(l.arquivo); string(b) != ruim {
			t.Errorf("%s: gravou por cima", nome)
		}
	}
	if err := os.Remove(l.arquivo); err != nil {
		t.Fatal(err)
	}
	confere("apagado")
	if _, err := os.Stat(l.arquivo); err == nil {
		t.Error("recriou o arquivo apagado")
	}
}

func TestListaGravacaoFalhaNoMeio(t *testing.T) {
	falha := errors.New("disco cheio")
	s, r := sincroniza, renomeia
	t.Cleanup(func() { sincroniza, renomeia = s, r })
	for nome, estraga := range map[string]func(){
		"no fsync":          func() { sincroniza = func(*os.File) error { return falha } },
		"na troca de nome":  func() { renomeia = func(string, string) error { return falha } },
		"fechado no fsync":  func() { sincroniza = func(f *os.File) error { _ = f.Close(); return f.Sync() } },
		"sem lugar na hora": func() { sincroniza = func(f *os.File) error { _ = f.Truncate(1); return falha } },
	} {
		sincroniza, renomeia = s, r
		pasta, l := comLista(t)
		estraga()
		l.mudou = func() { t.Errorf("%s: avisou", nome) }
		for oque, faz := range map[string]func() (bool, error){
			"liberar":     func() (bool, error) { return l.libera(idBia, "Bia", time.Now()) },
			"remover":     func() (bool, error) { return l.remove(idAna) },
			"trocar dono": func() (bool, error) { return l.trocaDono(idBia) },
		} {
			if mudou, err := faz(); mudou || !errors.Is(err, errNaoGravou) {
				t.Errorf("%s, %s: %v %v", nome, oque, mudou, err)
			}
		}
		if l.pode(idBia) || !l.pode(idAna) || !l.ehDono(idDono) {
			t.Errorf("%s: valeu sem gravar", nome)
		}
		if b, _ := os.ReadFile(l.arquivo); string(b) != listaBoa {
			t.Errorf("%s: o arquivo ficou %q", nome, b)
		}
		if f, _ := filepath.Glob(filepath.Join(pasta, "."+arquivoAcesso+"-*")); len(f) != 0 {
			t.Errorf("%s: sobrou arquivo: %v", nome, f)
		}
		sincroniza, renomeia, l.mudou = s, r, nil
		if mudou, err := l.remove(idAna); !mudou || err != nil || l.pode(idAna) {
			t.Errorf("%s: com o disco bom de novo: %v %v", nome, mudou, err)
		}
	}
}

// O conteúdo tem de estar no disco antes de o arquivo novo tomar o lugar do velho: senão a queda de luz deixa um vazio.
func TestListaGravaNaOrdem(t *testing.T) {
	s, r := sincroniza, renomeia
	t.Cleanup(func() { sincroniza, renomeia = s, r })
	pasta, l := comLista(t)
	var passos []string
	sincroniza = func(f *os.File) error { passos = append(passos, "fsync "+f.Name()); return s(f) }
	renomeia = func(de, para string) error {
		if l.pode(idBia) {
			t.Error("valeu antes de gravar")
		}
		if b, _ := os.ReadFile(de); !strings.Contains(string(b), idBia) || !json.Valid(b) {
			t.Errorf("trocou por um arquivo incompleto: %q", b)
		}
		passos = append(passos, "troca "+de)
		return r(de, para)
	}
	if mudou, err := l.libera(idBia, "Bia", time.Now()); !mudou || err != nil {
		t.Fatal(mudou, err)
	}
	if len(passos) != 2 || !strings.HasPrefix(passos[0], "fsync ") || passos[1] != "troca "+strings.TrimPrefix(passos[0], "fsync ") {
		t.Fatal(passos)
	}
	if ids := noArquivo(t, pasta); ids != idDono+" "+idAna+" "+idBia {
		t.Fatal(ids)
	}
}

func TestListaMuda(t *testing.T) {
	pasta, l := comLista(t)
	avisos := 0
	l.mudou = func() {
		avisos++
		_ = l.pode(idAna) // quem é avisado pergunta quem ainda pode: não pode travar
	}
	em := time.Date(2027, 1, 2, 3, 4, 5, 6, time.FixedZone("BRT", -3*3600))
	faz := func(oque string, mudou bool, err error, queria bool) {
		t.Helper()
		if mudou != queria || err != nil {
			t.Fatalf("%s: %v %v", oque, mudou, err)
		}
	}
	mudou, err := l.libera(idBia, "  Bia\x1b[31m\n\u202e"+strings.Repeat("é", 100), em)
	faz("liberar", mudou, err, true)
	b := l.lista().Liberados[1]
	if b.ID != idBia || b.Nome != "Bia[31m"+strings.Repeat("é", maxNome-7) || b.Desde.Format(time.RFC3339Nano) != "2027-01-02T06:04:05Z" {
		t.Fatalf("%+v", b)
	}
	mudou, err = l.libera(idBia, "outro nome", em)
	faz("liberar de novo", mudou, err, false)
	mudou, err = l.remove(idAna)
	faz("remover", mudou, err, true)
	mudou, err = l.remove(idAna)
	faz("remover de novo", mudou, err, false)
	mudou, err = l.trocaDono(idFora)
	faz("trocar o dono", mudou, err, true)
	mudou, err = l.trocaDono(idFora)
	faz("trocar pelo mesmo", mudou, err, false)
	if l.pode(idDono) || l.pode(idAna) || !l.pode(idBia) || !l.ehDono(idFora) || avisos != 3 {
		t.Fatal("quem pode não bate", avisos)
	}
	if ids := noArquivo(t, pasta); ids != idFora+" "+idBia {
		t.Fatal(ids)
	}
	if _, err = l.libera("123", "x", em); !errors.Is(err, errNaoGravou) {
		t.Fatal("ID inválido", err)
	}
	// a cópia que sai não mexe na lista que vale
	l.lista().Liberados[0].ID = idAna
	if l.pode(idAna) {
		t.Fatal("a lista saiu pela porta")
	}
	// religando, é a mesma
	outra, err := abreAcesso(pasta)
	if err != nil || !outra.pode(idBia) || outra.pode(idAna) || !outra.ehDono(idFora) {
		t.Fatal(err)
	}
}

func TestListaCheia(t *testing.T) {
	pasta, l := comLista(t)
	for i := range maxLiberados - 1 {
		if _, err := l.libera(fmt.Sprintf("4%017d", i), "x", time.Now()); err != nil {
			t.Fatal(i, err)
		}
	}
	if mudou, err := l.libera(idBia, "Bia", time.Now()); mudou || !errors.Is(err, errNaoGravou) || l.pode(idBia) {
		t.Fatal("passou do limite", err)
	}
	if n := len(strings.Fields(noArquivo(t, pasta))); n != maxLiberados+1 {
		t.Fatal(n)
	}
}

func TestListaSoODono(t *testing.T) {
	pasta := t.TempDir()
	poeArquivo(t, pasta, arquivoAcesso, `{"v":1,"dono":"`+idDono+`"}`)
	l, err := abreAcesso(pasta)
	if err != nil || !l.pode(idDono) || l.pode(idAna) {
		t.Fatal(err)
	}
	// é assim que a lista sai para o plugin
	if b, _ := json.Marshal(l.lista().Liberados); string(b) != "[]" {
		t.Fatalf("%s", b)
	}
}

// Duas mudanças ao mesmo tempo não podem se apagar.
func TestListaMudancasJuntas(t *testing.T) {
	_, l := comLista(t)
	var todos sync.WaitGroup
	for i := range 20 {
		todos.Go(func() {
			if _, err := l.libera(fmt.Sprintf("4%017d", i), "x", time.Now()); err != nil {
				t.Error(err)
			}
		})
	}
	todos.Wait()
	if n := len(l.lista().Liberados); n != 21 {
		t.Fatal(n)
	}
}

// O comando do terminal é outro processo: o servidor no ar tem de ver o que ele gravou, e não pode gravar por cima.
func TestListaOutroProcesso(t *testing.T) {
	pasta, servidor := comLista(t)
	terminal, err := abreAcesso(pasta)
	if err != nil {
		t.Fatal(err)
	}
	avisos := 0
	servidor.mudou = func() { avisos++ }
	if _, err = terminal.remove(idAna); err != nil {
		t.Fatal(err)
	}
	// antes de o servidor reler, chega um "liberar" pelo canal
	if _, err = servidor.libera(idBia, "Bia", time.Now()); err != nil || servidor.pode(idAna) || avisos != 1 {
		t.Fatal("a Ana voltou", err, avisos)
	}
	if ids := noArquivo(t, pasta); ids != idDono+" "+idBia {
		t.Fatal(ids)
	}
	// e liberar quem o terminal acabou de tirar libera mesmo
	if _, err = terminal.remove(idBia); err != nil {
		t.Fatal(err)
	}
	if mudou, err := servidor.libera(idBia, "Bia", time.Now()); !mudou || err != nil || noArquivo(t, pasta) != idDono+" "+idBia {
		t.Fatal("disse que já estava", err)
	}
}

// Trocar um ID por outro não muda o tamanho, e a hora do arquivo pode não andar.
func TestListaReleMesmoTamanhoEHora(t *testing.T) {
	pasta, l := comLista(t)
	antes, err := os.Stat(l.arquivo)
	if err != nil {
		t.Fatal(err)
	}
	poeArquivo(t, pasta, arquivoAcesso, strings.Replace(listaBoa, idAna, idBia, 1))
	if err = os.Chtimes(l.arquivo, antes.ModTime(), antes.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err = l.rele(); err != nil || l.pode(idAna) || !l.pode(idBia) {
		t.Fatal("não viu a troca", err)
	}
}

func TestListaAcompanha(t *testing.T) {
	pasta, l := comLista(t)
	var avisos atomic.Int32
	l.mudou = func() { avisos.Add(1) }
	ctx, para := context.WithCancel(context.Background())
	parou := make(chan struct{})
	go func() { acompanha(ctx, time.Millisecond, "lista", l.rele); close(parou) }()

	poeArquivo(t, pasta, arquivoAcesso, "estragado")
	time.Sleep(30 * time.Millisecond)
	if !l.pode(idAna) || avisos.Load() != 0 {
		t.Fatal("o arquivo estragado valeu")
	}
	poeArquivo(t, pasta, arquivoAcesso, strings.Replace(listaBoa, idAna, idBia, 1))
	espera(t, "a lista nova valer", 5*time.Second, func() bool { return l.pode(idBia) && !l.pode(idAna) && avisos.Load() == 1 })
	para()
	select {
	case <-parou:
	case <-time.After(5 * time.Second):
		t.Fatal("não parou")
	}
}

func TestListaPermissao(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("o Windows não tem essas permissões")
	}
	pasta, l := comLista(t)
	if _, err := l.libera(idBia, "Bia", time.Now()); err != nil {
		t.Fatal(err)
	}
	if i, err := os.Stat(l.arquivo); err != nil || i.Mode().Perm() != 0o600 {
		t.Fatal(i.Mode(), err)
	}
	if err := os.Chmod(l.arquivo, 0o660); err != nil {
		t.Fatal(err)
	}
	if outra, err := abreAcesso(pasta); outra != nil || err == nil {
		t.Fatal("ligou com uma lista que outros podem mudar")
	}
	if l.rele() == nil || !l.pode(idBia) {
		t.Fatal("já ligado, tinha de ficar com a última boa e reclamar")
	}
	aberta := filepath.Join(t.TempDir(), "aberta")
	if err := errors.Join(os.Mkdir(aberta, 0o700), os.Chmod(aberta, 0o755)); err != nil {
		t.Fatal(err)
	}
	if _, err := prepara(aberta, idDono); err == nil || !strings.Contains(err.Error(), "chmod 700") {
		t.Fatal("preparou numa pasta em que outros entram", err)
	}
}
