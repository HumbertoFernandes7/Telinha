# medir.ps1 - peso e ritmo do telinha-live (ou do FFmpeg, para comparar) gravando a janela de teste, uma tela ou o jogo.
# USA A PLACA DE VIDEO. Antes: native-capture\build.cmd --test. Para medir o atraso da janela ate o video pronto, atraso.mjs.
#
#   medir.ps1 -Nome base                                                    janela de teste 1080p quase toda fora da tela
#   medir.ps1 -Nome mexe -Janela '--size 1920x1080 --resize' -Saida r.h265   janela mudando de tamanho
#   medir.ps1 -Nome parada -Janela '--size 1920x1080 --fps 240 --pause-at 3' -Saida p.h265
#   medir.ps1 -Nome cheia -Kbps 12000 -Segundos 60 -Janela '--size 1920x1080 --pos 200,100 --fps 240 --carga 8'   placa cheia
#   medir.ps1 -Nome ffmpeg -Alvo ffmpeg -Preset p1                          o mesmo, pelo FFmpeg (BGRA direto no NVENC)
#   medir.ps1 -Nome tela -Fonte screen:0 -Altura 1440 -Janela '--size 1280x720 --pos 100,100'
#   medir.ps1 -Nome jogo -Fonte jogo -Segundos 120                          a janela do LoL (so no Modo Treino)
#
# O analisa.py so le o topo da janela se ela tiver o tamanho do quadro (1920x1080 com -Altura 1080): menor, ela sai ampliada.
# Imprime processador, memoria, uso da placa por motor e as linhas ready, size, error e end do programa.
param(
    [string]$Nome = 'medida', [ValidateSet('live','ffmpeg')][string]$Alvo = 'live', [string]$Fonte = 'janela',
    [ValidateSet(720,1080,1440)][int]$Altura = 1080, [int]$Kbps = 15000, [int]$Segundos = 20,
    [string]$Janela = '--size 1920x1080 --pos 4472,194', [string]$Extra = '', [string]$Preset = 'p1', [string]$Saida = ''
)
$ErrorActionPreference = 'Stop'
$inv = [Globalization.CultureInfo]::InvariantCulture
$bin = Join-Path $PSScriptRoot '..\bin'
$jogo = Get-Process 'League of Legends' -ErrorAction SilentlyContinue
if ($Fonte -eq 'jogo') { if (-not $jogo) { throw 'o jogo nao esta aberto' } } elseif ($jogo) { throw 'LoL aberto: parei' }

function Start-Mudo([string]$exe, [string]$argumentos) {
    $i = New-Object Diagnostics.ProcessStartInfo $exe, $argumentos
    $i.UseShellExecute = $false; $i.CreateNoWindow = $true
    $i.RedirectStandardInput = $true; $i.RedirectStandardOutput = $true; $i.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($i); $null = $p.Handle
    return $p
}

