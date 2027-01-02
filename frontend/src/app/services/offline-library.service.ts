import { inject, Injectable, signal } from '@angular/core';
import type { model } from '../api/models';
import type { SessionInfo } from '../api/session';
import { Transport } from '../api/transport';
import { bypassServiceWorker } from '../shared/media-url';
import { checkDownloadResponse } from './offline-download';
import { openCheckpointWriter } from './offline-file-writer';
import { OfflineQuotaService } from './offline-quota.service';
import { OfflineCoversService } from './offline-covers.service';
import {
    changeSnapshot,
    directoryName,
    localMediaUrl,
    matchesCopy,
    mediaDirectory,
    OfflineCopy,
    OfflineOwner,
    OfflinePartial,
    OfflineSnapshot,
    readOwner,
    sameOwner,
    sanitizeRecord,
    writeOwner,
} from './offline-store';

const COVER_LIMIT = 512 * 1024;
// Close the OPFS stream periodically: unclosed writes are not durable after iOS suspension.
// Reopening may copy the file internally, hence a bounded but sizeable checkpoint interval.
const CHECKPOINT_BYTES = 16 * 1024 * 1024;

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

/** Prepared file remains a browser-local, account-bound capability until it is handed to
 * the platform download/share UI by an explicit user gesture. */
export interface LocalMediaExport {
    file: File;
    owner: OfflineOwner;
    copyName: string;
    playbackUrl: string;
}

