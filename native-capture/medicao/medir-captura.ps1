# medir-captura.ps1 - mede o peso de capturar + codificar 1080p60 HEVC 20 Mbps, com a saida descartada.
# Nao instala nada, nao pede administrador, nao entra no jogo (sem hook). So abre o ffmpeg e o typeperf do Windows.
# Rodar no Modo Treino, parado no mesmo lugar. O FPS do jogo vem do log do proprio LoL (ver ler-resultado.ps1).
#
# Casos:
#   nada      nada capturando (a base)
#   captura   so a captura (WGC), textura descartada na placa
#   nv12      captura -> NV12 (processador de video do D3D11) -> hevc_nvenc -> descarta   <- o caminho proposto
#   bgra      captura -> hevc_nvenc recebendo BGRA direto -> descarta
#   dda       igual ao nv12, com DXGI (ddagrab) no lugar da WGC; monitor em -SaidaDda
#   telinha1  so mede: deixe a live do Telinha no ar com 1 amigo
#   telinha2  so mede: idem, com 2 amigos
#   servidor1, servidor2   so mede: a live do Telinha pelo servidor no ar, com 1 ou 2 amigos
#
# Parar no meio: Ctrl+C (o ffmpeg e o typeperf abertos aqui sao encerrados).

param(
    [string]$Casos = 'nada,nv12,nv12,nada',
    [int]$Segundos = 120,
    [int]$Espera = 15,
    [int]$Intervalo = 10,
    [ValidateSet('p1','p2','p3','p4','p5')][string]$Preset = 'p1',
    [ValidateSet('janela','monitor')][string]$Fonte = 'janela',
    [string]$JanelaExe = '^League of Legends.exe$',
    [int]$SaidaDda = 0,
    [string]$Saida = (Join-Path $PSScriptRoot 'resultados')
)

$ErrorActionPreference = 'Stop'
$inv = [Globalization.CultureInfo]::InvariantCulture
$validos = 'nada','captura','nv12','bgra','dda','telinha1','telinha2','servidor1','servidor2'
$lista = @($Casos -split '[,; ]+' | Where-Object { $_ })
foreach ($c in $lista) { if ($validos -notcontains $c) { throw "caso desconhecido: $c (use: $($validos -join ', '))" } }
if ($Segundos -lt 60) { throw 'use -Segundos 60 ou mais: o log do LoL tem uma linha a cada 10 s' }

$ffmpeg = (Get-Command ffmpeg.exe -ErrorAction Stop).Source
$typeperf = Join-Path $env:SystemRoot 'System32\typeperf.exe'
$nucleos = [Environment]::ProcessorCount
New-Item -ItemType Directory -Force $Saida | Out-Null
$linhaDoTempo = Join-Path $Saida 'linha-do-tempo.csv'
$abertos = New-Object System.Collections.ArrayList

function Get-FiltroCaptura {
    $f = "gfxcapture=window_exe='" + $JanelaExe + "'"
    if ($Fonte -eq 'monitor') { $f += ':monitor_idx=window' }
    # largura, altura e tarja preta saem na mesma passada do gfxcapture
    return $f + ':max_framerate=60:width=1920:height=1080:resize_mode=scale_aspect'
}

