import {
    ChangeDetectionStrategy,
    Component,
    DestroyRef,
    EventEmitter,
    HostListener,
    inject,
    Input,
    OnInit,
    Output,
    signal,
} from '@angular/core';
import { model } from '../../api/models';
import {
    CompatibilityJob,
    CompatibilityService,
    MediaCompatibility,
} from '../../services/compatibility.service';
import { DownloadService } from '../../services/download.service';
import { formatBytes } from '../../shared/format-bytes';
import { errorMessage } from '../../shared/error-message';
import { IconComponent } from '../icon/icon.component';

@Component({
    selector: 'app-compatibility-dialog',
    standalone: true,
    imports: [IconComponent],
    templateUrl: './compatibility-dialog.component.html',
    styleUrl: './compatibility-dialog.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CompatibilityDialogComponent implements OnInit {
    @Input({ required: true }) public video!: model.VideoRecord;
    @Output() public readonly closed = new EventEmitter<void>();
    protected readonly report = signal<MediaCompatibility | null>(null);
    protected readonly job = signal<CompatibilityJob | null>(null);
    protected readonly checking = signal(true);
    protected readonly submitting = signal(false);
    protected readonly error = signal('');
    protected readonly formatBytes = formatBytes;
    private readonly service = inject(CompatibilityService);
    private readonly downloads = inject(DownloadService);
    private readonly destroyRef = inject(DestroyRef);
    private timer?: ReturnType<typeof setTimeout>;
    private notified = false;

    public constructor() {
        this.destroyRef.onDestroy(() => {
            if (this.timer !== undefined) clearTimeout(this.timer);
        });
    }

    public ngOnInit(): void {
        void this.inspect();
    }

    @HostListener('document:keydown.escape')
    protected close(): void {
        this.closed.emit();
    }

    protected async inspect(): Promise<void> {
        this.error.set('');
        this.checking.set(true);
        this.report.set(null);
        this.job.set(null);
        try {
            const job = await this.service.status(this.video.id);
            if (this.destroyRef.destroyed) return;
            if (job.state === 'running') {
                this.observe(job);
                return;
            }
            const result = await this.service.inspect(this.video.id);
            if (!this.destroyRef.destroyed) this.report.set(result);
        } catch (error) {
            if (!this.destroyRef.destroyed) this.error.set(errorMessage(error));
        } finally {
            if (!this.destroyRef.destroyed) this.checking.set(false);
        }
    }

    protected async start(): Promise<void> {
        const revision = this.report()?.revision;
        if (
            !revision ||
            !this.report()?.canConvert ||
            this.report()?.compatible ||
            this.submitting()
        )
            return;
        this.submitting.set(true);
        this.error.set('');
        this.notified = false;
        try {
            this.observe(await this.service.start(this.video.id, revision));
        } catch (error) {
            if (!this.destroyRef.destroyed) this.error.set(errorMessage(error));
        } finally {
            if (!this.destroyRef.destroyed) this.submitting.set(false);
        }
    }

    protected async cancel(): Promise<void> {
        if (this.submitting() || this.job()?.state !== 'running') return;
        this.submitting.set(true);
        this.error.set('');
        this.stopTimer();
        try {
            this.observe(await this.service.cancel(this.video.id));
        } catch (error) {
            if (!this.destroyRef.destroyed) {
                this.error.set(errorMessage(error));
                this.schedule();
            }
        } finally {
            if (!this.destroyRef.destroyed) this.submitting.set(false);
        }
    }

    private stopTimer(): void {
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
    }

    private observe(job: CompatibilityJob): void {
        if (this.destroyRef.destroyed) return;
        this.stopTimer();
        this.job.set(job);
        if (job.state === 'running') {
            this.schedule();
        } else if (job.state === 'done' && job.changed && !this.notified) {
            this.notified = true;
            this.downloads.notifyLibraryChanged();
        }
    }

    private schedule(): void {
        if (this.destroyRef.destroyed) return;
        this.stopTimer();
        this.timer = setTimeout(() => void this.poll(), 2000);
    }

    private async poll(): Promise<void> {
        this.timer = undefined;
        if (this.submitting()) {
            this.schedule();
            return;
        }
        try {
            const status = await this.service.status(this.video.id);
            if (this.destroyRef.destroyed) return;
            this.error.set('');
            this.observe(status);
        } catch {
            if (!this.destroyRef.destroyed)
                this.error.set('Не удаётся обновить статус обработки. Повторяем проверку.');
            // The async job may still be running while the PWA is suspended.
            if (!this.destroyRef.destroyed) this.schedule();
        }
    }
}
