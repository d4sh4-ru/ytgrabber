import { Injectable, OnDestroy, signal } from '@angular/core';
import type { model } from '../api/models';
import { bypassServiceWorker } from '../shared/media-url';
import { localMediaUrl, OfflineOwner, readOwner, sameOwner } from './offline-store';

// A separate best-effort budget: no media-file data or cached HTTP cookies/headers.
export const PREVIEW_LIMIT = 512 * 1024;
export const PREVIEW_BUDGET = 32 * 1024 ** 2;
const MAX_PREVIEWS = 1024;
const CONCURRENCY = 3;
const WRITE_BATCH = 6;
const RETRY_DELAY = 60_000;
const REQUEST_TIMEOUT = 15_000;
const DB_NAME = 'ytgrabber-offline-covers-v1';
const STORE = 'covers';

interface PreviewIdentity {
    id: string;
    source: string;
    revision: string;
}

interface Preview extends PreviewIdentity {
    generation: string;
    cachedAt: number;
    blob: Blob;
}

function identity(item: model.VideoRecord): PreviewIdentity | null {
    const source = localMediaUrl(item.thumbnailUrl);
    if (!source || !item.id) return null;
    return {
        id: item.id,
        source,
        revision: JSON.stringify([
            source,
            localMediaUrl(item.mediaUrl),
            item.downloadedAt,
            item.sizeBytes,
            item.mediaKind,
        ]),
    };
}

function validImage(mime: string): boolean {
    return /^image\/(?:jpeg|png|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|heic|heif)$/i.test(
        mime.split(';')[0].trim(),
    );
}

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () =>
            request.result.createObjectStore(STORE, { keyPath: ['generation', 'id'] });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('Preview cache unavailable'));
    });
}

/** A single transaction serializes aggregate-budget checks and writes across tabs. */
async function updateStore(
    owner: OfflineOwner,
    desired: ReadonlyMap<string, PreviewIdentity>,
    current: () => boolean,
    added: readonly Preview[] = [],
): Promise<Preview[]> {
    const db = await openDb();
    try {
        return await new Promise<Preview[]>((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            const store = tx.objectStore(STORE);
            let retained: Preview[] = [];
            const request = store.getAll();
            request.onsuccess = () => {
                try {
                    if (!current()) throw new Error('Preview session changed');
                    let bytes = 0;
                    // Retain valid cached entries first; if full, large libraries fall back to
                    // normal online covers instead of evicting/refetching all records repeatedly.
                    for (const entry of request.result as Preview[]) {
                        if (
                            entry.generation === owner.generation &&
                            Number.isFinite(entry.cachedAt) &&
                            desired.get(entry.id)?.revision === entry.revision &&
                            desired.get(entry.id)?.source === entry.source &&
                            entry.blob instanceof Blob &&
                            validImage(entry.blob.type) &&
                            entry.blob.size > 0 &&
                            entry.blob.size <= PREVIEW_LIMIT &&
                            retained.length < MAX_PREVIEWS &&
                            bytes + entry.blob.size <= PREVIEW_BUDGET
                        ) {
                            retained.push(entry);
                            bytes += entry.blob.size;
                        } else {
                            store.delete([entry.generation, entry.id]);
                        }
                    }
                    for (const entry of added) {
                        if (
                            !retained.some((existing) => existing.id === entry.id) &&
                            current() &&
                            retained.length < MAX_PREVIEWS &&
                            bytes + entry.blob.size <= PREVIEW_BUDGET
                        ) {
                            store.put(entry);
                            retained.push(entry);
                            bytes += entry.blob.size;
                        }
                    }
                } catch (error) {
                    reject(error);
                    tx.abort();
                }
            };
            tx.oncomplete = () => resolve(retained);
            tx.onabort = () => reject(tx.error ?? new Error('Preview cache write aborted'));
            tx.onerror = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}

async function purgeStore(owner: OfflineOwner): Promise<void> {
    const db = await openDb();
    try {
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            const store = tx.objectStore(STORE);
            const request = store.getAllKeys();
            request.onsuccess = () => {
                for (const key of request.result) {
                    if (Array.isArray(key) && key[0] === owner.generation) store.delete(key);
                }
            };
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error ?? new Error('Preview purge aborted'));
            tx.onerror = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}

async function fetchPreview(
    source: string,
    signal: AbortSignal,
    denied: () => void,
): Promise<Blob | null> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, REQUEST_TIMEOUT);
    try {
        const response = await fetch(bypassServiceWorker(source), {
            credentials: 'same-origin',
            cache: 'no-store',
            redirect: 'error',
            signal: controller.signal,
        });
        if (response.status === 401 || response.status === 403) {
            denied();
            return null;
        }
        const mime = response.headers.get('Content-Type')?.split(';')[0] ?? '';
        const length = response.headers.get('Content-Length');
        if (
            response.status !== 200 ||
            !validImage(mime) ||
            !response.body ||
            (length !== null && Number(length) > PREVIEW_LIMIT)
        ) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const reader = response.body.getReader();
        try {
            const chunks: BlobPart[] = [];
            let size = 0;
            while (true) {
                const next = await reader.read();
                if (next.done) break;
                size += next.value.byteLength;
                if (size > PREVIEW_LIMIT) return null;
                chunks.push(next.value as Uint8Array<ArrayBuffer>);
            }
            if (!size || controller.signal.aborted) return null;
            return new Blob(chunks, { type: mime });
        } finally {
            await reader.cancel().catch(() => undefined);
        }
    } catch {
        // Network, quota and invalid images are all optional cache misses.
        return null;
    } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
    }
}

