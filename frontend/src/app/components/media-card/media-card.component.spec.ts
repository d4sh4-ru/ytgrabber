import { TestBed } from '@angular/core/testing';
import { MediaCardComponent } from './media-card.component';
import { model } from '../../api/models';
import { Transport } from '../../api/transport';
import { OfflineLibraryService } from '../../services/offline-library.service';
import { NotificationService } from '../../services/notification.service';
import { FakeTransport } from '../../testing/fake-transport';

describe('MediaCardComponent', () => {
    let transport: FakeTransport;

    beforeEach(async () => {
        transport = new FakeTransport();
        await TestBed.configureTestingModule({
            imports: [MediaCardComponent],
            providers: [{ provide: Transport, useValue: transport }],
        }).compileComponents();
    });

    function render(item: Partial<model.VideoRecord>): HTMLElement {
        const fixture = TestBed.createComponent(MediaCardComponent);
        fixture.componentRef.setInput(
            'item',
            model.VideoRecord.createFrom({ id: 'v', title: 'clip', mediaKind: 'video', ...item }),
        );
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
    }

    it('shows how much was watched', () => {
        const element = render({ durationSeconds: 600, positionSeconds: 150 });
        const bar = element.querySelector<HTMLElement>('.media-card__watched-bar');
        expect(bar?.style.width).toBe('25%');
        expect(element.querySelector('.media-card__watched')?.getAttribute('title')).toBe(
            'Остановились на 2:30',
        );
    });

    it('shows no bar for unwatched or finished entries', () => {
        expect(
            render({ durationSeconds: 600, positionSeconds: 0 }).querySelector(
                '.media-card__watched',
            ),
        ).toBeNull();
        expect(
            render({ durationSeconds: 0, positionSeconds: 30 }).querySelector(
                '.media-card__watched',
            ),
        ).toBeNull();
    });

    it('reveals the file on the desktop and downloads it from a browser', () => {
        const desktop = render({ mediaUrl: '/media/v/file.mp4' });
        expect(desktop.querySelector('[aria-label="Показать в папке"]')).not.toBeNull();
        expect(desktop.querySelector('a[download]')).toBeNull();

        transport.isDesktop = false;
        const browser = render({ mediaUrl: '/media/v/file.mp4' });
        expect(browser.querySelector('[aria-label="Показать в папке"]')).toBeNull();
        expect(browser.querySelector('a[download]')?.getAttribute('href')).toBe(
            '/media/v/file.mp4?download=1&ngsw-bypass=1',
        );
        expect(
            render({ mediaUrl: '/media/v/file.mp4', fileMissing: true }).querySelector('a'),
        ).toBeNull();
    });

    it('keeps opening media and choosing a mobile action as separate controls', () => {
        const fixture = TestBed.createComponent(MediaCardComponent);
        const item = model.VideoRecord.createFrom({
            id: 'v',
            title: 'clip',
            mediaKind: 'video',
        });
        fixture.componentRef.setInput('item', item);
        const opened = vi.fn();
        const deleted = vi.fn();
        fixture.componentInstance.opened.subscribe(opened);
        fixture.componentInstance.deleteRequested.subscribe(deleted);
        fixture.detectChanges();
        const element = fixture.nativeElement as HTMLElement;
        const trigger = element.querySelector<HTMLButtonElement>('.media-card__overflow')!;
        const dialog = element.querySelector<HTMLDialogElement>('dialog')!;

        // jsdom does not implement modal focus; the browser smoke checks it.
        dialog.showModal = () => dialog.setAttribute('open', '');
        dialog.close = () => dialog.removeAttribute('open');
        trigger.click();
        fixture.detectChanges();
        expect(dialog.open).toBe(true);
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        expect(opened).not.toHaveBeenCalled();

        dialog.querySelector<HTMLButtonElement>('.action-sheet__item--danger')!.click();
        fixture.detectChanges();
        expect(deleted).toHaveBeenCalledWith(item);
        expect(opened).not.toHaveBeenCalled();
        expect(dialog.open).toBe(false);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');

        element.querySelector<HTMLButtonElement>('.media-card__open')!.click();
        expect(opened).toHaveBeenCalledWith(item);
    });

    it('does not expose actions for an online-only file while offline', () => {
        const fixture = TestBed.createComponent(MediaCardComponent);
        fixture.componentRef.setInput(
            'item',
            model.VideoRecord.createFrom({ id: 'v', title: 'clip', mediaKind: 'video' }),
        );
        fixture.componentRef.setInput('offlineMode', true);
        fixture.detectChanges();
        const element = fixture.nativeElement as HTMLElement;
        expect(element.querySelector('.media-card__overflow')).toBeNull();
        expect(element.querySelector('dialog')).toBeNull();
        expect(element.querySelector('.media-card__actions')).toBeNull();
    });

    it('updates the visible ring from live transfer signals, including zero and completion', async () => {
        const offline = TestBed.inject(OfflineLibraryService);
        vi.spyOn(offline, 'active', 'get').mockReturnValue(true);
        const fixture = TestBed.createComponent(MediaCardComponent);
        fixture.componentRef.setInput(
            'item',
            model.VideoRecord.createFrom({ id: 'v', title: 'clip', mediaKind: 'video' }),
        );
        fixture.autoDetectChanges();
        const element = fixture.nativeElement as HTMLElement;
        const ring = () => element.querySelector<HTMLElement>('[role="progressbar"]');
        const offset = () =>
            element.querySelector('.media-card__progress-ring')?.getAttribute('stroke-dashoffset');

        expect(ring()).toBeNull();
        offline.saving.set({ id: 'other', received: 25, total: 100 });
        await fixture.whenStable();
        expect(ring()).toBeNull();

        offline.saving.set({ id: 'v', received: 0, total: 100 });
        await fixture.whenStable();
        expect(ring()?.getAttribute('aria-valuenow')).toBe('0');
        expect(offset()).toBe('100');
        expect(ring()?.textContent).toContain('Загрузка');
        expect(element.querySelector('.media-card__play')).toBeNull();

        offline.saving.set({ id: 'v', received: 57, total: 100 });
        await fixture.whenStable();
        expect(ring()?.getAttribute('aria-valuenow')).toBe('57');
        expect(offset()).toBe('43');

        offline.saving.set({ id: 'v', received: 100, total: 100 });
        await fixture.whenStable();
        expect(ring()?.getAttribute('aria-valuenow')).toBe('100');
        expect(ring()?.textContent).toContain('Запись');
        expect(element.querySelector('.media-card__badge--offline')).toBeNull();

        offline.saving.set(null);
        await fixture.whenStable();
        expect(ring()).toBeNull();
    });

    it('offers unfinished downloads for resume and discard, never offline playback', async () => {
        const offline = TestBed.inject(OfflineLibraryService);
        const info = vi
            .spyOn(TestBed.inject(NotificationService), 'info')
            .mockImplementation(() => {});
        vi.spyOn(offline, 'active', 'get').mockReturnValue(true);
        vi.spyOn(offline, 'mediaAvailable', 'get').mockReturnValue(true);
        vi.spyOn(offline, 'pendingFor').mockReturnValue({
            id: 'v',
            fileName: 'partial',
            size: 100,
            mime: 'video/mp4',
            source: '/media/v/file.mp4',
            downloadedAt: '',
            received: 25,
            etag: null,
        });
        const save = vi.spyOn(offline, 'save').mockResolvedValue(false);
        const discard = vi.spyOn(offline, 'discardPartial').mockResolvedValue();
        const fixture = TestBed.createComponent(MediaCardComponent);
        const item = model.VideoRecord.createFrom({
            id: 'v',
            title: 'clip',
            mediaKind: 'video',
        });
        fixture.componentRef.setInput('item', item);
        fixture.componentRef.setInput('offlineMode', true);
        const opened = vi.fn();
        fixture.componentInstance.opened.subscribe(opened);
        fixture.detectChanges();
        const element = fixture.nativeElement as HTMLElement;
        const progress = element.querySelector('[role="progressbar"]');
        expect(progress?.textContent).toContain('25%');
        expect(progress?.getAttribute('aria-valuetext')).toBe('Пауза · 25%');
        expect(progress?.classList.contains('media-card__progress--paused')).toBe(true);
        expect(
            element.querySelector('.media-card__progress-ring')?.getAttribute('stroke-dashoffset'),
        ).toBe('75');
        expect(element.querySelector('.media-card__badge')?.textContent).toContain('Не загружено');
        element.querySelector<HTMLButtonElement>('.media-card__open')!.click();
        expect(opened).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(
            'Загрузка не завершена. Продолжите её при подключении к серверу.',
        );

        let actions = Array.from(element.querySelectorAll<HTMLButtonElement>('dialog button'));
        expect(actions.some((button) => button.textContent?.includes('Продолжить загрузку'))).toBe(
            false,
        );
        expect(actions.some((button) => button.textContent?.includes('Отменить загрузку'))).toBe(
            true,
        );

        fixture.componentRef.setInput('offlineMode', false);
        fixture.detectChanges();
        actions = Array.from(element.querySelectorAll<HTMLButtonElement>('dialog button'));
        actions.find((button) => button.textContent?.includes('Продолжить загрузку'))!.click();
        await fixture.whenStable();
        expect(save).toHaveBeenCalledWith(item);
        expect(info).toHaveBeenCalledWith('Загрузка приостановлена; её можно продолжить');
        expect(info).not.toHaveBeenCalledWith('Файл сохранён для просмотра офлайн');
        actions.find((button) => button.textContent?.includes('Отменить загрузку'))!.click();
        await fixture.whenStable();
        expect(discard).toHaveBeenCalledWith(item);
        expect(opened).not.toHaveBeenCalled();
    });

    it('asks before downloading over mobile data, without opening the player', () => {
        Object.defineProperty(navigator, 'connection', {
            value: { type: 'cellular' },
            configurable: true,
        });
        try {
            transport.isDesktop = false;
            const fixture = TestBed.createComponent(MediaCardComponent);
            fixture.componentRef.setInput(
                'item',
                model.VideoRecord.createFrom({
                    id: 'v',
                    title: 'clip',
                    mediaKind: 'video',
                    mediaUrl: '/media/v/file.mp4',
                    sizeBytes: 2 * 1024 * 1024 * 1024,
                }),
            );
            const opened = vi.fn();
            fixture.componentInstance.opened.subscribe(opened);
            fixture.detectChanges();
            const element = fixture.nativeElement as HTMLElement;

            const link = element.querySelector<HTMLAnchorElement>('a[download]')!;
            const click = new MouseEvent('click', { bubbles: true, cancelable: true });
            link.dispatchEvent(click);
            fixture.detectChanges();

            expect(click.defaultPrevented).toBe(true);
            expect(element.querySelector('app-confirm-dialog')?.textContent).toContain('2.0 ГБ');

            element.querySelector<HTMLButtonElement>('app-confirm-dialog .btn')!.click();
            fixture.detectChanges();
            expect(element.querySelector('app-confirm-dialog')).toBeNull();
            expect(opened).not.toHaveBeenCalled();
        } finally {
            Object.defineProperty(navigator, 'connection', {
                value: undefined,
                configurable: true,
            });
        }
    });
});