function Get-ArgumentosFfmpeg([string]$caso, [string]$quadros) {
    $codec = "-c:v hevc_nvenc -preset $Preset -tune ull -rc cbr -b:v 20M -maxrate 20M -bufsize 2M -bf 0 -g 600 " +
             "-rc-lookahead 0 -spatial-aq 0 -multipass disabled -zerolatency 1 -delay 0 " +
             "-stats_enc_post `"$quadros`" -stats_enc_post_fmt `"{n} {t} {size} {key}`""
    switch ($caso) {
        'captura' { $filtro = Get-FiltroCaptura; $codec = '-c:v wrapped_avframe' }
        'nv12'    { $filtro = (Get-FiltroCaptura) + ',scale_d3d11=format=nv12' }
        'bgra'    { $filtro = Get-FiltroCaptura }
        'dda'     { $filtro = "ddagrab=output_idx=${SaidaDda}:framerate=60:dup_frames=0,scale_d3d11=width=1920:height=1080:format=nv12" }
    }
    # sem hwdownload em lugar nenhum: se a imagem precisasse sair da placa, o ffmpeg daria erro em vez de baixar
    return "-hide_banner -nostdin -nostats -loglevel info -benchmark -filter_complex `"$filtro`" -an $codec " +
           "-fps_mode passthrough -t $Segundos -f null NUL"
}

function Get-Foto {
    # classes do WMI: nome em ingles em qualquer idioma do Windows, sem administrador
    $cpu = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'"
    $dwm = Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "Name='dwm'" | Select-Object -First 1
    $disc = 0.0
    foreach ($p in (Get-Process Discord* -ErrorAction SilentlyContinue)) {
        try { $disc += $p.TotalProcessorTime.TotalSeconds } catch { }
    }
    $live = 0.0
    foreach ($p in (Get-Process telinha-live -ErrorAction SilentlyContinue)) {
        try { $live += $p.TotalProcessorTime.TotalSeconds } catch { }
    }
    $envio = (Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface | Measure-Object BytesSentPersec -Sum).Sum
    return @{
        Live = $live; Envio = [double]$envio
        Ocioso = [double]$cpu.PercentProcessorTime; Tempo = [double]$cpu.Timestamp_Sys100NS
        Dwm = [double]$dwm.PercentProcessorTime; DwmTempo = [double]$dwm.Timestamp_Sys100NS
        Discord = $disc; Hora = Get-Date
    }
}

function Get-UsoPlaca([string]$csv, [hashtable]$grupos) {
    # media por grupo de processo e tipo de motor (3D, VideoEncode, Copy, Compute, Cuda, VideoProcessing...)
    $soma = @{}
    if (-not (Test-Path $csv)) { return $soma }
    $linhas = @(Get-Content $csv | Where-Object { $_ -like '"*' })
    if ($linhas.Count -lt 3) { return $soma }
    $cab = $linhas[0].Trim('"') -split '","'
    $alvo = @{}
    for ($i = 1; $i -lt $cab.Count; $i++) {
        if ($cab[$i] -match 'pid_(\d+)_.*engtype_([^)]*)\)') {
            $id = [int]$Matches[1]; $tipo = ($Matches[2] -replace '_\d+$', '')
            foreach ($g in $grupos.Keys) { if ($grupos[$g] -contains $id) { $alvo[$i] = "$g/$tipo" } }
        }
    }
    # a primeira amostra de um contador de taxa nao vale
    $n = 0
    for ($l = 2; $l -lt $linhas.Count; $l++) {
        $v = $linhas[$l].Trim('"') -split '","'
        $n++
        foreach ($i in $alvo.Keys) {
            if ($i -ge $v.Count) { continue }
            $x = 0.0
            if ([double]::TryParse($v[$i].Trim().Replace(',', '.'), [Globalization.NumberStyles]::Float, $inv, [ref]$x)) {
                $soma[$alvo[$i]] = [double]$soma[$alvo[$i]] + $x
            }
        }
    }
    $media = @{}
    foreach ($k in $soma.Keys) { $media[$k] = [math]::Round($soma[$k] / [math]::Max(1, $n), 2) }
    return $media
}

function Show-Ritmo([string]$arquivo) {
    if (-not (Test-Path $arquivo)) { return }
    $t = New-Object System.Collections.Generic.List[double]
    $bytes = 0.0
    foreach ($linha in [IO.File]::ReadLines($arquivo)) {
        $p = $linha -split ' '
        if ($p.Count -lt 3) { continue }
        $t.Add([double]::Parse($p[1], $inv)); $bytes += [double]::Parse($p[2], $inv)
    }
    if ($t.Count -lt 10) { Write-Host '  quadros: quase nenhum (o jogo estava na frente e desenhando?)'; return }
    $d = New-Object System.Collections.Generic.List[double]
    for ($i = 1; $i -lt $t.Count; $i++) { $d.Add(($t[$i] - $t[$i - 1]) * 1000) }
    $d.Sort()
    $dur = $t[$t.Count - 1] - $t[0]
    $trinta = @($d | Where-Object { $_ -gt 30 -and $_ -lt 33 }).Count
    Write-Host ('  quadros: {0:N1} fps | intervalo meio {1:N1} ms, pior 1% {2:N1} ms, maior {3:N0} ms | perto de 31,2 ms: {4:N1}% | {5:N1} Mbps' -f `
        ($d.Count / $dur), $d[[int]($d.Count * 0.5)], $d[[int]($d.Count * 0.99)], $d[$d.Count - 1], (100.0 * $trinta / $d.Count), ($bytes * 8 / $dur / 1e6))
}

