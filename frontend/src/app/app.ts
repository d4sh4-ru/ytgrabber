import {
    ChangeDetectionStrategy,
    ChangeDetectorRef,
    Component,
    inject,
    HostListener,
    OnDestroy,
    OnInit,
} from '@angular/core';
import { SwUpdate, VersionEvent } from '@angular/service-worker';
import { filter, merge, Subject, takeUntil } from 'rxjs';
import { DownloadService } from './services/download.service';
import { NotificationService } from './services/notification.service';
import { SettingsService } from './services/settings.service';
import { ToolInstallService, ToolInstallState } from './services/tool-install.service';
import { UpdateService } from './services/update.service';
import { PlaybackService } from './services/playback.service';
import { core, model, tools } from './api/models';
import type { SessionInfo } from './api/session';
import { DownloadFormComponent } from './components/download-form/download-form.component';
import { LibraryComponent } from './components/video-library/library.component';
import { CompatibilityDialogComponent } from './components/compatibility-dialog/compatibility-dialog.component';
import { VideoPlayerModalComponent } from './components/video-player-modal/video-player-modal.component';
import { AudioPlayerBarComponent } from './components/audio-player-bar/audio-player-bar.component';
import { SettingsComponent } from './components/settings/settings.component';
import { ToastHostComponent } from './components/toast-host/toast-host.component';
import { LoginComponent } from './components/login/login.component';
import { IconComponent } from './components/icon/icon.component';
import { ConfirmDialogComponent } from './components/confirm-dialog/confirm-dialog.component';
import { Transport } from './api/transport';
import { SessionService } from './services/session.service';
import { InstallOffer, InstallService } from './services/install.service';
import { SHARE_PATH, sharedLink } from './shared/shared-link';
import { ConnectionService } from './services/connection.service';
import { AudioPlayerService, AudioTrack } from './services/audio-player.service';
import { scrollToSection } from './shared/scroll-to-section';
import { OfflineLibraryService, isNetworkFailure } from './services/offline-library.service';
import { OWNER_KEY } from './services/offline-store';
import type { RemoteStatus } from './api/connection';

type AppTab = 'add' | 'library' | 'settings';

const ACTIVE_JOB_STATUSES: ReadonlySet<string> = new Set(['pending', 'downloading', 'processing']);

