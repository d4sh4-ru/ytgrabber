import {
    ChangeDetectionStrategy,
    ChangeDetectorRef,
    Component,
    inject,
    OnDestroy,
    OnInit,
} from '@angular/core';
import { Subject, takeUntil } from 'rxjs';
import { ConfigurableTool, SettingsService } from '../../services/settings.service';
import { NotificationService } from '../../services/notification.service';
import {
    ToolInstallProgress,
    ToolInstallService,
    ToolInstallState,
} from '../../services/tool-install.service';
import { AccountsService } from '../../services/accounts.service';
import { UpdateProgress, UpdateService } from '../../services/update.service';
import { core, model, tools } from '../../api/models';
import { formatBytes } from '../../shared/format-bytes';
import { formatRelativeTime } from '../../shared/format-relative-time';
import { connectedMessage, cookieCountLabel } from '../../shared/account-summary';
import {
    ConfirmDialogComponent,
    ConfirmDialogResult,
} from '../confirm-dialog/confirm-dialog.component';
import { AccountConnectDialogComponent } from '../account-connect-dialog/account-connect-dialog.component';
import { Transport } from '../../api/transport';
import { SessionService } from '../../services/session.service';
import { LocalAccountsComponent } from '../local-accounts/local-accounts.component';
import { ServerConnectionComponent } from '../server-connection/server-connection.component';
import { PeopleComponent } from '../people/people.component';
import { SharesComponent } from '../shares/shares.component';
import { IconComponent } from '../icon/icon.component';
import { OfflineLibraryService } from '../../services/offline-library.service';
import { OFFLINE_LIMIT_OPTIONS, OfflineQuotaService } from '../../services/offline-quota.service';

/** A link in the section list beside the settings (wide windows only). */
interface NavSection {
    readonly id: string;
    readonly label: string;
    /** Something there needs attention: required tools are missing. */
    readonly warning?: boolean;
}

const CONFIGURABLE_TOOLS: ReadonlySet<string> = new Set<ConfigurableTool>(['yt-dlp', 'ffmpeg']);
const CONCURRENCY_OPTIONS: readonly number[] = [1, 2, 3, 4, 5];

/** "Delete all data" is a two-step flow: choose what to delete, then confirm. */
type ResetStep = 'idle' | 'choose' | 'confirm';

