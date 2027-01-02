import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { model } from '../../api/models';
import { Transport } from '../../api/transport';
import { FakeTransport } from '../../testing/fake-transport';
import { LocalMediaExport, OfflineLibraryService } from '../../services/offline-library.service';
import { VideoPlayerModalComponent } from './video-player-modal.component';

describe('VideoPlayerModalComponent', () => {
    let transport: FakeTransport;
    let fallback: ReturnType<typeof vi.fn>;
    let fallbackUrl = signal('');
    let preparation: ReturnType<typeof vi.fn>;
    let download: ReturnType<typeof vi.fn>;
    let current = signal(true);
    let offline = signal(false);
    let prepared: LocalMediaExport;
    let share: ReturnType<typeof vi.fn>;
    let shareBefore: PropertyDescriptor | undefined;

    beforeEach(async () => {
        transport = new FakeTransport();
        prepared = {
            file: new File([new Uint8Array([0, 1, 2, 3])], 'clip.mp4', { type: 'video/mp4' }),
            owner: { userId: 'u', deviceId: 'd', generation: 'g' },
            copyName: 'uuid.mp4',
            playbackUrl: 'blob:fixture',
        };
        preparation = vi.fn().mockResolvedValue(prepared);
        download = vi.fn().mockReturnValue('blob:download');
        current = signal(true);
        offline = signal(false);
        share = vi.fn().mockResolvedValue(undefined);
        shareBefore = Object.getOwnPropertyDescriptor(navigator, 'share');
        Object.defineProperty(navigator, 'share', { configurable: true, value: share });
        fallbackUrl = signal('');
        fallback = vi.fn(() => fallbackUrl());
        await TestBed.configureTestingModule({
            imports: [VideoPlayerModalComponent],
            providers: [
                { provide: Transport, useValue: transport },
                {
                    provide: OfflineLibraryService,
                    useValue: {
                        serverFallbackFor: fallback,
                        offline,
                        prepareLocalExport: preparation,
                        isLocalExportCurrent: () => current(),
                        localExportDownloadUrl: download,
                    },
                },
            ],
        }).compileComponents();
    });

    afterEach(() => {
        for (const [name, descriptor] of [['share', shareBefore]] as const) {
            if (descriptor) Object.defineProperty(navigator, name, descriptor);
            else Reflect.deleteProperty(navigator, name);
        }
    });

    function render(mediaUrl = '/media/v/file.mp4') {
        const fixture = TestBed.createComponent(VideoPlayerModalComponent);
        fixture.componentRef.setInput(
            'item',
            model.VideoRecord.createFrom({
                id: 'v',
                title: 'clip',
                mediaKind: 'video',
                mediaUrl,
            }),
        );
        fixture.detectChanges();
        const element = fixture.nativeElement as HTMLElement;
        const video = element.querySelector('video')!;
        // jsdom lays nothing out and plays nothing: a 300×200 box at the
        // origin, a minute long, a third of the way in.
        video.getBoundingClientRect = () => new DOMRect(0, 0, 300, 200);
        Object.defineProperty(video, 'duration', { value: 60 });
        video.currentTime = 20;
        return { fixture, element, video };
    }

    function tap(video: HTMLVideoElement, x: number, at: number, y = 100): void {
        const event = new MouseEvent('pointerup', { clientX: x, clientY: y });
        Object.defineProperties(event, {
            pointerType: { value: 'touch' },
            timeStamp: { value: at },
        });
        video.dispatchEvent(event);
    }

    it('seeks back and forward on a double tap at the sides', () => {
        const { video } = render();
        tap(video, 30, 1000);
        expect(video.currentTime).toBe(20);
        tap(video, 30, 1200);
        expect(video.currentTime).toBe(10);
        // A third quick tap keeps going.
        tap(video, 30, 1400);
        expect(video.currentTime).toBe(0);

        tap(video, 270, 3000);
        tap(video, 270, 3200);
        expect(video.currentTime).toBe(10);
    });

    it('ignores slow taps, the middle and the control bar', () => {
        const { video } = render();
        tap(video, 30, 1000);
        tap(video, 30, 1500);
        tap(video, 150, 3000);
        tap(video, 150, 3100);
        tap(video, 270, 5000, 190);
        tap(video, 270, 5100, 190);
        expect(video.currentTime).toBe(20);
    });

    it('offers the file for download only in a browser', () => {
        expect(render().element.querySelector('a[download]')).toBeNull();

        transport.isDesktop = false;
        expect(render().element.querySelector('a[download]')?.getAttribute('href')).toBe(
            '/media/v/file.mp4?download=1&ngsw-bypass=1',
        );
    });

    it('retries a failed local video once from the verified server source', () => {
        fallbackUrl.set('/media/v/file.mp4');
        const { fixture, element, video } = render('blob:fixture');
        expect(video.getAttribute('src')).toBe('blob:fixture');
        video.dispatchEvent(new Event('error'));
        fixture.detectChanges();
        expect(video.getAttribute('src')).toBe('/media/v/file.mp4?ngsw-bypass=1');
        expect(element.textContent).toContain('Используем файл с сервера');

        // A server-side error must not trigger another attempt or erase the local copy.
        fallback.mockClear();
        video.dispatchEvent(new Event('error'));
        fixture.detectChanges();
        expect(element.textContent).toContain('локальную копию и файл с сервера');
        expect(fallback).not.toHaveBeenCalled();
        expect(video.getAttribute('src')).toBe('/media/v/file.mp4?ngsw-bypass=1');
    });

    it('distinguishes a local playback error when no server fallback is available', () => {
        const { fixture, element, video } = render('blob:fixture');
        video.dispatchEvent(new Event('error'));
        fixture.detectChanges();
        expect(video.getAttribute('src')).toBe('blob:fixture');
        expect(element.textContent).toContain('Не удалось воспроизвести локальную копию');
        expect(element.textContent).toContain('сохранить копию заново');
        expect(element.textContent).not.toContain('Он мог быть удалён');

        // A connection returning while the dialog is open lets the user retry explicitly.
        fallbackUrl.set('/media/v/file.mp4');
        fixture.detectChanges();
        const retry = Array.from(element.querySelectorAll('button')).find((button) =>
            button.textContent?.includes('Открыть с сервера'),
        )!;
        retry.click();
        fixture.detectChanges();
        expect(video.getAttribute('src')).toContain('/media/v/file.mp4');
    });

    it('resets the fallback when the reused modal opens another item', () => {
        fallbackUrl.set('/media/v/file.mp4');
        const { fixture, element, video } = render('blob:fixture');
        video.dispatchEvent(new Event('error'));
        fixture.detectChanges();
        fixture.componentRef.setInput(
            'item',
            model.VideoRecord.createFrom({
                id: 'other',
                title: 'other',
                mediaUrl: '/media/other.mp4',
            }),
        );
        fixture.detectChanges();
        expect(video.getAttribute('src')).toBe('/media/other.mp4?ngsw-bypass=1');
        expect(element.textContent).not.toContain('Используем файл с сервера');
    });

    function action(element: HTMLElement, label: string): HTMLButtonElement | undefined {
        return Array.from(element.querySelectorAll('button')).find(
            (b) => b.textContent?.trim() === label.trim(),
        );
    }

    function exportLink(element: HTMLElement): HTMLAnchorElement | null {
        return element.querySelector('a[download="clip.mp4"]');
    }

    async function failLocalAndPrepare() {
        const rendered = render('blob:fixture');
        rendered.video.dispatchEvent(new Event('error'));
        rendered.fixture.detectChanges();
        await vi.waitFor(() => {
            rendered.fixture.detectChanges();
            expect(exportLink(rendered.element)).not.toBeNull();
        });
        return rendered;
    }

    it('exposes an actual download link for the local bytes and never invokes Web Share', async () => {
        const { element } = await failLocalAndPrepare();
        expect(preparation).toHaveBeenCalledTimes(1);
        expect(download).toHaveBeenCalledWith(
            expect.objectContaining({ mediaUrl: 'blob:fixture' }),
            prepared,
        );
        const link = exportLink(element)!;
        expect(link.textContent).toContain('Сохранить в Файлы');
        expect(link.getAttribute('href')).toBe('blob:download');
        expect(action(element, 'Открыть в другом приложении')).toBeUndefined();
        const click = new MouseEvent('click', { bubbles: true, cancelable: true });
        expect(link.dispatchEvent(click)).toBe(true);
        expect(share).not.toHaveBeenCalled();
    });

    it('blocks an obsolete download link synchronously after revocation', async () => {
        const { fixture, element } = await failLocalAndPrepare();
        const link = exportLink(element)!;
        current.set(false);
        const click = new MouseEvent('click', { bubbles: true, cancelable: true });
        expect(link.dispatchEvent(click)).toBe(false);
        expect(click.defaultPrevented).toBe(true);
        fixture.detectChanges();
        expect(exportLink(element)).toBeNull();
        expect(share).not.toHaveBeenCalled();
    });

    it('shows a retry if the download URL cannot be prepared', async () => {
        download.mockImplementationOnce(() => {
            throw new Error('Экспорт недоступен');
        });
        const { fixture, element, video } = render('blob:fixture');
        video.dispatchEvent(new Event('error'));
        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(element.textContent).toContain('Экспорт недоступен');
        });
        expect(exportLink(element)).toBeNull();
        action(element, 'Повторить подготовку файла')!.click();
        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(exportLink(element)).not.toBeNull();
        });
        expect(share).not.toHaveBeenCalled();
    });

    it('discards an in-flight preparation after closing or changing the modal item', async () => {
        let finish!: (value: LocalMediaExport) => void;
        preparation.mockReturnValueOnce(
            new Promise<LocalMediaExport>((resolve) => (finish = resolve)),
        );
        const { fixture, element, video } = render('blob:fixture');
        video.dispatchEvent(new Event('error'));
        fixture.detectChanges();
        expect(element.textContent).toContain('Подготавливаем');
        fixture.componentRef.setInput(
            'item',
            model.VideoRecord.createFrom({ id: 'other', mediaUrl: '/media/other.mp4' }),
        );
        fixture.detectChanges();
        finish(prepared);
        await fixture.whenStable();
        fixture.detectChanges();
        expect(exportLink(element)).toBeNull();
        expect(download).not.toHaveBeenCalled();
        expect(share).not.toHaveBeenCalled();
    });

    it('offers server compatibility only for a server-accessible item, emitting the selected record', () => {
        transport.isDesktop = false;
        const { fixture, element, video } = render('/media/v/file.mp4');
        const emitted = vi.fn();
        const closed = vi.fn();
        fixture.componentInstance.compatibilityRequested.subscribe(emitted);
        fixture.componentInstance.closed.subscribe(closed);
        video.pause = vi.fn();
        video.dispatchEvent(new Event('error'));
        fixture.detectChanges();
        action(element, 'Проверить совместимость на сервере')!.click();
        expect(emitted).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'v', mediaUrl: '/media/v/file.mp4' }),
        );
        expect(closed).toHaveBeenCalledTimes(1);
        expect(video.pause).toHaveBeenCalledTimes(1);
        expect(closed.mock.invocationCallOrder[0]).toBeLessThan(
            emitted.mock.invocationCallOrder[0],
        );
        video.dispatchEvent(new Event('error'));
        offline.set(true);
        fixture.detectChanges();
        expect(action(element, 'Проверить совместимость на сервере')).toBeUndefined();
    });

    it('does not offer server compatibility for a local desktop or unavailable blob', () => {
        const first = render('/media/v/file.mp4');
        first.video.dispatchEvent(new Event('error'));
        first.fixture.detectChanges();
        expect(action(first.element, 'Проверить совместимость на сервере')).toBeUndefined();
        transport.isDesktop = false;
        const second = render('blob:fixture');
        second.video.dispatchEvent(new Event('error'));
        second.fixture.detectChanges();
        expect(action(second.element, 'Проверить совместимость на сервере')).toBeUndefined();
        fallbackUrl.set('/media/v/file.mp4');
        second.fixture.detectChanges();
        expect(action(second.element, 'Проверить совместимость на сервере')).toBeDefined();
    });
});