/** Account generation fencing and reactive lazy object URLs separate from saved media copies. */
@Injectable({ providedIn: 'root' })
export class OfflineCoversService implements OnDestroy {
    private owner: OfflineOwner | null = null;
    private desired = new Map<string, PreviewIdentity>();
    private readonly entries = signal(new Map<string, Preview>());
    private readonly urls = new Map<string, string>();
    private controller: AbortController | null = null;
    private currentRun: Promise<void> | null = null;
    private runNetwork = false;
    private revision = 0;
    private lastNetwork = -Infinity;
    private loaded = false;
    private budgetFull = false;

    public get bytes(): number {
        return [...this.entries().values()].reduce((sum, entry) => sum + entry.blob.size, 0);
    }

    /** Do not await in the online library path. The signal updates cards when previews arrive. */
    public refresh(
        owner: OfflineOwner,
        items: readonly model.VideoRecord[],
        network: boolean,
        denied?: () => void,
    ): Promise<void> {
        if (!sameOwner(owner, readOwner())) return Promise.resolve();
        if (!sameOwner(owner, this.owner)) {
            this.reset();
            this.owner = owner;
        }
        const desired = new Map<string, PreviewIdentity>();
        for (const item of items) {
            const value = identity(item);
            if (value) desired.set(item.id, value);
        }
        const changed =
            desired.size !== this.desired.size ||
            [...desired.values()].some(
                (value) => this.desired.get(value.id)?.revision !== value.revision,
            );
        if (!changed && this.currentRun && (this.runNetwork || !network)) return this.currentRun;
        if (
            !changed &&
            this.loaded &&
            !this.currentRun &&
            (!network ||
                Date.now() - this.lastNetwork < RETRY_DELAY ||
                this.budgetFull ||
                this.entries().size === desired.size)
        ) {
            return Promise.resolve();
        }
        this.desired = desired;
        if (changed) this.budgetFull = false;
        if (changed)
            this.publish(
                [...this.entries().values()].filter(
                    (entry) => desired.get(entry.id)?.revision === entry.revision,
                ),
            );
        this.controller?.abort();
        const controller = new AbortController();
        this.controller = controller;
        const run = ++this.revision;
        const current = () =>
            run === this.revision &&
            sameOwner(owner, this.owner) &&
            sameOwner(owner, readOwner()) &&
            !controller.signal.aborted;
        this.runNetwork = network;
        if (network) this.lastNetwork = Date.now();
        const task = this.load(owner, desired, network, controller, current, denied).finally(() => {
            if (run === this.revision) this.currentRun = null;
        });
        this.currentRun = task;
        return task;
    }

