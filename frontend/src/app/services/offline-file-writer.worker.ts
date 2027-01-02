/** OPFS direct writer. Sync access handles operate in dedicated workers only.
 * Each flush+close creates a durable checkpoint without copying the growing file. */
interface SyncHandle {
    write(buffer: Uint8Array, opts: { at: number }): number;
    getSize(): number;
    truncate(size: number): void;
    flush(): void;
    close(): void;
}

type Request =
    | { kind: 'open'; file: FileSystemFileHandle; offset: number }
    | { kind: 'write'; bytes: Uint8Array }
    | { kind: 'close' | 'abort' };

let handle: SyncHandle | undefined;
let offset = 0;
const scope = self as unknown as {
    onmessage: (event: MessageEvent<Request>) => void;
    postMessage: (result: { ok: boolean; error?: string; unsupported?: boolean }) => void;
};

scope.onmessage = async ({ data }) => {
    try {
        if (data.kind === 'open') {
            const file = data.file as FileSystemFileHandle & {
                createSyncAccessHandle?: () => Promise<SyncHandle>;
            };
            if (typeof file.createSyncAccessHandle !== 'function') {
                scope.postMessage({ ok: false, unsupported: true });
                return;
            }
            handle = await file.createSyncAccessHandle();
            offset = data.offset;
            if (handle.getSize() < offset)
                throw new Error('Локальный файл короче сохранённой точки');
            handle.truncate(offset);
        } else if (data.kind === 'write') {
            if (!handle) throw new Error('Локальный файл закрыт');
            let written = 0;
            while (written < data.bytes.length) {
                const count = handle.write(data.bytes.subarray(written), { at: offset + written });
                if (count <= 0) throw new Error('Не удалось записать локальный файл');
                written += count;
            }
            offset += written;
        } else {
            if (data.kind === 'close') handle?.flush();
            handle?.close();
            handle = undefined;
        }
        scope.postMessage({ ok: true });
    } catch (error) {
        try {
            handle?.close();
        } catch {
            /* worker disposal releases the lock */
        }
        handle = undefined;
        scope.postMessage({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            unsupported:
                data.kind === 'open' &&
                error instanceof DOMException &&
                error.name === 'NotSupportedError',
        });
    }
};

export {};