@Component({
    selector: 'app-root',
    standalone: true,
    imports: [
        DownloadFormComponent,
        LibraryComponent,
        CompatibilityDialogComponent,
        VideoPlayerModalComponent,
        AudioPlayerBarComponent,
        SettingsComponent,
        ToastHostComponent,
        LoginComponent,
        IconComponent,
        ConfirmDialogComponent,
    ],
    templateUrl: './app.html',
    styleUrl: './app.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App implements OnInit, OnDestroy {
    // --- DI / lifecycle ---
    private readonly downloadService = inject(DownloadService);
    private readonly settingsService = inject(SettingsService);
    private readonly toolInstallService = inject(ToolInstallService);
    private readonly updateService = inject(UpdateService);
    private readonly playbackService = inject(PlaybackService);
    private readonly audioPlayerService = inject(AudioPlayerService);
    private readonly notificationService = inject(NotificationService);
    private readonly changeDetectorRef = inject(ChangeDetectorRef);
    private readonly transport = inject(Transport);
    private readonly sessionService = inject(SessionService);
    private readonly installService = inject(InstallService);
    private readonly connectionService = inject(ConnectionService);
    protected readonly offlineLibrary = inject(OfflineLibraryService);
    private webReady = false;
    private checkingSession = false;
    private sessionRefreshQueued = false;
    /** Absent in the desktop app and in tests: nothing registers a worker there. */
    private readonly swUpdate = inject(SwUpdate, { optional: true });
    private readonly destroy$ = new Subject<void>();

    // --- Session (server only) ---
    protected isLoginRequired = false;
    protected forgetOfflineConfirmation = false;
    protected isSetupRequired = false;
    protected isAdmin = true;
    private isStarted = false;

    // --- Navigation ---
    protected activeTab: AppTab = 'add';
    /** A link shared to the app from another one (Android share sheet). */
    protected sharedUrl: string | null = null;

    // --- Server connection (desktop app connected to a server) ---
    protected readonly server = this.connectionService.server;
    protected serverStatus: RemoteStatus = { connected: false };
    protected isSwitchingMode = false;

    // --- Web app ---
    protected installOffer: InstallOffer | null = null;
    /** A new version of the web app is downloaded and starts on reload. */
    protected isWebAppUpdateReady = false;

    // --- App state ---
    protected startupError = '';
    protected dependencies: tools.Report | null = null;
    protected isInstallingTools = false;

    // --- Jobs ---
    protected jobs: model.DownloadJob[] = [];
    private readonly removedJobIds = new Set<string>();

    // --- Updates ---
    protected update: core.UpdateInfo | null = null;
    protected isUpdateDismissed = false;
    protected isInstallingUpdate = false;

    // --- Library ---
    protected isAudioBarShown = false;
    protected library: model.VideoRecord[] = [];
    protected selectedVideo: model.VideoRecord | null = null;
    protected compatibilityVideo: model.VideoRecord | null = null;

    protected get activeJobsCount(): number {
        return this.jobs.filter((job) => ACTIVE_JOB_STATUSES.has(job.status)).length;
    }

    protected get canInstallMissing(): boolean {
        return (
            this.isAdmin &&
            (this.dependencies?.tools ?? []).some(
                (tool) => tool.required && !tool.found && !tool.custom && tool.installable,
            )
        );
    }

    /** A problem with the server, once there's something to say. */
    protected get serverProblem(): string {
        if (!this.server) {
            return '';
        }
        return this.serverStatus.error || this.serverStatus.warning || '';
    }

    /** Next to the dot in the top bar. */
    protected get serverStatusLabel(): string {
        if (this.serverStatus.error) {
            return 'Нет связи';
        }
        return this.serverStatus.connected ? 'На связи' : 'Подключение…';
    }

    protected get isUpdateBannerVisible(): boolean {
        return !!this.update?.available && !this.isUpdateDismissed && this.activeTab !== 'settings';
    }

    protected get missingRequiredTools(): string[] {
        return (this.dependencies?.tools ?? [])
            .filter((tool) => tool.required && !tool.found)
            .map((tool) => tool.name);
    }

    // --- Lifecycle ---
    public async ngOnInit(): Promise<void> {
        this.takeSharedLink();
        // Subscribe before the initial load so no event emitted meanwhile is
        // lost; the load result is then merged with whatever arrived.
        this.subscribeToEvents();

        // Connected to a server, the app updates itself even before signing in.
        if (this.transport.isDesktopApp && !this.transport.isDesktop) {
            this.loadUpdate();
        }

        const session = await this.loadSession();
        this.webReady = true;
        if (this.offlineLibrary.offline()) return;
        if (!session?.authenticated) {
            this.isLoginRequired = true;
            this.isSetupRequired = session?.setupRequired === true;
            this.changeDetectorRef.markForCheck();
            return;
        }
        await this.start();
    }

    public ngOnDestroy(): void {
        this.destroy$.next();
        this.destroy$.complete();
    }

    // --- Session ---
    protected onLoggedIn(): void {
        this.isLoginRequired = false;
        this.changeDetectorRef.markForCheck();
        void this.start();
    }

    private async loadSession(): Promise<SessionInfo | null> {
        try {
            return await this.sessionService.load();
        } catch (error: unknown) {
            if (isNetworkFailure(error) && (await this.enterOffline())) return null;
            if (
                (error as { status?: number } | null)?.status === 401 ||
                (error as { status?: number } | null)?.status === 403
            ) {
                await this.offlineLibrary.clear();
            }
            this.notificationService.error(error);
            return null;
        }
    }

    /** The offline view is deliberately not a logged-in server session. */
    private async enterOffline(): Promise<boolean> {
        const snapshot = await this.offlineLibrary.restore();
        if (!snapshot) return false;
        this.sessionService.markOffline();
        this.isStarted = false;
        this.isLoginRequired = false;
        this.activeTab = 'library';
        this.library = snapshot.items.map((item) => ({
            ...item,
            positionSeconds:
                snapshot.positions.find((pos) => pos.id === item.id)?.seconds ??
                item.positionSeconds,
        }));
        this.jobs = [];
        this.changeDetectorRef.markForCheck();
        return true;
    }

    protected get cachedAt(): string {
        const time = this.offlineLibrary.snapshot()?.updatedAt;
        return time ? new Date(time).toLocaleString('ru-RU') : '';
    }

    protected async onRetryConnection(): Promise<void> {
        await this.resumeWebSession();
    }

    protected async onForgetOffline(): Promise<void> {
        this.forgetOfflineConfirmation = false;
        this.selectedVideo = null;
        this.compatibilityVideo = null;
        this.audioPlayerService.stop();
        this.playbackService.reset();
        await this.offlineLibrary.clear();
        this.library = [];
        this.isLoginRequired = true;
        this.changeDetectorRef.markForCheck();
    }

    @HostListener('window:online')
    protected onOnline(): void {
        if (this.webReady && !this.transport.isDesktopApp) void this.resumeWebSession(true);
    }

    @HostListener('window:offline')
    protected onOffline(): void {
        if (this.webReady && this.isStarted && !this.transport.isDesktopApp)
            void this.resumeWebSession();
    }

    @HostListener('document:visibilitychange')
    protected onVisible(): void {
        if (!this.webReady || this.transport.isDesktopApp) return;
        if (document.visibilityState === 'hidden') this.offlineLibrary.pauseSave();
        else void this.resumeWebSession(true);
    }

    @HostListener('window:storage', ['$event'])
    protected onStorage(event: StorageEvent): void {
        if (
            event.key === OWNER_KEY &&
            event.oldValue !== event.newValue &&
            !this.transport.isDesktopApp
        ) {
            // An account switched or signed out in another tab. Don't keep displaying its data.
            this.library = [];
            this.selectedVideo = null;
            this.compatibilityVideo = null;
            this.audioPlayerService.stop();
            this.isLoginRequired = true;
            this.offlineLibrary.cancelSave();
            this.changeDetectorRef.markForCheck();
            location.reload();
        }
    }

    private async resumeWebSession(retryIfBusy = false): Promise<void> {
        if (this.transport.isDesktopApp) return;
        // A foreground/network-online event can arrive while a previous (still
        // offline) session check is pending. Recheck once, rather than losing it.
        if (this.checkingSession) {
            this.sessionRefreshQueued ||= retryIfBusy;
            return;
        }
        this.checkingSession = true;
        const cachedOwner = this.offlineLibrary.snapshot()?.owner;
        const previous = this.sessionService.current;
        const previousUserId = previous?.user?.id ?? cachedOwner?.userId;
        const previousDeviceId = previous?.deviceId ?? cachedOwner?.deviceId;
        const wasOffline = this.offlineLibrary.offline();
        try {
            const session = await this.loadSession();
            if (this.offlineLibrary.offline()) return;
            if (!session?.authenticated) {
                this.library = [];
                this.jobs = [];
                this.removedJobIds.clear();
                this.selectedVideo = null;
                this.compatibilityVideo = null;
                this.audioPlayerService.stop();
                this.playbackService.reset();
                this.isStarted = false;
                this.isLoginRequired = true;
                this.isSetupRequired = session?.setupRequired === true;
                return;
            }
            if (
                previousUserId &&
                (session.user?.id !== previousUserId || session.deviceId !== previousDeviceId)
            ) {
                this.library = [];
                this.jobs = [];
                this.removedJobIds.clear();
                this.selectedVideo = null;
                this.compatibilityVideo = null;
                this.audioPlayerService.stop();
                this.playbackService.reset();
            }
            this.isLoginRequired = false;
            if (wasOffline) this.playbackService.reset();
            if (this.isStarted) await this.reload();
            else await this.start();
            void this.offlineLibrary
                .resumePending()
                .catch((error) => this.notificationService.error(error));
        } finally {
            this.checkingSession = false;
            this.changeDetectorRef.markForCheck();
            if (this.sessionRefreshQueued) {
                this.sessionRefreshQueued = false;
                void this.resumeWebSession();
            }
        }
    }

    private async start(): Promise<void> {
        try {
            const info = await this.settingsService.getAppInfo();
            this.startupError = info.startupError;
        } catch (error) {
            if (isNetworkFailure(error) && (await this.enterOffline())) return;
            this.notificationService.error(error);
            return;
        }
        this.changeDetectorRef.markForCheck();
        if (this.startupError) {
            return;
        }

        this.isStarted = true;
        await this.reload();
        // A server is updated by replacing its image, not from the UI.
        if (this.transport.isDesktop) {
            this.loadUpdate();
        }
    }

    private loadUpdate(): void {
        void this.updateService.load().catch((): void => undefined);
    }

    private async reload(): Promise<void> {
        await Promise.all([this.loadJobs(), this.refreshLibrary(), this.refreshDependencies()]);
    }

    // --- Server connection ---
    protected async onReconnectServer(): Promise<void> {
        await this.switchMode((): Promise<void> => this.connectionService.reconnect());
    }

    protected async onUseLocal(): Promise<void> {
        await this.switchMode((): Promise<void> => this.connectionService.useLocal());
    }

    private async switchMode(action: () => Promise<void>): Promise<void> {
        this.isSwitchingMode = true;
        this.changeDetectorRef.markForCheck();
        try {
            await action();
        } catch (error: unknown) {
            this.notificationService.error(error);
            this.isSwitchingMode = false;
            this.changeDetectorRef.markForCheck();
        }
    }

    // --- Navigation ---
    protected setTab(tab: AppTab): void {
        this.activeTab = tab;
    }

    /** "Настройки → Аккаунты" from the empty Downloads tab. */
    protected onOpenAccounts(): void {
        this.setTab('settings');
        // Renders the settings now, so the section is there to scroll to.
        this.changeDetectorRef.detectChanges();
        scrollToSection('s-accounts');
    }

    /** Opens the download form with what the share sheet brought. */
    private takeSharedLink(): void {
        if (location.pathname !== SHARE_PATH) {
            return;
        }
        this.sharedUrl = sharedLink(new URL(location.href));
        this.activeTab = 'add';
        // Off /share, so a reload doesn't bring the same link back.
        history.replaceState(null, '', '/');
    }

    // --- Web app ---
    protected async onInstall(): Promise<void> {
        await this.installService.install();
    }

    protected onDismissInstall(): void {
        this.installService.dismiss();
    }

    protected onReloadWebApp(): void {
        location.reload();
    }

    private subscribeToWebApp(): void {
        this.installService.offer$
            .pipe(takeUntil(this.destroy$))
            .subscribe((offer: InstallOffer | null): void => {
                this.installOffer = offer;
                this.changeDetectorRef.markForCheck();
            });

        if (!this.swUpdate?.isEnabled) {
            return;
        }
        // Not reloaded by itself: that would cut off a video or a form.
        this.swUpdate.versionUpdates
            .pipe(
                filter((event: VersionEvent) => event.type === 'VERSION_READY'),
                takeUntil(this.destroy$),
            )
            .subscribe((): void => {
                this.isWebAppUpdateReady = true;
                this.changeDetectorRef.markForCheck();
            });
        // The cached app is broken beyond repair (files gone from the
        // server): only a reload from the network helps.
        this.swUpdate.unrecoverable.pipe(takeUntil(this.destroy$)).subscribe((): void => {
            location.reload();
        });
    }

    // --- Jobs ---
    private subscribeToEvents(): void {
        this.subscribeToWebApp();

        // Events sent while the connection was down are lost: reload.
        this.transport.reconnected$.pipe(takeUntil(this.destroy$)).subscribe((): void => {
            if (!this.transport.isDesktopApp) {
                if (this.webReady) void this.resumeWebSession();
                return;
            }
            if (this.isStarted) {
                void this.reload();
            } else if (this.server) {
                // The server was out of reach at startup: start over now
                // that it answers.
                location.reload();
            }
        });

        this.transport.disconnected$?.pipe(takeUntil(this.destroy$)).subscribe(() => {
            if (this.webReady && this.isStarted && !this.offlineLibrary.offline())
                void this.resumeWebSession();
        });

        this.transport.authorizationLost$?.pipe(takeUntil(this.destroy$)).subscribe(() => {
            if (this.webReady && this.isStarted && !this.checkingSession)
                void this.resumeWebSession();
        });

        // Room under the content for the audio bar only while it's shown.
        this.audioPlayerService.currentTrack$
            .pipe(takeUntil(this.destroy$))
            .subscribe((track: AudioTrack | null): void => {
                this.isAudioBarShown = track !== null;
                this.changeDetectorRef.markForCheck();
            });

        this.connectionService.status$
            .pipe(takeUntil(this.destroy$))
            .subscribe((status: RemoteStatus): void => {
                this.serverStatus = status;
                this.changeDetectorRef.markForCheck();
            });

        merge(this.downloadService.progress$, this.downloadService.status$)
            .pipe(takeUntil(this.destroy$))
            .subscribe((job: model.DownloadJob): void => this.onJobUpdated(job));

        this.downloadService.jobRemoved$
            .pipe(takeUntil(this.destroy$))
            .subscribe((id: string): void => {
                this.removedJobIds.add(id);
                this.jobs = this.jobs.filter((existing) => existing.id !== id);
                this.changeDetectorRef.markForCheck();
            });

        // A saved playback position changes the "watched" bar on its card.
        merge(this.downloadService.libraryChanged$, this.playbackService.saved$)
            .pipe(takeUntil(this.destroy$))
            .subscribe((): void => {
                void this.refreshLibrary();
            });

        this.toolInstallService.state$
            .pipe(takeUntil(this.destroy$))
            .subscribe((state: ToolInstallState): void => {
                this.isInstallingTools = state.isRunning;
                this.changeDetectorRef.markForCheck();
            });

        this.settingsService.dependencies$
            .pipe(takeUntil(this.destroy$))
            .subscribe((report: tools.Report | null): void => {
                this.dependencies = report;
                this.changeDetectorRef.markForCheck();
            });

        this.sessionService.isAdmin$
            .pipe(takeUntil(this.destroy$))
            .subscribe((isAdmin: boolean): void => {
                this.isAdmin = isAdmin;
                this.changeDetectorRef.markForCheck();
            });

        this.updateService.info$
            .pipe(takeUntil(this.destroy$))
            .subscribe((info: core.UpdateInfo | null): void => {
                this.update = info;
                this.changeDetectorRef.markForCheck();
            });
    }

    private async loadJobs(): Promise<void> {
        try {
            const loaded = await this.downloadService.getJobs();
            const received = new Map(this.jobs.map((job) => [job.id, job]));
            const merged = loaded
                .filter((job) => !this.removedJobIds.has(job.id))
                .map((job) => received.get(job.id) ?? job);
            const loadedIds = new Set(loaded.map((job) => job.id));
            this.jobs = [...merged, ...this.jobs.filter((job) => !loadedIds.has(job.id))];
            this.changeDetectorRef.markForCheck();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }

    private onJobUpdated(job: model.DownloadJob): void {
        if (job.status === 'done') {
            this.jobs = this.jobs.filter((existing) => existing.id !== job.id);
        } else if (!this.removedJobIds.has(job.id)) {
            this.upsertJob(job);
        }
        this.changeDetectorRef.markForCheck();
    }

    private upsertJob(job: model.DownloadJob): void {
        const index = this.jobs.findIndex((existing) => existing.id === job.id);
        if (index === -1) {
            this.jobs = [...this.jobs, job];
        } else {
            this.jobs = this.jobs.map((existing) => (existing.id === job.id ? job : existing));
        }
    }

    // --- Library ---
    protected onVideoSelected(video: model.VideoRecord): void {
        this.selectedVideo = video;
    }

    protected onCompatibilityRequested(video: model.VideoRecord): void {
        if (this.transport.isDesktop || this.offlineLibrary.offline()) return;
        const record = this.library.find(
            (entry) => entry.id === video.id && !entry.fileMissing && entry.mediaKind !== 'audio',
        );
        if (!record) return;
        this.selectedVideo = null;
        this.compatibilityVideo = record;
    }

    protected onModalClosed(): void {
        this.selectedVideo = null;
    }

    private async refreshLibrary(): Promise<void> {
        if (this.offlineLibrary.offline()) {
            const snapshot = this.offlineLibrary.snapshot();
            if (snapshot)
                this.library = snapshot.items.map((item) => ({
                    ...item,
                    positionSeconds:
                        snapshot.positions.find((pos) => pos.id === item.id)?.seconds ??
                        item.positionSeconds,
                }));
            this.changeDetectorRef.markForCheck();
            return;
        }
        try {
            const identity = this.sessionService.current;
            let loaded = await this.downloadService.getLibrary();
            if (!this.transport.isDesktopApp && identity !== this.sessionService.current) return;
            if (this.offlineLibrary.active) {
                loaded = await this.offlineLibrary.syncPositions(loaded);
                if (identity !== this.sessionService.current) return;
                await this.offlineLibrary.remember(loaded);
            }
            if (!this.transport.isDesktopApp && identity !== this.sessionService.current) return;
            this.library = loaded;
            if (
                this.compatibilityVideo &&
                !loaded.some((record) => record.id === this.compatibilityVideo?.id)
            ) {
                this.compatibilityVideo = null;
            }
            if (
                this.selectedVideo &&
                !this.library.some((video) => video.id === this.selectedVideo?.id)
            ) {
                this.selectedVideo = null;
            }
            this.changeDetectorRef.markForCheck();
        } catch (error: unknown) {
            if (isNetworkFailure(error) && (await this.enterOffline())) return;
            const status = (error as { status?: number } | null)?.status;
            if (
                (status === 401 || status === 403) &&
                !this.transport.isDesktopApp &&
                !this.checkingSession
            ) {
                void this.resumeWebSession();
                return;
            }
            this.notificationService.error(error);
        }
    }

    // --- Updates ---
    protected async onInstallUpdate(): Promise<void> {
        this.isInstallingUpdate = true;
        this.changeDetectorRef.markForCheck();
        try {
            // The app restarts once this resolves.
            await this.updateService.install();
        } catch (error: unknown) {
            this.notificationService.error(error);
            this.isInstallingUpdate = false;
            this.changeDetectorRef.markForCheck();
        }
    }

    protected async onOpenReleasePage(): Promise<void> {
        try {
            await this.updateService.openReleasePage();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }

    protected onDismissUpdate(): void {
        this.isUpdateDismissed = true;
    }

    // --- Dependencies ---
    protected async onInstallMissing(): Promise<void> {
        // The settings screen shows the progress.
        this.activeTab = 'settings';
        try {
            await this.toolInstallService.install();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }

    private async refreshDependencies(): Promise<void> {
        try {
            await this.settingsService.refreshDependencies();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }
}
