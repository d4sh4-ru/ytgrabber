import { TestBed } from '@angular/core/testing';
import { IDBFactory } from 'fake-indexeddb';
import { Transport } from '../api/transport';
import { model } from '../api/models';
import { FakeTransport } from '../testing/fake-transport';
import type { SessionInfo } from '../api/session';
import { bypassServiceWorker } from '../shared/media-url';
import { OfflineLibraryService, isNetworkFailure } from './offline-library.service';
import { changeSnapshot, localMediaUrl, readOwner } from './offline-store';
import { HttpStatusError } from '../api/http-transport';

const session = (userId = 'user-a', deviceId = 'device-a'): SessionInfo => ({
    authenticated: true,
    deviceId,
    user: { id: userId, name: userId, role: 'user', createdAt: '' },
});
const item = (id = 'a', size = 4) =>
    model.VideoRecord.createFrom({
        id,
        title: 'Test fixture',
        mediaUrl: '/media/' + id + '/file.mp4',
        thumbnailUrl: '',
        downloadedAt: '2027-01-01',
        mediaKind: 'video',
        sizeBytes: size,
        positionSeconds: 2,
        durationSeconds: 120,
        sourceUrl: 'https://example.test/private',
        filePath: '/private/path',
    });

class MemoryDirectory {
    files = new Map<string, Uint8Array>();
    dirs = new Map<string, MemoryDirectory>();
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        if (!this.dirs.has(name) && opts?.create) this.dirs.set(name, new MemoryDirectory());
        if (!this.dirs.has(name)) throw new DOMException('missing', 'NotFoundError');
        return this.dirs.get(name)!;
    }
    async getFileHandle(name: string, opts?: { create?: boolean }) {
        if (!this.files.has(name) && opts?.create) this.files.set(name, new Uint8Array());
        if (!this.files.has(name)) throw new DOMException('missing', 'NotFoundError');
        return {
            getFile: async () => new File([this.files.get(name)! as Uint8Array<ArrayBuffer>], name),
            createWritable: async () => {
                const chunks: Uint8Array[] = [];
                return {
                    write: async (bytes: Uint8Array) => {
                        chunks.push(bytes.slice());
                    },
                    abort: async () => undefined,
                    close: async () => {
                        const bytes = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
                        let offset = 0;
                        for (const chunk of chunks) {
                            bytes.set(chunk, offset);
                            offset += chunk.length;
                        }
                        this.files.set(name, bytes);
                    },
                };
            },
        };
    }
    async removeEntry(name: string) {
        this.files.delete(name);
        this.dirs.delete(name);
    }
}

class OfflineTransport extends FakeTransport {
    public readonly updates: [string, number][] = [];
    public override call<T>(method: string, args: readonly unknown[] = []): Promise<T> {
        if (method === 'SavePlaybackPosition') {
            this.updates.push([String(args[0]), Number(args[1])]);
            return Promise.resolve(args[1] as T);
        }
        return super.call<T>(method, args);
    }
}

