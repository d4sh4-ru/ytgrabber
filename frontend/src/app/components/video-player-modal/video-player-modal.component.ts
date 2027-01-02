import {
    ChangeDetectionStrategy,
    ChangeDetectorRef,
    Component,
    ElementRef,
    effect,
    EventEmitter,
    HostListener,
    inject,
    Input,
    OnChanges,
    OnDestroy,
    SimpleChanges,
    signal,
    Output,
    ViewChild,
} from '@angular/core';
import { model } from '../../api/models';
import { ConnectionService } from '../../services/connection.service';
import { Transport } from '../../api/transport';
import { ConfirmDialogComponent } from '../confirm-dialog/confirm-dialog.component';
import { IconComponent } from '../icon/icon.component';
import { MediaSessionService } from '../../services/media-session.service';
import { PlaybackService } from '../../services/playback.service';
import { LocalMediaExport, OfflineLibraryService } from '../../services/offline-library.service';
import {
    deviceDownloadUrl,
    meteredDownloadWarning,
    startDeviceDownload,
} from '../../shared/device-download';
import { formatDuration } from '../../shared/format-duration';
import { bypassServiceWorker } from '../../shared/media-url';

/** How far a double tap seeks. */
const SEEK_STEP_SECONDS = 10;
/** Two taps closer than this are a double tap. */
const DOUBLE_TAP_MS = 300;
/** Roughly how tall the video's own control bar is, at its bottom edge. */
const CONTROLS_HEIGHT = 56;
/** How long the "−10 с" hint stays up. */
const SEEK_HINT_MS = 600;

/** Safari on iOS can't put an element in fullscreen, only the video itself. */
interface WebKitVideoElement extends HTMLVideoElement {
    webkitEnterFullscreen?: () => void;
}

/** Locking the orientation is in Chrome on Android but not in TypeScript's DOM types. */
interface LockableOrientation extends ScreenOrientation {
    lock?: (orientation: 'landscape') => Promise<void>;
}

export type SeekSide = 'back' | 'forward';

