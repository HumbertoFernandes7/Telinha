// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// usa manda o "uso" de uma pessoa como o plugin, com uma prova nova.
func (b *bancada) usa(id, nome string) respostaMsg {
	b.t.Helper()
	return b.relay(b.uso(id, nome))
}

func (b *bancada) uso(id, nome string) campos {
	return campos{"v": 1, "op": "uso", "prova": b.nova(cliente{id: id, imp: impAna}), "impressao": impAna, "nome": nome}
}

// dia é o de hoje no relógio do servidor, ou o de tantos dias antes.
func (b *bancada) dia(menos int) string { return dia(b.p.agora().AddDate(0, 0, -menos)) }

// anotadas é o arquivo como ficou: "nome dia", na ordem dele.
func anotadas(t testing.TB, pasta string) (v []string) {
	t.Helper()
	ps, err := lePessoas(filepath.Join(pasta, arquivoPessoas))
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range ps {
		v = append(v, p.Nome+" "+p.Visto)
	}
	return v
}

func textoPessoas(ps ...pessoa) string {
	b, _ := json.Marshal(campos{"v": 1, "pessoas": ps})
	return string(b)
}

// O que fica guardado é o ID, o nome e o dia, e mais nada.
func TestUsoGuarda(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	for _, x := range [][2]string{{idFora, "fulano_1"}, {idDono, "humberto"}, {idAna, " ana\x1b.p\n"}} {
		if r := b.usa(x[0], x[1]); r.Op != "anotado" || r.Motivo != "" {
			t.Errorf("%s: %s %q", x[1], r.Op, r.Motivo)
		}
	}
	bruto, err := os.ReadFile(filepath.Join(b.pasta, arquivoPessoas))
	if err != nil {
		t.Fatal(err)
	}
	quer := fmt.Sprintf(`{"v":1,"pessoas":[{"id":"%s","nome":"humberto","visto":"%[2]s"},{"id":"%[3]s","nome":"ana.p","visto":"%[2]s"},{"id":"%[4]s","nome":"fulano_1","visto":"%[2]s"}]}`,
		idDono, b.dia(0), idAna, idFora)
	var veio, esperado any
	if json.Unmarshal(bruto, &veio) != nil || json.Unmarshal([]byte(quer), &esperado) != nil || fmt.Sprint(veio) != fmt.Sprint(esperado) {
		t.Errorf("guardou\n%s\nesperava\n%s", bruto, quer)
	}
	if b.canais() != 0 || b.p.lista.pode(idFora) {
		t.Error("o uso abriu um canal ou liberou alguém")
	}
	arquivos, _ := os.ReadDir(b.pasta)
	for _, a := range arquivos {
		if !slices.Contains([]string{arquivoAcesso, arquivoChave, arquivoPessoas, ".trava"}, a.Name()) {
			t.Errorf("sobrou o arquivo %s", a.Name())
		}
	}

	// o dono vê todo mundo menos ele, com quem já está liberado no meio
	dono := b.liga(novoCliente(t, idDono))
	r := dono.pede("lista", nil)
	if fmt.Sprint(r.Pessoas) != fmt.Sprintf("[{%s ana.p %s} {%s fulano_1 %[2]s}]", idAna, b.dia(0), idFora) || r.Mais || len(r.Liberados) != 1 {
		t.Errorf("lista: %+v, liberados %+v", r.Pessoas, r.Liberados)
	}
	dono.erra("versao", "", "uso", b.uso(idBia, "bia")) // o canal não serve para isso
	if r = b.liga(novoCliente(t, idAna)).pede("lista", nil); r.Motivo != "soDono" || r.Pessoas != nil {
		t.Errorf("quem não é dono viu %+v", r)
	}
}

func TestUsoRecusado(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	falso := novoDiscord(t, "k1")
	for nome, c := range map[string]struct {
		troca  campos
		motivo string
	}{
		"sem prova":                {campos{"prova": ""}, "semProva"},
		"assinatura falsa":         {campos{"prova": falso.prova(idBia, impAna, nil)}, ""}, // silêncio, como no ligar
		"de outro certificado":     {campos{"impressao": impOutra}, "provaErrada"},
		"sem o certificado":        {campos{"impressao": nil}, "provaErrada"},
		"de outro aplicativo":      {campos{"prova": b.d.prova(idBia, impAna, campos{"aud": "x"})}, "provaErrada"},
		"vencida":                  {campos{"prova": b.d.prova(idBia, impAna, campos{"exp": 1})}, "provaVencida"},
		"relógio atrasado":         {campos{"prova": b.d.prova(idBia, impAna, campos{"iat": 1e12})}, "relogio"},
		"chave desconhecida":       {campos{"prova": discordFalso{falso.k, "k9"}.prova(idBia, impAna, nil)}, "semChaves"},
		"versão do futuro":         {campos{"v": 2}, "versao"},
		"nome que não é texto":     {campos{"nome": 7}, "versao"},
		"sem nome":                 {campos{"nome": nil}, "oferta"},
		"nome só do que não se vê": {campos{"nome": " \x00\u202e\n"}, "oferta"},
	} {
		q := b.uso(idBia, "bia")
		for k, v := range c.troca {
			q[k] = v
		}
		b.anda(time.Minute) // cada um com as recusas inteiras
		if r := b.relay(q); r.Motivo != c.motivo || (r.Op == "erro") != (c.motivo != "") {
			t.Errorf("%s: %s %q, esperava %q", nome, r.Op, r.Motivo, c.motivo)
		}
	}
	if v := anotadas(t, b.pasta); v != nil {
		t.Errorf("anotou quem foi recusado: %v", v)
	}
	b.anda(time.Minute)
	if n := passam(15, func() bool { return b.relay(campos{"v": 1, "op": "uso"}).Op != "" }); n != 10 {
		t.Errorf("respondeu a %d recusas no mesmo minuto", n)
	}
}

