import { inject, Injectable, signal } from '@angular/core';
import type { model } from '../api/models';
import type { SessionInfo } from '../api/session';
import { Transport } from '../api/transport';
import { bypassServiceWorker } from '../shared/media-url';
import {
    changeSnapshot,
    directoryName,
    localMediaUrl,
    matchesCopy,
    MEDIA_LIMIT,
    mediaDirectory,
    OfflineCopy,
    OfflineOwner,
    OfflineSnapshot,
    readOwner,
    sameOwner,
    sanitizeRecord,
    writeOwner,
} from './offline-store';

const COVER_LIMIT = 512 * 1024;

// Deliberately only distinguish genuine connectivity failures. An HTTP 401/403,
// a rejected login, or an unexpected response is never permission to use a snapshot.
export function isNetworkFailure(error: unknown): boolean {
    return (
        error instanceof TypeError ||
        (error instanceof DOMException &&
            ['TimeoutError', 'AbortError', 'NetworkError'].includes(error.name)) ||
        (typeof (error as { status?: unknown } | null)?.status === 'number' &&
            [502, 503, 504].includes((error as { status: number }).status))
    );
}

@Injectable({ providedIn: 'root' })
export class OfflineLibraryService {
    private readonly transport = inject(Transport);
    private owner: OfflineOwner | null = null;
    private controller: AbortController | null = null;
    private syncing = false;
    private readonly mutableSnapshot = signal<OfflineSnapshot | null>(null);
    public readonly snapshot = this.mutableSnapshot.asReadonly();
    public readonly offline = signal(false);
    public readonly saving = signal<{ id: string; received: number; total: number } | null>(null);
    public readonly limit = MEDIA_LIMIT;
    private readonly urls = new Map<string, string>();

    public get available(): boolean {
        return (
            !this.transport.isDesktopApp &&
            typeof indexedDB !== 'undefined' &&
            typeof crypto.randomUUID === 'function'
        );
    }

    public get mediaAvailable(): boolean {
        return this.available && typeof navigator.storage?.getDirectory === 'function';
    }

    public get active(): boolean {
        return this.available && sameOwner(this.owner, readOwner());
    }

    public get bytes(): number {
        return (this.snapshot()?.copies ?? []).reduce((total, item) => total + item.size, 0);
    }

    /** Called only after the actual server session has been checked. */
    public async authorize(session: SessionInfo): Promise<void> {
        if (!this.available) return;
        const previous = readOwner();
        if (!session.authenticated || !session.user?.id || !session.deviceId) {
            await this.clear();
            return;
        }
        try {
            if (previous?.userId === session.user.id && previous.deviceId === session.deviceId) {
                this.owner = previous;
            } else {
                await this.clear();
                this.owner = {
                    userId: session.user.id,
                    deviceId: session.deviceId,
                    generation: crypto.randomUUID(),
                };
                writeOwner(this.owner);
            }
            this.offline.set(false);
            await this.reloadLocal();
        } catch {
            // Private browsing, disabled storage, quota: ordinary online access still works.
            this.owner = null;
            this.resetMemory();
        }
    }

    /** No offline server session is fabricated; only the last verified local view is restored. */
    public async restore(): Promise<OfflineSnapshot | null> {
        if (!this.available) return null;
        try {
            this.owner = readOwner();
            if (!this.owner) return null;
            await this.reloadLocal();
            const cached = this.snapshot();
            if (cached) this.offline.set(true);
            return cached;
        } catch {
            return null;
        }
    }

    public async clear(): Promise<void> {
        if (!this.available) return;
        const owner = readOwner();
        try {
            writeOwner(null);
        } catch {
            /* blocked storage */
        }
        this.owner = null;
        this.controller?.abort();
        this.resetMemory();
        this.offline.set(false);
        if (!owner) return;
        await changeSnapshot(owner, () => null).catch(() => undefined);
        try {
            const root = await navigator.storage.getDirectory();
            await root.removeEntry(directoryName(owner), { recursive: true });
        } catch {
            /* already evicted, or blocked; generation cannot be reused */
        }
    }

    private resetMemory(): void {
        for (const url of this.urls.values()) URL.revokeObjectURL(url);
        this.urls.clear();
        this.mutableSnapshot.set(null);
    }

    private requireOwner(): OfflineOwner {
        if (!this.active || !this.owner) throw new Error('Сначала войдите на сервер');
        return this.owner;
    }

