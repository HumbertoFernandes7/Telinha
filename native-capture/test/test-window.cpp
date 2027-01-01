// SPDX-License-Identifier: GPL-3.0-or-later
// Janela de teste do telinha-live: conteudo conhecido, sempre igual para o mesmo numero de quadro, com a hora e o numero
// escritos em blocos no topo. Gravando essa janela da para medir o atraso real (da janela ate o video pronto), contar
// quadros perdidos e comparar qualidade. Nao rouba o foco. Nunca vai no pacote do Telinha.
//
//     test-window.exe --size 1920x1080 [--pos X,Y] [--fps 60] [--seconds 20] [--pause-at S] [--resize] [--flip-at S]
//                     [--carga N]
//
// --pause-at: para de desenhar depois de S segundos (tela parada). --resize: estica e encolhe de 2 s em diante, por 6 s.
// --flip-at: no segundo S troca a imagem toda uma vez, e ela fica parada (com --pause-at 0: um corte seguido de silencio).
// --carga: antes de cada quadro, N desenhos pesados numa textura que ninguem ve, como um jogo que usa a placa toda. Com --fps 240 a
// janela desenha o quanto a placa deixar: aumente o N ate ela ficar cheia, mas com o ultimo numero / segundos acima de 60 (menos
// que isso, quem falta com quadro e a janela, nao o telinha-live).
//
// Topo da janela, blocos de 16x16: 1 branco, 1 preto, 32 bits da hora (QPC em 0,1 ms), 16 bits do numero do quadro.
// Saida: {"hwnd":N} quando abre e {"last":N} no fim (numero do ultimo quadro desenhado: o video tem de terminar nele).

#include <windows.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_3.h>

#include <winrt/base.h>

#include <cmath>
#include <cstdio>
#include <cwchar>

#pragma comment(lib, "d3dcompiler.lib")

namespace {

constexpr char kShader[] = R"(
cbuffer C : register(b0) { uint Stamp; uint Index; float2 Size; };
float4 Vs(uint id : SV_VertexID) : SV_Position { float2 c = float2((id << 1) & 2, id & 2); return float4(c * float2(2, -2) + float2(-1, 1), 0, 1); }
float Hash(float2 p) { p = frac(p * float2(123.34, 456.21)); p += dot(p, p + 45.32); return frac(p.x * p.y); }
float Noise(float2 p) { float2 i = floor(p), f = frac(p); f = f * f * (3 - 2 * f);
  return lerp(lerp(Hash(i), Hash(i + float2(1, 0)), f.x), lerp(Hash(i + float2(0, 1)), Hash(i + 1), f.x), f.y); }
float4 Ps(float4 pos : SV_Position) : SV_Target {
  float2 p = floor(pos.xy);
  if (p.y < 16 && p.x < 800) {
    uint b = (uint)(p.x / 16);
    uint on = b == 0 ? 1 : b == 1 ? 0 : b < 34 ? (Stamp >> (b - 2)) & 1 : (Index >> (b - 34)) & 1;
    return float4(on.xxx, 1);
  }
  float t = Index;
  // cenario andando (como a camera de um jogo), duas camadas em velocidades diferentes, e "letra" parada no canto
  float2 q = p + float2(t * 6, t * 2);
  float n = Noise(q / 90) * 0.5 + Noise(q / 23) * 0.3 + Noise(q / 5) * 0.2;
  // detalhe fino com a camera tambem aproximando e girando devagar: o que mais pesa para o codificador
  float a = t * 0.002, z = 1 + 0.15 * sin(t * 0.02);
  float2 g = mul(p - Size / 2, float2x2(cos(a), -sin(a), sin(a), cos(a))) * z + float2(t * 5, t * 3);
  n += (Noise(g / 2.5) - 0.5) * 0.45;
  float3 rgb = saturate(lerp(float3(0.08, 0.25, 0.12), float3(0.75, 0.68, 0.45), n));
  float2 r = p - float2(Size.x * (0.5 + 0.35 * sin(t * 0.05)), Size.y * (0.5 + 0.3 * cos(t * 0.037)));
  if (dot(r, r) < 9000) rgb = float3(0.9, 0.2 + 0.5 * Noise(p / 3 + t), 0.1);
  if (p.y > Size.y - 120 && p.x < 420) rgb = (Hash(floor(p / 2)) > 0.6) ? 0.95 : 0.1;
  return float4(rgb, 1);
}
float4 Heavy(float4 pos : SV_Position) : SV_Target {
  float n = 0;
  [loop] for (uint i = 0; i < 64; i++) n += Noise(pos.xy / 7 + i * 3.1 + n);   // um passo depende do outro: nada a pular
  return n / 64;
}
)";