// A resposta é a mesma para quem está na lista e para quem não está.
func TestUsoNaoContaQuemEstaNaLista(t *testing.T) {
	t.Parallel()
	falso := novoDiscord(t, "k1")
	quer := append(slices.Repeat([]string{"anotado"}, maxUsosPorDia), "erromuitosPedidos", "", "")
	for _, id := range []string{idBia, idAna, idDono} {
		b := comAcesso(t)
		var v []string
		for range maxUsosPorDia + 1 {
			r := b.usa(id, "x")
			v = append(v, r.Op+r.Motivo)
		}
		for range 2 {
			q := b.uso(id, "x")
			q["prova"] = falso.prova(id, impAna, nil)
			r := b.relay(q)
			v = append(v, r.Op+r.Motivo)
		}
		if !slices.Equal(v, quer) {
			t.Errorf("%s ouve %q", id, v)
		}
	}
}

// Um estranho com o endereço manda 15 provas falsas por segundo, o que a cota de abrir deixa passar, e em nome da Bia: cada pessoa
// é anotada na primeira tentativa, e ela também. Nenhuma outra cota pode vir antes da assinatura, porque ele a gastaria.
func TestAtaqueUsoFalso(t *testing.T) {
	t.Parallel()
	naPraca(t, nil, func(t *testing.T, p *praca) {
		p.p.prova.chaves = com(nil, p.d).chaves
		falsa := p.uso(idBia, "bia")
		falsa["prova"] = novoDiscord(t, "k1").prova(idBia, impAna, nil)
		for i := range 30 * 15 {
			fio, _ := p.fio(falsa)
			if p.p.liga(fmt.Sprint("relay-", i%8), fio) != nil {
				t.Fatal("a prova falsa teve resposta")
			}
			if i%45 == 44 { // a cada 3 s
				if r := p.usa(fmt.Sprintf("4%017d", i), "x"); r.Op != "anotado" {
					t.Errorf("depois de %d falsas: %q %q", i+1, r.Op, r.Motivo)
				}
			}
			time.Sleep(time.Second/15 - respiro)
		}
		if r := p.usa(idBia, "bia"); r.Op != "anotado" {
			t.Errorf("a Bia: %q %q", r.Op, r.Motivo)
		}
	})
}

// A conta RSA do uso espera a mesma vez que a do ligar: duas ao mesmo tempo parariam o vídeo.
func TestUsoUmaContaPorVez(t *testing.T) {
	t.Parallel()
	naPraca(t, nil, func(t *testing.T, p *praca) {
		p.p.prova.chaves = com(nil, p.d).chaves
		falsa := novoDiscord(t, "k1").prova(idBia, impAna, nil)
		inicio := time.Now()
		var todos sync.WaitGroup
		for range 3 {
			for _, q := range []campos{
				{"v": 1, "op": "uso", "prova": falsa, "impressao": impAna, "nome": "x"},
				{"v": 1, "op": "ligar", "prova": falsa, "oferta": "a=fingerprint:sha-256 " + comDoisPontos(impAna) + "\r\n"},
			} {
				fio, _ := p.fio(q)
				todos.Go(func() { p.p.liga("relay-1", fio) })
			}
		}
		todos.Wait()
		if d := time.Since(inicio); d != 6*respiro {
			t.Errorf("6 contas levaram %v, esperava %v", d, 6*respiro)
		}
	})
}

// 149 Discords abrem no mesmo instante, com uma live no ar, e cada um repete o pedido pelos 8 relays como o plugin. Todos são
// anotados, e quem quer ligar logo atrás deles é atendido na primeira tentativa, depois das contas que já estavam na fila.
func TestUsosDeUmaVez(t *testing.T) {
	t.Parallel()
	relays := make([]*relayFalso, 8)
	for i := range relays {
		relays[i] = &relayFalso{trata: func(r *relayFalso, c *aberta, m []byte) {
			if i == 0 || c.topico == "" { // um só confere as respostas: a conta da assinatura, feita no teste, é lenta
				r.normal(c, m)
			}
		}}
	}
	naPraca(t, relays, func(t *testing.T, p *praca) {
		p.p.prova.chaves = com(nil, p.d).chaves
		p.poeLive(&live{})
		topico := p.p.fechadura.Load().topico
		publica := func(q campos) (m []byte, v volta) {
			fio, v := p.fio(q)
			m = p.plugin.publicacao(topico, fio, time.Now())
			for _, r := range relays {
				r.repassa(m)
			}
			return m, v
		}
		var usos [][]byte
		var voltas []volta
		for i := range 149 {
			m, v := publica(p.uso(fmt.Sprintf("4%017d", i), fmt.Sprint("p", i)))
			usos, voltas = append(usos, m), append(voltas, v)
		}
		inicio := time.Now()
		_, v := publica(campos{
			"v": 1, "op": "ligar", "prova": p.nova(cliente{id: idFora, imp: impAna}), "oferta": "a=fingerprint:sha-256 " + comDoisPontos(impAna) + "\r\n",
		})
		for _, espera := range []time.Duration{time.Second, 1500 * time.Millisecond} {
			time.Sleep(espera)
			for _, m := range usos {
				for _, r := range relays {
					r.repassa(m)
				}
			}
		}
		synctest.Wait()
		if vs := relays[0].vieram(v.topico); len(vs) != 1 || vs[0].em.Sub(inicio) > 150*respiro {
			t.Errorf("quem quer ligar: %d respostas, a primeira em %v", len(vs), vs)
		} else if r := v.le(t, doTopico(t, []byte(vs[0].m), v.topico)); r.Motivo != "naoLiberado" {
			t.Errorf("quem quer ligar ouviu %s %q", r.Op, r.Motivo)
		}
		for i, v := range voltas {
			if len(relays[0].vieram(v.topico)) == 0 {
				t.Errorf("a pessoa %d ficou sem resposta", i)
			}
		}
		if n := len(anotadas(t, p.pasta)); n != len(usos) {
			t.Errorf("anotou %d de %d", n, len(usos))
		}
	})
}

