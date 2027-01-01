/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// SDPs with the shape Chromium 152 (Electron 44, Discord) writes, for the tests of the short codec list (core/sdp.ts →
// gpuOnly, core/peerConnection.ts): every video codec it lists with a GPU, each with its rtx, plus red and ulpfec, the same
// lines sdp.test.ts and sdp.h265.test.ts use. `answerTo` plays the other side of a negotiation.

export type CodecLine = [pt: number, rtx: number, name: string, fmtp: string];
export type Direction = "sendrecv" | "sendonly" | "recvonly" | "inactive";

export const h264Fmtp = (mode: 0 | 1, profile: string) => `level-asymmetry-allowed=1;packetization-mode=${mode};profile-level-id=${profile}`;

/** The video codecs of a Chromium 152 with H.264 (Baseline and High), H.265 and AV1 on the GPU, in its order. */
export const CHROMIUM_LINES: CodecLine[] = [
    [96, 97, "VP8", ""], [103, 104, "H264", h264Fmtp(1, "42001f")], [107, 108, "H264", h264Fmtp(0, "42001f")], [109, 114, "H264", h264Fmtp(1, "42e01f")],
    [115, 116, "H264", h264Fmtp(0, "42e01f")], [117, 118, "H264", h264Fmtp(1, "4d001f")], [45, 46, "AV1", "level-idx=5;profile=0;tier=0"],
    [47, 48, "AV1", "level-idx=5;profile=1;tier=0"], [98, 99, "VP9", "profile-id=0"], [100, 101, "VP9", "profile-id=2"],
    [119, 120, "H264", h264Fmtp(1, "640032")], [49, 50, "H265", "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST"],
    [51, 52, "H265", "level-id=180;profile-id=2;tier-flag=0;tx-mode=SRST"]
];

/** The same list without some codecs (a viewer that does not have them). */
export const without = (...names: string[]) => CHROMIUM_LINES.filter(([, , name]) => !names.includes(name));

export function videoSection({ mid = "1", direction = "recvonly" as Direction | null, lines = CHROMIUM_LINES, extra = [] as string[] } = {}) {
    const pts = [...lines.flatMap(([pt, rtx]) => [pt, rtx]), 123, 124, 125];
    return [
        `m=video 9 UDP/TLS/RTP/SAVPF ${pts.join(" ")}`, "c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0", "a=ice-ufrag:Hd8x", "a=ice-pwd:qYb0WvG1aR9m3jJ2XoVwZt7p",
        "a=setup:active", `a=mid:${mid}`, ...extra, "a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
        ...(direction ? [`a=${direction}`] : []), "a=rtcp-mux", "a=rtcp-rsize",
        ...lines.flatMap(([pt, rtx, name, fmtp]) => [
            `a=rtpmap:${pt} ${name}/90000`, `a=rtcp-fb:${pt} transport-cc`, `a=rtcp-fb:${pt} nack pli`, ...(fmtp ? [`a=fmtp:${pt} ${fmtp}`] : []),
            `a=rtpmap:${rtx} rtx/90000`, `a=fmtp:${rtx} apt=${pt}`
        ]),
        "a=rtpmap:123 red/90000", "a=rtpmap:124 rtx/90000", "a=fmtp:124 apt=123", "a=rtpmap:125 ulpfec/90000"
    ];
}

export const AUDIO = ["m=audio 9 UDP/TLS/RTP/SAVPF 111 63", "c=IN IP4 0.0.0.0", "a=mid:0", "a=sendrecv", "a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10;useinbandfec=1", "a=rtpmap:63 red/48000/2", "a=fmtp:63 111/111"];
const HEAD = ["v=0", "o=- 4611731400430051336 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1", "a=extmap-allow-mixed"];

export const sdpOf = (...sections: string[][]) => [...HEAD, ...sections.flat(), ""].join("\r\n");

/** The lines of the m-section `mid`. */
export function sectionOf(sdp: string, mid: string): string[] {
    const section = sdp.split(/^(?=m=)/m).find(s => s.includes(`a=mid:${mid}\r\n`));
    if (!section) throw new Error(`no m-section with mid ${mid}`);
    return section.trimEnd().split("\r\n");
}

/** The payload types of the m= line of `mid`, in order. */
export const payloadsOf = (sdp: string, mid = "1") => sectionOf(sdp, mid)[0].split(" ").slice(3);

/** What `mid` lists, in order, as "VP8", "H264 1 42001f" (packetization-mode and profile), "rtx→96". */
export function codecsOf(sdp: string, mid = "1"): string[] {
    const lines = sectionOf(sdp, mid);
    return payloadsOf(sdp, mid).map(pt => {
        const name = lines.map(l => new RegExp(`^a=rtpmap:${pt} ([^/]+)/`).exec(l)?.[1]).find(Boolean) ?? "?";
        const fmtp = lines.find(l => l.startsWith(`a=fmtp:${pt} `)) ?? "";
        if (name === "rtx") return `rtx→${/apt=(\d+)/.exec(fmtp)?.[1]}`;
        return name === "H264" ? `H264 ${/packetization-mode=(\d)/.exec(fmtp)?.[1]} ${/profile-level-id=(\w+)/.exec(fmtp)?.[1]}` : name;
    });
}

/** The codecs of `mid` that carry video (no rtx, red, ulpfec). */
export const videoCodecsOf = (sdp: string, mid = "1") => codecsOf(sdp, mid).filter(c => !/^(rtx|red|ulpfec)/.test(c));

/** VP8, VP9 and the H.264 variants Chromium encodes with OpenH264: what may never be left in the list of an automatic send. */
export const ON_THE_CPU = /^(VP8|VP9|H264 0 |H264 1 42e0)/;

/** What Chromium answers to `offer`: the codecs of the offer it also has (`lines`), in the offer's order. */
export function answerTo(offer: string, { mid = "1", direction = "recvonly" as Direction, lines = CHROMIUM_LINES } = {}): string {
    const has = new Set(lines.map(([pt]) => String(pt)));
    const wanted = payloadsOf(offer, mid).filter(pt => has.has(pt)).map(pt => lines.find(([p]) => String(p) === pt)!);
    return sdpOf(AUDIO, videoSection({ mid, direction, lines: wanted }));
}
