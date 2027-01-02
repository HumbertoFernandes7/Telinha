@echo off
rem Compila native-capture\bin\telinha-live.exe (x64, CRT estatico, sem dependencias alem do Windows).
rem Requer Visual Studio 2022+ ou Build Tools com "Desenvolvimento para desktop com C++" (MSVC x64 + Windows SDK 10.0.26100+).
rem Uso: native-capture\build.cmd [--test] [--copy-to-dist]   (--test compila tambem bin\test-window.exe, a janela de teste, e
rem bin\prova.exe, o transporte sem a placa; e compila e roda bin\test-unit.exe, os testes que so usam o processador;
rem --copy-to-dist copia o exe para dist\)
setlocal EnableExtensions
set "ROOT=%~dp0"
set "TEST="
set "DIST="
for %%a in (%*) do (
    if /i "%%~a"=="--test" set "TEST=1"
    if /i "%%~a"=="--copy-to-dist" set "DIST=1"
)
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (
    echo [native-capture] vswhere.exe nao encontrado: instale o Visual Studio Build Tools
    exit /b 1
)
set "VSDIR="
for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
if not defined VSDIR (
    echo [native-capture] MSVC x64 nao encontrado: instale "Desenvolvimento para desktop com C++"
    exit /b 1
)
rem o vcvars procura o vswhere no PATH (sem isso imprime um aviso inofensivo)
set "PATH=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer;%PATH%"
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1

if not exist "%ROOT%bin" mkdir "%ROOT%bin"
if not exist "%ROOT%obj" mkdir "%ROOT%obj"

rem shaders viram .h dentro de obj: nenhum compilador de shader (d3dcompiler_47.dll) vai junto com o programa
for %%s in ("vs_5_0 VsFull vs_full nv12" "ps_5_0 PsLumaCopy ps_luma_copy nv12" "ps_5_0 PsLumaScale ps_luma_scale nv12" "ps_5_0 PsChroma ps_chroma nv12"
    "ps_5_0 PsBgraCopy ps_bgra_copy bgra" "ps_5_0 PsBgraScale ps_bgra_scale bgra") do (
    for /f "tokens=1-4" %%a in (%%s) do (
        fxc /nologo /T %%a /E %%b /O3 /WX /Qstrip_reflect /Qstrip_debug /Vn g_%%b /Fh "%ROOT%obj\%%c.h" "%ROOT%src\%%d.hlsl" >nul
        if errorlevel 1 exit /b 1
    )
)

rc /nologo /fo "%ROOT%obj\telinha-live.res" "%ROOT%src\telinha-live.rc"
if errorlevel 1 exit /b 1

rem /Brepro: build reproduzivel (sem timestamp no PE). /guard:cf /CETCOMPAT /DYNAMICBASE /NXCOMPAT: mitigacoes padrao.
rem /external: os cabecalhos do Windows e do C++/WinRT ficam fora do /W4 /WX. Entrada wmain com subsistema WINDOWS: nunca abre console.
cl /nologo /std:c++20 /O2 /Gy /Gw /MP /MT /W4 /WX /EHsc /permissive- /GS /guard:cf /sdl /utf-8 /DUNICODE /D_UNICODE /DNOMINMAX /DWIN32_LEAN_AND_MEAN /DWINRT_LEAN_AND_MEAN /Brepro ^
   /external:anglebrackets /external:W0 /I"%ROOT%obj" /I"%WindowsSdkDir%Include\%WindowsSDKVersion%cppwinrt" ^
   /Fo"%ROOT%obj\\" "%ROOT%src\*.cpp" "%ROOT%obj\telinha-live.res" ^
   /Fe"%ROOT%bin\telinha-live.exe" ^
   /link /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /CETCOMPAT /Brepro /OPT:REF /OPT:ICF /INCREMENTAL:NO ^
   windowsapp.lib d3d11.lib dxgi.lib dxguid.lib mfplat.lib mfuuid.lib user32.lib gdi32.lib ws2_32.lib bcrypt.lib iphlpapi.lib
if errorlevel 1 exit /b 1

