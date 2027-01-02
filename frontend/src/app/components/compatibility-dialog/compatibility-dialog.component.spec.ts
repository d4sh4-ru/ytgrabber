import { TestBed } from '@angular/core/testing';
import { model } from '../../api/models';
import { Transport } from '../../api/transport';
import { FakeTransport } from '../../testing/fake-transport';
import { CompatibilityDialogComponent } from './compatibility-dialog.component';
import { DownloadService } from '../../services/download.service';

describe('CompatibilityDialogComponent', () => {
    let transport: FakeTransport;
    const info = {
        compatible: false,
        canConvert: true,
        format: 'mov,mp4',
        videoCodec: 'vp9',
        pixelFormat: 'yuv420p',
        audioCodec: 'opus',
        durationSeconds: 10,
        sizeBytes: 1200,
        reason: 'Несовместимые дорожки',
        revision: 'revision-a',
    };
    const idle = { videoId: 'v1', state: 'idle', changed: false };
    const done = { videoId: 'v1', state: 'done', changed: true };
    const running = { videoId: 'v1', state: 'running', changed: false };

    beforeEach(async () => {
        transport = new FakeTransport();
        transport.isDesktop = false;
        await TestBed.configureTestingModule({
            imports: [CompatibilityDialogComponent],
            providers: [{ provide: Transport, useValue: transport }],
        }).compileComponents();
    });

    async function render() {
        const fixture = TestBed.createComponent(CompatibilityDialogComponent);
        fixture.componentRef.setInput(
            'video',
            model.VideoRecord.createFrom({ id: 'v1', title: 'clip' }),
        );
        fixture.detectChanges();
        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(fixture.nativeElement.textContent).not.toContain('Проверяем кодеки файла');
        });
        return fixture;
    }

    it('inspects but does not replace until explicitly confirmed, then refreshes library', async () => {
        const call = vi.spyOn(transport, 'call').mockImplementation(async (method) => {
            if (method === 'GetCompatibilityJob') return idle as never;
            if (method === 'InspectCompatibility') return info as never;
            if (method === 'StartCompatibility') return done as never;
            throw new Error(method);
        });
        const refresh = vi.spyOn(TestBed.inject(DownloadService), 'notifyLibraryChanged');
        const fixture = await render();
        const element = fixture.nativeElement as HTMLElement;
        expect(element.textContent).toContain('vp9');
        expect(element.textContent).toContain('файл будет удалён');
        expect(call).not.toHaveBeenCalledWith('StartCompatibility', expect.anything());
        Array.from(element.querySelectorAll<HTMLButtonElement>('button'))
            .find((button) => button.textContent?.includes('Преобразовать и заменить'))!
            .click();
        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(element.textContent).toContain('Файл заменён проверенной совместимой версией');
        });
        expect(call).toHaveBeenCalledWith('StartCompatibility', ['v1', 'revision-a']);
        expect(refresh).toHaveBeenCalledOnce();
        expect(element.textContent).toContain('Файл заменён проверенной совместимой версией');
    });

    it('does not offer replacement for already compatible media', async () => {
        vi.spyOn(transport, 'call').mockImplementation(async (method) => {
            if (method === 'GetCompatibilityJob') return idle as never;
            if (method === 'InspectCompatibility')
                return { ...info, compatible: true, canConvert: false } as never;
            throw new Error(method);
        });
        const fixture = await render();
        expect(fixture.nativeElement.textContent).toContain('Перекодирование не требуется');
        expect(fixture.nativeElement.textContent).not.toContain('Преобразовать и заменить');
    });

    it('does not allow conversion of a file whose extra streams would be lost', async () => {
        vi.spyOn(transport, 'call').mockImplementation(async (method) => {
            if (method === 'GetCompatibilityJob') return idle as never;
            if (method === 'InspectCompatibility')
                return { ...info, canConvert: false, reason: 'Есть субтитры' } as never;
            throw new Error(method);
        });
        const fixture = await render();
        expect(fixture.nativeElement.textContent).toContain('Есть субтитры');
        expect(fixture.nativeElement.textContent).not.toContain('Преобразовать и заменить');
    });

    it('reopens an ongoing job and lets the user cancel without starting another', async () => {
        const call = vi.spyOn(transport, 'call').mockImplementation(async (method) => {
            if (method === 'GetCompatibilityJob') return running as never;
            if (method === 'CancelCompatibilityJob')
                return { ...running, state: 'canceled' } as never;
            throw new Error(method);
        });
        // Do not wait on the running job's polling timer.
        const fixture = TestBed.createComponent(CompatibilityDialogComponent);
        fixture.componentRef.setInput(
            'video',
            model.VideoRecord.createFrom({ id: 'v1', title: 'clip' }),
        );
        fixture.detectChanges();
        await Promise.resolve();
        fixture.detectChanges();
        const element = fixture.nativeElement as HTMLElement;
        const cancel = Array.from(element.querySelectorAll<HTMLButtonElement>('button')).find(
            (button) => button.textContent?.includes('Отменить обработку'),
        )!;
        expect(cancel).toBeTruthy();
        cancel.click();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(call).toHaveBeenCalledWith('CancelCompatibilityJob', ['v1']);
        expect(call).not.toHaveBeenCalledWith('StartCompatibility', expect.anything());
        expect(element.textContent).toContain('Обработка отменена');
    });
});
