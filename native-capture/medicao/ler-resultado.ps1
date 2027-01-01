# ler-resultado.ps1 - cruza a linha do tempo do medir-captura.ps1 com o log do proprio LoL (so leitura).
# O LoL grava em netstats.csv, a cada 10 s, o tempo medio de quadro (game.frametime_average, em segundos).
# A hora zero vem da primeira linha do r3dlog.txt ("Logging started at ...").

param(
    [string]$Resultados = (Join-Path $PSScriptRoot 'resultados'),
    [string]$LogsLol = 'C:\Riot Games\League of Legends\Logs\GameLogs',
    [int]$CortaInicio = 15,
    [int]$CortaFim = 10
)

$ErrorActionPreference = 'Stop'
$inv = [Globalization.CultureInfo]::InvariantCulture
$casos = @(Import-Csv (Join-Path $Resultados 'linha-do-tempo.csv'))
if (-not $casos.Count) { throw 'linha-do-tempo.csv vazio' }
$primeiro = ($casos | ForEach-Object { [datetime]::Parse($_.inicio, $inv) } | Sort-Object)[0]

# trechos de 10 s de todas as partidas que tocam o periodo
$trechos = New-Object System.Collections.ArrayList
foreach ($d in (Get-ChildItem $LogsLol -Directory | Where-Object { $_.LastWriteTime -ge $primeiro.AddHours(-3) })) {
    $r3d = Get-ChildItem $d.FullName -Filter '*_r3dlog.txt' | Select-Object -First 1
    $net = Get-ChildItem $d.FullName -Filter '*_netstats.csv' | Select-Object -First 1
    if (-not $r3d -or -not $net) { continue }
    $l0 = Get-Content $r3d.FullName -TotalCount 1
    if ($l0 -notmatch 'started at (\S+)') { continue }
    $hora = [datetime]::Parse($Matches[1], $inv)
    foreach ($r in (Import-Csv $net.FullName)) {
        $dur = 0.0; $ft = 0.0
        if (-not [double]::TryParse($r.'stats.duration', [Globalization.NumberStyles]::Float, $inv, [ref]$dur)) { continue }
        if (-not [double]::TryParse($r.'game.frametime_average', [Globalization.NumberStyles]::Float, $inv, [ref]$ft)) { continue }
        if ($dur -gt 60 -or $ft -le 0) { continue }     # a ultima linha e o total da partida
        $fim = $hora.AddSeconds($dur)
        [void]$trechos.Add([pscustomobject]@{ ini = $hora; fim = $fim; ms = $ft * 1000 })
        $hora = $fim
    }
}

$linhas = foreach ($c in $casos) {
    $a = [datetime]::Parse($c.inicio, $inv).AddSeconds($CortaInicio)
    $b = [datetime]::Parse($c.fim, $inv).AddSeconds(-$CortaFim)
    $t = @($trechos | Where-Object { $_.ini -ge $a -and $_.fim -le $b })
    $ms = $null; $fps = $null; $pior = $null
    if ($t.Count) {
        $m = $t | Measure-Object ms -Average -Maximum
        $ms = [math]::Round($m.Average, 3)
        $fps = [math]::Round(1000 / $m.Average, 1)
        $pior = [math]::Round(1000 / $m.Maximum, 1)
    }
    [pscustomobject]@{
        Caso = $c.caso; Inicio = $c.inicio.Substring(11, 8); Trechos = $t.Count
        'ms por quadro' = $ms; FPS = $fps; 'FPS do pior trecho' = $pior
        'CPU do PC %' = $c.cpu_pc; 'Placa (%)' = $c.placa
    }
}
$linhas | Format-Table -AutoSize -Wrap | Out-String -Width 220 | Write-Host

$grupos = $linhas | Where-Object { $_.'ms por quadro' } | Group-Object Caso
$base = ($grupos | Where-Object Name -eq 'nada')
if (-not $base) { Write-Host 'Sem o caso "nada" nao da para calcular a diferenca.'; return }
$msBase = ($base.Group | Measure-Object 'ms por quadro' -Average).Average
$ruido = 0.0
foreach ($g in $grupos) {
    $m = $g.Group | Measure-Object 'ms por quadro' -Maximum -Minimum
    if ($g.Count -gt 1) { $ruido = [math]::Max($ruido, $m.Maximum - $m.Minimum) }
}
$resumo = foreach ($g in $grupos) {
    $ms = ($g.Group | Measure-Object 'ms por quadro' -Average).Average
    $dif = $ms - $msBase
    if ($g.Name -eq 'nada') { $conclusao = 'base' }
    elseif ($ruido -eq 0) { $conclusao = 'sem repeticao: nao da para separar do ruido' }
    elseif ([math]::Abs($dif) -gt 2 * $ruido) { $conclusao = 'diferenca real' }
    else { $conclusao = 'dentro do ruido' }
    [pscustomobject]@{
        Caso = $g.Name; Vezes = $g.Count; FPS = [math]::Round(1000 / $ms, 1)
        'FPS perdido' = [math]::Round(1000 / $msBase - 1000 / $ms, 1); 'ms a mais' = [math]::Round($dif, 3)
        Conclusao = $conclusao
    }
}
Write-Host ('Ruido (diferenca entre repeticoes do mesmo caso): {0:N3} ms. So vale diferenca maior que o dobro disso.' -f $ruido)
$resumo | Format-Table -AutoSize | Out-String -Width 200 | Write-Host