@Injectable({ providedIn: 'root' })
export class OfflineLibraryService {
    private readonly transport = inject(Transport);
    private readonly quota = inject(OfflineQuotaService);
    private readonly covers = inject(OfflineCoversService);
    private owner: OfflineOwner | null = null;
    private controller: AbortController | null = null;
    private syncing = false;
    private activeSave: Promise<boolean> | null = null;
    private pauseRequested = false;
    private cancelRequested = false;
    private foregroundResumeId: string | null = null;
    private readonly mutableSnapshot = signal<OfflineSnapshot | null>(null);
    public readonly snapshot = this.mutableSnapshot.asReadonly();
    public readonly offline = signal(false);
    public readonly saving = signal<{ id: string; received: number; total: number } | null>(null);
    public get limit(): number | null {
        return this.quota.limit();
    }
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
        return (
            (this.snapshot()?.copies ?? []).reduce((total, item) => total + item.size, 0) +
            (this.snapshot()?.partials ?? []).reduce((total, item) => total + item.received, 0)
        );
    }

    public get previewBytes(): number {
        return this.active ? this.covers.bytes : 0;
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
            this.quota.setOwner(this.owner);
            this.offline.set(false);
            await this.reloadLocal();
        } catch {
            // Private browsing, disabled storage, quota: ordinary online access still works.
            this.owner = null;
            this.quota.setOwner(null);
            this.resetMemory();
        }
    }

    /** No offline server session is fabricated; only the last verified local view is restored. */
    public async restore(): Promise<OfflineSnapshot | null> {
        if (!this.available) return null;
        try {
            this.owner = readOwner();
            this.quota.setOwner(this.owner);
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
        this.quota.setOwner(null);
        this.foregroundResumeId = null;
        this.controller?.abort();
        this.resetMemory();
        this.offline.set(false);
        await this.covers.clear(owner);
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
        this.covers.reset();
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
        if (snapshot) void this.covers.refresh(owner, snapshot.items, false);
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
        let discarded: Pick<OfflineCopy, 'fileName'>[] = [];
        let invalidatedCovers: string[] = [];
        try {
            const records = items.map(sanitizeRecord);
            await this.edit(owner, (previous) => {
                const copies = previous?.copies ?? [];
                const retained = copies.filter((copy) =>
                    records.some((item) => matchesCopy(copy, item) && !item.fileMissing),
                );
                const partials = previous?.partials ?? [];
                const retainedPartials = partials.filter((partial) =>
                    records.some((item) => matchesCopy(partial, item) && !item.fileMissing),
                );
                discarded = [
                    ...copies.filter((copy) => !retained.includes(copy)),
                    ...partials.filter((partial) => !retainedPartials.includes(partial)),
                ];

                // Legacy v2.3.0 covers live on copied media. Drop a cover if the
                // server changed its thumbnail URL while preserving the media identity.
                invalidatedCovers = [];
                const retainedWithCurrentCover = retained.map((copy) => {
                    const before = previous?.items.find((item) => item.id === copy.id);
                    const after = records.find((item) => item.id === copy.id);
                    if (copy.cover && before?.thumbnailUrl !== after?.thumbnailUrl) {
                        invalidatedCovers.push(copy.fileName);
                        return { ...copy, cover: undefined };
                    }
                    return copy;
                });
                return {
                    owner,
                    updatedAt: Date.now(),
                    items: records,
                    copies: retainedWithCurrentCover,
                    partials: retainedPartials,
                    positions: (previous?.positions ?? []).filter((pos) =>
                        records.some((item) => item.id === pos.id),
                    ),
                };
            });
            for (const fileName of invalidatedCovers) {
                const key = 'cover:' + fileName;
                const url = this.urls.get(key);
                if (url) URL.revokeObjectURL(url);
                this.urls.delete(key);
            }
            void this.covers.refresh(owner, records, !this.offline(), () => {
                if (sameOwner(owner, this.owner) && sameOwner(owner, readOwner()))
                    void this.clear();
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
        if (!this.active) return '';
        const cached = this.covers.thumbnail(item);
        if (cached) return cached;
        const copy = this.copyFor(item);
        if (!copy?.cover) return '';
        const key = 'cover:' + copy.fileName;
        const existing = this.urls.get(key);
        if (existing) return existing;
        const url = URL.createObjectURL(copy.cover);
        this.urls.set(key, url);
        return url;
    }

    public pendingFor(item: model.VideoRecord): OfflinePartial | undefined {
        if (!this.active) return;
        return this.snapshot()?.partials?.find((partial) => matchesCopy(partial, item));
    }

    /** Serialize transfers inside this service and across windows where Web Locks are available. */
    public async save(item: model.VideoRecord): Promise<boolean> {
        if (this.activeSave) throw new Error('Дождитесь сохранения другого файла');
        const owner = this.requireOwner();
        const run = () => this.transfer(item, owner);
        const pending = (async () =>
            navigator.locks
                ? navigator.locks.request(
                      'ytgrabber-offline-save-' + owner.generation,
                      { ifAvailable: true },
                      (lock) => {
                          if (!lock)
                              throw new Error('Офлайн-загрузка уже выполняется в другом окне');
                          return run();
                      },
                  )
                : run())();
        this.activeSave = pending;
        try {
            return await pending;
        } finally {
            if (this.activeSave === pending) this.activeSave = null;
        }
    }

    private async transfer(item: model.VideoRecord, owner: OfflineOwner): Promise<boolean> {
        if (!this.mediaAvailable)
            throw new Error('Браузер не поддерживает локальное файловое хранилище');
        if (this.offline()) throw new Error('Для сохранения нужна связь с сервером');
        const source = localMediaUrl(item.mediaUrl);
        const size = item.sizeBytes;
        const identity = { id: item.id, source, size, downloadedAt: item.downloadedAt };
        if (!source || item.fileMissing || !Number.isSafeInteger(size) || size <= 0)
            throw new Error('Размер или адрес файла неизвестен');
        await this.reloadLocal();
        this.assertOwner(owner);
        if (
            !this.snapshot()?.items.some(
                (record) => matchesCopy(identity, record) && !record.fileMissing,
            )
        )
            throw new Error(
                'Библиотека ещё не сохранена локально. Обновите её и попробуйте снова.',
            );
        if (this.copyFor(item)) return true;
        const existing = this.pendingFor(item);
        // Reserve full sizes, not just bytes already present, for every outstanding download.
        const reserved =
            (this.snapshot()?.copies ?? []).reduce((n, copy) => n + copy.size, 0) +
            (this.snapshot()?.partials ?? [])
                .filter((p) => p !== existing)
                .reduce((n, p) => n + p.size, 0);
        if (!existing && !this.quota.canReserve(reserved + size))
            throw new Error('Недостаточно места в офлайн-хранилище. Удалите ненужные копии.');
        const estimate = await (
            navigator.storage.estimate?.() ?? Promise.resolve({} as StorageEstimate)
        ).catch(() => ({}) as StorageEstimate);
        if (
            estimate.quota !== undefined &&
            estimate.usage !== undefined &&
            estimate.quota - estimate.usage < size - (existing?.received ?? 0)
        )
            throw new Error('Браузер не может выделить столько места');
        this.assertOwner(owner);

        const controller = new AbortController();
        this.controller = controller;
        this.pauseRequested = false;
        this.cancelRequested = false;
        this.foregroundResumeId = item.id;
        let partial: OfflinePartial = existing ?? {
            ...identity,
            fileName: crypto.randomUUID() + (source.match(/\.[a-z0-9]{1,8}$/i)?.[0] ?? '.bin'),
            received: 0,
            etag: null,
            mime: 'application/octet-stream',
        };
        let writer: Awaited<ReturnType<typeof openCheckpointWriter>> | undefined;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let handle: FileSystemFileHandle | undefined;
        let received = partial.received;
        let recoverable = false;
        let completed = false;
        let registered = false;

        const savePartial = async (value: OfflinePartial): Promise<void> => {
            await this.edit(owner, (previous) => {
                if (
                    !previous ||
                    !previous.items.some(
                        (record) => matchesCopy(value, record) && !record.fileMissing,
                    )
                )
                    throw new Error('Запись библиотеки изменилась');
                if (previous.copies.some((copy) => copy.id === value.id))
                    throw new Error('Файл уже сохранён в другом окне');
                const others = (previous.partials ?? []).filter((p) => p.id !== value.id);
                const reservation = previous.partials?.some((p) => matchesCopy(p, item));
                if (
                    !reservation &&
                    !this.quota.canReserve(
                        previous.copies.reduce((sum, p) => sum + p.size, 0) +
                            others.reduce((sum, p) => sum + p.size, 0) +
                            size,
                    )
                )
                    throw new Error('Лимит офлайн-хранилища достигнут');
                // A registration which was removed by cancellation/replacement cannot be resurrected.
                if (registered && !previous.partials?.some((p) => p.fileName === value.fileName))
                    throw new Error('Сохранение отменено');
                return { ...previous, partials: [...others, value] };
            });
            partial = value;
            registered = true;
        };

        const checkpoint = async (): Promise<void> => {
            if (!writer || !handle) return;
            await writer.close();
            writer = undefined;
            this.assertOwner(owner);
            if ((await handle.getFile()).size !== received)
                throw new Error('Файл записан не полностью');
            await savePartial({ ...partial, received });
        };

        try {
            this.saving.set({ id: item.id, received, total: size });
            void navigator.storage.persist?.().catch(() => false);
            const dir = await mediaDirectory(owner, true);
            handle = await dir.getFileHandle(partial.fileName, { create: true });
            this.assertOwner(owner);
            // Without a strong validator or a matching durable file, do not append.
            // Older browsers without cross-window locking safely start a fresh uniquely named file.
            if (!navigator.locks && existing) {
                await this.removeFile(owner, existing);
                partial = {
                    ...partial,
                    fileName: crypto.randomUUID() + '.bin',
                    received: 0,
                    etag: null,
                };
                handle = await dir.getFileHandle(partial.fileName, { create: true });
            }
            const diskSize = (await handle.getFile()).size;
            if (
                !partial.etag ||
                !Number.isSafeInteger(partial.received) ||
                partial.received < 0 ||
                partial.received > size ||
                diskSize < partial.received ||
                (partial.received === size && diskSize !== size)
            ) {
                partial = { ...partial, received: 0, etag: null };
            }
            received = partial.received;
            await savePartial(partial);
            this.saving.set({ id: item.id, received, total: size });
            const headers =
                received && received < size && partial.etag
                    ? { Range: `bytes=${received}-`, 'If-Range': partial.etag }
                    : undefined;
            // A fully written checkpoint may have survived suspension before the final metadata commit.
            // Revalidate identity with an authenticated HEAD; if unavailable just start again.
            if (received === size) {
                const head = await fetch(bypassServiceWorker(source), {
                    method: 'HEAD',
                    credentials: 'same-origin',
                    cache: 'no-store',
                    redirect: 'error',
                    signal: controller.signal,
                }).catch((error) => {
                    recoverable = isNetworkFailure(error);
                    throw error;
                });
                if ([401, 403].includes(head.status)) {
                    this.assertOwner(owner);
                    await this.clear();
                    throw new Error('Вход истёк; локальные данные очищены');
                }
                if (
                    !head.ok ||
                    !partial.etag ||
                    head.headers.get('ETag') !== partial.etag ||
                    head.headers.get('Content-Length') !== String(size)
                ) {
                    received = 0;
                    await savePartial({ ...partial, received: 0, etag: null });
                }
            }
            if (received !== size) {
                const response = await fetch(bypassServiceWorker(source), {
                    credentials: 'same-origin',
                    cache: 'no-store',
                    redirect: 'error',
                    signal: controller.signal,
                    headers: received ? headers : undefined,
                }).catch((error) => {
                    recoverable = isNetworkFailure(error);
                    throw error;
                });
                if ([401, 403].includes(response.status)) {
                    this.assertOwner(owner);
                    await this.clear();
                    throw new Error('Вход истёк; локальные данные очищены');
                }
                if ([502, 503, 504].includes(response.status)) {
                    recoverable = true;
                    throw new Error('Сервер временно недоступен');
                }
                const accepted = checkDownloadResponse(response, size, received, partial.etag);
                received = accepted.offset;
                this.assertOwner(owner);
                reader = response.body!.getReader();
                // Reset and truncate before checkpointing any bytes of a new representation.
                writer = await openCheckpointWriter(handle, received, size);
                await savePartial({
                    ...partial,
                    mime: accepted.mime,
                    etag: accepted.etag,
                    received,
                });
                let lastProgress = -1;
                while (true) {
                    const next = await reader.read().catch((error) => {
                        recoverable = isNetworkFailure(error);
                        throw error;
                    });
                    if (next.done) break;
                    this.assertOwner(owner);
                    if (controller.signal.aborted)
                        throw new DOMException('Сохранение прервано', 'AbortError');
                    if (received + next.value.byteLength > size)
                        throw new Error('Размер файла на сервере изменился');
                    if (!writer) {
                        writer = await openCheckpointWriter(handle, received, size);
                    }
                    await writer.write(next.value as Uint8Array<ArrayBuffer>);
                    received += next.value.byteLength;
                    // The worker path is in-place; the fallback stream may copy the whole
                    // prefix, so adapt the interval (up to 256 MiB) for very large files.
                    const interval = writer.direct
                        ? CHECKPOINT_BYTES
                        : Math.max(
                              CHECKPOINT_BYTES,
                              Math.min(256 * 1024 ** 2, Math.floor(received / 8)),
                          );
                    if (received - partial.received >= interval) await checkpoint();
                    const percent = Math.floor((received / size) * 100);
                    if (percent !== lastProgress) {
                        this.saving.set({ id: item.id, received, total: size });
                        lastProgress = percent;
                    }
                }
                if (received !== size || controller.signal.aborted) {
                    recoverable = true;
                    throw new Error('Получен неполный файл');
                }
                await checkpoint();
                if ((await handle.getFile()).size !== size)
                    throw new Error('Файл записан не полностью');
            }
            const cover = await this.fetchCover(item, controller.signal);
            this.assertOwner(owner);
            if (controller.signal.aborted)
                throw new DOMException('Сохранение прервано', 'AbortError');
            await this.edit(owner, (previous) => {
                if (controller.signal.aborted)
                    throw new DOMException('Сохранение прервано', 'AbortError');
                if (
                    !previous ||
                    !previous.items.some(
                        (record) => matchesCopy(partial, record) && !record.fileMissing,
                    ) ||
                    !previous.partials?.some(
                        (p) => p.fileName === partial.fileName && p.received === size,
                    )
                )
                    throw new Error('Запись библиотеки изменилась');
                if (previous.copies.some((copy) => copy.id === partial.id))
                    throw new Error('Файл уже сохранён в другом окне');
                const { received: _, etag: __, ...copy } = partial;
                const currentCoverSource = previous.items.find(
                    (record) => record.id === copy.id,
                )?.thumbnailUrl;
                return {
                    ...previous,
                    copies: [
                        ...previous.copies,
                        {
                            ...copy,
                            cover:
                                currentCoverSource === localMediaUrl(item.thumbnailUrl)
                                    ? cover
                                    : undefined,
                        },
                    ],
                    partials: previous.partials.filter((p) => p.fileName !== partial.fileName),
                };
            });
            completed = true;
            this.foregroundResumeId = null;
            return true;
        } catch (error) {
            if (
                !this.cancelRequested &&
                this.active &&
                sameOwner(owner, this.owner) &&
                (this.pauseRequested || recoverable)
            ) {
                // Commit buffered verified bytes, if possible. Older checkpoints remain durable if
                // the OS suspends us in the middle of closing this writer.
                if (partial.etag && writer && received > partial.received) {
                    try {
                        await checkpoint();
                    } catch {
                        /* resume validates disk size or restarts */
                    }
                }
                if (!registered) throw error;
                return false;
            }
            if (this.cancelRequested) return false;
            throw error;
        } finally {
            controller.abort();
            await reader?.cancel().catch(() => undefined);
            await writer?.abort().catch(() => undefined);
            if (
                !completed &&
                (this.cancelRequested ||
                    !this.active ||
                    !sameOwner(owner, this.owner) ||
                    (!this.pauseRequested && !recoverable))
            ) {
                await this.dropPartial(owner, partial).catch(() => undefined);
                // clear() may have encountered a locked OPFS file. Retry deletion
                // of the fenced generation now that its writer has been closed.
                if (!sameOwner(owner, readOwner())) {
                    try {
                        await (
                            await navigator.storage.getDirectory()
                        ).removeEntry(directoryName(owner), { recursive: true });
                    } catch {
                        /* inaccessible or already evicted */
                    }
                }
                this.foregroundResumeId = null;
            }
            this.controller = null;
            this.saving.set(null);
            void this.quota.refreshEstimate();
        }
    }

    public cancelSave(): void {
        this.cancelRequested = true;
        this.foregroundResumeId = null;
        this.controller?.abort();
    }

    /** Foreground JS cannot depend on executing while iOS suspends the PWA. */
    public pauseSave(): void {
        if (!this.controller) return;
        this.pauseRequested = true;
        this.controller.abort();
    }

    /** Called only after the foreground server session and its library have been revalidated. */
    public async resumePending(): Promise<void> {
        const id = this.foregroundResumeId;
        if (!id || this.offline()) return;
        await this.activeSave?.catch(() => undefined);
        if (
            id !== this.foregroundResumeId ||
            this.activeSave ||
            !this.active ||
            document.visibilityState === 'hidden'
        )
            return;
        const record = this.snapshot()?.items.find((item) => item.id === id);
        if (record && this.pendingFor(record)) await this.save(record);
    }

    public async discardPartial(item: model.VideoRecord): Promise<void> {
        const owner = this.requireOwner();
        const run = async () => {
            await this.reloadLocal();
            const partial = this.pendingFor(item);
            if (!partial) return;
            if (this.foregroundResumeId === partial.id) this.foregroundResumeId = null;
            await this.dropPartial(owner, partial);
            void this.quota.refreshEstimate();
        };
        if (navigator.locks)
            await navigator.locks.request(
                'ytgrabber-offline-save-' + owner.generation,
                { ifAvailable: true },
                (lock) => {
                    if (!lock) throw new Error('Сначала остановите активную загрузку');
                    return run();
                },
            );
        else await run();
    }

    private async dropPartial(owner: OfflineOwner, partial: OfflinePartial): Promise<void> {
        try {
            await this.edit(
                owner,
                (previous) =>
                    previous && {
                        ...previous,
                        partials: (previous.partials ?? []).filter(
                            (p) => p.fileName !== partial.fileName,
                        ),
                    },
            );
        } finally {
            await this.removeFile(owner, partial);
        }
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
        void this.quota.refreshEstimate();
    }

    private async removeFile(
        owner: OfflineOwner,
        copy: Pick<OfflineCopy, 'fileName'>,
    ): Promise<void> {
        for (const key of [
            'media:' + copy.fileName,
            'cover:' + copy.fileName,
            ...Array.from(this.urls.keys()).filter((value) =>
                value.startsWith('export:' + copy.fileName + ':'),
            ),
        ]) {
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
            if (this.offline())
                throw new Error(
                    this.pendingFor(item)
                        ? 'Загрузка не завершена. Продолжите её при подключении к серверу.'
                        : 'Этот файл не сохранён офлайн',
                );
            return item;
        }
        const owner = this.requireOwner();
        let sizeMismatch = false;
        try {
            const file = await (
                await (await mediaDirectory(owner)).getFileHandle(copy.fileName)
            ).getFile();
            this.assertOwner(owner);
            if (file.size !== copy.size) {
                sizeMismatch = true;
                throw new Error('Локальный файл повреждён');
            }
            const key = 'media:' + copy.fileName;
            let url = this.urls.get(key);
            // The video modal opens one item at a time. Renew its File-backed URL on each
            // open instead of reusing a handle invalidated during a prior iOS suspension.
            // Keep the audio bar's existing object URL until the track is stopped.
            if (url && item.mediaKind !== 'audio') {
                URL.revokeObjectURL(url);
                this.urls.delete(key);
                url = undefined;
            }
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
            // An inaccessible file handle can be temporary (e.g. a suspended browser).
            // Do not discard a valid download unless it is known missing or the size is wrong.
            const missing =
                sizeMismatch || (error instanceof DOMException && error.name === 'NotFoundError');
            if (missing && this.copyFor(item)?.fileName === copy.fileName) await this.remove(item);
            if (this.offline())
                throw new Error(
                    missing
                        ? 'Локальная копия отсутствует или неполная. Сохраните её заново при подключении к серверу.'
                        : 'Не удалось прочитать локальную копию. Попробуйте снова или сохраните её заново при подключении к серверу.',
                );
            return item;
        }
    }

    /** A local player may retry the exact server source once, never a partial or a stale owner's
     * blob URL. Only a blob URL issued by this generation for the matching complete copy qualifies. */
    public serverFallbackFor(item: model.VideoRecord): string {
        if (this.offline() || !navigator.onLine) return '';
        const current = this.currentPlaybackCopy(item);
        return current ? localMediaUrl(current.record.mediaUrl) : '';
    }

    private currentPlaybackCopy(
        item: model.VideoRecord,
    ): { record: model.VideoRecord; copy: OfflineCopy } | undefined {
        if (!this.active || !item.mediaUrl.startsWith('blob:')) return;
        const record = this.snapshot()?.items.find(
            (entry) =>
                entry.id === item.id &&
                entry.downloadedAt === item.downloadedAt &&
                entry.sizeBytes === item.sizeBytes &&
                !entry.fileMissing,
        );
        if (!record) return;
        const copy = this.copyFor(record);
        if (!copy || this.urls.get('media:' + copy.fileName) !== item.mediaUrl) return;
        return { record, copy };
    }

    /** Do the asynchronous OPFS lookup before the user's share click: navigator.share needs
     * fresh transient activation. The File wrapper preserves bytes without arrayBuffer(). */
    public async prepareLocalExport(item: model.VideoRecord): Promise<LocalMediaExport> {
        const owner = this.requireOwner();
        const current = this.currentPlaybackCopy(item);
        if (!current) throw new Error('Готовая локальная копия недоступна.');
        const { copy, record } = current;
        let file: File;
        try {
            file = await (
                await (await mediaDirectory(owner)).getFileHandle(copy.fileName)
            ).getFile();
        } catch {
            throw new Error(
                'Не удалось прочитать локальный файл. Попробуйте сохранить копию заново.',
            );
        }
        this.assertOwner(owner);
        if (
            file.size !== copy.size ||
            this.currentPlaybackCopy(item)?.copy.fileName !== copy.fileName
        )
            throw new Error('Локальная копия отсутствует, изменилась или неполная.');
        // Keep the extension of the downloaded media, not a path or a guessed codec.
        const extension = /\.[a-z0-9]{1,8}$/i.exec(copy.fileName)?.[0] ?? '.bin';
        const title =
            Array.from(record.title.replace(/[\x00-\x1f\x7f/\\<>:"|?*]/g, '_').trim())
                .slice(0, 100)
                .join('')
                .replace(/^[. ]+|[. ]+$/g, '') || 'Видео';
        return {
            file: new File([file], title + extension, {
                type: copy.mime,
                lastModified: file.lastModified,
            }),
            owner: { ...owner },
            copyName: copy.fileName,
            playbackUrl: item.mediaUrl,
        };
    }

    /** Checked synchronously directly before opening the system share/download UI. */
    public isLocalExportCurrent(item: model.VideoRecord, prepared: LocalMediaExport): boolean {
        const current = this.currentPlaybackCopy(item);
        return (
            !!current &&
            sameOwner(this.owner, prepared.owner) &&
            current.copy.fileName === prepared.copyName &&
            prepared.file.size === current.copy.size &&
            item.mediaUrl === prepared.playbackUrl
        );
    }

    /** A browser may save or open the file, but cannot address another app's filesystem.
     * Keep the download URL separate from the playback URL; logout revokes both. */
    public downloadLocalExport(item: model.VideoRecord, prepared: LocalMediaExport): void {
        if (!this.isLocalExportCurrent(item, prepared))
            throw new Error('Локальная копия недоступна.');
        const key = 'export:' + prepared.copyName + ':' + crypto.randomUUID();
        const url = URL.createObjectURL(prepared.file);
        this.urls.set(key, url);
        const link = document.createElement('a');
        link.href = url;
        link.download = prepared.file.name;
        link.hidden = true;
        document.body.append(link);
        try {
            link.click();
        } finally {
            link.remove();
            // The browser may start reading asynchronously. This URL is also revoked on
            // logout or copy removal, and the OS keeps ownership once it accepts a file.
            window.setTimeout(() => {
                if (this.urls.get(key) !== url) return;
                URL.revokeObjectURL(url);
                this.urls.delete(key);
            }, 60000);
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
