import { Component, OnInit, ElementRef, ViewChild, HostBinding, AfterViewInit, OnDestroy, ChangeDetectionStrategy } from '@angular/core';
import {MatDialogRef} from '@angular/material/dialog';
import {PostsService} from './posts.services';
import { isPlayerRoute } from './utils/player-link';
import { MatDialog } from '@angular/material/dialog';
import { MatSidenav, MatSidenavContainer, MatSidenavContent } from '@angular/material/sidenav';
import { MatMenuTrigger, MatMenu, MatMenuItem } from '@angular/material/menu';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router, NavigationStart, NavigationEnd, RouterLink, RouterLinkActive, RouterOutlet, IsActiveMatchOptions } from '@angular/router';
import { OverlayContainer } from '@angular/cdk/overlay';
import { THEMES_CONFIG } from '../themes';
import { AboutDialogComponent } from './dialogs/about-dialog/about-dialog.component';
import { UserProfileDialogComponent } from './dialogs/user-profile-dialog/user-profile-dialog.component';
import { SetDefaultAdminDialogComponent } from './dialogs/set-default-admin-dialog/set-default-admin-dialog.component';
import { NotificationsComponent } from './components/notifications/notifications.component';
import { ArchiveViewerComponent } from './components/archive-viewer/archive-viewer.component';
import { SharedLinksComponent } from './components/shared-links/shared-links.component';
import { PlaylistDownloadProgressDialogComponent } from './dialogs/playlist-download-progress-dialog/playlist-download-progress-dialog.component';
import { Download, Subscription } from 'api-types';
import { Subscription as RxSubscription } from 'rxjs';
import { filter, take } from 'rxjs/operators';
import { PLAYER_NAVIGATOR_STORAGE_KEY } from './media-library-navigation-state.service';
import { MatToolbar } from '@angular/material/toolbar';
import { MatIconButton } from '@angular/material/button';
import { MatIcon } from '@angular/material/icon';
import { MatBadge } from '@angular/material/badge';
import { MatTooltip } from '@angular/material/tooltip';
import { MatProgressBar } from '@angular/material/progress-bar';
import { DownloadProgressRingComponent, DownloadRingState } from './components/download-progress-ring/download-progress-ring.component';
import { MatNavList, MatListItem, MatListItemIcon, MatListItemTitle, MatDivider } from '@angular/material/list';
import { AvatarComponent } from 'ngx-avatars';
import { SubscriptionActionsService } from './subscriptions/subscription-actions.service';
import { WatchLaterService } from './watch-later.service';
import { autoTheaterSupported } from './player/auto-theater';
import { isWaitingToRetry } from './utils/download-retry';
import { checkProgressText } from './components/subscription-settings/subscription-settings';

@Component({
    selector: 'app-root',
    templateUrl: './app.component.html',
    styleUrls: ['./app.component.css'],
    providers: [{
            provide: MatDialogRef,
            useValue: {}
        }],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [MatToolbar, MatIconButton, MatIcon, RouterLink, RouterLinkActive, MatMenuTrigger, MatBadge, MatMenu, MatTooltip, MatProgressBar, MatMenuItem, NotificationsComponent, DownloadProgressRingComponent, MatSidenavContainer, MatSidenav, MatNavList, MatListItem, MatListItemIcon, MatListItemTitle, MatDivider, AvatarComponent, MatSidenavContent, RouterOutlet]
})
export class AppComponent implements OnInit, AfterViewInit, OnDestroy {

  @HostBinding('class') componentCssClass;
  THEMES_CONFIG = THEMES_CONFIG;

  window = window;

  // Match the subscription id while allowing extra route state, such as an open settings panel.
  readonly navigationMatchOptions: IsActiveMatchOptions = {
    paths: 'exact',
    matrixParams: 'subset',
    queryParams: 'ignored',
    fragment: 'ignored'
  };

  // config items
  topBarTitle = 'Youtube Downloader';
  defaultTheme = null;
  allowThemeChange = null;
  // Theater mode is a desktop layout, so a touch screen gets no switch for it.
  readonly autoTheaterAvailable = autoTheaterSupported();
  allowSubscriptions = false;
  enableDownloadsManager = false;
  canViewDuplicates = false;
  hasDuplicateGroups = false;

  @ViewChild('sidenav') sidenav: MatSidenav;
  @ViewChild('notifications') notifications: NotificationsComponent;
  @ViewChild('hamburgerMenu', { read: ElementRef }) hamburgerMenuButton: ElementRef;
  navigator: string = null;

  get isPlayerPage(): boolean {
    return isPlayerRoute(this.router.url);
  }

  // The Live page streams, which a read-only shadow cannot, and marks what your own library has.
  get liveEnabled(): boolean {
    const config = this.postsService.config;
    return !!config?.['Discover']?.['live'] && (!config['Advanced']['multi_user_mode'] || this.postsService.isLoggedIn)
      && !this.postsService.viewed_library && !this.postsService.isShadowReadOnly;
  }