// O mesmo pedido chega por vários relays, e muita gente manda ao mesmo tempo, uma delas de dois PCs.
func TestUsosJuntos(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	fio, v := b.fio(b.uso(idAna, "ana"))
	var respostas atomic.Int32
	var todos sync.WaitGroup
	for range 8 {
		todos.Go(func() {
			if m := b.p.liga("relay-1", fio); m != nil {
				respostas.Add(1)
				if r := v.le(t, doTopico(t, m, v.topico)); r.Op != "anotado" {
					t.Errorf("%s %q", r.Op, r.Motivo)
				}
			}
		})
	}
	todos.Wait()
	if respostas.Load() != 1 {
		t.Errorf("8 cópias do mesmo uso: %d respostas", respostas.Load())
	}
	quer := []string{"ana " + b.dia(0)}
	for i := range 20 {
		q, _ := b.fio(b.uso(fmt.Sprintf("3%017d", i/2), fmt.Sprint("p", i/2)))
		todos.Go(func() {
			if b.p.liga(fmt.Sprint("relay-", i%8), q) == nil {
				t.Errorf("o uso %d ficou sem resposta", i)
			}
		})
		if i%2 == 0 {
			quer = append(quer, fmt.Sprint("p", i/2, " ", b.dia(0)))
		}
	}
	todos.Wait()
	if v := anotadas(t, b.pasta); !slices.Equal(v, quer) {
		t.Errorf("ficaram %v\nesperava %v", v, quer)
	}
	b.anda(time.Second)
	if b.p.liga("relay-1", fio) == nil {
		t.Error("a repetição não teve resposta")
	}
}

// Um monte de usos não faz o servidor esquecer um ligar: a cópia velha dele, que qualquer um guarda ao passar pelo relay,
// ocuparia o lugar de quem ligou.
func TestUsosNaoEsquecemLigar(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	c := novoCliente(t, idAna)
	fio, _ := b.fio(campos{"v": 1, "op": "ligar", "prova": b.nova(c), "oferta": ofertaCompleta(t, c.ponta(t, nomeCanal).pc)})
	if b.p.liga("relay-1", fio) == nil {
		t.Fatal("não ligou")
	}
	b.p.fechaOs(func(*canal) bool { return true }) // a Ana saiu
	usos := 0
	for i := range maxGuardadas + 10 {
		uso, _ := b.fio(campos{"v": 1, "op": "uso"})
		b.p.liga(fmt.Sprint("relay-", i%8), uso)
		b.anda(time.Second / 15) // o que a cota de abrir deixa passar
		if _, chave, _ := b.p.fechadura.Load().filtra(uso); b.p.usos.de[chave] != nil {
			usos++
		}
	}
	if b.p.liga("relay-1", fio); b.canais() != 0 {
		t.Error("a cópia velha do ligar abriu uma conexão")
	}
	if usos != maxGuardadas+10 || len(b.p.usos.de) != maxGuardadas || len(b.p.guardadas.de) != 1 {
		t.Errorf("abriu %d usos: lembra de %d, e de %d ligar", usos, len(b.p.usos.de), len(b.p.guardadas.de))
	}
}

