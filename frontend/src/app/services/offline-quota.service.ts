import { DestroyRef, inject, Injectable, signal } from '@angular/core';
import { MEDIA_LIMIT, OfflineOwner, OWNER_KEY, readOwner, sameOwner } from './offline-store';

const GIB = 1024 ** 3;
const LIMIT_PREFIX = 'ytgrabber.offline.limit.v1.';

export const OFFLINE_LIMIT_OPTIONS = [
    { value: 2 * GIB, label: '2 ГиБ' },
    { value: 5 * GIB, label: '5 ГиБ' },
    { value: 10 * GIB, label: '10 ГиБ' },
    { value: 20 * GIB, label: '20 ГиБ' },
    { value: null, label: 'Без собственного лимита' },
] as const;

export interface OfflineStorageEstimate {
    /** Browser's origin-wide estimates, not device disk statistics. */
    usage: number | null;
    quota: number | null;
    available: number | null;
}

function limitKey(owner: OfflineOwner): string {
    return LIMIT_PREFIX + owner.generation;
}

function readLimit(owner: OfflineOwner): number | null {
    try {
        const raw = localStorage.getItem(limitKey(owner));
        if (raw === 'none') return null;
        const option = OFFLINE_LIMIT_OPTIONS.find((candidate) => String(candidate.value) === raw);
        return option?.value ?? MEDIA_LIMIT;
    } catch {
        return MEDIA_LIMIT;
    }
}

function validBytes(value: number | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A local policy, independent of the actual and dynamic storage quota enforced by the browser. */
@Injectable({ providedIn: 'root' })
export class OfflineQuotaService {
    private owner: OfflineOwner | null = null;
    private readonly mutableLimit = signal<number | null>(MEDIA_LIMIT);
    private readonly mutableEstimate = signal<OfflineStorageEstimate | null>(null);
    private estimateRequest = 0;
    public readonly limit = this.mutableLimit.asReadonly();
    public readonly estimate = this.mutableEstimate.asReadonly();

    public constructor() {
        const listener = (event: StorageEvent): void => {
            if (!this.owner) return;
            if (
                event.key === OWNER_KEY ||
                event.key === null ||
                event.key === limitKey(this.owner)
            ) {
                this.mutableLimit.set(this.readCurrentLimit());
            }
        };
        window.addEventListener('storage', listener);
        inject(DestroyRef).onDestroy(() => window.removeEventListener('storage', listener));
    }

    /** The offline library binds policy only to its authenticated (or locally restored) generation. */
    public setOwner(owner: OfflineOwner | null): void {
        const previous = this.owner;
        if (previous && !sameOwner(previous, owner)) {
            try {
                localStorage.removeItem(limitKey(previous));
            } catch {
                /* Cannot affect a different generation even if removal fails. */
            }
        }
        this.owner = owner;
        this.mutableLimit.set(this.readCurrentLimit());
        if (!sameOwner(previous, owner)) {
            this.mutableEstimate.set(null);
            this.estimateRequest++;
        }
    }

    private readCurrentLimit(): number | null {
        return this.owner && sameOwner(this.owner, readOwner())
            ? readLimit(this.owner)
            : MEDIA_LIMIT;
    }

    public setLimit(limit: number | null): void {
        if (!OFFLINE_LIMIT_OPTIONS.some((option) => option.value === limit))
            throw new Error('Недопустимый лимит офлайн-хранилища');
        const owner = this.owner;
        if (!owner || !sameOwner(owner, readOwner())) throw new Error('Сеанс изменился');
        localStorage.setItem(limitKey(owner), limit === null ? 'none' : String(limit));
        this.mutableLimit.set(limit);
    }

    /** Re-read policy synchronously for reservations, including changes in another open tab. */
    public canReserve(projectedTotal: number): boolean {
        const limit = this.readCurrentLimit();
        this.mutableLimit.set(limit);
        return (
            Number.isSafeInteger(projectedTotal) &&
            projectedTotal >= 0 &&
            (limit === null || projectedTotal <= limit)
        );
    }

    public async refreshEstimate(): Promise<void> {
        const request = ++this.estimateRequest;
        let estimate: OfflineStorageEstimate | null = null;
        try {
            const reported = await navigator.storage?.estimate?.();
            if (reported) {
                const usage = validBytes(reported.usage);
                const quota = validBytes(reported.quota);
                if (usage !== null || quota !== null) {
                    estimate = {
                        usage,
                        quota,
                        available:
                            usage !== null && quota !== null ? Math.max(0, quota - usage) : null,
                    };
                }
            }
        } catch {
            /* Unsupported or denied does not mean zero storage. */
        }
        if (request === this.estimateRequest) this.mutableEstimate.set(estimate);
    }
}
