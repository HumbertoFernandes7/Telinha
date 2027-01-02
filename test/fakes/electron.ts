/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Fake `electron` for the main-process modules (native.ts). tsconfig.test.json maps the import here. Only what the
// plugin uses: desktopCapturer.getSources and a Session's setDisplayMediaRequestHandler. A test builds the IPC
// event itself:
//   const session = new FakeSession();
//   native.prepareDisplayMedia(ipcEvent(session), "screen:0:0", "Tela", false);
//   await session.requestDisplayMedia({ audioRequested: false });   // what getDisplayMedia would trigger

export interface FakeDesktopSource {
    id: string;
    name: string;
    display_id?: string;
    appIcon?: unknown;
    thumbnail: { isEmpty(): boolean; toDataURL(): string; toJPEG(quality: number): Buffer; toPNG(): Buffer; getSize(): { width: number; height: number; }; };
}

/** A desktopCapturer source; `thumbnail` null = an empty NativeImage. toJPEG returns the bytes of "jpeg:<id>". */
export function fakeSource(id: string, name: string, thumbnail: string | null = "data:image/png;base64,AAAA"): FakeDesktopSource {
    return {
        id,
        name,
        thumbnail: {
            isEmpty: () => thumbnail == null,
            toDataURL: () => thumbnail ?? "",
            toJPEG: () => Buffer.from(thumbnail == null ? "" : `jpeg:${id}`),
            toPNG: () => Buffer.from(thumbnail == null ? "" : `png:${id}`),
            getSize: () => (thumbnail ? { width: 320, height: 180 } : { width: 0, height: 0 })
        }
    };
}

export const desktopCapturer = {
    /** options of every getSources call, oldest first */
    calls: [] as unknown[],
    sources: [fakeSource("screen:0:0", "Tela 1"), fakeSource("window:1234:0", "Jogo")] as FakeDesktopSource[],
    getSourcesImpl: null as ((opts: unknown) => Promise<FakeDesktopSource[]>) | null,
    getSources(opts: unknown): Promise<FakeDesktopSource[]> {
        desktopCapturer.calls.push(opts);
        return desktopCapturer.getSourcesImpl ? desktopCapturer.getSourcesImpl(opts) : Promise.resolve(desktopCapturer.sources);
    },
    reset() {
        desktopCapturer.calls.length = 0;
        desktopCapturer.sources = [fakeSource("screen:0:0", "Tela 1"), fakeSource("window:1234:0", "Jogo")];
        desktopCapturer.getSourcesImpl = null;
    }
};

type DisplayMediaHandler = (request: { audioRequested?: boolean; videoRequested?: boolean; frame?: unknown; }, callback: (streams: unknown) => void) => unknown;

export class FakeSession {
    handler: DisplayMediaHandler | null = null;
    /** every setDisplayMediaRequestHandler argument (null = removed), oldest first */
    readonly handlerHistory: (DisplayMediaHandler | null)[] = [];

    setDisplayMediaRequestHandler(handler: DisplayMediaHandler | null) {
        this.handler = handler;
        this.handlerHistory.push(handler);
    }

    /**
     * Chromium asking for a capture (what getDisplayMedia triggers): calls the installed handler and resolves with
     * what it passed to callback ({} = denied). Like Electron, callback({}) throws synchronously.
     */
    async requestDisplayMedia(request: { audioRequested?: boolean; } = {}): Promise<{ streams: unknown; } | null> {
        if (!this.handler) return null;
        let result: { streams: unknown; } | null = null;
        await this.handler({ videoRequested: true, ...request }, streams => {
            result = { streams };
            if (streams && typeof streams === "object" && !Object.keys(streams).length) throw new TypeError("Video was requested, but no video stream was provided");
        });
        return result;
    }
}

export const session = { defaultSession: new FakeSession() };

/** The IpcMainInvokeEvent a native receives as its first argument. */
export function ipcEvent(s: FakeSession = session.defaultSession): any {
    return { sender: { session: s }, frameId: 1, processId: 1 };
}