// A lista inteira, em mensagens que cabem num canal de verdade: o Pion recusa mandar mais de 64 KB a quem não diz aceitar.
func TestListaEmPartes(t *testing.T) {
	t.Parallel()
	for nome, caso := range map[string]struct {
		liberado, pessoa string
		partes           int
	}{
		"nomes do tamanho máximo do Discord": {strings.Repeat("M", 32), strings.Repeat("m", 32), 2},
		"o pior caso":                        {strings.Repeat("😀", maxNome), strings.Repeat("m", 32), 4},
		"nomes que o JSON aumenta":           {strings.Repeat("<", maxNome), strings.Repeat("😀", 32), 12},
	} {
		t.Run(nome, func(t *testing.T) {
			t.Parallel()
			b := comAcesso(t)
			l := listaAcesso{V: 1, Dono: idDono}
			for i := range maxLiberados {
				l.Liberados = append(l.Liberados, liberado{fmt.Sprintf("1%019d", i), caso.liberado, time.Now().UTC().Truncate(time.Second)})
			}
			texto, _ := json.Marshal(l)
			poeArquivo(t, b.pasta, arquivoAcesso, string(texto))
			if err := b.p.lista.rele(); err != nil {
				t.Fatal(err)
			}
			// de 17 a 20 números: a ordem é a dos números, e não a das letras
			quer, hoje := []pessoa(nil), b.dia(0)
			for i := range 1200 {
				quer = append(quer, pessoa{fmt.Sprintf("%d%0*d", 9-i/300, 16+i/300, i), caso.pessoa, b.dia(i % 7)})
			}
			ps := append([]pessoa{{idDono, "humberto", hoje}}, quer...)
			poeArquivo(t, b.pasta, arquivoPessoas, textoPessoas(ps...))

			dono := b.liga(novoCliente(t, idDono))
			var veio []pessoa
			partes, depois, mais := 0, "", true
			for ; mais && partes < 20; partes++ {
				b.anda(time.Second)
				r := dono.pede("lista", campos{"depois": depois})
				if len(r.Liberados) != maxLiberados || r.Liberados[99].Nome != caso.liberado || len(r.Pessoas) == 0 {
					t.Fatalf("parte %d: %d liberados e %d pessoas", partes, len(r.Liberados), len(r.Pessoas))
				}
				m, _ := json.Marshal(b.p.responde(&canal{titular: titular{conta: idDono}}, fmt.Appendf(nil, `{"v":1,"n":-9223372036854775808,"op":"lista","depois":"%s"}`, depois)))
				if len(m) > maxPeloCanal || r.Mais && len(m) < maxPeloCanal-400 || r.Mais != strings.Contains(string(m), `"mais":true`) {
					t.Errorf("parte %d: %d bytes, mais %v", partes, len(m), r.Mais)
				}
				veio, mais, depois = append(veio, r.Pessoas...), r.Mais, r.Pessoas[len(r.Pessoas)-1].ID

				if partes == 0 { // no meio do caminho, a última desta parte sai do arquivo, e uma do fim usa o Telinha
					ps = slices.DeleteFunc(ps, func(p pessoa) bool { return p.ID == depois })
					ps[len(ps)-1].Visto, quer[len(quer)-1].Visto = hoje, hoje
					poeArquivo(t, b.pasta, arquivoPessoas, textoPessoas(ps...))
				}
			}
			if !slices.Equal(veio, quer) {
				t.Errorf("vieram %d pessoas, ou fora de ordem", len(veio))
			}
			if partes != caso.partes {
				t.Errorf("vieram em %d partes", partes)
			}
			if r := dono.pede("lista", campos{"depois": quer[len(quer)-1].ID}); r.Op != "lista" || r.Pessoas == nil || len(r.Pessoas) != 0 || r.Mais {
				t.Errorf("depois da última: %s, %d pessoas, mais %v", r.Op, len(r.Pessoas), r.Mais)
			}
			dono.erra("oferta", "", "lista", campos{"depois": "humberto"})
		})
	}
}

// ---- o arquivo

// comPessoas devolve a lista com um relógio que o teste acerta, e quantas vezes ela gravou.
func comPessoas(t *testing.T, ps ...pessoa) (pasta string, g *pessoas, agora *time.Time, gravou *int) {
	t.Helper()
	pasta, agora, gravou = t.TempDir(), new(time.Time), new(int)
	*agora = time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	if len(ps) > 0 {
		poeArquivo(t, pasta, arquivoPessoas, textoPessoas(ps...))
	}
	s := sincroniza
	t.Cleanup(func() { sincroniza = s })
	sincroniza = func(f *os.File) error { *gravou++; return s(f) }
	return pasta, abrePessoas(pasta, func() time.Time { return *agora }), agora, gravou
}

func TestPessoasAnota(t *testing.T) {
	pasta, g, agora, gravou := comPessoas(t)
	passo := func(oque, id, nome string, vezes int, quer ...string) {
		t.Helper()
		*gravou = 0
		if err := g.anota(id, nome); err != nil {
			t.Fatal(oque, err)
		}
		if v := anotadas(t, pasta); !slices.Equal(v, quer) || *gravou != vezes {
			t.Errorf("%s: %q em %d gravações, esperava %q em %d", oque, v, *gravou, quer, vezes)
		}
	}
	passo("pessoa nova", idAna, "ana", 1, "ana 2027-01-10")
	passo("de novo no mesmo dia", idAna, "ana", 0, "ana 2027-01-10")
	passo("nome novo", idAna, "ana.p", 1, "ana.p 2027-01-10")
	passo("outra pessoa com o mesmo nome", idBia, "ana.p", 1, "ana.p 2027-01-10", "ana.p 2027-01-10")
	// o dia é o de Brasília, qualquer que seja o fuso do aparelho
	*agora = time.Date(2027, 1, 11, 2, 59, 59, 0, time.UTC)
	passo("23:59 em Brasília", idAna, "ana.p", 0, "ana.p 2027-01-10", "ana.p 2027-01-10")
	*agora = time.Date(2027, 1, 11, 12, 0, 0, 0, time.FixedZone("", 9*3600))
	passo("meia-noite em Brasília", idAna, "ana.p", 1, "ana.p 2027-01-11", "ana.p 2027-01-10")
	passo("dia novo, de novo", idAna, "ana.p", 0, "ana.p 2027-01-11", "ana.p 2027-01-10")
}

