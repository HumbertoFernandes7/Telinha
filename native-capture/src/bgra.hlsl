// SPDX-License-Identifier: GPL-3.0-or-later
// BGRA da captura -> BGRA no tamanho da live, com os mesmos valores (sRGB, faixa cheia). O lugar e o tamanho sao os do nv12.hlsl.

#include "nv12.hlsl"

float4 PsBgraCopy(Varying v) : SV_Target { return float4(Take(v.uv), 1); }

float4 PsBgraScale(Varying v) : SV_Target { return float4(Average(v.uv), 1); }
