/** A resumable range must refer to the same representation, not just the same URL or size. */
export function strongETag(headers: Headers): string | null {
    const value = headers.get('ETag');
    return value && /^"[^"\r\n]+"$/.test(value) ? value : null;
}

export interface DownloadResponse {
    offset: number;
    mime: string;
    etag: string | null;
}

/** A 200 in response to If-Range means start over; never append it.
 * Reject unsolicited, malformed, incomplete or changed range responses. */
export function checkDownloadResponse(
    response: Response,
    size: number,
    requestedOffset: number,
    validator: string | null,
): DownloadResponse {
    if (!response.body || ![200, 206].includes(response.status))
        throw new Error(`Не удалось получить файл (${response.status})`);
    const mime = response.headers.get('Content-Type')?.split(';')[0] ?? 'application/octet-stream';
    if (
        !mime.startsWith('video/') &&
        !mime.startsWith('audio/') &&
        mime !== 'application/octet-stream'
    )
        throw new Error('Сервер вернул не медиафайл');
    const coding = response.headers.get('Content-Encoding');
    if (coding && coding !== 'identity') throw new Error('Сервер изменил кодирование медиафайла');
    const etag = strongETag(response.headers);
    const offset = response.status === 206 ? requestedOffset : 0;
    if (response.status === 206) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
            response.headers.get('Content-Range') ?? '',
        );
        if (
            !offset ||
            !validator ||
            validator !== etag ||
            !match ||
            Number(match[1]) !== offset ||
            Number(match[2]) !== size - 1 ||
            Number(match[3]) !== size
        )
            throw new Error('Сервер вернул неверный диапазон файла');
    }
    const length = response.headers.get('Content-Length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) !== size - offset))
        throw new Error('Размер файла на сервере изменился');
    return { offset, mime, etag };
}