$jan = $null; $p = $null
try {
    $hwnd = 0
    if ($Fonte -eq 'jogo') { $hwnd = [int64]$jogo.MainWindowHandle }
    elseif ($Janela) {
        $jan = Start-Mudo "$bin\test-window.exe" "$Janela --seconds $($Segundos + 4)"
        $hwnd = ($jan.StandardOutput.ReadLine() | ConvertFrom-Json).hwnd
        Start-Sleep -Milliseconds 700
    }
    $daJanela = 'janela', 'jogo' -contains $Fonte
    if ($Alvo -eq 'live') {
        $src = if ($daJanela) { "window:$hwnd" } else { $Fonte }
        $arq = if ($Saida) { " --out `"$Saida`"" } else { '' }
        $p = Start-Mudo "$bin\telinha-live.exe" "--source $src --max-height $Altura --kbps $Kbps --seconds $Segundos --stats$arq $Extra"
    } else {
        # sem scale_d3d11=format=nv12: no FFmpeg 9.0.1 desta maquina ele falha com "Could not create the texture (80070057)"
        $src = if ($daJanela) { "hwnd=$hwnd" } else { "monitor_idx=$($Fonte -replace 'screen:', '')" }
        $arq = if ($Saida) { "-f hevc -y `"$Saida`"" } else { '-f null NUL' }
        $p = Start-Mudo (Get-Command ffmpeg.exe).Source ("-hide_banner -nostdin -loglevel info -filter_complex " +
            "`"gfxcapture=${src}:max_framerate=60:width=$([int]($Altura * 16 / 9)):height=${Altura}:resize_mode=scale_aspect`" -an -c:v hevc_nvenc " +
            "-preset $Preset -tune ull -rc cbr -b:v ${Kbps}k -maxrate ${Kbps}k -bufsize $([int]($Kbps / 10))k -bf 0 -g 36000 " +
            "-zerolatency 1 -delay 0 -fps_mode passthrough -t $Segundos $arq")
    }
    $saiu = $p.StandardOutput.ReadToEndAsync(); $erros = $p.StandardError.ReadToEndAsync()
    Start-Sleep -Milliseconds 2500      # o comeco (abrir a placa e o codificador) nao entra na media

    $quem = @{ $p.Id = 'alvo' }; if ($jan) { $quem[$jan.Id] = 'janela' }; foreach ($d in (Get-Process dwm)) { $quem[$d.Id] = 'dwm' }
    $contadores = foreach ($id in $quem.Keys) { "\GPU Engine(pid_${id}_*)\Utilization Percentage"; "\GPU Process Memory(pid_${id}_*)\Dedicated Usage" }
    $p.Refresh(); $cpu0 = $p.TotalProcessorTime; $t0 = Get-Date
    $amostras = Get-Counter $contadores -SampleInterval 1 -MaxSamples ([math]::Max(3, $Segundos - 5)) -ErrorAction SilentlyContinue
    $p.Refresh(); $cpu = ($p.TotalProcessorTime - $cpu0).TotalMilliseconds / ((Get-Date) - $t0).TotalMilliseconds * 100
    $memoria = $p.PrivateMemorySize64 / 1MB; $ram = $p.WorkingSet64 / 1MB; $threads = $p.Threads.Count; $handles = $p.HandleCount

    $placa = @{}; $vram = @{}
    foreach ($s in ($amostras | Select-Object -Skip 1 | ForEach-Object CounterSamples)) {     # a primeira amostra de taxa nao vale
        if ($s.Path -notmatch 'pid_(\d+)_') { continue }
        $de = $quem[[int]$Matches[1]]
        if ($s.Path -match 'dedicated') { $vram[$de] += $s.CookedValue }
        elseif ($s.Path -match 'engtype_([^)]*?)(_\d+)?\)') { $placa["$de/$($Matches[1])"] += $s.CookedValue }
    }
    $n = $amostras.Count - 1
    Write-Output "### $Nome | $Alvo $Fonte ${Altura}p $Kbps kbps $Janela $Extra"
    Write-Output ([string]::Format($inv, 'processador {0:F2}% de um nucleo | privada {1:F0} MB, na RAM {2:F0} MB, {3} threads, {4} handles', $cpu, $memoria, $ram, $threads, $handles))
    Write-Output ('placa (%): ' + (($placa.Keys | Sort-Object | Where-Object { $placa[$_] / $n -ge 0.02 } | ForEach-Object { "$_=" + ($placa[$_] / $n).ToString('F2', $inv) }) -join ' ') +
        ' | memoria da placa: ' + (($vram.Keys | Sort-Object | ForEach-Object { "$_=" + ($vram[$_] / $n / 1MB).ToString('F0', $inv) + ' MB' }) -join ' '))
    if (-not $p.WaitForExit(15000)) { $p.Kill(); Write-Output 'NAO SAIU SOZINHO: morto a forca' }
    Write-Output "codigo de saida $($p.ExitCode)"
    if ($Alvo -eq 'live') { ($saiu.Result -split "`n") | Where-Object { $_ -match '"ev":"(ready|size|error|end)"' } }
    else { ($erros.Result -split '[\r\n]+') | Where-Object { $_ -match 'frame=|rror' } | Select-Object -Last 2 }
    if ($jan -and $jan.WaitForExit(8000)) { Write-Output ('janela: ' + $jan.StandardOutput.ReadToEnd().Trim()) }
} finally {
    foreach ($x in $p, $jan) { if ($x -and -not $x.HasExited) { $x.Kill() } }
}