@Component({
    selector: 'app-video-player-modal',
    standalone: true,
    imports: [IconComponent, ConfirmDialogComponent],
    templateUrl: './video-player-modal.component.html',
    styleUrl: './video-player-modal.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VideoPlayerModalComponent implements OnChanges, OnDestroy {
    private readonly playbackService = inject(PlaybackService);
    private readonly mediaSessionService = inject(MediaSessionService);
    private readonly changeDetectorRef = inject(ChangeDetectorRef);
    private readonly connectionService = inject(ConnectionService);
    private readonly offlineLibrary = inject(OfflineLibraryService);
    private serverFallback: string | null = null;
    private fallbackPosition: number | null = null;
    private readonly preparedExport = signal<LocalMediaExport | null>(null);
    private exportEpoch = 0;
    protected exportPreparing = false;
    protected exportError = '';
    protected sharePending = false;

    public constructor() {
        // Snapshot/owner changes can invalidate a previously prepared file while the modal
        // is still mounted; release it then as well as when the dialog closes.
        effect(() => {
            const prepared = this.preparedExport();
            if (
                prepared &&
                (!this.item || !this.offlineLibrary.isLocalExportCurrent(this.item, prepared))
            ) {
                this.resetLocalExport();
                this.exportError = 'Локальная копия больше недоступна.';
                this.changeDetectorRef.markForCheck();
            }
        });
    }

    @Input()
    public item: model.VideoRecord | null = null;

    @Output()
    public readonly closed = new EventEmitter<void>();

    @Output()
    public readonly compatibilityRequested = new EventEmitter<model.VideoRecord>();

    @ViewChild('videoElement')
    public videoElementRef?: ElementRef<HTMLVideoElement>;

    /** The desktop opens files from their folder; a browser saves them to the device. */
    protected readonly isDesktop = inject(Transport).isDesktop;
    /** The desktop connected to a server saves files to the computer itself. */
    protected readonly isDesktopApp = inject(Transport).isDesktopApp;

    protected playbackError = false;

    protected get localPlayback(): boolean {
        return !!this.item?.mediaUrl.startsWith('blob:');
    }

    protected get usingServerFallback(): boolean {
        return this.serverFallback !== null;
    }

    /** Only the current, verified library may supply a server fallback for this local item. */
    protected get availableServerFallback(): string {
        return this.localPlayback && !this.serverFallback && this.item
            ? this.offlineLibrary.serverFallbackFor(this.item)
            : '';
    }

    protected get canCheckServerCompatibility(): boolean {
        return (
            !!this.item &&
            !this.isDesktop &&
            !this.item.fileMissing &&
            navigator.onLine &&
            !this.offlineLibrary.offline() &&
            (!this.localPlayback || !!this.offlineLibrary.serverFallbackFor(this.item))
        );
    }

    protected checkServerCompatibility(): void {
        if (!this.item || !this.canCheckServerCompatibility) return;
        const item = this.item;
        this.onClose();
        this.compatibilityRequested.emit(item);
    }

    public ngOnChanges(changes: SimpleChanges): void {
        if (!changes['item']) return;
        this.resetLocalExport();
        this.serverFallback = null;
        this.fallbackPosition = null;
        this.playbackError = false;
        this.resumedFrom = null;
    }
    /** Where playback resumed, for the "start over" hint; null when from the start. */
    protected resumedFrom: number | null = null;

    // --- Double-tap seeking ---
    protected seekHint: SeekSide | null = null;
    private lastTap: { at: number; side: SeekSide } | null = null;
    private seekHintTimer: ReturnType<typeof setTimeout> | undefined;

    // --- Downloading ---
    /** The warning shown before a download over mobile data; null when none. */
    protected downloadWarning: string | null = null;

    protected get resumedFromLabel(): string {
        return formatDuration(this.resumedFrom ?? 0);
    }

    protected get mediaSrc(): string {
        return this.item ? bypassServiceWorker(this.serverFallback ?? this.item.mediaUrl) : '';
    }

    protected get downloadUrl(): string {
        return this.item ? deviceDownloadUrl(this.item) : '';
    }

    protected get seekHintLabel(): string {
        return this.seekHint === 'back' ? `−${SEEK_STEP_SECONDS} с` : `+${SEEK_STEP_SECONDS} с`;
    }

    @HostListener('document:keydown.escape')
    public onEscape(): void {
        // In fullscreen, Escape belongs to the browser (it exits fullscreen);
        // with the download warning up, it closes the warning.
        if (this.item && !document.fullscreenElement && !this.downloadWarning) {
            this.onClose();
        }
    }

    public ngOnDestroy(): void {
        this.resetLocalExport();
        clearTimeout(this.seekHintTimer);
    }

    protected onClose(): void {
        const video = this.videoElementRef?.nativeElement;
        if (video && this.item) {
            void this.playbackService.stop(
                this.item.id,
                this.fallbackPosition ?? video.currentTime,
            );
            video.pause();
        }
        this.mediaSessionService.detach(video);
        this.resetLocalExport();
        this.playbackError = false;
        this.resumedFrom = null;
        this.downloadWarning = null;
        this.lastTap = null;
        this.closed.emit();
    }

    // --- Resuming ---
    protected onLoadedMetadata(): void {
        const video = this.videoElementRef?.nativeElement;
        if (!video || !this.item) {
            return;
        }
        this.mediaSessionService.attach(video, {
            title: this.item.title,
            artworkSrc: this.item.thumbnailUrl ? bypassServiceWorker(this.item.thumbnailUrl) : null,
        });
        this.playbackError = false;
        this.resetLocalExport();
        const position =
            this.fallbackPosition ??
            this.playbackService.startPosition(this.item.id, this.item.positionSeconds);
        this.fallbackPosition = null;
        if (position > 0 && position < video.duration) {
            video.currentTime = position;
            this.resumedFrom = position;
        } else {
            this.resumedFrom = null;
        }
    }

    protected onTimeUpdate(): void {
        const video = this.videoElementRef?.nativeElement;
        if (video && this.item && !video.seeking && this.fallbackPosition === null) {
            this.playbackService.progress(this.item.id, video.currentTime);
        }
    }

    protected onPaused(): void {
        const video = this.videoElementRef?.nativeElement;
        if (video && this.item && this.fallbackPosition === null) {
            void this.playbackService.stop(this.item.id, video.currentTime);
        }
        this.onPlayStateChanged();
    }

    /** Keeps the lock screen's play button and position in step. */
    protected onPlayStateChanged(): void {
        const video = this.videoElementRef?.nativeElement;
        if (video) {
            this.mediaSessionService.update(video);
        }
    }

    protected onStartOver(): void {
        const video = this.videoElementRef?.nativeElement;
        if (video) {
            video.currentTime = 0;
            void video.play();
        }
        this.resumedFrom = null;
    }

    // --- Fullscreen ---
    protected onFullscreen(): void {
        const video = this.videoElementRef?.nativeElement as WebKitVideoElement | undefined;
        if (!video) {
            return;
        }
        if (!video.requestFullscreen && video.webkitEnterFullscreen) {
            // iOS: the system player, which turns with the phone by itself.
            video.webkitEnterFullscreen();
            return;
        }
        void video
            .requestFullscreen()
            .then(() => this.lockLandscape(video))
            .catch(() => undefined);
    }

    /** A wide video on a phone held upright: turn it sideways, as video apps do. */
    private lockLandscape(video: HTMLVideoElement): void {
        const orientation = screen.orientation as LockableOrientation | undefined;
        if (video.videoWidth > video.videoHeight && orientation?.lock) {
            // Refused on desktops and where the browser doesn't allow it.
            orientation.lock('landscape').catch(() => undefined);
        }
    }

    // --- Double-tap seeking ---
    /**
     * A double tap on the left or right part of the video seeks back or
     * forward, as in video apps. A single tap is left to the video's own
     * controls.
     */
    protected onVideoPointerUp(event: PointerEvent): void {
        const video = this.videoElementRef?.nativeElement;
        if (!video || event.pointerType !== 'touch') {
            return;
        }
        const rect = video.getBoundingClientRect();
        if (event.clientY > rect.bottom - CONTROLS_HEIGHT) {
            // Taps on the video's own control bar (the scrubber) aren't gestures.
            this.lastTap = null;
            return;
        }
        const x = (event.clientX - rect.left) / rect.width;
        const side: SeekSide | null = x < 1 / 3 ? 'back' : x > 2 / 3 ? 'forward' : null;
        const now = event.timeStamp;
        const isDoubleTap =
            side !== null &&
            this.lastTap !== null &&
            this.lastTap.side === side &&
            now - this.lastTap.at < DOUBLE_TAP_MS;
        this.lastTap = side ? { at: now, side } : null;
        // lastTap stays set, so a third quick tap seeks again, as in video apps.
        if (isDoubleTap && side) {
            this.seek(video, side);
        }
    }

    private seek(video: HTMLVideoElement, side: SeekSide): void {
        const step = side === 'back' ? -SEEK_STEP_SECONDS : SEEK_STEP_SECONDS;
        const end = Number.isFinite(video.duration) ? video.duration : Infinity;
        video.currentTime = Math.min(end, Math.max(0, video.currentTime + step));

        this.seekHint = side;
        clearTimeout(this.seekHintTimer);
        this.seekHintTimer = setTimeout(() => {
            this.seekHint = null;
            this.changeDetectorRef.markForCheck();
        }, SEEK_HINT_MS);
    }

    // --- Downloading ---
    protected onDownload(event: Event): void {
        if (!this.item) {
            return;
        }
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

    protected onPlaybackError(): void {
        // An event from the previous source can arrive before Angular replaces the src.
        const video = this.videoElementRef?.nativeElement;
        if (
            this.serverFallback &&
            video?.getAttribute('src') !== bypassServiceWorker(this.serverFallback)
        )
            return;
        if (!this.tryServerFallback()) {
            this.playbackError = true;
            if (this.localPlayback && !this.preparedExport() && !this.exportPreparing)
                void this.prepareLocalExport();
        }
    }

    protected tryServerFallback(): boolean {
        const source = this.availableServerFallback;
        if (!source) return false;
        const position = this.videoElementRef?.nativeElement.currentTime;
        this.fallbackPosition =
            position !== undefined && Number.isFinite(position) && position > 0
                ? position
                : (this.item?.positionSeconds ?? 0);
        this.serverFallback = source;
        this.playbackError = false;
        this.resetLocalExport();
        return true;
    }

    private resetLocalExport(): void {
        this.exportEpoch++;
        this.preparedExport.set(null);
        this.exportPreparing = false;
        this.exportError = '';
        this.sharePending = false;
    }

    protected async prepareLocalExport(): Promise<void> {
        if (!this.item || !this.localPlayback || this.exportPreparing) return;
        const item = this.item;
        const epoch = ++this.exportEpoch;
        this.exportPreparing = true;
        this.exportError = '';
        try {
            const prepared = await this.offlineLibrary.prepareLocalExport(item);
            if (epoch !== this.exportEpoch || this.item !== item || !this.playbackError) return;
            if (!this.offlineLibrary.isLocalExportCurrent(item, prepared)) {
                this.exportError = 'Локальная копия больше недоступна.';
                return;
            }
            this.preparedExport.set(prepared);
        } catch (error) {
            if (epoch === this.exportEpoch)
                this.exportError =
                    error instanceof Error
                        ? error.message
                        : 'Не удалось подготовить локальный файл.';
        } finally {
            if (epoch === this.exportEpoch) {
                this.exportPreparing = false;
                this.changeDetectorRef.markForCheck();
            }
        }
    }

    protected get localExportReady(): boolean {
        const prepared = this.preparedExport();
        return (
            !!prepared &&
            !!this.item &&
            this.offlineLibrary.isLocalExportCurrent(this.item, prepared)
        );
    }

    protected get canShareLocalFile(): boolean {
        const prepared = this.preparedExport();
        if (
            !prepared ||
            !this.localExportReady ||
            typeof navigator.share !== 'function' ||
            typeof navigator.canShare !== 'function'
        )
            return false;
        try {
            return navigator.canShare({ files: [prepared.file] });
        } catch {
            return false;
        }
    }

    /** No await occurs before share(): the OPFS File is prepared during the error state.
     * Sharing only the File lets the OS offer installed apps without revealing a URL. */
    protected async shareLocalFile(): Promise<void> {
        const prepared = this.preparedExport();
        if (!prepared || !this.localExportReady || this.sharePending) return;
        const epoch = this.exportEpoch;
        if (!this.canShareLocalFile || navigator.userActivation?.isActive === false) {
            this.exportError =
                'Системное меню недоступно. Сохраните локальный файл или нажмите ещё раз.';
            return;
        }
        this.sharePending = true;
        this.exportError = '';
        try {
            await navigator.share({ files: [prepared.file] });
        } catch (error) {
            if (
                epoch === this.exportEpoch &&
                !(error instanceof DOMException && error.name === 'AbortError')
            )
                this.exportError =
                    'Система не смогла открыть файл или он слишком большой. Попробуйте сохранить копию.';
        } finally {
            if (epoch === this.exportEpoch) {
                this.sharePending = false;
                this.changeDetectorRef.markForCheck();
            }
        }
    }

    protected saveLocalFile(): void {
        const prepared = this.preparedExport();
        if (!prepared || !this.item || !this.localExportReady) return;
        this.exportError = '';
        try {
            this.offlineLibrary.downloadLocalExport(this.item, prepared);
        } catch {
            this.exportError = 'Не удалось передать файл браузеру. Попробуйте ещё раз.';
        }
    }
}