describe('OfflineLibraryService', () => {
    let service: OfflineLibraryService;
    let transport: OfflineTransport;
    let root: MemoryDirectory;
    let storageBefore: PropertyDescriptor | undefined;
    let urlBefore: PropertyDescriptor | undefined;
    let revokeBefore: PropertyDescriptor | undefined;

    beforeEach(() => {
        localStorage.clear();
        root = new MemoryDirectory();
        vi.stubGlobal('indexedDB', new IDBFactory());
        storageBefore = Object.getOwnPropertyDescriptor(navigator, 'storage');
        urlBefore = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
        revokeBefore = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: {
                getDirectory: async () => root,
                estimate: async () => ({ usage: 0, quota: 4 * 1024 ** 3 }),
                persist: async () => true,
            },
        });
        Object.defineProperty(URL, 'createObjectURL', {
            configurable: true,
            value: vi.fn(() => 'blob:test-local'),
        });
        Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
        transport = new OfflineTransport();
        transport.isDesktop = false;
        TestBed.configureTestingModule({
            providers: [{ provide: Transport, useValue: transport }],
        });
        service = TestBed.inject(OfflineLibraryService);
    });

    afterEach(async () => {
        await service.clear();
        if (storageBefore) Object.defineProperty(navigator, 'storage', storageBefore);
        else Reflect.deleteProperty(navigator, 'storage');
        if (urlBefore) Object.defineProperty(URL, 'createObjectURL', urlBefore);
        else Reflect.deleteProperty(URL, 'createObjectURL');
        if (revokeBefore) Object.defineProperty(URL, 'revokeObjectURL', revokeBefore);
        else Reflect.deleteProperty(URL, 'revokeObjectURL');
        vi.unstubAllGlobals();
        localStorage.clear();
    });

    async function prepare() {
        await service.authorize(session());
        await service.remember([item()]);
    }

    function respond(status = 200, bytes = 4, mime = 'video/mp4') {
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(new Uint8Array(bytes), {
                        status,
                        headers: { 'Content-Type': mime, 'Content-Length': String(bytes) },
                    }),
            ),
        );
    }

    it('saves a complete file and plays it locally after restoring the snapshot', async () => {
        await prepare();
        respond();
        await service.save(item());
        expect(service.bytes).toBe(4);
        expect(service.copyFor(item())).toBeDefined();
        expect((await service.restore())?.items[0].filePath).toBe('');
        expect(service.snapshot()?.items[0].sourceUrl).toBe('');
        expect((await service.playback(item())).mediaUrl).toBe('blob:test-local');
        await service.remove(item());
        expect(service.copyFor(item())).toBeUndefined();
        expect(service.bytes).toBe(0);
        await expect(service.playback(item())).rejects.toThrow('не сохранён офлайн');
    });

    it('rejects partial, truncated and wrong-type downloads without a committed copy', async () => {
        await prepare();
        respond(206);
        await expect(service.save(item())).rejects.toThrow();
        respond(200, 3);
        await expect(service.save(item())).rejects.toThrow();
        respond(200, 4, 'text/html');
        await expect(service.save(item())).rejects.toThrow();
        expect(service.copyFor(item())).toBeUndefined();
        expect(service.bytes).toBe(0);
    });

    it('removes snapshots and copies when an account or device changes or authentication is lost', async () => {
        await prepare();
        respond();
        await service.save(item());
        const old = readOwner()!;
        await service.authorize(session('user-b', 'device-b'));
        expect(await changeSnapshot(old)).toBeNull();
        expect(root.dirs.size).toBe(0);
        expect(await service.restore()).toBeNull();
        await service.remember([item('b')]);
        await service.authorize({ authenticated: false });
        expect(readOwner()).toBeNull();
        expect(await service.restore()).toBeNull();
    });

    it('does not make the copied file playable when storage was cleared by the browser', async () => {
        await prepare();
        respond();
        await service.save(item());
        root.dirs.clear();
        await service.restore();
        await expect(service.playback(item())).rejects.toThrow('Браузер удалил');
        expect(service.copyFor(item())).toBeUndefined();
    });

    it('does not commit in-flight media after the account changes', async () => {
        await prepare();
        let finish!: (response: Response) => void;
        vi.stubGlobal(
            'fetch',
            vi.fn(
                () =>
                    new Promise((resolve) => {
                        finish = resolve;
                    }),
            ),
        );
        const pending = service.save(item());
        await vi.waitFor(() => expect(finish).toBeDefined());
        await service.authorize(session('user-b', 'device-b'));
        finish(new Response(new Uint8Array(4), { headers: { 'Content-Type': 'video/mp4' } }));
        await expect(pending).rejects.toThrow();
        expect(service.snapshot()).toBeNull();
        expect(root.dirs.size).toBe(0);
    });

    it('keeps offline positions and syncs only against the unchanged server base', async () => {
        await prepare();
        await service.restore();
        await service.savePosition('a', 12);
        expect(service.snapshot()?.positions[0].seconds).toBe(12);
        expect(transport.updates).toEqual([]);
        await service.authorize(session());
        expect((await service.syncPositions([item()]))[0].positionSeconds).toBe(12);
        expect(transport.updates).toEqual([['a', 12]]);
        await service.savePosition('a', 20);
        const remote = { ...item(), positionSeconds: 33 };
        expect((await service.syncPositions([remote]))[0].positionSeconds).toBe(33);
        expect(transport.updates).toEqual([['a', 12]]);
        expect(service.snapshot()?.positions).toEqual([]);
    });

    it('does not mistake authorization errors or remote file URLs for offline data', () => {
        expect(isNetworkFailure(new HttpStatusError(401, 'login'))).toBe(false);
        expect(isNetworkFailure(new HttpStatusError(403, 'denied'))).toBe(false);
        expect(isNetworkFailure(new HttpStatusError(503, 'unavailable'))).toBe(true);
        expect(isNetworkFailure(new TypeError('network'))).toBe(true);
        expect(localMediaUrl('https://outside.test/media/a/file.mp4')).toBe('');
        expect(localMediaUrl('/media/a/file.mp4?token=secret')).toBe('');
        expect(bypassServiceWorker('blob:local')).toBe('blob:local');
    });
});
