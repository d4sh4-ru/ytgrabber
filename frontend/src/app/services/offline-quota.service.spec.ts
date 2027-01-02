import { TestBed } from '@angular/core/testing';
import { OfflineOwner, writeOwner } from './offline-store';
import { OfflineQuotaService } from './offline-quota.service';

const GIB = 1024 ** 3;
const ownerA: OfflineOwner = {
    userId: 'user-a',
    deviceId: 'device-a',
    generation: '11111111-1111-4111-8111-111111111111',
};
const ownerB: OfflineOwner = {
    ...ownerA,
    generation: '22222222-2222-4222-8222-222222222222',
};

function bind(service: OfflineQuotaService, owner: OfflineOwner | null): void {
    writeOwner(owner);
    service.setOwner(owner);
}

describe('OfflineQuotaService', () => {
    let quota: OfflineQuotaService;
    let storageBefore: PropertyDescriptor | undefined;

    beforeEach(() => {
        localStorage.clear();
        storageBefore = Object.getOwnPropertyDescriptor(navigator, 'storage');
        TestBed.configureTestingModule({});
        quota = TestBed.inject(OfflineQuotaService);
        bind(quota, ownerA);
    });

    afterEach(() => {
        localStorage.clear();
        if (storageBefore) Object.defineProperty(navigator, 'storage', storageBefore);
        else Reflect.deleteProperty(navigator, 'storage');
    });

    function setEstimate(estimate: () => Promise<StorageEstimate>): void {
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: { estimate },
        });
    }

    it('defaults to 2 GiB and uses exact aggregate reservation boundaries', () => {
        expect(quota.limit()).toBe(2 * GIB);
        expect(quota.canReserve(2 * GIB)).toBe(true);
        expect(quota.canReserve(2 * GIB + 1)).toBe(false);
        expect(quota.canReserve(Number.NaN)).toBe(false);
        expect(quota.canReserve(-1)).toBe(false);
    });

    it('respects explicit GiB and unlimited choices and reloads the same generation', () => {
        quota.setLimit(5 * GIB);
        expect(quota.canReserve(5 * GIB)).toBe(true);
        expect(quota.canReserve(5 * GIB + 1)).toBe(false);
        quota.setOwner(ownerA);
        expect(quota.limit()).toBe(5 * GIB);
        quota.setLimit(null);
        expect(quota.canReserve(100 * GIB)).toBe(true);
        quota.setOwner(ownerA);
        expect(quota.limit()).toBeNull();
        quota.setLimit(2 * GIB);
        expect(quota.canReserve(5 * GIB)).toBe(false);
    });

    it('does not inherit another generation’s policy and cannot write as a stale session', () => {
        quota.setLimit(20 * GIB);
        writeOwner(ownerB);
        expect(() => quota.setLimit(null)).toThrow('Сеанс изменился');
        expect(quota.canReserve(3 * GIB)).toBe(false);
        quota.setOwner(ownerB);
        expect(quota.limit()).toBe(2 * GIB);
        quota.setLimit(10 * GIB);
        bind(quota, null);
        expect(quota.limit()).toBe(2 * GIB);
        bind(quota, ownerB);
        expect(quota.limit()).toBe(2 * GIB);
    });

    it('rejects invalid limits and ignores corrupt saved settings', () => {
        expect(() => quota.setLimit(3)).toThrow('Недопустимый лимит');
        quota.setLimit(5 * GIB);
        const key = Array.from({ length: localStorage.length }, (_, i) =>
            localStorage.key(i)!,
        ).find((key) => key.endsWith(ownerA.generation))!;
        localStorage.setItem(key, 'invalid');
        expect(quota.canReserve(3 * GIB)).toBe(false);
        expect(quota.limit()).toBe(2 * GIB);
    });

    it('displays origin usage and dynamic quota estimates, not system disk capacity', async () => {
        setEstimate(async () => ({ usage: GIB, quota: 4 * GIB }));
        await quota.refreshEstimate();
        expect(quota.estimate()).toEqual({ usage: GIB, quota: 4 * GIB, available: 3 * GIB });
        setEstimate(async () => ({ usage: 8 * GIB, quota: 7 * GIB }));
        await quota.refreshEstimate();
        expect(quota.estimate()?.available).toBe(0);
        setEstimate(async () => ({ quota: 7 * GIB }));
        await quota.refreshEstimate();
        expect(quota.estimate()).toEqual({ usage: null, quota: 7 * GIB, available: null });
        setEstimate(async () => {
            throw new DOMException('unavailable', 'SecurityError');
        });
        await quota.refreshEstimate();
        expect(quota.estimate()).toBeNull();
    });

    it('does not expose late estimates from a previous session', async () => {
        let resolve!: (value: StorageEstimate) => void;
        setEstimate(() => new Promise<StorageEstimate>((done) => (resolve = done)));
        const estimate = quota.refreshEstimate();
        bind(quota, ownerB);
        resolve({ usage: GIB, quota: 4 * GIB });
        await estimate;
        expect(quota.estimate()).toBeNull();
    });
});