// Uma conta só, repetindo o uso ou trocando de nome o dia todo: passou do limite, o arquivo não é nem lido. As outras não
// sentem, e no dia seguinte ela volta a ser anotada.
func TestPessoasLimitePorDia(t *testing.T) {
	pasta, g, agora, gravou := comPessoas(t)
	leu, l := 0, leArquivo
	t.Cleanup(func() { leArquivo = l })
	leArquivo = func(nome string) ([]byte, error) { leu++; return l(nome) }
	passo := func(oque string, mexeu bool, quer error, id, nome string) {
		t.Helper()
		leu, *gravou = 0, 0
		if err := g.anota(id, nome); !errors.Is(err, quer) || (leu > 0) != mexeu || (*gravou > 0) != (mexeu && quer == nil) {
			t.Errorf("%s: %v, leu %d vezes e gravou %d", oque, err, leu, *gravou)
		}
	}
	for range 2 {
		for i := range maxUsosPorDia {
			passo("trocando de nome", true, nil, idAna, fmt.Sprint("ana", i))
		}
		passo("nome novo, passado o limite", false, errMuitos, idAna, "ana")
		passo("o mesmo nome, passado o limite", false, errMuitos, idAna, fmt.Sprint("ana", maxUsosPorDia-1))
		passo("outra pessoa", true, nil, idBia, "bia")
		*agora = agora.AddDate(0, 0, 1)
	}
	if v := anotadas(t, pasta); !slices.Equal(v, []string{"ana4 2027-01-11", "bia 2027-01-11"}) {
		t.Errorf("no arquivo: %v", v)
	}
	// com o disco cheio também: cada tentativa escreve o arquivo inteiro para nada
	falha := errors.New("disco cheio")
	sincroniza = func(*os.File) error { return falha }
	for range maxUsosPorDia {
		passo("sem disco", true, falha, idAna, "ana")
	}
	passo("sem disco, passado o limite", false, errMuitos, idAna, "ana")
}

// Ninguém sai por tempo: nem da tela, nem do arquivo.
func TestPessoasSemPrazo(t *testing.T) {
	pasta, g, agora, _ := comPessoas(t, pessoa{idAna, "ana", "2024-01-10"}, pessoa{idBia, "bia", "2026-10-11"})
	for i, quer := range [][]string{
		{"novo 2027-01-10", "bia 2026-10-11", "ana 2024-01-10"},
		{"novo 2027-01-11", "bia 2026-10-11", "ana 2024-01-10"},
		{"novo 2028-01-11", "bia 2026-10-11", "ana 2024-01-10"},
	} {
		*agora = agora.AddDate(i/2, 0, i%2)
		if err := g.anota(idFora, "novo"); err != nil {
			t.Fatal(err)
		}
		var tela []string
		for _, p := range g.lista() {
			tela = append(tela, p.Nome+" "+p.Visto)
		}
		if v := anotadas(t, pasta); !slices.Equal(v, quer) || !slices.Equal(tela, quer) {
			t.Errorf("no arquivo %v, na tela %v, esperava %v", v, tela, quer)
		}
	}
}

// O relógio esteve adiantado e voltou: o dia que não chegou vira hoje.
func TestPessoasRelogioVolta(t *testing.T) {
	pasta, g, _, _ := comPessoas(t, pessoa{idAna, "ana", "2027-01-16"}, pessoa{idBia, "bia", "2099-12-31"}, pessoa{idFora, "fora", "2027-01-09"})
	if v := fmt.Sprint(g.lista()); strings.Count(v, "2027-01-10") != 2 {
		t.Errorf("mostra um dia que não chegou: %v", v)
	}
	if err := g.anota(idAna, "ana"); err != nil {
		t.Fatal(err)
	}
	if v := anotadas(t, pasta); !slices.Equal(v, []string{"ana 2027-01-10", "bia 2027-01-10", "fora 2027-01-09"}) {
		t.Errorf("no arquivo: %v", v)
	}
}

// Cheio, quem é novo não entra e ninguém sai: o que está ali é o histórico.
func TestPessoasCheio(t *testing.T) {
	var saida bytes.Buffer
	antes := log.Writer()
	log.SetOutput(&saida)
	t.Cleanup(func() { log.SetOutput(antes) })
	b := comAcesso(t)
	var ps []pessoa
	for i := range maxPessoas {
		ps = append(ps, pessoa{fmt.Sprintf("2%017d", i), fmt.Sprint("p", i), "2024-01-10"})
	}
	poeArquivo(t, b.pasta, arquivoPessoas, textoPessoas(ps[1:]...))
	espera := func(oque, id, nome, op, motivo string, quantas, linhas int) {
		t.Helper()
		if r := b.usa(id, nome); r.Op != op || r.Motivo != motivo {
			t.Errorf("%s: %s %q", oque, r.Op, r.Motivo)
		}
		v := anotadas(t, b.pasta)
		if len(v) != quantas || slices.Contains(v, nome+" "+b.dia(0)) != (op == "anotado") {
			t.Errorf("%s: %d pessoas, ou a pessoa errada", oque, len(v))
		}
		if n := strings.Count(saida.String(), "quem é novo não entra mais"); n != linhas {
			t.Errorf("%s: %d linhas no log, esperava %d", oque, n, linhas)
		}
	}
	espera("a última que cabe", idAna, "ana", "anotado", "", maxPessoas, 0)
	espera("a seguinte", idBia, "bia", "erro", "naoGravou", maxPessoas, 1)
	espera("outra no mesmo dia", idFora, "fora", "erro", "naoGravou", maxPessoas, 1)
	espera("quem já está", ps[7].ID, "novo7", "anotado", "", maxPessoas, 1)
	// passou do limite por edição à mão: também não sai ninguém
	poeArquivo(t, b.pasta, arquivoPessoas, textoPessoas(append(ps, pessoa{idAna, "ana", "2024-01-10"})...))
	espera("quem já está, com gente a mais", ps[8].ID, "novo8", "anotado", "", maxPessoas+1, 1)
	b.anda(24 * time.Hour)
	espera("no dia seguinte", idBia, "bia", "erro", "naoGravou", maxPessoas+1, 2)
	if log.SetOutput(antes); strings.Contains(saida.String(), "recusado") || strings.Contains(saida.String(), idBia) {
		t.Errorf("no log:\n%s", saida.String())
	}
}