export const app = {
    getPath: (name: string) => `C:\\fake\\${name}`,
    getVersion: () => "1.0.9002",
    /** what getGPUInfo("basic") resolves with (default: one active NVIDIA RTX 3070) */
    gpuInfo: { gpuDevice: [{ active: true, vendorId: 0x10DE, deviceId: 0x2484, driverVersion: "32.0.15.6094" }] } as unknown,
    /** replace to make getGPUInfo reject or hang */
    getGPUInfoImpl: null as ((infoType: string) => Promise<unknown>) | null,
    getGPUInfo(infoType: string): Promise<unknown> {
        return app.getGPUInfoImpl ? app.getGPUInfoImpl(infoType) : Promise.resolve(app.gpuInfo);
    },
    /** what getAppMetrics() answers (default: this process as the browser, and a GPU process); replace per test */
    appMetrics: [{ pid: process.pid, type: "Browser" }, { pid: 51_234, type: "GPU" }] as unknown[],
    /** replace to make getAppMetrics throw */
    getAppMetricsImpl: null as (() => unknown[]) | null,
    getAppMetrics(): any[] {
        return app.getAppMetricsImpl ? app.getAppMetricsImpl() : app.appMetrics;
    },
    /** app.on listeners by event (never removed: like the plugin's natives, they live as long as the process) */
    listeners: {} as Record<string, ((...args: any[]) => void)[]>,
    /** replace to make app.on throw */
    onImpl: null as ((event: string) => void) | null,
    on(event: string, fn: (...args: any[]) => void) {
        app.onImpl?.(event);
        (app.listeners[event] ??= []).push(fn);
        return app;
    },
    /** test helper: what Electron does when the event happens (e.g. "child-process-gone" with { type: "GPU" }) */
    emit(event: string, ...args: unknown[]) {
        for (const fn of app.listeners[event] ?? []) fn(...args);
    },
    relaunch() { },
    exit() { }
};

export const screen = {
    /** what getAllDisplays() answers (default: one external monitor); replace per test. bounds in DIP; nativeOrigin in real pixels */
    displays: [{ id: 1, internal: false }] as {
        id: number; internal?: boolean; scaleFactor?: number;
        bounds?: { x: number; y: number; width: number; height: number; }; nativeOrigin?: { x: number; y: number; };
    }[],
    /** replace to make getAllDisplays throw */
    getAllDisplaysImpl: null as (() => unknown[]) | null,
    getAllDisplays(): any[] {
        return screen.getAllDisplaysImpl ? screen.getAllDisplaysImpl() : screen.displays;
    },
    /** like Windows: the point's monitor decides the scale */
    dipToScreenPoint({ x, y }: { x: number; y: number; }) {
        const d = screen.displays.find(({ bounds: b }) => b && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height);
        if (!d?.bounds || !d.nativeOrigin) return { x, y };
        const scale = d.scaleFactor ?? 1;
        return { x: Math.round(d.nativeOrigin.x + (x - d.bounds.x) * scale), y: Math.round(d.nativeOrigin.y + (y - d.bounds.y) * scale) };
    }
};

export const ipcMain = { handle() { }, on() { }, removeHandler() { } };

/** One texture of the fake sharedTexture: who still holds it, as Electron counts (this process, and the page once it answered). */
export class FakeTexture {
    main = true;
    page = false;
    freed = false;
    /** subtle.release() calls: the only way to free what a reloaded page took along; tells nobody */
    forced = 0;
    readonly subtle = {
        release: () => {
            this.forced++;
            this.freed = true;
        }
    };

    constructor(readonly options: { textureInfo: any; allReferencesReleased?: () => void; }) { }

    release() {
        if (!this.main) throw new Error("not found");
        this.main = false;
        this.check();
    }

    /** the page closed its last VideoFrame */
    pageRelease() {
        this.page = false;
        this.check();
    }

    private check() {
        if (this.main || this.page || this.freed) return;
        this.freed = true;
        this.options.allReferencesReleased?.();
    }
}

/** A sendSharedTexture still without an answer. answer() = the page imported it; expire() = Electron's 1 s is over. */
export interface FakeSend { tex: FakeTexture; frame: unknown; args: any[]; answer(): void; expire(): void; }

/** Electron's experimental sharedTexture, main process side. A test plays the page: sends[n].answer(), then tex.pageRelease(). */
export const sharedTexture = {
    imported: [] as FakeTexture[],
    sends: [] as FakeSend[],
    /** replace to make the import throw */
    importImpl: null as (() => void) | null,
    importSharedTexture(options: FakeTexture["options"]) {
        sharedTexture.importImpl?.();
        const tex = new FakeTexture(options);
        sharedTexture.imported.push(tex);
        return tex;
    },
    sendSharedTexture({ frame, importedSharedTexture: tex }: { frame: unknown; importedSharedTexture: FakeTexture; }, ...args: unknown[]) {
        return new Promise<void>((resolve, reject) => {
            sharedTexture.sends.push({
                tex, frame, args,
                answer: () => {
                    tex.page = true;
                    resolve();
                },
                expire: () => reject(new Error("transfer shared texture timed out"))
            });
        });
    },
    reset() {
        sharedTexture.imported.length = sharedTexture.sends.length = 0;
        sharedTexture.importImpl = null;
    }
};
