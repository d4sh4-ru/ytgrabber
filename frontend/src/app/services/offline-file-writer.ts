interface CheckpointWriter {
    readonly direct: boolean;
    write(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
}

class UnsupportedWriter extends Error {}
type WorkerReply = { ok: boolean; error?: string; unsupported?: boolean };

class WorkerWriter implements CheckpointWriter {
    public readonly direct = true;
    private closed = false;
    private broken = false;
    private constructor(private readonly worker: Worker) {}

    static async open(file: FileSystemFileHandle, offset: number): Promise<WorkerWriter> {
        let worker: Worker;
        try {
            worker = new Worker(new URL('./offline-file-writer.worker', import.meta.url), {
                type: 'module',
            });
        } catch {
            throw new UnsupportedWriter();
        }
        const writer = new WorkerWriter(worker);
        try {
            await writer.call({ kind: 'open', file, offset });
            return writer;
        } catch (error) {
            worker.terminate();
            if (error instanceof DOMException && error.name === 'DataCloneError')
                throw new UnsupportedWriter();
            throw error;
        }
    }

    private call(request: unknown): Promise<void> {
        return new Promise((resolve, reject) => {
            this.worker.onmessage = ({ data }: MessageEvent<WorkerReply>) =>
                data.ok
                    ? resolve()
                    : reject(
                          data.unsupported
                              ? new UnsupportedWriter()
                              : new Error(data.error ?? 'Локальная запись прервана'),
                      );
            this.worker.onerror = () => {
                this.broken = true;
                reject(new Error('Ошибка локального файлового хранилища'));
            };
            this.worker.onmessageerror = () => {
                this.broken = true;
                reject(new Error('Не удалось передать данные в локальное хранилище'));
            };
            this.worker.postMessage(request);
        });
    }

    public write(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
        return this.call({ kind: 'write', bytes });
    }

    public async close(): Promise<void> {
        try {
            await this.call({ kind: 'close' });
        } finally {
            this.closed = true;
            this.worker.terminate();
        }
    }

    public async abort(): Promise<void> {
        if (this.closed) return;
        try {
            // Release the access-handle lock before removing the file.
            if (!this.broken) await this.call({ kind: 'abort' });
        } finally {
            this.closed = true;
            this.worker.terminate();
        }
    }
}

export async function openCheckpointWriter(
    file: FileSystemFileHandle,
    offset: number,
    total: number,
): Promise<CheckpointWriter> {
    if (typeof Worker === 'function') {
        try {
            return await WorkerWriter.open(file, offset);
        } catch (error) {
            if (!(error instanceof UnsupportedWriter)) throw error;
        }
    }
    // Older engines may support only the writable stream. Its temporary file can
    // require the entire target size on top of existing disk usage.
    const estimate = await (
        navigator.storage.estimate?.() ?? Promise.resolve({} as StorageEstimate)
    ).catch(() => ({}) as StorageEstimate);
    if (
        estimate.quota !== undefined &&
        estimate.usage !== undefined &&
        estimate.quota - estimate.usage < total
    )
        throw new Error('Для временного файла браузеру нужно больше свободного места');
    const stream = await file.createWritable({ keepExistingData: offset > 0 });
    try {
        if (offset > 0) {
            await stream.truncate(offset);
            await stream.seek(offset);
        }
        return {
            direct: false,
            write: (bytes) => stream.write(bytes),
            close: () => stream.close(),
            abort: () => stream.abort(),
        };
    } catch (error) {
        await stream.abort().catch(() => undefined);
        throw error;
    }
}
