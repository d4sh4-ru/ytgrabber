import type { model } from '../api/models';

/** Non-secret, last verified identity; a new generation fences off data after logout/switch. */
export interface OfflineOwner {
    userId: string;
    deviceId: string;
    generation: string;
}

export interface OfflineCopy {
    id: string;
    fileName: string;
    size: number;
    mime: string;
    source: string;
    downloadedAt: string;
    cover?: Blob;
}

/** Incomplete transfer; never exposed as a playable copy. All offsets are durable.
 * A strong response validator is required to append to these bytes. */
export interface OfflinePartial extends Omit<OfflineCopy, 'cover'> {
    received: number;
    etag: string | null;
}

export interface LocalPosition {
    id: string;
    seconds: number;
    base: number;
    revision: string;
}

export interface OfflineSnapshot {
    owner: OfflineOwner;
    updatedAt: number;
    items: model.VideoRecord[];
    copies: OfflineCopy[];
    positions: LocalPosition[];
    partials?: OfflinePartial[];
}

export const OWNER_KEY = 'ytgrabber.offline.owner.v1';
export const MEDIA_LIMIT = 2 * 1024 ** 3;
const DB_NAME = 'ytgrabber-offline-v1';
const STORE = 'snapshots';

export function sameOwner(a: OfflineOwner | null, b: OfflineOwner | null): boolean {
    return (
        !!a &&
        !!b &&
        a.userId === b.userId &&
        a.deviceId === b.deviceId &&
        a.generation === b.generation
    );
}

/** Never follow a remote URL or store a signed query string. Server media URLs are same-origin. */
export function localMediaUrl(value: string): string {
    try {
        const url = new URL(value, location.origin);
        return url.origin === location.origin &&
            url.pathname.startsWith('/media/') &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash
            ? url.pathname
            : '';
    } catch {
        return '';
    }
}

export function sanitizeRecord(item: model.VideoRecord): model.VideoRecord {
    return {
        ...item,
        filePath: '',
        sourceUrl: '',
        mediaUrl: localMediaUrl(item.mediaUrl),
        thumbnailUrl: localMediaUrl(item.thumbnailUrl),
    };
}

export function matchesCopy(
    copy: Pick<OfflineCopy, 'id' | 'size' | 'source' | 'downloadedAt'>,
    item: model.VideoRecord,
): boolean {
    return (
        copy.id === item.id &&
        copy.size === item.sizeBytes &&
        copy.source === localMediaUrl(item.mediaUrl) &&
        copy.downloadedAt === item.downloadedAt
    );
}

export function readOwner(): OfflineOwner | null {
    try {
        const raw = JSON.parse(localStorage.getItem(OWNER_KEY) ?? 'null') as OfflineOwner | null;
        return raw &&
            typeof raw.userId === 'string' &&
            !!raw.userId &&
            typeof raw.deviceId === 'string' &&
            !!raw.deviceId &&
            typeof raw.generation === 'string' &&
            /^[a-f0-9-]{36}$/i.test(raw.generation)
            ? raw
            : null;
    } catch {
        return null;
    }
}

export function writeOwner(owner: OfflineOwner | null): void {
    if (owner) {
        localStorage.setItem(OWNER_KEY, JSON.stringify(owner));
    } else {
        localStorage.removeItem(OWNER_KEY);
    }
}

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('Локальное хранилище занято'));
    });
}

/** Read-modify-write in one IDB transaction; downloads and playback may update together. */
export async function changeSnapshot(
    owner: OfflineOwner,
    update?: (previous: OfflineSnapshot | null) => OfflineSnapshot | null,
): Promise<OfflineSnapshot | null> {
    const db = await openDb();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, update ? 'readwrite' : 'readonly');
            const store = tx.objectStore(STORE);
            const request = store.get(owner.generation);
            let result: OfflineSnapshot | null = null;
            request.onsuccess = () => {
                try {
                    const previous = (request.result ?? null) as OfflineSnapshot | null;
                    const valid = previous && sameOwner(previous.owner, owner) ? previous : null;
                    result = update ? update(valid) : valid;
                    if (update) {
                        if (result) store.put(result, owner.generation);
                        else store.delete(owner.generation);
                    }
                } catch (error) {
                    reject(error);
                    tx.abort();
                }
            };
            tx.oncomplete = () => resolve(result);
            tx.onabort = () => reject(tx.error ?? new Error('Локальное сохранение прервано'));
            tx.onerror = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}

export function directoryName(owner: OfflineOwner): string {
    return 'ytgrabber-offline-' + owner.generation;
}

export async function mediaDirectory(
    owner: OfflineOwner,
    create = false,
): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(directoryName(owner), { create });
}