@Component({
    selector: 'app-settings',
    standalone: true,
    imports: [
        IconComponent,
        ConfirmDialogComponent,
        AccountConnectDialogComponent,
        PeopleComponent,
        SharesComponent,
        ServerConnectionComponent,
        LocalAccountsComponent,
    ],
    templateUrl: './settings.component.html',
    styleUrl: './settings.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsComponent implements OnInit, OnDestroy {
    // --- DI / lifecycle ---
    private readonly settingsService = inject(SettingsService);
    private readonly toolInstallService = inject(ToolInstallService);
    private readonly accountsService = inject(AccountsService);
    private readonly updateService = inject(UpdateService);
    private readonly notificationService = inject(NotificationService);
    private readonly sessionService = inject(SessionService);
    private readonly changeDetectorRef = inject(ChangeDetectorRef);
    protected readonly offlineLibrary = inject(OfflineLibraryService);
    protected readonly offlineQuota = inject(OfflineQuotaService);
    protected readonly offlineLimitOptions = OFFLINE_LIMIT_OPTIONS;
    protected readonly formatBytes = formatBytes;
    private readonly destroy$ = new Subject<void>();

    /** Folder pickers, updates and "delete all data" exist only on the desktop. */
    protected readonly isDesktop = inject(Transport).isDesktop;
    /** App updates and the server link, connected to a server too. */
    protected readonly isDesktopApp = inject(Transport).isDesktopApp;
    /** On a server only admins install tools and change its settings. */
    protected isAdmin = true;

    // --- Settings ---
    protected settings: core.Settings | null = null;
    protected readonly concurrencyOptions = CONCURRENCY_OPTIONS;
    /** The proxy as typed; the saved one comes back with the password masked. */
    protected proxyDraft = '';
    protected isSavingProxy = false;

    // --- Accounts ---
    protected accounts: model.Account[] = [];
    /** The site the connect dialog is open for; '' asks for one, null is closed. */
    protected connectSite: string | null = null;
    protected checkingAccountId = '';
    protected refreshingAccountId = '';
    protected accountToRemove: model.Account | null = null;

    // --- Dependencies ---
    protected dependencies: tools.Report | null = null;
    protected isCheckingDependencies = false;
    protected isUpdatingYtDlp = false;
    protected updateOutput = '';

    // --- Installing tools ---
    protected installState: ToolInstallState = { isRunning: false, progress: {} };

    // --- App info ---
    protected appInfo: core.AppInfo | null = null;

    // --- Updates ---
    protected update: core.UpdateInfo | null = null;
    protected updateProgress: UpdateProgress | null = null;
    protected isCheckingUpdate = false;
    protected isInstallingUpdate = false;
    protected hasCheckedUpdate = false;

    // --- Session (server only) ---
    protected isSigningOut = false;

    // --- Session ---
    protected scrollToSection(id: string): void {
        document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    protected async onSignOut(): Promise<void> {
        this.isSigningOut = true;
        this.changeDetectorRef.markForCheck();
        try {
            await this.sessionService.signOut();
            location.reload();
        } catch (error: unknown) {
            this.notificationService.error(error);
            this.isSigningOut = false;
            this.changeDetectorRef.markForCheck();
        }
    }

    // --- Delete all data ---
    protected storage: core.StorageInfo | null = null;
    protected resetStep: ResetStep = 'idle';
    protected resetDeleteMedia = false;
    protected isResetting = false;

    protected get isProxyChanged(): boolean {
        return this.proxyDraft.trim() !== (this.settings?.proxy ?? '');
    }

    protected get navSections(): NavSection[] {
        const sections: NavSection[] = [];
        if (this.isDesktopApp) {
            sections.push({ id: 's-server', label: 'Сервер' });
        }
        if (!this.isDesktop) {
            sections.push({ id: 's-devices', label: 'Устройства' });
            if (this.isAdmin) {
                sections.push({ id: 's-users', label: 'Пользователи' });
                sections.push({ id: 's-shares', label: 'Ссылки на видео' });
            }
        }
        if (this.offlineLibrary.active && this.offlineLibrary.mediaAvailable) {
            sections.push({ id: 's-offline', label: 'Офлайн-хранилище' });
        }
        sections.push(
            { id: 's-downloads', label: 'Загрузки' },
            { id: 's-accounts', label: 'Аккаунты' },
            {
                id: 's-tools',
                label: 'Внешние программы',
                warning: (this.dependencies?.tools ?? []).some(
                    (tool) => tool.required && !tool.found,
                ),
            },
        );
        if (this.appInfo) {
            sections.push({ id: 's-about', label: 'О программе' });
        }
        return sections;
    }

    protected get installableMissingCount(): number {
        return (this.dependencies?.tools ?? []).filter(
            (tool) => !tool.found && !tool.custom && tool.installable,
        ).length;
    }

    protected get updateProgressLabel(): string {
        const progress = this.updateProgress;
        switch (progress?.stage) {
            case 'verifying':
                return 'Проверка подписи…';
            case 'downloading':
                return progress.total > 0
                    ? `Скачивание: ${formatBytes(progress.done)} из ${formatBytes(progress.total)}`
                    : `Скачивание: ${formatBytes(progress.done)}`;
            case 'installing':
                return 'Установка… Приложение перезапустится.';
        }
        return 'Подготовка…';
    }

    protected get updatePercent(): number | null {
        const progress = this.updateProgress;
        return progress?.stage === 'downloading' && progress.total > 0
            ? Math.round((progress.done / progress.total) * 100)
            : null;
    }

    protected get dataSizeLabel(): string {
        return formatBytes(this.storage?.dataBytes ?? 0);
    }

    protected get mediaSizeLabel(): string {
        return formatBytes(this.storage?.mediaBytes ?? 0);
    }

    protected get mediaOptionLabel(): string {
        const count = this.storage?.mediaFiles ?? 0;
        return `Также удалить скачанные файлы (${count} шт., ${this.mediaSizeLabel})`;
    }

    protected get resetConfirmMessage(): string {
        const media = this.resetDeleteMedia
            ? `Скачанные файлы (${this.storage?.mediaFiles ?? 0} шт., ${this.mediaSizeLabel}) будут удалены с диска.`
            : `Скачанные файлы останутся в папке ${this.settings?.downloadsDir ?? 'загрузок'}.`;
        return `${media} Отменить это нельзя. Приложение закроется.`;
    }

    // --- Lifecycle ---
    public ngOnInit(): void {
        this.settingsService.dependencies$
            .pipe(takeUntil(this.destroy$))
            .subscribe((report: tools.Report | null): void => {
                this.dependencies = report;
                this.changeDetectorRef.markForCheck();
            });

        this.toolInstallService.state$
            .pipe(takeUntil(this.destroy$))
            .subscribe((state: ToolInstallState): void => {
                this.installState = state;
                this.changeDetectorRef.markForCheck();
            });

        this.updateService.info$
            .pipe(takeUntil(this.destroy$))
            .subscribe((info: core.UpdateInfo | null): void => {
                this.update = info;
                this.changeDetectorRef.markForCheck();
            });

        this.updateService.progress$
            .pipe(takeUntil(this.destroy$))
            .subscribe((progress: UpdateProgress | null): void => {
                this.updateProgress = progress;
                this.changeDetectorRef.markForCheck();
            });

        this.sessionService.isAdmin$
            .pipe(takeUntil(this.destroy$))
            .subscribe((isAdmin: boolean): void => {
                this.isAdmin = isAdmin;
                this.changeDetectorRef.markForCheck();
            });

        this.accountsService.accounts$
            .pipe(takeUntil(this.destroy$))
            .subscribe((accounts: model.Account[]): void => {
                this.accounts = accounts;
                this.changeDetectorRef.markForCheck();
            });

        void this.load();
        if (this.offlineLibrary.active && this.offlineLibrary.mediaAvailable)
            void this.offlineQuota.refreshEstimate();
        // Separate from load(): without a database (startup error) this
        // fails, and the rest of the screen must still work.
        void this.accountsService.refresh().catch((): void => undefined);
    }

    public ngOnDestroy(): void {
        this.destroy$.next();
        this.destroy$.complete();
    }

    // --- Settings ---
    protected onOfflineLimitChange(event: Event): void {
        const select = event.target as HTMLSelectElement;
        try {
            this.offlineQuota.setLimit(select.value === 'none' ? null : Number(select.value));
            void this.offlineQuota.refreshEstimate();
        } catch (error: unknown) {
            select.value = String(this.offlineQuota.limit() ?? 'none');
            this.notificationService.error(error);
        }
    }

    protected async onChooseDownloadsDir(): Promise<void> {
        await this.applySettings(this.settingsService.chooseDownloadsDir());
    }

    protected async onOpenDownloadsDir(): Promise<void> {
        try {
            await this.settingsService.openDownloadsDir();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }

    protected async onConcurrencyChange(event: Event): Promise<void> {
        const value = Number((event.target as HTMLSelectElement).value);
        await this.applySettings(this.settingsService.setMaxConcurrentDownloads(value));
    }

    protected onProxyInput(event: Event): void {
        this.proxyDraft = (event.target as HTMLInputElement).value;
    }

    protected async onSaveProxy(event: Event): Promise<void> {
        event.preventDefault();
        if (!this.isProxyChanged || this.isSavingProxy) {
            return;
        }
        this.isSavingProxy = true;
        this.changeDetectorRef.markForCheck();
        try {
            this.settings = await this.settingsService.setProxy(this.proxyDraft.trim());
            this.proxyDraft = this.settings.proxy ?? '';
            this.notificationService.info(
                this.settings.proxy ? 'Прокси сохранён' : 'Прокси выключен',
            );
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.isSavingProxy = false;
        this.changeDetectorRef.markForCheck();
    }

    private async load(): Promise<void> {
        try {
            const [settings, appInfo, storage] = await Promise.all([
                this.settingsService.getSettings(),
                this.settingsService.getAppInfo(),
                this.isDesktop ? this.settingsService.getStorageInfo() : Promise.resolve(null),
            ]);
            this.settings = settings;
            // Older servers don't send it.
            this.proxyDraft = settings.proxy ?? '';
            this.appInfo = appInfo;
            this.storage = storage;
            this.changeDetectorRef.markForCheck();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }

    private async applySettings(request: Promise<core.Settings>): Promise<void> {
        try {
            this.settings = await request;
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.changeDetectorRef.markForCheck();
    }

    // --- Accounts ---
    protected accountSourceLabel(account: model.Account): string {
        if (account.source === 'browser') {
            const browser = account.browserName || account.browser;
            return account.profile ? `${browser} · ${account.profile}` : browser;
        }
        return 'cookies.txt';
    }

    protected accountStateLabel(account: model.Account): string {
        switch (account.status) {
            case 'expired':
                return 'вход истёк';
            case 'error':
                return 'cookies не читаются';
        }
        if (!account.loginKnown) {
            return cookieCountLabel(account.cookieCount);
        }
        return account.loggedIn ? 'вход есть' : 'вход не найден';
    }

    protected accountRefreshedLabel(account: model.Account): string {
        const refreshed = formatRelativeTime(account.refreshedAt);
        return refreshed ? `обновлено ${refreshed}` : '';
    }

    protected onAddAccount(): void {
        this.connectSite = '';
    }

    protected accountRefreshLabel(account: model.Account): string {
        return this.canRefreshFromBrowser(account) ? 'Обновить' : 'Загрузить новый';
    }

    /** A server can't read browser profiles: every account is refreshed with a file there. */
    private canRefreshFromBrowser(account: model.Account): boolean {
        return account.source === 'browser' && this.isDesktop;
    }

    /** Browser accounts re-read their profile in one click; files need a new file. */
    protected async onRefreshAccount(account: model.Account): Promise<void> {
        if (!this.canRefreshFromBrowser(account)) {
            this.connectSite = account.domain;
            return;
        }
        this.refreshingAccountId = account.id;
        this.changeDetectorRef.markForCheck();
        try {
            const refreshed = await this.accountsService.refreshFromBrowser(account.id);
            this.notificationService.info(connectedMessage(refreshed));
        } catch (error: unknown) {
            this.notificationService.error(error);
            // The profile may be gone: let the user pick another source.
            this.connectSite = account.domain;
        }
        this.refreshingAccountId = '';
        this.changeDetectorRef.markForCheck();
    }

    protected onConnectClosed(): void {
        this.connectSite = null;
    }

    protected async onCheckAccount(account: model.Account): Promise<void> {
        this.checkingAccountId = account.id;
        this.changeDetectorRef.markForCheck();
        try {
            const checked = await this.accountsService.check(account.id);
            this.notificationService.info(
                checked.status === 'ok'
                    ? `${checked.domain}: вход действует`
                    : `${checked.domain}: ${this.accountStateLabel(checked)}, загрузите новый cookies.txt`,
            );
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.checkingAccountId = '';
        this.changeDetectorRef.markForCheck();
    }

    protected onRemoveAccountRequested(account: model.Account): void {
        this.accountToRemove = account;
    }

    protected onRemoveAccountCancelled(): void {
        this.accountToRemove = null;
    }

    protected async onRemoveAccountConfirmed(): Promise<void> {
        const account = this.accountToRemove;
        this.accountToRemove = null;
        if (!account) {
            return;
        }
        try {
            await this.accountsService.remove(account.id);
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.changeDetectorRef.markForCheck();
    }

    // --- Dependencies ---
    protected isConfigurable(tool: tools.Status): boolean {
        return CONFIGURABLE_TOOLS.has(tool.name);
    }

    protected async onRecheck(): Promise<void> {
        this.isCheckingDependencies = true;
        this.changeDetectorRef.markForCheck();
        try {
            await this.settingsService.refreshDependencies();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.isCheckingDependencies = false;
        this.changeDetectorRef.markForCheck();
    }

    protected async onChooseTool(tool: tools.Status): Promise<void> {
        await this.applySettings(
            this.settingsService.chooseToolPath(tool.name as ConfigurableTool),
        );
    }

    protected async onResetTool(tool: tools.Status): Promise<void> {
        await this.applySettings(this.settingsService.resetToolPath(tool.name as ConfigurableTool));
    }

    // --- Installing tools ---
    protected installProgress(tool: tools.Status): ToolInstallProgress | null {
        // ffprobe is installed together with ffmpeg.
        const key = tool.name === 'ffprobe' ? 'ffmpeg' : tool.name;
        return this.installState.progress[key] ?? null;
    }

    protected installProgressLabel(progress: ToolInstallProgress): string {
        switch (progress.stage) {
            case 'downloading':
                return progress.total > 0
                    ? `Скачивание: ${formatBytes(progress.downloaded)} из ${formatBytes(progress.total)}`
                    : `Скачивание: ${formatBytes(progress.downloaded)}`;
            case 'verifying':
                return 'Проверка контрольной суммы…';
            case 'extracting':
                return 'Распаковка…';
            case 'done':
                return 'Установлено';
            case 'failed':
                return `Ошибка: ${progress.error ?? 'неизвестная'}`;
        }
    }

    protected installPercent(progress: ToolInstallProgress): number | null {
        return progress.stage === 'downloading' && progress.total > 0
            ? Math.round((progress.downloaded / progress.total) * 100)
            : null;
    }

    protected async onInstall(names: string[]): Promise<void> {
        try {
            await this.toolInstallService.install(names);
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }

    protected async onCancelInstall(): Promise<void> {
        try {
            await this.toolInstallService.cancel();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
    }

    // --- Updating yt-dlp ---
    protected async onUpdateYtDlp(): Promise<void> {
        this.isUpdatingYtDlp = true;
        this.updateOutput = '';
        this.changeDetectorRef.markForCheck();
        try {
            this.updateOutput = await this.settingsService.updateYtDlp();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.isUpdatingYtDlp = false;
        this.changeDetectorRef.markForCheck();
    }

    protected async onRollbackYtDlp(tool: tools.Status): Promise<void> {
        this.isUpdatingYtDlp = true;
        this.updateOutput = '';
        this.changeDetectorRef.markForCheck();
        try {
            const report = await this.settingsService.rollbackYtDlp();
            const ytDlp = report.tools.find((status) => status.name === tool.name);
            this.updateOutput = `Возвращена версия yt-dlp ${ytDlp?.version ?? tool.previousVersion}. Автообновление её не заменит, пока вы не нажмёте «Обновить».`;
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.isUpdatingYtDlp = false;
        this.changeDetectorRef.markForCheck();
    }

    // --- Updates ---
    protected async onCheckUpdates(): Promise<void> {
        this.isCheckingUpdate = true;
        this.changeDetectorRef.markForCheck();
        try {
            await this.updateService.check();
            this.hasCheckedUpdate = true;
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.isCheckingUpdate = false;
        this.changeDetectorRef.markForCheck();
    }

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

    protected async onAutoCheckChange(event: Event): Promise<void> {
        const autoCheck = (event.target as HTMLInputElement).checked;
        await this.applySettings(
            this.settingsService.setUpdateSettings(
                autoCheck,
                this.settings?.prereleaseUpdates ?? false,
            ),
        );
    }

    protected async onPrereleaseChange(event: Event): Promise<void> {
        const prerelease = (event.target as HTMLInputElement).checked;
        await this.applySettings(
            this.settingsService.setUpdateSettings(
                this.settings?.autoCheckUpdates ?? true,
                prerelease,
            ),
        );
    }

    // --- Delete all data ---
    protected async onResetRequested(): Promise<void> {
        try {
            // Fresh numbers: downloads may have finished since the tab opened.
            this.storage = await this.settingsService.getStorageInfo();
        } catch (error: unknown) {
            this.notificationService.error(error);
        }
        this.resetDeleteMedia = false;
        this.resetStep = 'choose';
        this.changeDetectorRef.markForCheck();
    }

    protected onResetChosen(result: ConfirmDialogResult): void {
        this.resetDeleteMedia = result.option;
        this.resetStep = 'confirm';
    }

    protected onResetCancelled(): void {
        this.resetStep = 'idle';
    }

    protected async onResetConfirmed(): Promise<void> {
        this.isResetting = true;
        this.changeDetectorRef.markForCheck();
        try {
            // The backend quits the app once it's done.
            await this.settingsService.resetAllData(this.resetDeleteMedia);
        } catch (error: unknown) {
            this.notificationService.error(error);
            this.isResetting = false;
            this.resetStep = 'idle';
            this.changeDetectorRef.markForCheck();
        }
    }
}