// A troca do arquivo fica parada no meio, como num disco lento: a tela do dono abre com o que havia antes.
func TestListaNaoEsperaGravar(t *testing.T) {
	antes := pessoa{idAna, "ana", "2027-01-09"}
	pasta, g, _, _ := comPessoas(t, antes)
	r := renomeia
	t.Cleanup(func() { renomeia = r })
	parado, segue, gravou := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	renomeia = func(de, para string) error { close(parado); <-segue; return r(de, para) }
	go func() { gravou <- g.anota(idBia, "bia") }()
	<-parado
	veio := make(chan []pessoa, 1)
	go func() { veio <- g.lista() }()
	select {
	case v := <-veio:
		if !slices.Equal(v, []pessoa{antes}) {
			t.Errorf("no meio da gravação: %v", v)
		}
	case <-time.After(30 * time.Second): // só chega aqui com defeito: a CI às vezes para por vários segundos
		t.Error("a lista esperou a gravação")
	}
	close(segue)
	if err := <-gravou; err != nil || !slices.Equal(anotadas(t, pasta), []string{"bia 2027-01-10", "ana 2027-01-09"}) {
		t.Errorf("no fim: %v %v", err, anotadas(t, pasta))
	}
}

// A lista leu o arquivo ruim, e antes de ela fazer alguma coisa um uso já o pôs de lado e gravou um bom. Na segunda leitura ela
// está com a trava: sem isso, outro uso entraria ali, e quem sairia da frente era o bom.
func TestListaNaoTiraOBom(t *testing.T) {
	pasta, g, _, _ := comPessoas(t)
	poeArquivo(t, pasta, arquivoPessoas, "x")
	l := leArquivo
	t.Cleanup(func() { leArquivo = l })
	leArquivo = func(nome string) ([]byte, error) {
		leArquivo = l
		b, err := l(nome)
		if !g.mu.TryLock() {
			t.Fatal("a lista lê com a trava na mão")
		}
		g.mu.Unlock()
		if err := g.anota(idBia, "bia"); err != nil {
			t.Error(err)
		}
		leArquivo = func(nome string) ([]byte, error) {
			leArquivo = l
			if g.mu.TryLock() {
				g.mu.Unlock()
				t.Error("a lista põe o arquivo ruim de lado sem a trava")
			}
			return l(nome)
		}
		return b, err
	}
	if v := g.lista(); !slices.Equal(v, []pessoa{{idBia, "bia", "2027-01-10"}}) || !slices.Equal(anotadas(t, pasta), []string{"bia 2027-01-10"}) {
		t.Errorf("a lista ficou %v, e o arquivo %v", v, anotadas(t, pasta))
	}
}

// Cada arquivo ruim fica guardado: num deles está o histórico, e o seguinte pode não ter nada.
func TestPessoasGuardaTodosOsRuins(t *testing.T) {
	pasta, g, _, _ := comPessoas(t)
	ruins := map[string]string{".ruim": textoPessoas(pessoa{idAna, "ana", "2024-01-10"}) + ",", ".ruim2": "{", ".ruim3": "}"}
	for _, fim := range []string{".ruim", ".ruim2", ".ruim3"} {
		poeArquivo(t, pasta, arquivoPessoas, ruins[fim])
		if err := g.anota(idBia, "bia"); err != nil {
			t.Fatal(err)
		}
	}
	for fim, quer := range ruins {
		if b, err := os.ReadFile(g.arquivo + fim); string(b) != quer {
			t.Errorf("%s guardou %q (%v)", fim, b, err)
		}
	}
}

// O servidor morreu no meio de uma gravação: o temporário, com nomes dentro, sai ao ligar de novo.
func TestPessoasApagaTemporarios(t *testing.T) {
	antes := pessoa{idAna, "ana", "2027-01-09"}
	pasta, g, _, _ := comPessoas(t, antes)
	ficam := []string{".acesso.json-1", ".trava", arquivoPessoas, arquivoPessoas + ".ruim"}
	for _, nome := range ficam {
		if nome != arquivoPessoas {
			poeArquivo(t, pasta, nome, "x")
		}
	}
	nomes := func() (v []string) {
		arquivos, _ := os.ReadDir(pasta)
		for _, a := range arquivos {
			v = append(v, a.Name())
		}
		return v
	}
	s := sincroniza
	for range 2 {
		func() {
			defer func() { _ = recover() }()
			sincroniza = func(f *os.File) error { _ = f.Close(); panic("morreu") }
			_ = g.anota(idBia, "bia")
		}()
	}
	sincroniza = s
	if v := nomes(); len(v) != len(ficam)+2 {
		t.Fatalf("a queda deixou %v", v)
	}
	if g = abrePessoas(pasta, g.agora); !slices.Equal(nomes(), ficam) || !slices.Equal(g.lista(), []pessoa{antes}) {
		t.Errorf("ficaram %v, com %v", nomes(), g.lista())
	}
}