    private assertOwner(owner: OfflineOwner): void {
        if (!sameOwner(owner, this.owner) || !sameOwner(owner, readOwner()))
            throw new Error('Сеанс изменился');
    }

    private async reloadLocal(): Promise<void> {
        const owner = this.owner;
        if (!owner) return;
        const snapshot = await changeSnapshot(owner);
        this.assertOwner(owner);
        this.mutableSnapshot.set(snapshot);
    }

    private async edit(
        owner: OfflineOwner,
        update: (previous: OfflineSnapshot | null) => OfflineSnapshot | null,
    ): Promise<OfflineSnapshot | null> {
        const snapshot = await changeSnapshot(owner, (previous) => {
            this.assertOwner(owner);
            return update(previous);
        });
        this.assertOwner(owner);
        this.mutableSnapshot.set(snapshot);
        return snapshot;
    }

    /** The server remains the source of truth; deleted/replaced records lose local copies. */
    public async remember(items: model.VideoRecord[]): Promise<void> {
        if (!this.active) return;
        const owner = this.requireOwner();
        let discarded: OfflineCopy[] = [];
        try {
            const records = items.map(sanitizeRecord);
            await this.edit(owner, (previous) => {
                const copies = previous?.copies ?? [];
                const retained = copies.filter((copy) =>
                    records.some((item) => matchesCopy(copy, item) && !item.fileMissing),
                );
                discarded = copies.filter((copy) => !retained.includes(copy));
                return {
                    owner,
                    updatedAt: Date.now(),
                    items: records,
                    copies: retained,
                    positions: (previous?.positions ?? []).filter((pos) =>
                        records.some((item) => item.id === pos.id),
                    ),
                };
            });
            for (const copy of discarded) await this.removeFile(owner, copy);
        } catch {
            /* Cache is an optimization, not a condition for online access. */
        }
    }

    public copyFor(item: model.VideoRecord): OfflineCopy | undefined {
        if (!this.active) return;
        return this.snapshot()?.copies.find((copy) => matchesCopy(copy, item));
    }

    public thumbnail(item: model.VideoRecord): string {
        const copy = this.copyFor(item);
        if (!copy?.cover) return '';
        const key = 'cover:' + copy.fileName;
        const existing = this.urls.get(key);
        if (existing) return existing;
        const url = URL.createObjectURL(copy.cover);
        this.urls.set(key, url);
        return url;
    }