    private async load(
        owner: OfflineOwner,
        desired: ReadonlyMap<string, PreviewIdentity>,
        network: boolean,
        controller: AbortController,
        current: () => boolean,
        denied?: () => void,
    ): Promise<void> {
        try {
            const cached = await updateStore(owner, desired, current);
            if (!current()) return;
            this.loaded = true;
            this.publish(cached);
            if (!network) return;
            const missing = [...desired.values()].filter((item) => !this.entries().has(item.id));
            for (
                let offset = 0;
                offset < missing.length &&
                current() &&
                this.entries().size < MAX_PREVIEWS &&
                this.bytes < PREVIEW_BUDGET;
                offset += WRITE_BATCH
            ) {
                // Batch writes instead of rereading the entire metadata index per image.
                // At most six bounded responses are held, with only three fetches in flight.
                const batch = missing.slice(offset, offset + WRITE_BATCH);
                const added: Preview[] = [];
                let nextIndex = 0;
                const worker = async (): Promise<void> => {
                    while (current() && nextIndex < batch.length) {
                        const item = batch[nextIndex++];
                        const blob = await fetchPreview(item.source, controller.signal, () => {
                            if (!current()) return;
                            controller.abort();
                            denied?.();
                        });
                        if (!blob || !current()) continue;
                        added.push({
                            ...item,
                            generation: owner.generation,
                            cachedAt: Date.now(),
                            blob,
                        });
                    }
                };
                await Promise.all(Array.from({ length: CONCURRENCY }, worker));
                if (!current() || !added.length) continue;
                try {
                    const entries = await updateStore(owner, desired, current, added);
                    if (current()) {
                        this.publish(entries);
                        if (added.some((entry) => !this.entries().has(entry.id))) {
                            // Insufficient remaining cache budget: do not download all missing
                            // previews again until the library identities change.
                            this.budgetFull = true;
                            break;
                        }
                    }
                } catch {
                    // Real quota errors are a cache miss, not a library failure.
                    if (current()) controller.abort();
                }
            }
        } catch {
            // No IDB or data evicted: online library remains usable.
        }
    }

    private publish(entries: Preview[]): void {
        const next = new Map(entries.map((entry) => [entry.id, entry]));
        for (const [id, url] of this.urls) {
            const old = this.entries().get(id);
            const updated = next.get(id);
            if (
                !updated ||
                old?.revision !== updated.revision ||
                old.cachedAt !== updated.cachedAt
            ) {
                URL.revokeObjectURL(url);
                this.urls.delete(id);
            }
        }
        this.entries.set(next);
    }

    public thumbnail(item: model.VideoRecord): string {
        if (!sameOwner(this.owner, readOwner())) return '';
        const expected = identity(item);
        const entry = this.entries().get(item.id);
        if (!expected || entry?.revision !== expected.revision) return '';
        const existing = this.urls.get(item.id);
        if (existing) return existing;
        try {
            const url = URL.createObjectURL(entry.blob);
            this.urls.set(item.id, url);
            return url;
        } catch {
            return '';
        }
    }

    public reset(): void {
        this.revision++;
        this.controller?.abort();
        this.controller = null;
        this.currentRun = null;
        this.loaded = false;
        this.budgetFull = false;
        this.lastNetwork = -Infinity;
        this.owner = null;
        this.desired = new Map();
        this.publish([]);
    }

    public ngOnDestroy(): void {
        this.reset();
    }

    public async clear(owner: OfflineOwner | null): Promise<void> {
        this.reset();
        if (owner) await purgeStore(owner).catch(() => undefined);
    }
}
