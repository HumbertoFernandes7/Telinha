// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/ecdh"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"runtime"
	"slices"
	"strings"
	"time"
)

const pastaDados = "/var/lib/telinha-servidor"

const ajudaComandos = `comandos do dono, no aparelho do servidor:
  telinha-servidor prepara -dono <ID>        cria a chave e a lista, e mostra o endereço
  telinha-servidor endereco [-novo]          mostra o endereço, ou troca por outro
  telinha-servidor lista                     quem pode usar, e quem usa o Telinha
  telinha-servidor liberar <ID> <nome>
  telinha-servidor remover <ID>
  telinha-servidor dono <ID>                 passa o servidor para outra pessoa
<ID> é o do Discord (17 a 20 números). Opções vêm antes do resto: remover -dados <pasta> <ID>`

// ehComando: o servidor só recebe opções (-ip, -http), então uma palavra na frente é um comando.
func ehComando(args []string) bool { return len(args) > 0 && !strings.HasPrefix(args[0], "-") }

// comando mexe nos arquivos e sai. O servidor ligado não precisa saber: ele relê a lista sozinho.
func comando(args []string, saida io.Writer, usuario int) error {
	// quantos argumentos cada um pede; o nome pode ter mais de uma palavra
	pede := map[string]int{"prepara": 0, "endereco": 0, "lista": 0, "liberar": 2, "remover": 1, "dono": 1}
	nome := args[0]
	quantos, existe := pede[nome]
	if !existe {
		return fmt.Errorf("não existe o comando %q\n%s", nome, ajudaComandos)
	}
	var dono string
	var novo bool
	f := flag.NewFlagSet(nome, flag.ContinueOnError)
	f.SetOutput(io.Discard) // o erro já leva a ajuda
	pasta := f.String("dados", pastaDados, "")
	switch nome {
	case "prepara":
		f.StringVar(&dono, "dono", "", "")
	case "endereco":
		f.BoolVar(&novo, "novo", false, "")
	}
	err := f.Parse(args[1:])
	resto := f.Args()
	if errors.Is(err, flag.ErrHelp) {
		_, err = fmt.Fprintln(saida, ajudaComandos)
		return err
	}
	// uma opção no fim seria engolida como parte do nome, e o comando mexeria na pasta errada
	solta := slices.ContainsFunc(resto, func(a string) bool { return strings.HasPrefix(a, "-") })
	if err != nil || solta || len(resto) < quantos || (len(resto) > quantos && nome != "liberar") {
		return fmt.Errorf("não entendi o comando %s\n%s", nome, ajudaComandos)
	}
	if quantos > 0 && !reID.MatchString(resto[0]) {
		return fmt.Errorf("%q não é um ID do Discord (17 a 20 números)", resto[0])
	}
	if usuario == 0 {
		// o arquivo novo seria do root, o servidor não conseguiria ler, e quem foi removido continuaria na lista dele
		return errors.New("não rode como root: use o usuário do servidor (sudo -u <usuário> telinha-servidor …)")
	}

	if nome == "prepara" {
		k, err := prepara(*pasta, dono)
		return mostraEndereco(saida, k, err)
	}
	l, err := abrePreparada(*pasta)
	if err != nil {
		return err
	}
	var texto string
	var mudou bool
	switch nome {
	case "endereco":
		k, err := leChave(*pasta)
		if err == nil && novo {
			k, err = novaChave(*pasta)
		}
		return mostraEndereco(saida, k, err)
	case "lista":
		a := l.lista()
		texto = escreveLista(a) + escrevePessoas(*pasta, a.Dono, time.Now())
	case "liberar":
		texto = "já estava na lista"
		if mudou, err = l.libera(resto[0], strings.Join(resto[1:], " "), time.Now()); mudou {
			texto = "liberado"
		}
	case "remover":
		if l.ehDono(resto[0]) {
			return errors.New("é o dono, que sempre pode usar: para trocar de dono, use o comando dono")
		}
		texto = "removido"
		if mudou, err = l.remove(resto[0]); err == nil && !mudou {
			return errors.New("essa pessoa não está na lista: confira o ID com o comando lista")
		}
	case "dono":
		texto = "já era o dono"
		if mudou, err = l.trocaDono(resto[0]); mudou {
			texto = "dono trocado; o anterior só continua usando se estiver na lista"
		}
	}
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(saida, texto)
	return err
}

func abrePreparada(pasta string) (*acesso, error) {
	l, err := abreAcesso(pasta)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("não há servidor preparado em %s: use o comando prepara, ou diga a pasta com -dados", pasta)
	}
	return l, err
}

// prepara cria o que falta e nunca troca o que já existe: outra chave mudaria o endereço de todo mundo.
func prepara(pasta, dono string) (*ecdh.PrivateKey, error) {
	if !reID.MatchString(dono) {
		return nil, errors.New("-dono: informe o ID do Discord do dono (17 a 20 números)")
	}
	if err := os.MkdirAll(pasta, 0o700); err != nil {
		return nil, err
	}
	info, err := os.Stat(pasta)
	if err != nil {
		return nil, err
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("outros usuários conseguem entrar na pasta: chmod 700 %s", pasta)
	}
	l, err := abreAcesso(pasta)
	if errors.Is(err, fs.ErrNotExist) {
		err = criaAcesso(pasta, dono)
	} else if err == nil && !l.ehDono(dono) {
		err = errors.New("este servidor já tem outro dono: para trocar, use o comando dono")
	}
	if err != nil {
		return nil, err
	}
	k, err := leChave(pasta)
	if errors.Is(err, fs.ErrNotExist) {
		return novaChave(pasta)
	}
	return k, err
}

func mostraEndereco(saida io.Writer, k *ecdh.PrivateKey, err error) error {
	if err == nil {
		_, err = fmt.Fprintln(saida, escreveEndereco(k.PublicKey()))
	}
	return err
}

func escreveLista(l listaAcesso) string {
	var t strings.Builder
	fmt.Fprintf(&t, "dono: %s\nliberados: %d (até %d)", l.Dono, len(l.Liberados), maxLiberados)
	for _, p := range l.Liberados {
		fmt.Fprintf(&t, "\n  %-20s  %s  %s", p.ID, p.Desde.Format(time.DateOnly), p.Nome)
	}
	return t.String()
}
