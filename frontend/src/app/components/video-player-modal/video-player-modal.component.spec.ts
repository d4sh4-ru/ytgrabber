import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { model } from '../../api/models';
import { Transport } from '../../api/transport';
import { FakeTransport } from '../../testing/fake-transport';
import { OfflineLibraryService } from '../../services/offline-library.service';
import { VideoPlayerModalComponent } from './video-player-modal.component';

describe('VideoPlayerModalComponent', () => {
    let transport: FakeTransport;
    let fallback: ReturnType<typeof vi.fn>;
    let fallbackUrl = signal('');

    beforeEach(async () => {
        transport = new FakeTransport();
        fallbackUrl = signal('');
        fallback = vi.fn(() => fallbackUrl());
        await TestBed.configureTestingModule({
            imports: [VideoPlayerModalComponent],
            providers: [
                { provide: Transport, useValue: transport },
                { provide: OfflineLibraryService, useValue: { serverFallbackFor: fallback } },
            ],
        }).compileComponents();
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
});