  notification_count = 0;
  notification_failed_count = 0;
  active_downloads: Download[] = [];
  active_download_count = 0;
  // What became of the downloads that ended since the ring was last out of sight. A failure
  // stays until the menu has shown it.
  finished_download_count = 0;
  failed_downloads: Download[] = [];
  show_completion = false;
  active_downloads_menu_open = false;
  // Checking a subscription is the other work that goes on in the background, and what fills the
  // queue, so it shares the ring and its menu. The next in line comes first in waiting_checks.
  running_checks: Subscription[] = [];
  waiting_checks: Subscription[] = [];
  readonly ACTIVE_DOWNLOAD_STEP_LABELS: {[key: number]: string} = {
    0: $localize`Creating download`,
    1: $localize`Getting info`,
    2: $localize`Downloading file`,
    3: $localize`Complete`
  };

  readonly pauseLabel = $localize`:Pause active download:Pause`;
  readonly cancelLabel = $localize`:Cancel active download:Cancel`;
  readonly playlistProgressLabel = $localize`:View playlist download progress:Playlist progress`;
  readonly restartLabel = $localize`Restart`;
  readonly stopCheckingLabel = $localize`:Stop checking subscription menu item:Stop checking`;

  private readonly ACTIVE_DOWNLOADS_POLL_INTERVAL_MS = 1000;
  private readonly IDLE_ACTIVE_DOWNLOADS_POLL_INTERVAL_MS = 10000;
  private readonly ACTIVE_DOWNLOADS_COMPLETION_MS = 2500;
  // The server can file a download's notification a moment after the download is marked
  // finished (after Gotify has answered, when it is set up), so the bell asks once more.
  private readonly NOTIFICATIONS_SETTLE_MS = 5000;
  private readonly MAX_FAILED_DOWNLOADS_SHOWN = 10;
  private active_downloads_poll_timeout_id: number = null;
  private subscription_checks_poll_timeout_id: number = null;
  private subscription_checks_request: RxSubscription = null;
  private active_downloads_completion_timeout_id: number = null;
  private notifications_refresh_timeout_id: number = null;
  private previous_download_states = new Map<string, {finished: boolean, errored: boolean, is_playlist: boolean}>();
  private active_downloads_initialized = false;
  // Lookups of downloads that just left the queue, to tell a failure from a finish.
  private pending_outcome_lookups = 0;
  // What the ring read while the last downloads were under way, held while their outcome is
  // looked up.
  private last_overall_percent: number = null;
  private playlist_progress_dialog_ref: MatDialogRef<PlaylistDownloadProgressDialogComponent> = null;
  private playlist_progress_dialog_key: string = null;

  constructor(public postsService: PostsService, public snackBar: MatSnackBar, private dialog: MatDialog,
    public router: Router, public overlayContainer: OverlayContainer, private elementRef: ElementRef,
    public subscriptionActions: SubscriptionActionsService, public watchLater: WatchLaterService,
  ) {

    this.navigator = this.getStoredPlayerNavigator();
    // runs on navigate, captures the route that navigated to the player (if needed)
    this.router.events.subscribe((e) => { if (e instanceof NavigationStart) {
      this.navigator = this.getStoredPlayerNavigator();
    } else if (e instanceof NavigationEnd) {
      // blurs hamburger menu if it exists, as the sidenav likes to focus on it after closing
      if (this.hamburgerMenuButton && this.hamburgerMenuButton.nativeElement) {
        this.hamburgerMenuButton.nativeElement.blur();
      }
    }
    });

    this.postsService.config_reloaded.subscribe(changed => {
      if (changed) {
        this.loadConfig();
      }
    });

    this.postsService.files_changed.subscribe(changed => {
      if (changed) {
        this.refreshDuplicateSummary();
        this.watchLater.refresh();
      }
    });

    // Straight away rather than at the next idle poll, by when a short check is over.
    this.postsService.subscription_checks_changed.subscribe(() => this.refreshSubscriptionChecks());

  }
  ngOnInit(): void {
    const storedTheme = this.getStoredTheme();
    if (storedTheme) {
      this.applyTheme(storedTheme);
    }
    
    this.postsService.open_create_default_admin_dialog.subscribe(open => {
      if (open) {
        const dialogRef = this.dialog.open(SetDefaultAdminDialogComponent, {
          panelClass: 'kit-dialog-panel',
          width: '440px',
          maxWidth: 'calc(100vw - 32px)',
          autoFocus: 'dialog'
        });
        // The dialog closes once the account is made, or when it is dismissed. Either way the
        // next step is signing in; a failure keeps it open and says why.
        dialogRef.afterClosed().subscribe(() => {
          if (this.router.url !== '/login') { this.router.navigate(['/login']); }
        });
      }
    });

    if (this.postsService.initialized) {
      this.startPolling();
    } else {
      this.postsService.service_initialized
        .pipe(filter(Boolean), take(1))
        .subscribe(() => this.startPolling());
    }
  }

