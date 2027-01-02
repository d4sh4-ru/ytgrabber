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
import { OfflineQuotaService } from './offline-quota.service';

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
            createWritable: async (opts?: { keepExistingData?: boolean }) => {
                let bytes = opts?.keepExistingData
                    ? this.files.get(name)!.slice()
                    : new Uint8Array();
                let offset = 0;
                return {
                    truncate: async (size: number) => {
                        bytes = bytes.slice(0, size);
                    },
                    seek: async (position: number) => {
                        offset = position;
                    },
                    write: async (value: Uint8Array) => {
                        if (offset + value.length > bytes.length) {
                            const enlarged = new Uint8Array(offset + value.length);
                            enlarged.set(bytes);
                            bytes = enlarged;
                        }
                        bytes.set(value, offset);
                        offset += value.length;
                    },
                    abort: async () => undefined,
                    close: async () => {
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
    let locksBefore: PropertyDescriptor | undefined;
    let urlBefore: PropertyDescriptor | undefined;
    let revokeBefore: PropertyDescriptor | undefined;

    beforeEach(() => {
        localStorage.clear();
        root = new MemoryDirectory();
        vi.stubGlobal('indexedDB', new IDBFactory());
        storageBefore = Object.getOwnPropertyDescriptor(navigator, 'storage');
        locksBefore = Object.getOwnPropertyDescriptor(navigator, 'locks');
        Object.defineProperty(navigator, 'locks', {
            configurable: true,
            value: {
                request: async (_name: string, _opts: unknown, run: (lock: unknown) => unknown) =>
                    run({}),
            },
        });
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
        if (locksBefore) Object.defineProperty(navigator, 'locks', locksBefore);
        else Reflect.deleteProperty(navigator, 'locks');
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

    function interrupted(etag: string | null = '"original"') {
        const headers = new Headers({ 'Content-Type': 'video/mp4', 'Content-Length': '4' });
        if (etag) headers.set('ETag', etag);
        let sent = false;
        return new Response(
            new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (!sent) {
                        sent = true;
                        controller.enqueue(new Uint8Array([0, 1]));
                    } else controller.error(new TypeError('connection suspended'));
                },
            }),
            { headers },
        );
    }

    it('persists interrupted bytes, restores the pending job, and resumes via If-Range', async () => {
        await prepare();
        const fetcher = vi
            .fn()
            .mockResolvedValueOnce(interrupted())
            .mockResolvedValueOnce(
                new Response(new Uint8Array([2, 3]), {
                    status: 206,
                    headers: {
                        'Content-Type': 'video/mp4',
                        'Content-Length': '2',
                        'Content-Range': 'bytes 2-3/4',
                        ETag: '"original"',
                    },
                }),
            );
        vi.stubGlobal('fetch', fetcher);
        expect(await service.save(item())).toBe(false);
        expect(service.pendingFor(item())?.received).toBe(2);
        expect(service.copyFor(item())).toBeUndefined();
        expect(service.bytes).toBe(2);
        expect((await changeSnapshot(readOwner()!))?.partials?.[0].received).toBe(2);
        // Recreate the service to model termination and reopening of the PWA.
        TestBed.resetTestingModule();
        TestBed.configureTestingModule({
            providers: [{ provide: Transport, useValue: transport }],
        });
        service = TestBed.inject(OfflineLibraryService);
        await service.authorize(session());
        expect(service.pendingFor(item())?.received).toBe(2);
        expect(await service.save(item())).toBe(true);
        expect(fetcher.mock.calls[1][1].headers).toEqual({
            Range: 'bytes=2-',
            'If-Range': '"original"',
        });
        const copy = service.copyFor(item())!;
        expect(root.dirs.values().next().value!.files.get(copy.fileName)).toEqual(
            new Uint8Array([0, 1, 2, 3]),
        );
        expect(service.pendingFor(item())).toBeUndefined();
    });

    it('discards the old prefix when If-Range receives a replacement 200', async () => {
        await prepare();
        const fetcher = vi
            .fn()
            .mockResolvedValueOnce(interrupted())
            .mockResolvedValueOnce(
                new Response(new Uint8Array([5, 6, 7, 8]), {
                    headers: {
                        'Content-Type': 'video/mp4',
                        'Content-Length': '4',
                        ETag: '"replacement"',
                    },
                }),
            );
        vi.stubGlobal('fetch', fetcher);
        expect(await service.save(item())).toBe(false);
        expect(await service.save(item())).toBe(true);
        const copy = service.copyFor(item())!;
        expect(root.dirs.values().next().value!.files.get(copy.fileName)).toEqual(
            new Uint8Array([5, 6, 7, 8]),
        );
    });

    it('never appends missing validators or publishes mismatched range responses', async () => {
        await prepare();
        const fetcher = vi
            .fn()
            .mockResolvedValueOnce(interrupted(null))
            .mockResolvedValueOnce(interrupted())
            .mockResolvedValueOnce(
                new Response(new Uint8Array([2, 3]), {
                    status: 206,
                    headers: {
                        'Content-Type': 'video/mp4',
                        'Content-Length': '2',
                        'Content-Range': 'bytes 2-3/4',
                        ETag: '"not-original"',
                    },
                }),
            );
        vi.stubGlobal('fetch', fetcher);
        expect(await service.save(item())).toBe(false);
        expect(service.pendingFor(item())?.received).toBe(0);
        expect(await service.save(item())).toBe(false);
        expect(fetcher.mock.calls[1][1].headers).toBeUndefined();
        await expect(service.save(item())).rejects.toThrow('неверный диапазон');
        expect(service.pendingFor(item())).toBeUndefined();
        expect(service.copyFor(item())).toBeUndefined();
        expect(service.bytes).toBe(0);
    });

    it('cancels paused transfers without keeping a quota reservation or local file', async () => {
        await prepare();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(interrupted()));
        expect(await service.save(item())).toBe(false);
        await service.discardPartial(item());
        expect(service.pendingFor(item())).toBeUndefined();
        expect(service.bytes).toBe(0);
        expect(root.dirs.values().next().value!.files.size).toBe(0);
    });

    it('resumes only the last committed checkpoint if uncommitted bytes remain on disk', async () => {
        await prepare();
        const fetcher = vi
            .fn()
            .mockResolvedValueOnce(interrupted())
            .mockResolvedValueOnce(
                new Response(new Uint8Array([2, 3]), {
                    status: 206,
                    headers: {
                        'Content-Type': 'video/mp4',
                        'Content-Length': '2',
                        'Content-Range': 'bytes 2-3/4',
                        ETag: '"original"',
                    },
                }),
            );
        vi.stubGlobal('fetch', fetcher);
        expect(await service.save(item())).toBe(false);
        const partial = service.pendingFor(item())!;
        root.dirs
            .values()
            .next()
            .value!.files.set(partial.fileName, new Uint8Array([0, 1, 99]));
        expect(await service.save(item())).toBe(true);
        expect(fetcher.mock.calls[1][1].headers).toEqual({
            Range: 'bytes=2-',
            'If-Range': '"original"',
        });
        expect(root.dirs.values().next().value!.files.get(partial.fileName)).toEqual(
            new Uint8Array([0, 1, 2, 3]),
        );
    });

    it('respects changed quota for new reservations, but never deletes or fails existing reservations solely on lowering', async () => {
        const big = item('big', 3 * 1024 ** 3);
        await service.authorize(session());
        await service.remember([big, item()]);
        const fetcher = vi.fn().mockRejectedValue(new TypeError('connection suspended'));
        vi.stubGlobal('fetch', fetcher);
        await expect(service.save(big)).rejects.toThrow('Недостаточно места');
        expect(fetcher).not.toHaveBeenCalled();
        const quota = TestBed.inject(OfflineQuotaService);
        quota.setLimit(null);
        expect(await service.save(big)).toBe(false);
        expect(service.pendingFor(big)?.size).toBe(big.sizeBytes);
        quota.setLimit(2 * 1024 ** 3);
        expect(await service.save(big)).toBe(false);
        await expect(service.save(item())).rejects.toThrow('Недостаточно места');
        expect(fetcher).toHaveBeenCalledTimes(2);
        await service.discardPartial(big);
        respond();
        expect(await service.save(item())).toBe(true);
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
        await expect(service.playback(item())).rejects.toThrow('Локальная копия отсутствует');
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

    it('does not open a pending copy offline but leaves the server source available online', async () => {
        await prepare();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(interrupted()));
        expect(await service.save(item())).toBe(false);
        expect((await service.playback(item())).mediaUrl).toBe(item().mediaUrl);
        await service.restore();
        await expect(service.playback(item())).rejects.toThrow('Загрузка не завершена');
        expect(service.copyFor(item())).toBeUndefined();
        expect(service.pendingFor(item())?.received).toBe(2);
    });

    it('only provides a fallback for a verified current-generation complete copy URL', async () => {
        await prepare();
        respond();
        await service.save(item());
        const playable = await service.playback(item());
        expect(service.serverFallbackFor(playable)).toBe('/media/a/file.mp4');
        expect(service.serverFallbackFor({ ...playable, mediaUrl: 'blob:foreign' })).toBe('');
        expect(service.serverFallbackFor({ ...playable, downloadedAt: 'different' })).toBe('');
        await service.restore();
        expect(service.serverFallbackFor(playable)).toBe('');
        await service.authorize(session('new-user'));
        await service.remember([item()]);
        expect(service.serverFallbackFor(playable)).toBe('');
    });

    it('keeps a completed copy on temporary handle failure and switches only online playback to server', async () => {
        await prepare();
        respond();
        await service.save(item());
        vi.spyOn(root, 'getDirectoryHandle').mockRejectedValue(
            new DOMException('busy', 'NotReadableError'),
        );
        expect((await service.playback(item())).mediaUrl).toBe(item().mediaUrl);
        expect(service.copyFor(item())).toBeDefined();
        await service.restore();
        await expect(service.playback(item())).rejects.toThrow(
            'Не удалось прочитать локальную копию',
        );
        expect(service.copyFor(item())).toBeDefined();
        vi.restoreAllMocks();
    });

    it('removes wrong-sized copies instead of letting the local player try an incomplete file', async () => {
        await prepare();
        respond();
        await service.save(item());
        const copy = service.copyFor(item())!;
        root.dirs
            .values()
            .next()
            .value!.files.set(copy.fileName, new Uint8Array([0, 1]));
        expect((await service.playback(item())).mediaUrl).toBe(item().mediaUrl);
        expect(service.copyFor(item())).toBeUndefined();
        expect(root.dirs.values().next().value!.files.size).toBe(0);
    });

    it('reopens video with a fresh blob URL without invalidating the complete copy', async () => {
        await prepare();
        respond();
        await service.save(item());
        vi.mocked(URL.createObjectURL)
            .mockReturnValueOnce('blob:first')
            .mockReturnValueOnce('blob:second');
        const first = await service.playback(item());
        const second = await service.playback(item());
        expect(first.mediaUrl).toBe('blob:first');
        expect(second.mediaUrl).toBe('blob:second');
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first');
        expect(service.serverFallbackFor(first)).toBe('');
        expect(service.serverFallbackFor(second)).toBe(item().mediaUrl);
        expect(service.copyFor(item())).toBeDefined();
    });

    it('exports the complete OPFS File locally with media type and a safe title, never reading all bytes', async () => {
        const record = { ...item(), title: '../My: clip? ' };
        await service.authorize(session());
        await service.remember([record]);
        respond();
        await service.save(record);
        const playable = await service.playback(record);
        const fetcher = vi.fn().mockRejectedValue(new Error('no network'));
        vi.stubGlobal('fetch', fetcher);
        const exported = await service.prepareLocalExport(playable);
        expect(exported.file).toBeInstanceOf(File);
        expect(exported.file.name).toBe('_My_ clip_.mp4');
        expect(exported.file.type).toBe('video/mp4');
        expect(exported.file.size).toBe(4);
        expect(service.isLocalExportCurrent(playable, exported)).toBe(true);
        expect(fetcher).not.toHaveBeenCalled();
        expect(service.copyFor(record)).toBeDefined();
    });

    it('refuses partial or unowned blobs and a prepared export across session changes', async () => {
        await prepare();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(interrupted()));
        expect(await service.save(item())).toBe(false);
        await expect(
            service.prepareLocalExport({ ...item(), mediaUrl: 'blob:partial' }),
        ).rejects.toThrow();
        await service.discardPartial(item());
        respond();
        await service.save(item());
        const playable = await service.playback(item());
        const exported = await service.prepareLocalExport(playable);
        await expect(
            service.prepareLocalExport({ ...playable, mediaUrl: 'blob:foreign' }),
        ).rejects.toThrow();
        await service.authorize(session('new-user'));
        expect(service.isLocalExportCurrent(playable, exported)).toBe(false);
        expect(() => service.localExportDownloadUrl(playable, exported)).toThrow('недоступна');
    });

    it('does not export an absent or incomplete file and retains the copy metadata on failure', async () => {
        await prepare();
        respond();
        await service.save(item());
        const playable = await service.playback(item());
        const copy = service.copyFor(item())!;
        root.dirs
            .values()
            .next()
            .value!.files.set(copy.fileName, new Uint8Array([1]));
        await expect(service.prepareLocalExport(playable)).rejects.toThrow('неполная');
        expect(service.copyFor(item())).toBeDefined();
        root.dirs.clear();
        await expect(service.prepareLocalExport(playable)).rejects.toThrow(
            'прочитать локальный файл',
        );
    });

    it('exports a separate octet-stream download without media navigation and revokes it on logout', async () => {
        await prepare();
        respond();
        await service.save(item());
        const playable = await service.playback(item());
        const prepared = await service.prepareLocalExport(playable);
        vi.mocked(URL.createObjectURL).mockReturnValueOnce('blob:export');
        expect(service.localExportDownloadUrl(playable, prepared)).toBe('blob:export');
        const blob = vi.mocked(URL.createObjectURL).mock.calls.at(-1)![0] as Blob;
        expect(blob.type).toBe('application/octet-stream');
        expect(blob.size).toBe(prepared.file.size);
        expect(prepared.file.type).toBe('video/mp4');
        const count = vi.mocked(URL.createObjectURL).mock.calls.length;
        expect(service.localExportDownloadUrl(playable, prepared)).toBe('blob:export');
        expect(URL.createObjectURL).toHaveBeenCalledTimes(count);
        await service.clear();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:export');
        expect(service.isLocalExportCurrent(playable, prepared)).toBe(false);
    });
});