function Invoke-Caso([string]$caso, [int]$ordem) {
    $base = Join-Path $Saida ('{0}-{1:00}-{2}' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $ordem, $caso)
    $usaFfmpeg = 'captura','nv12','bgra','dda' -contains $caso
    Write-Host ("[{0}] {1}: {2} s" -f (Get-Date -Format 'HH:mm:ss'), $caso, $Segundos)
    $ff = $null
    $foto1 = Get-Foto
    if ($usaFfmpeg) {
        $ff = Start-Process -FilePath $ffmpeg -ArgumentList (Get-ArgumentosFfmpeg $caso "$base-quadros.txt") `
            -NoNewWindow -PassThru -RedirectStandardError "$base-ffmpeg.log"
        $null = $ff.Handle; [void]$abertos.Add($ff)
    }
    Start-Sleep -Seconds 3      # o typeperf so enxerga processos que ja existem
    if ($ff -and $ff.HasExited) {
        Write-Host '  o ffmpeg fechou logo no comeco. Ultimas linhas:'
        Get-Content "$base-ffmpeg.log" -Tail 6 | ForEach-Object { Write-Host "    $_" }
        return
    }
    $amostras = [int][math]::Floor(($Segundos - 10) / 5)
    $tp = Start-Process -FilePath $typeperf -NoNewWindow -PassThru -RedirectStandardOutput "$base-typeperf.log" `
        -ArgumentList "`"\GPU Engine(*)\Utilization Percentage`" -si 5 -sc $amostras -f CSV -o `"$base-placa.csv`" -y"
    $null = $tp.Handle; [void]$abertos.Add($tp)

    $fim = $foto1.Hora.AddSeconds($Segundos); $mem = 0.0
    while ((Get-Date) -lt $fim) {
        Start-Sleep -Seconds 5
        if ($ff -and -not $ff.HasExited) { $ff.Refresh(); $mem = [math]::Max($mem, $ff.PrivateMemorySize64 / 1MB) }
    }
    $foto2 = Get-Foto
    if ($ff) {
        if (-not $ff.WaitForExit(20000)) { $ff.Kill(); $ff.WaitForExit(); Write-Host '  (ffmpeg encerrado a forca: a imagem ficou parada?)' }
    }
    if (-not $tp.WaitForExit(15000)) { $tp.Kill() }

    $dt = ($foto2.Hora - $foto1.Hora).TotalSeconds
    $cpuPc = 100 * (1 - ($foto2.Ocioso - $foto1.Ocioso) / ($foto2.Tempo - $foto1.Tempo))
    $cpuDwm = 100 * ($foto2.Dwm - $foto1.Dwm) / ($foto2.DwmTempo - $foto1.DwmTempo) / $nucleos
    $cpuDisc = 100 * ($foto2.Discord - $foto1.Discord) / $dt / $nucleos
    $cpuLive = 100 * ($foto2.Live - $foto1.Live) / $dt / $nucleos
    $envio = ($foto2.Envio - $foto1.Envio) * 8 / $dt / 1e6
    $cpuFf = 0.0
    if ($ff) { $cpuFf = 100 * $ff.TotalProcessorTime.TotalSeconds / $Segundos / $nucleos }

    $grupos = @{
        dwm = @(Get-Process dwm -ErrorAction SilentlyContinue | ForEach-Object Id)
        discord = @(Get-Process Discord* -ErrorAction SilentlyContinue | ForEach-Object Id)
        jogo = @(Get-Process 'League of Legends' -ErrorAction SilentlyContinue | ForEach-Object Id)
        programa = @(Get-Process telinha-live -ErrorAction SilentlyContinue | ForEach-Object Id)
        ffmpeg = @(if ($ff) { $ff.Id })
    }
    $placa = Get-UsoPlaca "$base-placa.csv" $grupos
    $placaTxt = (@($placa.Keys | Sort-Object | Where-Object { $placa[$_] -ge 0.05 } | ForEach-Object { "$_=$($placa[$_].ToString($inv))" }) -join '; ')

    Write-Host ('  processador do PC todo {0:N1}% | ffmpeg {1:N2}% | dwm {2:N2}% | Discord {3:N2}% | programa da live {5:N2}% | memoria do ffmpeg {4:N0} MB | envio {6:N1} Mbps' -f $cpuPc, $cpuFf, $cpuDwm, $cpuDisc, $mem, $cpuLive, $envio)
    Write-Host "  placa (%): $placaTxt"
    if ($ff) {
        $so = Select-String -Path "$base-ffmpeg.log" -Pattern 'Stream #0:0.*Video: .*d3d11' -Quiet
        Write-Host ('  imagem so na placa de video: ' + $(if ($so) { 'sim (d3d11 ate o codificador)' } else { 'NAO CONFIRMADO, ver o log do ffmpeg' }))
        Show-Ritmo "$base-quadros.txt"
    }
    [pscustomobject]@{
        caso = $caso; inicio = $foto1.Hora.ToString('o'); fim = $foto2.Hora.ToString('o')
        cpu_pc = $cpuPc.ToString('F2', $inv); cpu_ffmpeg = $cpuFf.ToString('F3', $inv); cpu_dwm = $cpuDwm.ToString('F3', $inv)
        cpu_discord = $cpuDisc.ToString('F3', $inv); cpu_programa = $cpuLive.ToString('F3', $inv); envio_mbps = $envio.ToString('F1', $inv)
        mem_ffmpeg_mb = $mem.ToString('F0', $inv); placa = $placaTxt
        fonte = $Fonte; preset = $Preset; arquivos = $base
    } | Export-Csv -Path $linhaDoTempo -Append -NoTypeInformation -Encoding UTF8
}

try {
    Write-Host "Volte para o jogo. Comeca em $Espera s; no total, uns $([math]::Ceiling(($Espera + $lista.Count * ($Segundos + $Intervalo + 5)) / 60)) min."
    Start-Sleep -Seconds $Espera
    for ($k = 0; $k -lt $lista.Count; $k++) {
        Invoke-Caso $lista[$k] ($k + 1)
        if ($k -lt $lista.Count - 1) { Start-Sleep -Seconds $Intervalo }
    }
    Write-Host "Pronto. FPS do jogo por caso: rode o ler-resultado.ps1 desta pasta."
} finally {
    foreach ($p in $abertos) { try { if (-not $p.HasExited) { $p.Kill() } } catch { } }
}