  ngAfterViewInit(): void {
    this.postsService.sidenav = this.sidenav;
  }

  ngOnDestroy(): void {
    this.clearActiveDownloadsPollTimer();
    this.stopPollingSubscriptionChecks();
    this.clearCompletionTimer();
    this.clearNotificationsRefreshTimer();
    if (this.playlist_progress_dialog_ref) {
      this.playlist_progress_dialog_ref.close();
    }
  }

  toggleSidenav(): void {
    this.sidenav.toggle();
  }

  loadConfig(): void {
    // loading config
    this.topBarTitle = this.postsService.config['Extra']['title_top'];
    const themingExists = this.postsService.config['Themes'];
    const configuredTheme = themingExists ? this.postsService.config['Themes']['default_theme'] : 'default';
    this.defaultTheme = this.isKnownTheme(configuredTheme) ? configuredTheme : 'default';
    this.allowThemeChange = themingExists ? this.postsService.config['Themes']['allow_theme_change'] : true;
    this.allowSubscriptions = this.postsService.config['Subscriptions']['allow_subscriptions'];
    this.enableDownloadsManager = this.postsService.config['Extra']['enable_downloads_manager'];
    this.canViewDuplicates = !!this.postsService.config['Extra']['file_manager_enabled']
      && this.postsService.hasPermission('filemanager');
    this.refreshDuplicateSummary();
    this.watchLater.refresh();

    // This browser's own pick wins while the menu offers one. Turning the switch off shows
    // everyone the server's theme, and keeps what they picked for when it comes back.
    const storedTheme = this.getStoredTheme();
    this.applyTheme(this.allowThemeChange && storedTheme ? storedTheme : this.defaultTheme);

    // Logging in reloads the config, so these are fetched then if there is nobody to ask for yet.
    if (this.postsService.hasSession()) {
      if (this.allowSubscriptions) {
        this.postsService.reloadSubscriptions();
      }
      this.postsService.reloadCategories();
    }

    this.postsService.getVersionInfo().subscribe(res => {
      this.postsService.version_info = res['version_info'];
    });
  }

  // theme stuff

  getThemeStorageKey(): string {
    if (this.postsService.config && this.postsService.config['Advanced'] && this.postsService.config['Advanced']['multi_user_mode'] && this.postsService.user && this.postsService.user.uid) {
      return `theme_${this.postsService.user.uid}`;
    }
    return 'theme';
  }

  // A theme this version does not have, such as one an older release stored or one edited in
  // by hand, counts as no theme at all, so the default applies in its place.
  isKnownTheme(theme: string): boolean {
    return typeof theme === 'string' && Object.hasOwn(this.THEMES_CONFIG, theme);
  }

  getStoredTheme(): string {
    const theme = localStorage.getItem(this.getThemeStorageKey()) || localStorage.getItem('theme');
    return this.isKnownTheme(theme) ? theme : null;
  }

  setStoredTheme(theme: string): void {
    const key = this.getThemeStorageKey();
    localStorage.setItem(key, theme);
    if (key !== 'theme') {
      localStorage.removeItem('theme');
    }
  }

  // A theme picked in this browser, which it keeps over the server's default.
  setTheme(theme) {
    if (this.applyTheme(theme)) {
      this.setStoredTheme(theme);
    }
  }

  // Shows a theme without keeping it as this browser's pick. The server's default is only ever
  // shown this way, so a browser that never picked follows the default when it changes.
  applyTheme(theme): boolean {
    if (!this.isKnownTheme(theme)) {
      console.error('Invalid theme: ' + theme);
      return false;
    }

    this.elementRef.nativeElement.ownerDocument.body.style.backgroundColor = this.THEMES_CONFIG[theme]['background_color'];

    this.postsService.setTheme(theme);

    this.onSetTheme(this.THEMES_CONFIG[theme]['css_label'], this.componentCssClass || null);
    return true;
  }

  onSetTheme(theme, old_theme) {
    if (old_theme) {
      document.body.classList.remove(old_theme);
      this.overlayContainer.getContainerElement().classList.remove(old_theme);
    }
    this.overlayContainer.getContainerElement().classList.add(theme);
    this.componentCssClass = theme;
  }

  flipTheme(): void {
    this.setTheme(this.postsService.theme.key === 'dark' ? 'default' : 'dark');
  }

  themeMenuItemClicked(event): void {
    this.flipTheme();
    event.stopPropagation();
  }

  // Like the theme switch, it leaves the menu open.
  autoTheaterMenuItemClicked(event: Event): void {
    this.postsService.setAutoTheater(!this.postsService.auto_theater.value);
    event.stopPropagation();
  }

