import {
    ChangeDetectionStrategy,
    Component,
    EventEmitter,
    inject,
    Input,
    Output,
} from '@angular/core';
import { model } from '../../api/models';
import { ConnectionService } from '../../services/connection.service';
import { Transport } from '../../api/transport';
import { OfflineLibraryService } from '../../services/offline-library.service';
import { NotificationService } from '../../services/notification.service';
import {
    deviceDownloadUrl,
    meteredDownloadWarning,
    startDeviceDownload,
} from '../../shared/device-download';
import { formatDuration } from '../../shared/format-duration';
import { bypassServiceWorker } from '../../shared/media-url';
import { CoverTone, coverTone } from '../../shared/cover-tone';
import { ConfirmDialogComponent } from '../confirm-dialog/confirm-dialog.component';
import { ActionSheetComponent } from '../action-sheet/action-sheet.component';
import { IconComponent } from '../icon/icon.component';

/** A library tile for both videos and audio; audio shows its cover or a note icon. */
@Component({
    selector: 'app-media-card',
    standalone: true,
    imports: [IconComponent, ConfirmDialogComponent, ActionSheetComponent],
    templateUrl: './media-card.component.html',
    styleUrl: './media-card.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MediaCardComponent {
    @Input({ required: true })
    public item!: model.VideoRecord;

    /** Playing in the audio bar now. */
    @Input()
    public isCurrent = false;

    /** An admin on a server may make a link to a video for someone without an account. */
    @Input()
    public canShare = false;

    /** The video has a link that works: the button shows and deletes it. */
    @Input()
    public isShared = false;

    @Output()
    public readonly opened = new EventEmitter<model.VideoRecord>();

    @Output()
    public readonly revealed = new EventEmitter<model.VideoRecord>();

    @Output()
    public readonly deleteRequested = new EventEmitter<model.VideoRecord>();

    @Output()
    public readonly shareRequested = new EventEmitter<model.VideoRecord>();

    @Output()
    public readonly compatibilityRequested = new EventEmitter<model.VideoRecord>();

    private readonly connectionService = inject(ConnectionService);
    protected readonly offlineLibrary = inject(OfflineLibraryService);
    private readonly notificationService = inject(NotificationService);
    @Input() public offlineMode = false;
    protected offlineWarning: string | null = null;
    protected menuOpen = false;

    /**
     * The desktop shows the file in its folder; a browser saves it to the
     * device; the desktop connected to a server saves it to the computer.
     */
    protected readonly isDesktop = inject(Transport).isDesktop;
    protected readonly isDesktopApp = inject(Transport).isDesktopApp;

    /** The warning shown before a download over mobile data; null when none. */
    protected downloadWarning: string | null = null;

    /** Colours for a cover without an image. */
    protected get tone(): CoverTone {
        return coverTone(this.item.title);
    }

    protected get durationLabel(): string | null {
        return this.item.durationSeconds > 0 ? formatDuration(this.item.durationSeconds) : null;
    }

    /** How much was watched, 0–100; null when not started (or finished). */
    protected get watchedPercent(): number | null {
        const { positionSeconds, durationSeconds } = this.item;
        if (!positionSeconds || durationSeconds <= 0) {
            return null;
        }
        return Math.min(100, (positionSeconds / durationSeconds) * 100);
    }

    protected get watchedTitle(): string {
        return `Остановились на ${formatDuration(this.item.positionSeconds)}`;
    }

    /** The server sends the file as an attachment under its own name. */
    protected get downloadUrl(): string {
        return deviceDownloadUrl(this.item);
    }

    protected get thumbnailSrc(): string {
        return (
            this.offlineLibrary.thumbnail(this.item) ||
            (this.offlineMode ? '' : bypassServiceWorker(this.item.thumbnailUrl))
        );
    }

    protected get canInspectCompatibility(): boolean {
        return !this.isDesktop && !this.offlineMode && !this.item.fileMissing && !this.isAudio;
    }

    protected get isAudio(): boolean {
        return this.item.mediaKind === 'audio';
    }

    protected get isSavedOffline(): boolean {
        return !!this.offlineLibrary.copyFor(this.item);
    }

    protected get saveProgress(): number | null {
        const progress = this.offlineLibrary.saving();
        return progress?.id === this.item.id && progress.total > 0
            ? Math.max(0, Math.min(100, Math.floor((progress.received * 100) / progress.total)))
            : null;
    }

    protected get pendingProgress(): number | null {
        const pending = this.offlineLibrary.pendingFor(this.item);
        return pending && pending.size > 0
            ? Math.max(0, Math.min(100, Math.floor((pending.received * 100) / pending.size)))
            : null;
    }

    /** Offline-only cards without a local copy or pending transfer have no actions. */
    protected get hasMobileActions(): boolean {
        return (
            !this.offlineMode ||
            (this.offlineLibrary.active &&
                (this.isSavedOffline ||
                    this.saveProgress !== null ||
                    this.pendingProgress !== null))
        );
    }

    protected openActions(sheet: ActionSheetComponent): void {
        sheet.open();
        this.menuOpen = true;
    }

    protected closeActions(sheet: ActionSheetComponent): void {
        sheet.close();
        this.menuOpen = false;
    }

    protected onOpen(): void {
        if (this.offlineMode && !this.isSavedOffline) {
            this.notificationService.info(
                this.pendingProgress !== null
                    ? 'Загрузка не завершена. Продолжите её при подключении к серверу.'
                    : 'Этот файл доступен только при подключении к серверу',
            );
            return;
        }
        this.opened.emit(this.item);
    }

    protected onOfflineSave(event: Event): void {
        event.stopPropagation();
        const warning = meteredDownloadWarning(this.item);
        if (warning) {
            this.offlineWarning = warning;
            return;
        }
        void this.saveOffline();
    }

    protected async saveOffline(): Promise<void> {
        this.offlineWarning = null;
        try {
            const completed = await this.offlineLibrary.save(this.item);
            if (completed) {
                this.notificationService.info('Файл сохранён для просмотра офлайн');
            } else if (this.offlineLibrary.pendingFor(this.item)) {
                this.notificationService.info('Загрузка приостановлена; её можно продолжить');
            }
        } catch (error) {
            this.notificationService.error(error);
        }
    }

    protected async onOfflineRemove(event: Event): Promise<void> {
        event.stopPropagation();
        try {
            await this.offlineLibrary.remove(this.item);
        } catch (error) {
            this.notificationService.error(error);
        }
    }

    protected onOfflineCancel(event: Event): void {
        event.stopPropagation();
        this.offlineLibrary.cancelSave();
    }

    protected async onOfflineDiscard(event: Event): Promise<void> {
        event.stopPropagation();
        try {
            await this.offlineLibrary.discardPartial(this.item);
        } catch (error) {
            this.notificationService.error(error);
        }
    }

    protected onReveal(event: Event): void {
        event.stopPropagation();
        this.revealed.emit(this.item);
    }

    protected onDownload(event: Event): void {
        // Let the link save the file without opening the player.
        event.stopPropagation();
        if (this.isDesktopApp) {
            event.preventDefault();
            void this.connectionService.saveToComputer(this.item);
            return;
        }
        const warning = meteredDownloadWarning(this.item);
        if (warning) {
            event.preventDefault();
            this.downloadWarning = warning;
        }
    }

    protected onDownloadConfirmed(): void {
        this.downloadWarning = null;
        startDeviceDownload(this.downloadUrl);
    }

    protected onDownloadCancelled(): void {
        this.downloadWarning = null;
    }

    protected onCompatibility(event: Event): void {
        event.stopPropagation();
        this.compatibilityRequested.emit(this.item);
    }

    protected onShare(event: Event): void {
        event.stopPropagation();
        this.shareRequested.emit(this.item);
    }

    protected onDelete(event: Event): void {
        event.stopPropagation();
        this.deleteRequested.emit(this.item);
    }
}