    /** Requests the full server-owned file, never caches a stream's partial range response. */
    public async save(item: model.VideoRecord): Promise<void> {
        if (!this.mediaAvailable)
            throw new Error('Браузер не поддерживает локальное файловое хранилище');
        if (this.offline()) throw new Error('Для сохранения нужна связь с сервером');
        if (this.saving()) throw new Error('Дождитесь сохранения другого файла');
        const owner = this.requireOwner();
        const source = localMediaUrl(item.mediaUrl);
        const size = item.sizeBytes;
        if (
            !this.snapshot()?.items.some(
                (record) =>
                    record.id === item.id &&
                    record.mediaUrl === source &&
                    record.sizeBytes === size &&
                    record.downloadedAt === item.downloadedAt,
            )
        ) {
            throw new Error(
                'Библиотека ещё не сохранена локально. Обновите её и попробуйте снова.',
            );
        }
        if (!source || item.fileMissing || !Number.isSafeInteger(size) || size <= 0)
            throw new Error('Размер или адрес файла неизвестен');
        if (size > MEDIA_LIMIT || this.bytes + size > MEDIA_LIMIT)
            throw new Error('Недостаточно места в офлайн-хранилище. Удалите ненужные копии.');
        const estimate = await (
            navigator.storage.estimate?.() ?? Promise.resolve({} as StorageEstimate)
        ).catch(() => ({}) as StorageEstimate);
        if (
            estimate.quota !== undefined &&
            estimate.usage !== undefined &&
            estimate.quota - estimate.usage < size
        )
            throw new Error('Браузер не может выделить столько места');
        this.assertOwner(owner);
        if (this.saving()) throw new Error('Дождитесь сохранения другого файла');
        if (this.copyFor(item)) return;
        this.saving.set({ id: item.id, received: 0, total: size });
        const controller = new AbortController();
        this.controller = controller;
        const fileName = crypto.randomUUID() + (source.match(/\.[a-z0-9]{1,8}$/i)?.[0] ?? '.bin');
        let committed = false;
        let writer: FileSystemWritableFileStream | undefined;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        try {
            // Best effort, not a durability guarantee. The user initiated this save.
            void navigator.storage.persist?.().catch(() => false);
            const response = await fetch(bypassServiceWorker(source), {
                credentials: 'same-origin',
                cache: 'no-store',
                redirect: 'error',
                signal: controller.signal,
            });
            if (response.status === 401 || response.status === 403) {
                this.assertOwner(owner);
                await this.clear();
                throw new Error('Вход истёк; локальные данные очищены');
            }
            if (response.status !== 200 || !response.body)
                throw new Error(`Не удалось получить полный файл (${response.status})`);
            const mime =
                response.headers.get('Content-Type')?.split(';')[0] ?? 'application/octet-stream';
            if (
                !mime.startsWith('video/') &&
                !mime.startsWith('audio/') &&
                mime !== 'application/octet-stream'
            )
                throw new Error('Сервер вернул не медиафайл');
            const length = response.headers.get('Content-Length');
            if (length !== null && Number(length) !== size)
                throw new Error('Размер файла на сервере изменился');
            this.assertOwner(owner);
            const dir = await mediaDirectory(owner, true);
            const handle = await dir.getFileHandle(fileName, { create: true });
            writer = await handle.createWritable();
            reader = response.body.getReader();
            let received = 0;
            let lastProgress = -1;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                this.assertOwner(owner);
                received += value.byteLength;
                if (received > size) throw new Error('Размер файла на сервере изменился');
                await writer.write(value as Uint8Array<ArrayBuffer>);
                const percent = Math.floor((received / size) * 100);
                if (percent !== lastProgress) {
                    this.saving.set({ id: item.id, received, total: size });
                    lastProgress = percent;
                }
            }
            if (received !== size || controller.signal.aborted)
                throw new Error('Получен неполный файл');
            await writer.close();
            writer = undefined;
            if ((await handle.getFile()).size !== size)
                throw new Error('Файл записан не полностью');
            const cover = await this.fetchCover(item, controller.signal);
            this.assertOwner(owner);
            if (controller.signal.aborted) throw new Error('Сохранение отменено');
            await this.edit(owner, (previous) => {
                if (
                    !previous ||
                    !previous.items.some(
                        (record) =>
                            matchesCopy(
                                {
                                    id: item.id,
                                    size,
                                    source,
                                    downloadedAt: item.downloadedAt,
                                    fileName,
                                    mime,
                                },
                                record,
                            ) && !record.fileMissing,
                    )
                )
                    throw new Error('Запись библиотеки изменилась');
                if (previous.copies.some((copy) => copy.id === item.id))
                    throw new Error('Файл уже сохранён в другом окне');
                if (previous.copies.reduce((sum, copy) => sum + copy.size, 0) + size > MEDIA_LIMIT)
                    throw new Error('Лимит офлайн-хранилища достигнут');
                return {
                    ...previous,
                    copies: [
                        ...previous.copies,
                        {
                            id: item.id,
                            fileName,
                            size,
                            mime,
                            source,
                            downloadedAt: item.downloadedAt,
                            cover,
                        },
                    ],
                };
            });
            committed = true;
        } finally {
            if (!committed) {
                controller.abort();
                await reader?.cancel().catch(() => undefined);
                await writer?.abort().catch(() => undefined);
                await this.removeFile(owner, { fileName });
            }
            this.controller = null;
            this.saving.set(null);
        }
    }

    public cancelSave(): void {
        this.controller?.abort();
    }

    private async fetchCover(
        item: model.VideoRecord,
        signal: AbortSignal,
    ): Promise<Blob | undefined> {
        const url = localMediaUrl(item.thumbnailUrl);
        if (!url) return;
        try {
            const response = await fetch(bypassServiceWorker(url), {
                credentials: 'same-origin',
                cache: 'no-store',
                redirect: 'error',
                signal,
            });
            if (
                !response.ok ||
                !response.headers.get('Content-Type')?.startsWith('image/') ||
                !response.body
            )
                return;
            const reader = response.body.getReader();
            const parts: BlobPart[] = [];
            let size = 0;
            try {
                while (true) {
                    const next = await reader.read();
                    if (next.done) break;
                    size += next.value.byteLength;
                    if (size > COVER_LIMIT) return;
                    parts.push(next.value as Uint8Array<ArrayBuffer>);
                }
                return new Blob(parts, { type: response.headers.get('Content-Type')! });
            } finally {
                await reader.cancel().catch(() => undefined);
            }
        } catch {
            return;
        }
    }

    public async remove(item: model.VideoRecord): Promise<void> {
        const owner = this.requireOwner();
        const copy = this.copyFor(item);
        if (!copy) return;
        await this.edit(
            owner,
            (previous) =>
                previous && {
                    ...previous,
                    copies: previous.copies.filter((value) => value.fileName !== copy.fileName),
                },
        );
        await this.removeFile(owner, copy);
    }

    private async removeFile(
        owner: OfflineOwner,
        copy: Pick<OfflineCopy, 'fileName'>,
    ): Promise<void> {
        for (const key of ['media:', 'cover:'].map((prefix) => prefix + copy.fileName)) {
            const url = this.urls.get(key);
            if (url) URL.revokeObjectURL(url);
            this.urls.delete(key);
        }
        try {
            await (await mediaDirectory(owner)).removeEntry(copy.fileName);
        } catch {
            /* evicted */
        }
    }

    /** A File-backed URL gives the native media element seeking without SW range handling. */
    public async playback(item: model.VideoRecord): Promise<model.VideoRecord> {
        const copy = this.copyFor(item);
        if (!copy) {
            if (this.offline()) throw new Error('Этот файл не сохранён офлайн');
            return item;
        }
        const owner = this.requireOwner();
        try {
            const file = await (
                await (await mediaDirectory(owner)).getFileHandle(copy.fileName)
            ).getFile();
            this.assertOwner(owner);
            if (file.size !== copy.size) throw new Error('Локальный файл повреждён');
            const key = 'media:' + copy.fileName;
            let url = this.urls.get(key);
            if (!url) {
                url = URL.createObjectURL(file.slice(0, file.size, copy.mime));
                this.urls.set(key, url);
            }
            const position =
                this.snapshot()?.positions.find((pos) => pos.id === item.id)?.seconds ??
                item.positionSeconds;
            return {
                ...item,
                mediaUrl: url,
                thumbnailUrl: this.thumbnail(item) || (this.offline() ? '' : item.thumbnailUrl),
                positionSeconds: position,
                fileMissing: false,
            };
        } catch (error) {
            this.assertOwner(owner);
            await this.remove(item);
            if (this.offline())
                throw new Error(
                    'Браузер удалил локальный файл; сохраните его заново при подключении',
                );
            return item;
        }
    }

    /** Keep offline changes separately from the last server snapshot. */
    public async savePosition(id: string, seconds: number): Promise<void> {
        if (!this.active || !Number.isFinite(seconds)) return;
        const owner = this.requireOwner();
        await this.edit(owner, (previous) => {
            const item = previous?.items.find((i) => i.id === id);
            if (!previous || !item) return previous;
            const base =
                previous.positions.find((pos) => pos.id === id)?.base ?? item.positionSeconds;
            return {
                ...previous,
                positions: [
                    ...previous.positions.filter((pos) => pos.id !== id),
                    {
                        id,
                        seconds:
                            seconds < 5 ||
                            (item.durationSeconds > 0 &&
                                (seconds >= item.durationSeconds - 10 ||
                                    seconds >= item.durationSeconds * 0.95))
                                ? 0
                                : seconds,
                        base,
                        revision: crypto.randomUUID(),
                    },
                ],
            };
        });
    }

    /** Do not overwrite another device's newer position: only sync against the unchanged base.
     * The server has no conditional update endpoint, so this is best-effort, not a CAS. */
    public async syncPositions(items: model.VideoRecord[]): Promise<model.VideoRecord[]> {
        if (!this.active || this.offline() || this.syncing) return items;
        const owner = this.requireOwner();
        this.syncing = true;
        const pending = this.snapshot()?.positions ?? [];
        const output = [...items];
        try {
            for (const pos of pending) {
                const index = output.findIndex((item) => item.id === pos.id);
                if (index < 0) continue;
                try {
                    this.assertOwner(owner);
                    if (output[index].positionSeconds === pos.base) {
                        const seconds = await this.transport.call<number>('SavePlaybackPosition', [
                            pos.id,
                            pos.seconds,
                        ]);
                        this.assertOwner(owner);
                        output[index] = { ...output[index], positionSeconds: seconds };
                    }
                    await this.edit(
                        owner,
                        (previous) =>
                            previous && {
                                ...previous,
                                positions: previous.positions.filter(
                                    (value) =>
                                        value.id !== pos.id || value.revision !== pos.revision,
                                ),
                            },
                    );
                } catch {
                    /* retry on next successful online refresh */
                }
            }
            return output;
        } finally {
            this.syncing = false;
        }
    }
}