// Arquivo estragado é posto de lado, e nem ele impede o servidor de ligar.
func TestPessoasArquivoRuim(t *testing.T) {
	boa := textoPessoas(pessoa{idAna, "ana", "2027-01-09"})
	ruins := map[string]string{
		"vazio": "", "lixo": "\x00\xffx", "null": "null", "objeto vazio": "{}", "lista no lugar": "[]", "cortado no meio": boa[:len(boa)-9],
		"versão do futuro": strings.Replace(boa, `"v":1`, `"v":2`, 1), "sobra depois do fim": boa + "x", "duas": boa + boa,
		"campo com nome errado": strings.Replace(boa, `"pessoas"`, `"pessoa"`, 1), "ID no lugar do campo": strings.Replace(boa, `"id"`, `"`+idAna+`"`, 1),
		"ID errado": strings.Replace(boa, idAna, "ana", 1), "ID número": strings.Replace(boa, `"`+idAna+`"`, idAna, 1),
		"repetida": textoPessoas(pessoa{idAna, "ana", "2027-01-09"}, pessoa{idAna, "b", "2027-01-08"}),
		"sem dia":  strings.Replace(boa, "2027-01-09", "", 1), "dia que não existe": strings.Replace(boa, "01-09", "02-30", 1),
		"dia com hora": strings.Replace(boa, "01-09", "01-09T10:00:00Z", 1), "com BOM": "\ufeff" + boa,
	}
	for nome, ruim := range ruins {
		pasta, g, _, _ := comPessoas(t)
		for i, vez := range []string{"ao ligar", "já ligado"} {
			poeArquivo(t, pasta, arquivoPessoas, ruim)
			if vez == "ao ligar" {
				g = abrePessoas(pasta, g.agora)
				if _, err := os.Stat(g.arquivo); err == nil {
					t.Errorf("%s: não foi posto de lado ao ligar", nome)
				}
			} else if v := g.lista(); v == nil || len(v) != 0 {
				t.Errorf("%s: a lista ficou %v", nome, v)
			}
			if b, err := os.ReadFile(g.arquivo + []string{".ruim", ".ruim2"}[i]); err != nil || string(b) != ruim {
				t.Errorf("%s, %s: guardou %q (%v)", nome, vez, b, err)
			}
			if err := g.anota(idBia, "bia"); err != nil || !slices.Equal(anotadas(t, pasta), []string{"bia 2027-01-10"}) {
				t.Errorf("%s, %s: depois dele, %v %v", nome, vez, anotadas(t, pasta), err)
			}
		}
	}
	// nome estranho não estraga o resto: é limpo, e o que veio antes dele continua
	_, g, _, _ := comPessoas(t, pessoa{idAna, "a\x1b[31mna\n" + strings.Repeat("x", 99), "2027-01-09"}, pessoa{idBia, "", "2027-01-08"})
	if v := g.lista(); len(v) != 2 || v[0].Nome != "a[31mna"+strings.Repeat("x", 25) || v[1].Nome != "" {
		t.Errorf("nomes editados à mão: %+v", v)
	}
}

func TestPessoasNaoGrava(t *testing.T) {
	falha := errors.New("disco cheio")
	s, r := sincroniza, renomeia
	t.Cleanup(func() { sincroniza, renomeia = s, r })
	boa := textoPessoas(pessoa{idAna, "ana", "2027-01-09"})
	for nome, estraga := range map[string]func(){
		"no fsync":         func() { sincroniza = func(f *os.File) error { _ = f.Truncate(1); return falha } },
		"na troca de nome": func() { renomeia = func(string, string) error { return falha } },
	} {
		pasta, g, _, _ := comPessoas(t, pessoa{idAna, "ana", "2027-01-09"})
		estraga()
		for range 2 {
			if err := g.anota(idBia, "bia"); !errors.Is(err, errNaoGravou) || !errors.Is(err, falha) {
				t.Errorf("%s: %v", nome, err)
			}
		}
		if b, _ := os.ReadFile(g.arquivo); string(b) != boa {
			t.Errorf("%s: o arquivo ficou %q", nome, b)
		}
		if f, _ := filepath.Glob(filepath.Join(pasta, ".*")); len(f) != 0 {
			t.Errorf("%s: sobrou %v", nome, f)
		}
		sincroniza, renomeia = s, r
		if err := g.anota(idBia, "bia"); err != nil || len(g.lista()) == 0 {
			t.Errorf("%s: com o disco bom de novo: %v", nome, err)
		}
	}
	// sem conseguir pôr o arquivo ruim de lado, ele não é coberto
	pasta, g, _, _ := comPessoas(t)
	poeArquivo(t, pasta, arquivoPessoas, "x")
	renomeia = func(de, para string) error {
		if strings.HasSuffix(para, ".ruim") {
			return falha
		}
		return r(de, para)
	}
	if err := g.anota(idBia, "bia"); !errors.Is(err, errNaoGravou) || len(g.lista()) != 0 {
		t.Error("sem conseguir guardar o ruim:", err)
	}
	if b, _ := os.ReadFile(g.arquivo); string(b) != "x" {
		t.Errorf("cobriu o arquivo ruim: %q", b)
	}
	// no lugar do arquivo há o que nem se lê
	pasta = t.TempDir()
	if err := os.Mkdir(filepath.Join(pasta, arquivoPessoas), 0o700); err != nil {
		t.Fatal(err)
	}
	g = abrePessoas(pasta, time.Now)
	if err := g.anota(idAna, "ana"); !errors.Is(err, errNaoGravou) || len(g.lista()) != 0 {
		t.Error("com uma pasta no lugar do arquivo:", err)
	}
}

