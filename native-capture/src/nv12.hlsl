// SPDX-License-Identifier: GPL-3.0-or-later
// BGRA da captura -> NV12 (BT.709, faixa limitada), encolhendo ou ampliando no mesmo desenho. Um desenho para o brilho (Y),
// outro para a cor (UV, metade do tamanho). A tarja preta e o fundo ja limpo: o desenho so cobre a parte da imagem.

Texture2D<float4> Source : register(t0);
SamplerState Linear : register(s0);

cbuffer Map : register(b0) {
    float2 UvScale;   // a parte da textura que vale
    float2 UvMax;     // ultimo ponto valido (o que passa dele e lixo de um tamanho antigo)
    float2 OutPixel;  // um ponto da imagem de saida, em coordenada da textura
    float2 Spread;    // distancia das amostras do brilho, em pontos da saida: 0 quando sai ponto por ponto
};

struct Varying {
    float4 position : SV_Position;
    float2 uv : TEXCOORD0;
};

Varying VsFull(uint id : SV_VertexID) {
    Varying v;
    const float2 corner = float2((id << 1) & 2, id & 2);
    v.position = float4(corner * float2(2, -2) + float2(-1, 1), 0, 1);
    v.uv = corner * UvScale;
    return v;
}

float3 Take(float2 uv) { return Source.Sample(Linear, min(uv, UvMax)).rgb; }

float Luma(float3 rgb) { return dot(rgb, float3(0.2126, 0.7152, 0.0722)) * (219.0 / 255.0) + 16.0 / 255.0; }

// Mudando de tamanho: media de 4 amostras, para letra fina nao sumir ao encolher e a ampliacao sair suave.
float3 Average(float2 uv) {
    const float2 d = OutPixel * Spread;
    return (Take(uv + float2(-d.x, -d.y)) + Take(uv + float2(d.x, -d.y)) +
            Take(uv + float2(-d.x, d.y)) + Take(uv + float2(d.x, d.y))) * 0.25;
}

// A fonte ja no tamanho: ponto por ponto.
float PsLumaCopy(Varying v) : SV_Target { return Luma(Take(v.uv)); }

float PsLumaScale(Varying v) : SV_Target { return Luma(Average(v.uv)); }

// A cor do H.265 fica alinhada com o ponto da ESQUERDA de cada par: por isso as amostras vao de -1 a 0 na horizontal.
float2 PsChroma(Varying v) : SV_Target {
    const float2 p = OutPixel;
    const float3 rgb = (Take(v.uv + float2(-p.x, -p.y * 0.5)) + Take(v.uv + float2(0, -p.y * 0.5)) +
                        Take(v.uv + float2(-p.x, p.y * 0.5)) + Take(v.uv + float2(0, p.y * 0.5))) * 0.25;
    return float2(dot(rgb, float3(-0.114572, -0.385428, 0.5)), dot(rgb, float3(0.5, -0.454153, -0.045847))) * (224.0 / 255.0) + 128.0 / 255.0;
}
