import { IDBFactory } from 'fake-indexeddb';
import { model } from '../api/models';
import { OfflineOwner, writeOwner } from './offline-store';
import { OfflineCoversService, PREVIEW_BUDGET, PREVIEW_LIMIT } from './offline-covers.service';

const owner: OfflineOwner = {
    userId: 'user-a',
    deviceId: 'dev-a',
    generation: '11111111-1111-4111-8111-111111111111',
};
const other: OfflineOwner = {
    userId: 'user-b',
    deviceId: 'dev-b',
    generation: '22222222-2222-4222-8222-222222222222',
};
const record = (id: string, thumb = `/media/${id}/thumbnail.jpg`, mediaKind = 'video') =>
    model.VideoRecord.createFrom({
        id,
        mediaKind,
        mediaUrl: `/media/${id}/file.mp4`,
        thumbnailUrl: thumb,
        downloadedAt: '2027-01-01',
        sizeBytes: 100,
    });
const response = (bytes = 10, mime = 'image/jpeg', status = 200) =>
    new Response(new Uint8Array(bytes), { status, headers: { 'Content-Type': mime } });

describe('OfflineCoversService', () => {
    let covers: OfflineCoversService;
    let urlBefore: PropertyDescriptor | undefined;
    let revokeBefore: PropertyDescriptor | undefined;
    let serial = 0;
    const restoreProperty = (name: string, value: PropertyDescriptor | undefined) => {
        if (value) Object.defineProperty(URL, name, value);
        else Reflect.deleteProperty(URL, name);
    };

    beforeEach(async () => {
        localStorage.clear();
        writeOwner(owner);
        covers = new OfflineCoversService();
        vi.stubGlobal('indexedDB', new IDBFactory());
        // fake-indexeddb delegates to structuredClone, whose jsdom wrapper does not
        // clone Blob objects. Preserve/slice that immutable field in this test adapter;
        // actual IndexedDB Blob persistence is also exercised by the browser smoke.
        const nativeClone = globalThis.structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown) => {
            if (
                value &&
                typeof value === 'object' &&
                'blob' in value &&
                value.blob instanceof Blob
            ) {
                const { blob, ...metadata } = value;
                return { ...nativeClone(metadata), blob: blob.slice(0, blob.size, blob.type) };
            }
            return nativeClone(value);
        });
        urlBefore = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
        revokeBefore = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
        Object.defineProperty(URL, 'createObjectURL', {
            configurable: true,
            value: vi.fn(() => `blob:${++serial}`),
        });
        Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    });
    afterEach(async () => {
        covers.reset();
        await covers.clear(owner);
        restoreProperty('createObjectURL', urlBefore);
        restoreProperty('revokeObjectURL', revokeBefore);
        vi.unstubAllGlobals();
        localStorage.clear();
    });

    it('persists video and audio previews independently, restores offline without fetching', async () => {
        const fetcher = vi.fn(async () => response());
        vi.stubGlobal('fetch', fetcher);
        const items = [record('video'), record('audio', '/media/audio/thumbnail.jpg', 'audio')];
        await covers.refresh(owner, items, true);
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(fetcher.mock.calls).toEqual(
            expect.arrayContaining([
                [
                    '/media/video/thumbnail.jpg?ngsw-bypass=1',
                    expect.objectContaining({ credentials: 'same-origin', redirect: 'error' }),
                ],
            ]),
        );
        expect(covers.bytes).toBe(20);
        const initial = covers.thumbnail(items[0]);
        expect(initial).toMatch(/^blob:/);
        expect(covers.thumbnail(items[0])).toBe(initial);
        covers.reset();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(initial);
        await covers.refresh(owner, items, false);
        expect(covers.thumbnail(items[1])).toMatch(/^blob:/);
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('rejects remote/signed URLs, nonimages, SVG and oversized streamed previews', async () => {
        const fetcher = vi.fn(async (url: string) => {
            if (url.includes('/big/')) return response(PREVIEW_LIMIT + 1);
            if (url.includes('/html/')) return response(5, 'text/html');
            if (url.includes('/svg/')) return response(5, 'image/svg+xml');
            return response();
        });
        vi.stubGlobal('fetch', fetcher);
        const items = [
            record('remote', 'https://other.invalid/img.jpg'),
            record('signed', '/media/signed/thumbnail.jpg?secret=value'),
            record('big'),
            record('html'),
            record('svg'),
            record('good'),
        ];
        await covers.refresh(owner, items, true);
        expect(fetcher).toHaveBeenCalledTimes(4);
        expect(covers.bytes).toBe(10);
        expect(covers.thumbnail(items[0])).toBe('');
        expect(covers.thumbnail(items[2])).toBe('');
        expect(covers.thumbnail(items[5])).toMatch(/^blob:/);
    });

    it('keeps valid cached covers on transient failures and removes changed/deleted identities', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => response()),
        );
        const a = record('a'),
            b = record('b'),
            c = record('c');
        await covers.refresh(owner, [a, b, c], true);
        expect(covers.bytes).toBe(30);
        const stable = covers.thumbnail(a);
        const changed = covers.thumbnail(b);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
                throw new TypeError('network');
            }),
        );
        const newB = record('b', '/media/b/thumbnail-new.jpg');
        await covers.refresh(owner, [a, newB, record('new')], true);
        expect(covers.thumbnail(a)).toBe(stable);
        expect(covers.thumbnail(b)).toBe('');
        expect(covers.thumbnail(newB)).toBe('');
        expect(covers.thumbnail(c)).toBe('');
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(changed);
        expect(covers.bytes).toBe(10);
    });

    it('isolates cached covers from another owner even when IDs coincide; clears explicitly', async () => {
        const item = record('same');
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => response()),
        );
        await covers.refresh(owner, [item], true);
        const old = covers.thumbnail(item);
        expect(old).toMatch(/^blob:/);
        writeOwner(other);
        expect(covers.thumbnail(item)).toBe('');
        await covers.refresh(other, [item], false);
        expect(covers.thumbnail(item)).toBe('');
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(old);
        await covers.refresh(other, [item], true);
        expect(covers.thumbnail(item)).toMatch(/^blob:/);
        await covers.clear(other);
        await covers.refresh(other, [item], false);
        expect(covers.thumbnail(item)).toBe('');
        expect(covers.bytes).toBe(0);
    });

    it('does not publish a late response from a previous session', async () => {
        let complete!: (result: Response) => void;
        let started!: () => void;
        const waiting = new Promise<void>((resolve) => (started = resolve));
        vi.stubGlobal(
            'fetch',
            vi.fn(() => {
                started();
                return new Promise<Response>((resolve) => (complete = resolve));
            }),
        );
        const item = record('same');
        const pending = covers.refresh(owner, [item], true);
        await waiting;
        writeOwner(other);
        await covers.refresh(other, [item], false);
        complete(response());
        await pending;
        expect(covers.thumbnail(item)).toBe('');
        expect(covers.bytes).toBe(0);
    });

    it('stops work on auth loss and observes aggregate and concurrency bounds', async () => {
        const denied = vi.fn();
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => response(1, 'text/html', 401)),
        );
        await covers.refresh(owner, [record('a'), record('b')], true, denied);
        expect(denied).toHaveBeenCalledTimes(1);
        expect(covers.bytes).toBe(0);
        covers.reset();
        let active = 0,
            peak = 0;
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
                active++;
                peak = Math.max(peak, active);
                await new Promise((resolve) => setTimeout(resolve, 1));
                active--;
                return response(PREVIEW_LIMIT);
            }),
        );
        const items = Array.from({ length: PREVIEW_BUDGET / PREVIEW_LIMIT + 8 }, (_, i) =>
            record(`item-${i}`),
        );
        await covers.refresh(owner, items, true);
        expect(covers.bytes).toBe(PREVIEW_BUDGET);
        expect(peak).toBeLessThanOrEqual(3);
    });
});