// Disco cheio ou pasta só de leitura: a pessoa não é anotada, e o resto do servidor não sente.
func TestUsoSemDisco(t *testing.T) {
	b := comAcesso(t)
	if r := b.usa(idBia, "bia"); r.Op != "anotado" {
		t.Fatal(r.Op, r.Motivo)
	}
	s := sincroniza
	t.Cleanup(func() { sincroniza = s })
	sincroniza = func(*os.File) error { return errors.New("disco cheio") }
	ana := b.liga(novoCliente(t, idAna))
	f := b.transmite(t, ana)
	bia := entraPelo(t, ana, "bia", idBia)
	if r := b.usa(idFora, "fora"); r.Op != "erro" || r.Motivo != "naoGravou" {
		t.Errorf("sem disco: %s %q", r.Op, r.Motivo)
	}
	dono := b.liga(novoCliente(t, idDono))
	if r := dono.pede("lista", nil); len(r.Pessoas) != 1 || len(r.Liberados) != 1 {
		t.Errorf("lista sem disco: %+v", r)
	}
	vendo(t, bia)
	confere(t, bia, f.programa)
}

// O servidor liga com o arquivo estragado, e a lista de quem pode transmitir não muda por causa dele.
func TestServidorLigaComPessoasRuim(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	poeArquivo(t, b.pasta, arquivoPessoas, "{")
	p, err := abrePortaria(b.s, b.pasta, time.Now)
	if err != nil || !p.lista.pode(idAna) || p.lista.pode(idFora) {
		t.Fatal("não ligou:", err)
	}
	if t1, _ := os.ReadFile(filepath.Join(b.pasta, arquivoPessoas+".ruim")); string(t1) != "{" {
		t.Errorf("guardou %q", t1)
	}
}

func TestComandoListaMostraQuemUsa(t *testing.T) {
	t.Parallel()
	pasta := t.TempDir()
	poeArquivo(t, pasta, arquivoAcesso, listaBoa)
	lista := func() string {
		t.Helper()
		var saida strings.Builder
		if err := comando([]string{"lista", "-dados", pasta}, &saida, usuarioComum); err != nil {
			t.Fatal(err)
		}
		return saida.String()
	}
	so, hoje := lista(), dia(time.Now())
	dono := pessoa{idDono, "humberto", hoje}
	if poeArquivo(t, pasta, arquivoPessoas, textoPessoas(dono)); lista() != so {
		t.Errorf("sem ninguém a mostrar: %q", lista())
	}
	// quem usou por último vem primeiro
	poeArquivo(t, pasta, arquivoPessoas, textoPessoas(dono, pessoa{idBia, "bia", "2024-01-10"}, pessoa{idAna, "ana", hoje}))
	quer := fmt.Sprintf("%susam o Telinha: 2 (até 20000)\n  %s    %s  ana\n  %s    2024-01-10  bia\n", so, idAna, hoje, idBia)
	if v := lista(); v != quer {
		t.Errorf("veio\n%s\nesperava\n%s", v, quer)
	}
	// o terminal só lê: com defeito, mostra o resto e deixa o arquivo como está
	poeArquivo(t, pasta, arquivoPessoas, "x")
	if v := lista(); v != so+"usam o Telinha: pessoas.json com defeito\n" {
		t.Errorf("com defeito: %q", v)
	}
	if b, _ := os.ReadFile(filepath.Join(pasta, arquivoPessoas)); string(b) != "x" {
		t.Errorf("mexeu no arquivo: %q", b)
	}
}

// Com o relógio daqui um ano adiantado, a prova não passa: ninguém é anotado no dia errado.
func TestUsoRelogioAdiantado(t *testing.T) {
	t.Parallel()
	b := comAcesso(t)
	b.usa(idBia, "bia")
	hoje := b.dia(0)
	b.anda(365 * 24 * time.Hour)
	if r := b.usa(idAna, "ana"); r.Motivo != "provaVencida" {
		t.Errorf("%s %q", r.Op, r.Motivo)
	}
	if v := anotadas(t, b.pasta); !slices.Equal(v, []string{"bia " + hoje}) {
		t.Errorf("no arquivo: %v", v)
	}
}

// Nem ID nem nome, aconteça o que acontecer.
func TestUsoForaDoLog(t *testing.T) {
	var saida bytes.Buffer
	antes, s := log.Writer(), sincroniza
	log.SetOutput(&saida)
	t.Cleanup(func() { log.SetOutput(antes); sincroniza = s })
	b := comAcesso(t)
	b.usa(idBia, "fulana_bia")
	b.relay(b.uso(idBia, ""))
	q := b.uso(idBia, "fulana_bia")
	q["impressao"] = impOutra
	b.relay(q)
	poeArquivo(t, b.pasta, arquivoPessoas, `{"v":1,"pessoas":[{"`+idBia+`":"fulana_bia"}]}`)
	b.usa(idBia, "fulana_bia")
	sincroniza = func(*os.File) error { return errors.New("disco cheio") }
	b.usa(idFora, "fulana_fora")
	log.SetOutput(antes)
	texto := saida.String()
	for _, tem := range []string{"uso recusado: sem nome", "uso recusado: a prova", "pessoas.json.ruim", "disco cheio"} {
		if !strings.Contains(texto, tem) {
			t.Errorf("o log não diz %q:\n%s", tem, texto)
		}
	}
	for _, nao := range []string{idBia, idFora, idDono, "fulana", impAna, impOutra} {
		if strings.Contains(texto, nao) {
			t.Errorf("o log diz %q:\n%s", nao, texto)
		}
	}
}
