// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

const usuarioComum = 1000

func TestComandos(t *testing.T) {
	pasta := filepath.Join(t.TempDir(), "dados")
	// roda devolve o que saiu na tela, ou o erro
	roda := func(args ...string) (string, error) {
		var saida strings.Builder
		err := comando(append([]string{args[0], "-dados", pasta}, args[1:]...), &saida, usuarioComum)
		return strings.TrimSpace(saida.String()), err
	}
	diz := func(queria string, args ...string) string {
		t.Helper()
		saida, err := roda(args...)
		if err != nil || !regexp.MustCompile(queria).MatchString(saida) {
			t.Fatalf("%v: %q %v, esperava %q", args, saida, err, queria)
		}
		return saida
	}
	recusa := func(queria string, args ...string) {
		t.Helper()
		if saida, err := roda(args...); err == nil || !regexp.MustCompile(queria).MatchString(err.Error()) || saida != "" {
			t.Fatalf("%v: %q %v, esperava o erro %q", args, saida, err, queria)
		}
	}

	recusa("use o comando prepara", "lista")
	recusa("use o comando prepara", "liberar", idAna, "Ana")
	recusa("use o comando prepara", "endereco")
	recusa("-dono", "prepara")
	recusa("-dono", "prepara", "-dono", "123")
	if _, err := os.Stat(pasta); err == nil {
		t.Fatal("um comando recusado criou a pasta")
	}

	endereco := diz("^TL1-[A-Za-z0-9_-]{48}$", "prepara", "-dono", idDono)
	diz("^"+endereco+"$", "prepara", "-dono", idDono) // de novo: não troca nada
	recusa("outro dono", "prepara", "-dono", idBia)
	diz("^"+endereco+"$", "endereco")
	diz(`^dono: `+idDono+`\nliberados: 0 `, "lista")

	diz("^liberado$", "liberar", idAna, "Ana", "Maria")
	diz("já estava", "liberar", idAna, "Ana")
	diz(`liberados: 1 .*\n  `+idAna+` +\d{4}-\d\d-\d\d  Ana Maria$`, "lista")
	recusa("não está na lista", "remover", idBia)
	recusa("é o dono", "remover", idDono)
	diz("^removido$", "remover", idAna)
	diz("liberados: 0 ", "lista")
	diz("^dono trocado", "dono", idBia)
	diz("já era", "dono", idBia)
	diz("dono: "+idBia, "lista")

	novo := diz("^TL1-", "endereco", "-novo")
	if novo == endereco {
		t.Fatal("o endereço não mudou")
	}
	diz("^"+novo+"$", "endereco")

	for _, args := range [][]string{
		{"liberar"}, {"liberar", idAna}, {"remover"}, {"remover", idAna, idBia}, {"dono"}, {"lista", "x"}, {"endereco", "x"},
		{"lista", "-novo"}, {"prepara", "-dono", idBia, "x"},
		{"liberar", idAna, "Ana", "-dados", "outra"}, // o Go leria como parte do nome, e mexeria na pasta errada
	} {
		recusa("não entendi", args...)
	}
	recusa("não é um ID", "liberar", "Ana", idAna)
	recusa("não é um ID", "remover", "*")
	recusa("não existe o comando", "apagar")
	diz("comandos do dono", "lista", "-h")
	diz("dono: "+idBia+"\nliberados: 0 ", "lista") // nada do que foi recusado valeu

	if runtime.GOOS != "windows" {
		for nome, quer := range map[string]os.FileMode{"": 0o700, arquivoAcesso: 0o600, arquivoChave: 0o600} {
			if i, err := os.Stat(filepath.Join(pasta, nome)); err != nil || i.Mode().Perm() != quer {
				t.Errorf("%q: %v %v", nome, i.Mode(), err)
			}
		}
	}

	// arquivo estragado: o comando recusa e não conserta calado
	poeArquivo(t, pasta, arquivoAcesso, "{")
	recusa("acesso.json", "lista")
	recusa("acesso.json", "liberar", idAna, "Ana")
	recusa("acesso.json", "prepara", "-dono", idBia)
	if b, _ := os.ReadFile(filepath.Join(pasta, arquivoAcesso)); string(b) != "{" {
		t.Fatalf("mexeu no arquivo: %q", b)
	}
}

// A chave estragada não vira outra calada: o endereço de todo mundo mudaria.
func TestComandosChaveRuim(t *testing.T) {
	pasta := filepath.Join(t.TempDir(), "dados")
	if err := os.Mkdir(pasta, 0o700); err != nil {
		t.Fatal(err)
	}
	poeArquivo(t, pasta, arquivoAcesso, listaBoa)
	poeArquivo(t, pasta, arquivoChave, "x")
	for _, args := range [][]string{{"prepara", "-dono", idDono}, {"endereco"}, {"endereco", "-novo"}} {
		args = append([]string{args[0], "-dados", pasta}, args[1:]...)
		if err := comando(args, &strings.Builder{}, usuarioComum); err == nil || !strings.Contains(err.Error(), "apague") {
			t.Errorf("%v: %v", args, err)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(pasta, arquivoChave)); string(b) != "x" {
		t.Fatalf("trocou a chave: %q", b)
	}
}

// Gravado pelo root, o arquivo fica ilegível para o servidor, que seguiria com a lista velha: o removido continuaria entrando.
func TestComandosRoot(t *testing.T) {
	pasta := t.TempDir()
	poeArquivo(t, pasta, arquivoAcesso, listaBoa)
	if err := comando([]string{"remover", "-dados", pasta, idAna}, &strings.Builder{}, 0); err == nil || !strings.Contains(err.Error(), "root") {
		t.Fatal(err)
	}
	if ids := noArquivo(t, pasta); ids != idDono+" "+idAna {
		t.Fatal(ids)
	}
}

func TestEhComando(t *testing.T) {
	for quer, lista := range map[bool][][]string{true: {{"lista"}, {"lixo", "-ip", "1.2.3.4"}}, false: {nil, {"-ip", "1.2.3.4"}, {"-h"}}} {
		for _, args := range lista {
			if ehComando(args) != quer {
				t.Errorf("%v: %v", args, !quer)
			}
		}
	}
}

// O servidor fala com a internet inteira: ele não pode ter como rodar outro programa.
func TestServidorNaoRodaPrograma(t *testing.T) {
	arquivos, err := filepath.Glob("*.go")
	if err != nil || len(arquivos) == 0 {
		t.Fatal(err)
	}
	for _, nome := range arquivos {
		if strings.HasSuffix(nome, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(token.NewFileSet(), nome, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, i := range f.Imports {
			if i.Path.Value == `"os/exec"` || i.Path.Value == `"plugin"` || i.Path.Value == `"unsafe"` {
				t.Errorf("%s importa %s", nome, i.Path.Value)
			}
		}
	}
}