  private getStoredPlayerNavigator(): string | null {
    return sessionStorage.getItem(PLAYER_NAVIGATOR_STORAGE_KEY) || localStorage.getItem(PLAYER_NAVIGATOR_STORAGE_KEY);
  }

  goBack(): void {
    if (!this.navigator) {
      this.router.navigate(['/']);
    } else {
      this.router.navigateByUrl(this.navigator);
    }
  }

  openAboutDialog(): void {
    this.dialog.open(AboutDialogComponent, {
      panelClass: 'kit-dialog-panel',
      width: '600px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });
  }

  openProfileDialog(): void {
    this.dialog.open(UserProfileDialogComponent, {
      panelClass: 'kit-dialog-panel',
      width: '640px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });
  }

  openArchiveDialog(): void {
    this.dialog.open(ArchiveViewerComponent, {
      panelClass: 'kit-dialog-panel',
      width: '760px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });
  }

  openSharedLinksDialog(): void {
    this.dialog.open(SharedLinksComponent, {
      panelClass: 'kit-dialog-panel',
      width: '640px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });
  }

  // The bell says how many are waiting without growing to fit them, and says it out loud for
  // anyone who cannot see the badge at all.
  get notificationBadge(): string {
    return this.notification_count > 99 ? '99+' : `${this.notification_count}`;
  }

  get viewingLibraryLabel(): string {
    return $localize`:Toolbar button shown while browsing someone else's library:Browsing ${this.postsService.viewed_library?.name}:owner name:'s library. Back to yours`;
  }

  // One press from anywhere back to your own library, which is what the button is for.
  returnToOwnLibrary(): void {
    this.postsService.viewLibrary(null);
    this.router.navigate(['/']);
  }

  get notificationsLabel(): string {
    if (this.notification_count > 0 && this.notification_failed_count > 0) {
      return $localize`:Toolbar notifications button, with the number waiting and how many of them say a download failed:Notifications, ${this.notification_count}:count: unread, ${this.notification_failed_count}:failed: failed`;
    }
    return this.notification_count > 0
      ? $localize`:Toolbar notifications button, with the number waiting:Notifications, ${this.notification_count}:count: unread`
      : $localize`:Toolbar notifications button:Notifications`;
  }

  // Red is kept for something having failed. Finished downloads and tasks are worth a look, not
  // an alarm.
  get notificationsFailed(): boolean {
    return this.notification_count > 0 && this.notification_failed_count > 0;
  }

  notificationCountUpdate(new_count: number): void {
    this.notification_count = new_count;
  }

  failedNotificationCountUpdate(new_count: number): void {
    this.notification_failed_count = new_count;
  }

  notificationMenuOpened(): void {
    this.notifications.getNotifications();
  }

  notificationMenuClosed(): void {
    this.notifications.setNotificationsToRead();
  }

  activeDownloadsMenuOpened(): void {
    this.active_downloads_menu_open = true;
  }

  // The menu has shown what failed, so the ring stops saying so.
  activeDownloadsMenuClosed(): void {
    this.active_downloads_menu_open = false;
    this.failed_downloads = [];
    this.resetDownloadBatchIfIdle();
  }

  pauseActiveDownload(download: Download, event: MouseEvent): void {
    event.stopPropagation();
    if (!download || !download.uid) return;

    this.postsService.pauseDownload(download.uid).subscribe(res => {
      if (!res || !res['success']) {
        this.postsService.openSnackBar($localize`Failed to pause download! See server logs for more info.`);
      }
    }, () => {
      this.postsService.openSnackBar($localize`Failed to pause download! See server logs for more info.`);
    });
  }

  cancelActiveDownload(download: Download, event: MouseEvent): void {
    event.stopPropagation();
    if (!download || !download.uid) return;

    this.postsService.cancelDownload(download.uid).subscribe(res => {
      if (!res || !res['success']) {
        this.postsService.openSnackBar($localize`Failed to cancel download! See server logs for more info.`);
      }
    }, () => {
      this.postsService.openSnackBar($localize`Failed to cancel download! See server logs for more info.`);
    });
  }

  retryFailedDownload(download: Download, event: MouseEvent): void {
    event.stopPropagation();
    if (!download || !download.uid) return;

    const failed = () => this.postsService.openSnackBar($localize`Failed to restart download! See server logs for more info.`);
    this.postsService.restartDownload(download.uid).subscribe(res => {
      if (!res || !res['success']) {
        failed();
        return;
      }
      this.failed_downloads = this.failed_downloads.filter(failed_download => failed_download.uid !== download.uid);
      // Straight into the list rather than at the next idle poll, ten seconds away.
      this.startActiveDownloadsPolling();
    }, failed);
  }

  stopChecking(sub: Subscription, event: MouseEvent): void {
    event.stopPropagation();
    void this.subscriptionActions.cancelCheck(sub);
  }

  checkProgress(sub: Subscription): string {
    return checkProgressText(sub);
  }

  get check_count(): number {
    return this.running_checks.length + this.waiting_checks.length;
  }

  get waitingCheckNames(): string {
    return this.waiting_checks.map(sub => sub.name || sub.url).join(', ');
  }

  // With nothing to say about downloads, the menu is only about the checks.
  get showsDownloadsInMenu(): boolean {
    return this.check_count === 0 || this.active_download_count > 0 || this.finished_download_count > 0 || this.failed_downloads.length > 0;
  }

  canOpenDownloadsPage(): boolean {
    return this.enableDownloadsManager && this.postsService.hasPermission('downloads_manager') && !this.postsService.viewed_library;
  }

  shouldShowActiveDownloadsIndicator(): boolean {
    return this.active_download_count > 0
      || this.pending_outcome_lookups > 0
      || this.failed_downloads.length > 0
      || this.show_completion
      || this.check_count > 0
      || this.active_downloads_menu_open;
  }

  /**
   * How far the downloads under way have got, all together: the average of their percentages,
   * with one that has not started on its file yet counted at 0. Null when none of them has a
   * percentage to give, which the ring shows by spinning.
   */
  get overallDownloadPercent(): number | null {
    const percents = this.active_downloads.map(download => this.getActiveDownloadProgressValue(download));
    if (percents.every(percent => percent === null)) return null;
    return percents.reduce((total, percent) => total + (percent ?? 0), 0) / percents.length;
  }

  get downloadRingPercent(): number | null {
    return this.active_download_count > 0 ? this.overallDownloadPercent : this.last_overall_percent;
  }

  get downloadRingState(): DownloadRingState {
    if (this.active_download_count > 0 || this.pending_outcome_lookups > 0) return 'active';
    if (this.failed_downloads.length > 0) return 'failed';
    // Finished downloads get their moment, then the ring goes back to the checks still going.
    if (this.check_count > 0 && !this.show_completion) return 'checking';
    if (this.finished_download_count > 0) return 'complete';
    return 'idle';
  }

  get downloadRingCount(): number {
    return this.downloadRingState === 'checking' ? this.check_count : this.active_download_count;
  }

  // Everything going on behind the ring, which itself has room for one of the two.
  get downloadsIndicatorLabel(): string {
    const checks_label = $localize`:Toolbar downloads ring, how many subscriptions are being checked or waiting to be:Checking subscriptions: ${this.check_count}:count:`;
    if (this.downloadRingState === 'checking') return checks_label;
    return this.check_count > 0 ? `${this.downloadsLabel}. ${checks_label}` : this.downloadsLabel;
  }

  private get downloadsLabel(): string {
    const failed_label = $localize`:Toolbar downloads ring, how many downloads failed:Failed downloads: ${this.failed_downloads.length}:count:`;
    switch (this.downloadRingState) {
      case 'failed':
        return failed_label;
      case 'complete':
        return $localize`:Toolbar downloads ring once every download has finished:Downloads finished`;
      case 'idle':
        return $localize`:Navigation menu Downloads Page title:Downloads`;
    }

    const count = Math.max(1, this.active_download_count);
    const percent = this.downloadRingPercent;
    const progress_label = percent === null
      ? $localize`:Toolbar downloads ring before any download has a percentage:Downloads in progress: ${count}:count:`
      : $localize`:Toolbar downloads ring, how many downloads and how far they have got together:Downloads in progress: ${count}:count:, ${Math.floor(percent)}:percent:% done`;
    return this.failed_downloads.length > 0 ? `${progress_label}. ${failed_label}` : progress_label;
  }

  // What is being downloaded, at a glance: a playlist, a song or a video.
  downloadTypeIcon(download: Download): string {
    if (this.hasPlaylistItemProgress(download)) return 'playlist_play';
    return download?.type === 'audio' ? 'music_note' : 'movie';
  }

  getActiveDownloadDetail(download: Download): string {
    const progress = isWaitingToRetry(download)
      ? $localize`:Status of a download set to be tried again later:Waiting to retry`
      : this.shouldShowActiveDownloadPercent(download)
        ? `${this.getActiveDownloadPercent(download)}%`
        : this.getActiveDownloadStepLabel(download);
    return download?.sub_name ? `${download.sub_name} · ${progress}` : progress;
  }

  hasPlaylistItemProgress(download: Download): boolean {
    const playlist_item_progress = (download as DownloadWithPlaylistProgress)?.playlist_item_progress;
    return Array.isArray(playlist_item_progress) && playlist_item_progress.length > 1;
  }

  openPlaylistProgress(download: Download, event: MouseEvent): void {
    event.stopPropagation();
    if (!this.hasPlaylistItemProgress(download)) return;

    if (this.playlist_progress_dialog_ref && this.dialog.openDialogs.includes(this.playlist_progress_dialog_ref)) {
      this.playlist_progress_dialog_ref.close();
    }

    const dialog_ref = this.dialog.open(PlaylistDownloadProgressDialogComponent, {
      width: '720px',
      maxWidth: '95vw',
      data: {download: download as DownloadWithPlaylistProgress}
    });
    this.playlist_progress_dialog_ref = dialog_ref;
    this.playlist_progress_dialog_key = this.getPlaylistProgressDialogKey(download);

    dialog_ref.afterClosed().pipe(take(1)).subscribe(() => {
      if (this.playlist_progress_dialog_ref === dialog_ref) {
        this.playlist_progress_dialog_ref = null;
        this.playlist_progress_dialog_key = null;
      }
    });
  }

  shouldShowActiveDownloadPercent(download: Download): boolean {
    if (!download || download.error || download.finished || download.paused) return false;
    return this.parseNumericPercent(download.percent_complete) !== null;
  }

  // Whole percent, like the ring: a row creeping by hundredths is noise.
  getActiveDownloadPercent(download: Download): string | null {
    const progress = this.getActiveDownloadProgressValue(download);
    return progress === null ? null : `${Math.floor(progress)}`;
  }

  getActiveDownloadProgressValue(download: Download): number | null {
    const numeric_percent = this.parseNumericPercent(download ? download.percent_complete : null);
    if (numeric_percent === null) return null;
    return Math.max(0, Math.min(100, numeric_percent));
  }

  getActiveDownloadStepLabel(download: Download): string {
    const step_index = Number(download && download.step_index);
    return this.ACTIVE_DOWNLOAD_STEP_LABELS[step_index] || $localize`Downloading file`;
  }

  private startPolling(): void {
    this.startActiveDownloadsPolling();
    this.refreshSubscriptionChecks();
  }

  // The same test as for listing downloads, with the permission checks take.
  private canListSubscriptionChecks(): boolean {
    const config = this.postsService.config;
    if (!config?.Subscriptions?.allow_subscriptions) return false;
    if (!config.Advanced?.multi_user_mode) return true;
    return this.postsService.isLoggedIn && this.postsService.hasPermission('subscriptions');
  }

  private refreshSubscriptionChecks(): void {
    this.stopPollingSubscriptionChecks();
    if (!this.canListSubscriptionChecks()) {
      this.setSubscriptionChecks([]);
      this.scheduleNextSubscriptionChecksPoll();
      return;
    }

    this.subscription_checks_request = this.postsService.getSubscriptionChecks().subscribe(res => {
      this.setSubscriptionChecks(res?.subscriptions ?? []);
      this.scheduleNextSubscriptionChecksPoll();
    }, () => {
      this.setSubscriptionChecks([]);
      this.scheduleNextSubscriptionChecksPoll();
    });
  }

  private setSubscriptionChecks(checks: Subscription[]): void {
    const were_idle = this.check_count === 0;
    this.waiting_checks = checks.filter(sub => sub.refresh_status?.phase === 'waiting');
    this.running_checks = checks.filter(sub => sub.refresh_status?.phase !== 'waiting');
    // What a check finds is queued as it goes, so the queue is watched as closely while one runs.
    if (were_idle && this.check_count > 0) this.startActiveDownloadsPolling();
    this.resetDownloadBatchIfIdle();
  }

  private scheduleNextSubscriptionChecksPoll(): void {
    this.subscription_checks_poll_timeout_id = window.setTimeout(() => {
      this.subscription_checks_poll_timeout_id = null;
      this.refreshSubscriptionChecks();
    }, this.check_count > 0 ? this.ACTIVE_DOWNLOADS_POLL_INTERVAL_MS : this.IDLE_ACTIVE_DOWNLOADS_POLL_INTERVAL_MS);
  }

  // An answer still on its way is dropped too, or it could land on top of a newer one.
  private stopPollingSubscriptionChecks(): void {
    this.subscription_checks_request?.unsubscribe();
    this.subscription_checks_request = null;
    clearTimeout(this.subscription_checks_poll_timeout_id);
    this.subscription_checks_poll_timeout_id = null;
  }

  private startActiveDownloadsPolling(): void {
    this.clearActiveDownloadsPollTimer();
    this.refreshActiveDownloads();
  }

  /**
   * Listing downloads takes the downloads_manager permission, which an account made by
   * registering does not have. The poll used to ask anyway and was refused every ten seconds for
   * as long as the page stayed open, so an account that cannot list them is treated like nobody
   * being logged in: nothing is asked, and the poll idles until someone who can logs in.
   */
  private canListDownloads(): boolean {
    if (!this.postsService.config?.Advanced?.multi_user_mode) return true;
    return this.postsService.isLoggedIn && this.postsService.hasPermission('downloads_manager');
  }

  private refreshActiveDownloads(): void {
    if (!this.canListDownloads()) {
      this.previous_download_states.clear();
      this.setActiveDownloads([]);
      this.resetDownloadBatchIfIdle();
      this.scheduleNextActiveDownloadsPoll(this.IDLE_ACTIVE_DOWNLOADS_POLL_INTERVAL_MS);
      return;
    }

    this.postsService.getCurrentDownloads(null, true).subscribe(res => {
      const downloads = Array.isArray(res && res['downloads']) ? res['downloads'] : [];
      const ended = this.detectEndedDownloads(downloads);
      const active_downloads = downloads
        .filter(download => this.isActiveDownload(download))
        .sort((download1, download2) => Number(download2.timestamp_start) - Number(download1.timestamp_start));

      this.handleEndedDownloads(ended.uids, ended.playlist_ended);
      this.setActiveDownloads(active_downloads);
      // After the list, so an answer that comes at once sees what is still downloading; and
      // before letting the ring go, so it waits for the answer.
      this.lookUpEndedDownloads(ended.uids);
      this.resetDownloadBatchIfIdle();
      const next_poll_delay = active_downloads.length > 0 || this.check_count > 0
        ? this.ACTIVE_DOWNLOADS_POLL_INTERVAL_MS
        : this.IDLE_ACTIVE_DOWNLOADS_POLL_INTERVAL_MS;
      this.scheduleNextActiveDownloadsPoll(next_poll_delay);
    }, () => {
      this.scheduleNextActiveDownloadsPoll(this.IDLE_ACTIVE_DOWNLOADS_POLL_INTERVAL_MS);
    });
  }

  private scheduleNextActiveDownloadsPoll(delay_ms: number): void {
    this.clearActiveDownloadsPollTimer();
    this.active_downloads_poll_timeout_id = window.setTimeout(() => {
      this.active_downloads_poll_timeout_id = null;
      this.refreshActiveDownloads();
    }, delay_ms);
  }

  private clearActiveDownloadsPollTimer(): void {
    if (!this.active_downloads_poll_timeout_id) {
      return;
    }
    clearTimeout(this.active_downloads_poll_timeout_id);
    this.active_downloads_poll_timeout_id = null;
  }

  private setActiveDownloads(active_downloads: Download[]): void {
    this.active_downloads = active_downloads;
    this.active_download_count = active_downloads.length;
    this.refreshOpenPlaylistProgressDialog();

    if (this.active_download_count > 0) {
      this.last_overall_percent = this.overallDownloadPercent;
      this.hideCompletion();
    }

    this.active_downloads_initialized = true;
  }

  /**
   * The queue only lists what is unfinished, so a download that leaves it has finished, failed
   * or been cancelled, and only asking for it again says which. A failure stays on the ring
   * until the menu has shown it; a cancel, which was asked for, is neither.
   */
  private lookUpEndedDownloads(uids: string[]): void {
    if (uids.length === 0) return;

    this.pending_outcome_lookups++;
    this.postsService.getCurrentDownloads(uids).subscribe(res => {
      this.recordEndedDownloads(uids, Array.isArray(res && res['downloads']) ? res['downloads'] : []);
    }, () => {
      this.recordEndedDownloads(uids, []);
    });
  }

  private recordEndedDownloads(uids: string[], found: Download[]): void {
    this.pending_outcome_lookups = Math.max(0, this.pending_outcome_lookups - 1);

    const found_by_uid = new Map(found.filter(download => download && download.uid).map(download => [download.uid, download]));
    const failed: Download[] = [];
    for (const uid of uids) {
      const download = found_by_uid.get(uid);
      if (!download) {
        // Gone from the queue already, which is mostly a finished download being cleared.
        this.finished_download_count++;
      } else if (this.isFailedDownload(download)) {
        failed.push(download);
      } else if (!this.isCancelledDownload(download)) {
        this.finished_download_count++;
      }
    }
    if (failed.length > 0) {
      this.failed_downloads = [...failed, ...this.failed_downloads].slice(0, this.MAX_FAILED_DOWNLOADS_SHOWN);
    }

    this.refreshNotificationsSoon();
    if (this.active_download_count === 0 && this.pending_outcome_lookups === 0
        && this.failed_downloads.length === 0 && this.finished_download_count > 0) {
      this.showCompletionTemporarily();
    }
    this.resetDownloadBatchIfIdle();
  }

  // The same test the downloads page makes.
  private isFailedDownload(download: Download): boolean {
    return !!download && !!download.error && !this.isCancelledDownload(download);
  }

  private isCancelledDownload(download: Download): boolean {
    return !!download && (!!download.cancelled || download.error_type === 'cancelled');
  }

  // Once the ring is gone, what it said about the last batch goes with it.
  private resetDownloadBatchIfIdle(): void {
    if (this.shouldShowActiveDownloadsIndicator()) return;
    this.finished_download_count = 0;
    this.last_overall_percent = null;
  }

  // The bell only asks when it is opened or something is watched, so it would not hear of a
  // download that just finished or failed until then.
  private refreshNotificationsSoon(): void {
    if (!this.postsService.config?.Extra?.enable_notifications) return;

    this.postsService.notifications_changed.next();
    this.clearNotificationsRefreshTimer();
    this.notifications_refresh_timeout_id = window.setTimeout(() => {
      this.notifications_refresh_timeout_id = null;
      this.postsService.notifications_changed.next();
    }, this.NOTIFICATIONS_SETTLE_MS);
  }

  private clearNotificationsRefreshTimer(): void {
    if (this.notifications_refresh_timeout_id) {
      clearTimeout(this.notifications_refresh_timeout_id);
      this.notifications_refresh_timeout_id = null;
    }
  }

  private isActiveDownload(download: Download): boolean {
    if (!download) return false;
    return !download.finished && !download.paused && !download.error && !download.cancelled;
  }

  private refreshDuplicateSummary(): void {
    if (!this.canViewDuplicates) {
      this.hasDuplicateGroups = false;
      return;
    }

    const multi_user_mode_enabled = !!this.postsService.config?.Advanced?.multi_user_mode;
    if (multi_user_mode_enabled && !this.postsService.isLoggedIn) {
      this.hasDuplicateGroups = false;
      return;
    }

    this.postsService.getDuplicateSummary().subscribe(res => {
      this.hasDuplicateGroups = !!(res && res.has_duplicates);
    }, () => {
      this.hasDuplicateGroups = false;
    });
  }

  private showCompletionTemporarily(): void {
    this.show_completion = true;
    this.clearCompletionTimer();
    this.active_downloads_completion_timeout_id = window.setTimeout(() => {
      this.active_downloads_completion_timeout_id = null;
      this.show_completion = false;
      this.resetDownloadBatchIfIdle();
    }, this.ACTIVE_DOWNLOADS_COMPLETION_MS);
  }

  private hideCompletion(): void {
    this.show_completion = false;
    this.clearCompletionTimer();
  }

  private clearCompletionTimer(): void {
    if (this.active_downloads_completion_timeout_id) {
      clearTimeout(this.active_downloads_completion_timeout_id);
      this.active_downloads_completion_timeout_id = null;
    }
  }

  private handleEndedDownloads(ended_uids: string[], playlist_ended = false): void {
    if (ended_uids.length === 0) return;

    this.postsService.files_changed.next(true);
    if (playlist_ended) {
      this.postsService.playlists_changed.next(true);
    }
  }

  private isPlaylistCompletion(download: Download): boolean {
    const file_uids = Array.isArray(download && download['file_uids']) ? download['file_uids'] : [];
    if (file_uids.length > 1) return true;

    const container = download && download['container'];
    return !!(container && typeof container === 'object' && container['id']);
  }

  private detectEndedDownloads(downloads: Download[]): {uids: string[], playlist_ended: boolean} {
    const current_download_states = new Map<string, {finished: boolean, errored: boolean, is_playlist: boolean}>();
    const uids: string[] = [];
    let playlist_ended = false;

    for (const download of downloads) {
      if (!download || !download.uid) continue;
      current_download_states.set(download.uid, {
        finished: !!download.finished,
        errored: !!download.error,
        is_playlist: this.isPlaylistCompletion(download)
      });
    }

    if (this.active_downloads_initialized) {
      for (const [uid, prev_state] of this.previous_download_states) {
        if (!prev_state.finished && !current_download_states.has(uid)) {
          uids.push(uid);
          if (prev_state.is_playlist) playlist_ended = true;
        }
      }
    }

    this.previous_download_states = current_download_states;
    return {uids, playlist_ended};
  }

  private refreshOpenPlaylistProgressDialog(): void {
    if (!this.playlist_progress_dialog_ref || !this.playlist_progress_dialog_key) return;
    if (!this.dialog.openDialogs.includes(this.playlist_progress_dialog_ref)) {
      this.playlist_progress_dialog_ref = null;
      this.playlist_progress_dialog_key = null;
      return;
    }

    const matching_download = this.active_downloads.find(download => this.getPlaylistProgressDialogKey(download) === this.playlist_progress_dialog_key);
    if (!matching_download) return;
    this.playlist_progress_dialog_ref.componentInstance.updateDownload(matching_download as DownloadWithPlaylistProgress);
  }

  private getPlaylistProgressDialogKey(download: Download): string | null {
    if (!download || !download.uid) return null;
    return download.uid;
  }

  private parseNumericPercent(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const numeric_value = Number(value);
    if (!Number.isFinite(numeric_value)) return null;
    return numeric_value;
  }

}

interface PlaylistDownloadProgressItem {
  index: number,
  id?: string | null,
  title: string,
  expected_file_size: number,
  downloaded_size: number,
  percent_complete: number,
  status: string,
  progress_path_index?: number
}

interface DownloadWithPlaylistProgress extends Download {
  playlist_item_progress?: PlaylistDownloadProgressItem[] | null
}