echo [native-capture] OK: %ROOT%bin\telinha-live.exe
certutil -hashfile "%ROOT%bin\telinha-live.exe" SHA256 | findstr /v /c:"CertUtil"

rem goto, e nao um bloco entre parenteses: nele o "exit /b 1" que nao e o ultimo comando sai com codigo 0, e a falha passa por sucesso
if not defined TEST goto dist
cl /nologo /std:c++20 /O2 /MT /W4 /WX /EHsc /permissive- /utf-8 /DUNICODE /D_UNICODE /DNOMINMAX /DWIN32_LEAN_AND_MEAN /DWINRT_LEAN_AND_MEAN ^
   /external:anglebrackets /external:W0 /I"%WindowsSdkDir%Include\%WindowsSDKVersion%cppwinrt" /Fo"%ROOT%obj\\" "%ROOT%test\test-window.cpp" ^
   /Fe"%ROOT%bin\test-window.exe" /link /INCREMENTAL:NO windowsapp.lib d3d11.lib user32.lib
if errorlevel 1 exit /b 1
echo [native-capture] OK: %ROOT%bin\test-window.exe

cl /nologo /std:c++20 /O2 /MT /W4 /WX /EHsc /permissive- /guard:cf /utf-8 /DUNICODE /D_UNICODE /DNOMINMAX /DWIN32_LEAN_AND_MEAN /DWINRT_LEAN_AND_MEAN ^
   /external:anglebrackets /external:W0 /I"%ROOT%src" /I"%WindowsSdkDir%Include\%WindowsSDKVersion%cppwinrt" /Fo"%ROOT%obj\\" "%ROOT%test\test-unit.cpp" ^
   "%ROOT%obj\control.obj" "%ROOT%obj\converter.obj" "%ROOT%obj\encoder.obj" "%ROOT%obj\gpu.obj" "%ROOT%obj\hevc.obj" "%ROOT%obj\images.obj" ^
   "%ROOT%obj\json.obj" "%ROOT%obj\link.obj" "%ROOT%obj\options.obj" "%ROOT%obj\stats.obj" "%ROOT%obj\transport.obj" ^
   /Fe"%ROOT%bin\test-unit.exe" /link /INCREMENTAL:NO windowsapp.lib d3d11.lib d3d12.lib dxgi.lib dxguid.lib mfplat.lib mfuuid.lib user32.lib gdi32.lib ^
   ws2_32.lib bcrypt.lib iphlpapi.lib
if errorlevel 1 exit /b 1

rem o transporte sozinho, com um video gravado no lugar da placa: quem o usa e o servidor\interop_test.go
cl /nologo /std:c++20 /O2 /MT /W4 /WX /EHsc /permissive- /guard:cf /utf-8 /DUNICODE /D_UNICODE /DNOMINMAX /DWIN32_LEAN_AND_MEAN /DWINRT_LEAN_AND_MEAN ^
   /external:anglebrackets /external:W0 /I"%ROOT%src" /I"%WindowsSdkDir%Include\%WindowsSDKVersion%cppwinrt" /Fo"%ROOT%obj\\" "%ROOT%test\prova.cpp" ^
   "%ROOT%obj\control.obj" "%ROOT%obj\hevc.obj" "%ROOT%obj\json.obj" "%ROOT%obj\link.obj" "%ROOT%obj\stats.obj" "%ROOT%obj\transport.obj" ^
   /Fe"%ROOT%bin\prova.exe" /link /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup /INCREMENTAL:NO windowsapp.lib ws2_32.lib bcrypt.lib iphlpapi.lib
if errorlevel 1 exit /b 1
echo [native-capture] OK: %ROOT%bin\prova.exe

rem quem morre no meio (ou nem abre) sai com codigo negativo, que o "if errorlevel 1" nao ve
"%ROOT%bin\test-unit.exe" || exit /b 1

:dist
if not defined DIST exit /b 0
if not exist "%ROOT%..\dist" mkdir "%ROOT%..\dist"
copy /y "%ROOT%bin\telinha-live.exe" "%ROOT%..\dist\telinha-live.exe" >nul
if errorlevel 1 exit /b 1
echo [native-capture] copiado para dist\telinha-live.exe
exit /b 0