struct Args {
    int w = 1280, h = 720, x = 40, y = 40, fps = 60, load = 0;
    double seconds = 20, pauseAt = -1, flipAt = -1;
    bool resize = false;
};

LRESULT CALLBACK Proc(HWND window, UINT message, WPARAM w, LPARAM l) {
    if (message == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
    return DefWindowProcW(window, message, w, l);
}

double Seconds() {
    LARGE_INTEGER t, f;
    QueryPerformanceCounter(&t);
    QueryPerformanceFrequency(&f);
    return static_cast<double>(t.QuadPart) / static_cast<double>(f.QuadPart);
}

winrt::com_ptr<ID3DBlob> Compile(const char* entry, const char* target) {
    winrt::com_ptr<ID3DBlob> code, errors;
    winrt::check_hresult(D3DCompile(kShader, sizeof(kShader) - 1, nullptr, nullptr, nullptr, entry, target, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, code.put(), errors.put()));
    return code;
}

int Run(const Args& a) {
    WNDCLASSW cls = {};
    cls.lpfnWndProc = Proc;
    cls.hInstance = GetModuleHandleW(nullptr);
    cls.lpszClassName = L"TelinhaTeste";
    RegisterClassW(&cls);
    const HWND window = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW, cls.lpszClassName, L"Telinha: teste de captura",
        WS_POPUP, a.x, a.y, a.w, a.h, nullptr, nullptr, cls.hInstance, nullptr);
    if (!window) return 1;
    ShowWindow(window, SW_SHOWNOACTIVATE);

    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::com_ptr<IDXGISwapChain> chain;
    DXGI_SWAP_CHAIN_DESC desc = {};
    desc.BufferDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    desc.BufferCount = 3;
    desc.OutputWindow = window;
    desc.Windowed = TRUE;
    desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    winrt::check_hresult(D3D11CreateDeviceAndSwapChain(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &desc, chain.put(), device.put(), nullptr, context.put()));
    winrt::com_ptr<ID3D11VertexShader> vs;
    winrt::com_ptr<ID3D11PixelShader> ps;
    winrt::com_ptr<ID3D11Buffer> constants;
    const auto vsCode = Compile("Vs", "vs_5_0"), psCode = Compile("Ps", "ps_5_0");
    winrt::check_hresult(device->CreateVertexShader(vsCode->GetBufferPointer(), vsCode->GetBufferSize(), nullptr, vs.put()));
    winrt::check_hresult(device->CreatePixelShader(psCode->GetBufferPointer(), psCode->GetBufferSize(), nullptr, ps.put()));
    constexpr UINT kLoadW = 1920, kLoadH = 1080;
    winrt::com_ptr<ID3D11PixelShader> heavy;
    winrt::com_ptr<ID3D11RenderTargetView> unseen;
    if (a.load > 0) {
        const auto code = Compile("Heavy", "ps_5_0");
        winrt::check_hresult(device->CreatePixelShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, heavy.put()));
        const CD3D11_TEXTURE2D_DESC loadDesc(DXGI_FORMAT_R8G8B8A8_UNORM, kLoadW, kLoadH, 1, 1, D3D11_BIND_RENDER_TARGET);
        winrt::com_ptr<ID3D11Texture2D> texture;
        winrt::check_hresult(device->CreateTexture2D(&loadDesc, nullptr, texture.put()));
        winrt::check_hresult(device->CreateRenderTargetView(texture.get(), nullptr, unseen.put()));
    }
    const CD3D11_BUFFER_DESC bufferDesc(16, D3D11_BIND_CONSTANT_BUFFER);
    winrt::check_hresult(device->CreateBuffer(&bufferDesc, nullptr, constants.put()));

    printf("{\"hwnd\":%llu}\n", static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(window)));
    fflush(stdout);

    const winrt::handle timer{ CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS) };
    const double start = Seconds();
    SIZE size = { a.w, a.h };
    unsigned index = 0;
    bool flipped = false;
    for (double next = start;; next += 1.0 / a.fps) {
        MSG m;
        while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) DispatchMessageW(&m);
        double now = Seconds();
        if (next > now) {
            LARGE_INTEGER due;
            due.QuadPart = -static_cast<LONGLONG>((next - now) * 1e7) - 1;
            SetWaitableTimer(timer.get(), &due, 0, nullptr, nullptr, FALSE);
            WaitForSingleObject(timer.get(), 1000);
            now = Seconds();
        }
        const double t = now - start;
        if (t >= a.seconds) break;
        if (a.flipAt >= 0 && !flipped && t >= a.flipAt) {
            flipped = true;
            index += 5000;
        } else if (a.pauseAt >= 0 && t >= a.pauseAt && index > 0) {
            continue;
        }

        if (a.resize && t > 2 && t < 8) {
            const double k = 0.8 + 0.2 * std::cos((t - 2) * 3);
            const SIZE wanted = { static_cast<LONG>(a.w * k), static_cast<LONG>(a.h * (0.75 + 0.25 * k)) };
            if (wanted.cx != size.cx || wanted.cy != size.cy) {
                size = wanted;
                SetWindowPos(window, nullptr, 0, 0, size.cx, size.cy, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
                context->ClearState();
                winrt::check_hresult(chain->ResizeBuffers(0, 0, 0, DXGI_FORMAT_UNKNOWN, 0));
            }
        }

        winrt::com_ptr<ID3D11Texture2D> back;
        winrt::com_ptr<ID3D11RenderTargetView> target;
        winrt::check_hresult(chain->GetBuffer(0, IID_PPV_ARGS(back.put())));
        winrt::check_hresult(device->CreateRenderTargetView(back.get(), nullptr, target.put()));
        struct { UINT stamp, index; float w, h; } data = { static_cast<UINT>(static_cast<unsigned long long>(Seconds() * 1e4)), index++,
            static_cast<float>(size.cx), static_cast<float>(size.cy) };
        context->UpdateSubresource(constants.get(), 0, nullptr, &data, 0, 0);
        ID3D11RenderTargetView* rtv = target.get();
        ID3D11Buffer* cb = constants.get();
        const CD3D11_VIEWPORT viewport(0.0f, 0.0f, data.w, data.h);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vs.get(), nullptr, 0);
        if (heavy) {
            ID3D11RenderTargetView* load = unseen.get();
            const CD3D11_VIEWPORT whole(0.0f, 0.0f, static_cast<float>(kLoadW), static_cast<float>(kLoadH));
            context->OMSetRenderTargets(1, &load, nullptr);
            context->RSSetViewports(1, &whole);
            context->PSSetShader(heavy.get(), nullptr, 0);
            for (int i = 0; i < a.load; i++) context->Draw(3, 0);
        }
        context->OMSetRenderTargets(1, &rtv, nullptr);
        context->RSSetViewports(1, &viewport);
        context->PSSetShader(ps.get(), nullptr, 0);
        context->PSSetConstantBuffers(0, 1, &cb);
        context->Draw(3, 0);
        chain->Present(0, 0);
    }
    printf("{\"last\":%u}\n", index - 1);
    DestroyWindow(window);
    return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    Args a;
    for (int i = 1; i < argc; i++) {
        const wchar_t* v = i + 1 < argc ? argv[i + 1] : L"";
        if (!wcscmp(argv[i], L"--resize")) { a.resize = true; continue; }
        if (!wcscmp(argv[i], L"--size") && swscanf_s(v, L"%dx%d", &a.w, &a.h) == 2) { }
        else if (!wcscmp(argv[i], L"--pos") && swscanf_s(v, L"%d,%d", &a.x, &a.y) == 2) { }
        else if (!wcscmp(argv[i], L"--fps")) a.fps = _wtoi(v);
        else if (!wcscmp(argv[i], L"--seconds")) a.seconds = _wtof(v);
        else if (!wcscmp(argv[i], L"--pause-at")) a.pauseAt = _wtof(v);
        else if (!wcscmp(argv[i], L"--flip-at")) a.flipAt = _wtof(v);
        else if (!wcscmp(argv[i], L"--carga")) a.load = _wtoi(v);
        else return 2;
        i++;
    }
    try {
        return Run(a);
    } catch (const winrt::hresult_error& e) {
        fprintf(stderr, "erro 0x%08lX\n", static_cast<unsigned long>(e.code().value));
        return 1;
    }
}
