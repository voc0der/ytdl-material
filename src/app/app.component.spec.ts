import { NavigationEnd, NavigationStart } from '@angular/router';
import { AppComponent } from './app.component';
import { of, Subject, throwError } from 'rxjs';
import { Download, Subscription } from 'api-types';
import { THEMES_CONFIG } from '../themes';
import { AboutDialogComponent } from './dialogs/about-dialog/about-dialog.component';
import { UserProfileDialogComponent } from './dialogs/user-profile-dialog/user-profile-dialog.component';
import { ArchiveViewerComponent } from './components/archive-viewer/archive-viewer.component';
import { SharedLinksComponent } from './components/shared-links/shared-links.component';

// The Watch later link has tests of its own in app.component.menu.spec.ts.
const watch_later_stub = {refresh: () => undefined, count: () => 0};

describe('AppComponent', () => {
  let component: AppComponent;
  let posts_service_mock: any;
  let dialog_mock: any;
  let files_changed_subject: Subject<boolean>;
  let playlists_changed_subject: Subject<boolean>;

  const createDownload = (overrides: Partial<Download>): Download => ({
    uid: 'download-1',
    running: true,
    finished: false,
    paused: false,
    finished_step: false,
    url: 'https://example.com/video',
    type: 'video',
    title: 'Example Video',
    step_index: 2,
    percent_complete: 42.5,
    timestamp_start: 1000,
    ...overrides
  });

  beforeEach(() => {
    files_changed_subject = new Subject<boolean>();
    playlists_changed_subject = new Subject<boolean>();
    posts_service_mock = {
      config_reloaded: of(false),
      files_changed: files_changed_subject, subscription_checks_changed: new Subject<void>(),
      playlists_changed: playlists_changed_subject,
      open_create_default_admin_dialog: of(false),
      service_initialized: of(true),
      initialized: true,
      config: { Advanced: { multi_user_mode: false } },
      isLoggedIn: true,
      hasPermission: () => true,
      getCurrentDownloads: () => of({ downloads: [] }),
      pauseDownload: () => of({ success: true }),
      cancelDownload: () => of({ success: true }),
      openSnackBar: () => { },
      reloadSubscriptions: () => { },
      reloadCategories: () => { },
      getVersionInfo: () => of({ version_info: {} }),
      setTheme: () => { },
      theme: { key: 'default', css_label: 'light-theme', background_color: '#fff' }
    };
    const snack_bar_mock: any = {};
    dialog_mock = { open: () => ({ afterClosed: () => of(null) }), openDialogs: [] };
    const router_mock: any = { events: of(), navigate: () => { }, navigateByUrl: () => { }, url: '/' };
    const overlay_container_mock: any = { getContainerElement: () => ({ classList: { remove: () => { }, add: () => { } } }) };
    const element_ref_mock: any = { nativeElement: { ownerDocument: { body: { style: {} } } } };

    component = new AppComponent(posts_service_mock, snack_bar_mock, dialog_mock, router_mock, overlay_container_mock, element_ref_mock, { artworkURL: () => null } as any, watch_later_stub as any);
  });

  it('should create component instance', () => {
    expect(component).toBeTruthy();
  });

  // In multi-user mode the login page is shown with nobody logged in. Asking for what belongs to
  // a user then only earned a 401 apiece; logging in reloads the config, which asks again.
  describe('loading the config', () => {
    beforeEach(() => {
      vi.spyOn(component, 'setTheme').mockImplementation(() => { });
      posts_service_mock.config = {
        Advanced: { multi_user_mode: true },
        Extra: { title_top: 'ytdl-material', enable_downloads_manager: true, file_manager_enabled: true },
        Subscriptions: { allow_subscriptions: true },
        Themes: { default_theme: 'default', allow_theme_change: true }
      };
      posts_service_mock.reloadSubscriptions = vi.fn().mockName('reloadSubscriptions');
      posts_service_mock.reloadCategories = vi.fn().mockName('reloadCategories');
      posts_service_mock.getDuplicateSummary = () => of({ has_duplicates: false });
    });

    it('asks for no subscriptions or categories before anybody logs in', () => {
      posts_service_mock.hasSession = () => false;

      component.loadConfig();

      expect(posts_service_mock.reloadSubscriptions).not.toHaveBeenCalled();
      expect(posts_service_mock.reloadCategories).not.toHaveBeenCalled();
    });

    it('asks for them once somebody has', () => {
      posts_service_mock.hasSession = () => true;

      component.loadConfig();

      expect(posts_service_mock.reloadSubscriptions).toHaveBeenCalled();
      expect(posts_service_mock.reloadCategories).toHaveBeenCalled();
    });
  });

  it('filters out paused, finished, cancelled and errored downloads', () => {
    posts_service_mock.getCurrentDownloads = () => of({
      downloads: [
        createDownload({ uid: 'active-1', timestamp_start: 1000 }),
        createDownload({ uid: 'paused-1', paused: true, timestamp_start: 2000 }),
        createDownload({ uid: 'finished-1', finished: true, timestamp_start: 3000 }),
        createDownload({ uid: 'cancelled-1', cancelled: true, timestamp_start: 4000 }),
        createDownload({ uid: 'error-1', error: 'failed', timestamp_start: 5000 }),
        createDownload({ uid: 'active-2', timestamp_start: 6000 })
      ]
    });

    (component as any).refreshActiveDownloads();

    expect(component.active_download_count).toBe(2);
    expect(component.active_downloads.map(download => download.uid)).toEqual(['active-2', 'active-1']);
  });

  it('requests only unfinished downloads for active download polling', () => {
    posts_service_mock.getCurrentDownloads = vi.fn().mockName('getCurrentDownloads').mockReturnValue(of({ downloads: [] }));

    (component as any).refreshActiveDownloads();

    expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledWith(null, true);
  });

  describe('in multi-user mode', () => {
    beforeEach(() => {
      posts_service_mock.config = { Advanced: { multi_user_mode: true } };
      posts_service_mock.getCurrentDownloads = vi.fn().mockName('getCurrentDownloads').mockReturnValue(of({ downloads: [] }));
    });

    it('polls downloads for an account that may list them', () => {
      posts_service_mock.hasPermission = vi.fn().mockReturnValue(true);

      (component as any).refreshActiveDownloads();

      expect(posts_service_mock.hasPermission).toHaveBeenCalledWith('downloads_manager');
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalled();
    });

    it('asks nothing for an account without downloads_manager, which would be refused every poll', () => {
      posts_service_mock.hasPermission = vi.fn().mockReturnValue(false);
      const schedule_spy = vi.spyOn(component as any, 'scheduleNextActiveDownloadsPoll').mockReturnValue(undefined);

      (component as any).refreshActiveDownloads();

      expect(posts_service_mock.getCurrentDownloads).not.toHaveBeenCalled();
      expect(component.active_download_count).toBe(0);
      // Still ticking, without a request, so an account that can list them is picked up after a
      // log out and log in.
      expect(schedule_spy).toHaveBeenCalled();
    });

    it('asks nothing while nobody is logged in', () => {
      posts_service_mock.isLoggedIn = false;
      vi.spyOn(component as any, 'scheduleNextActiveDownloadsPoll').mockReturnValue(undefined);

      (component as any).refreshActiveDownloads();

      expect(posts_service_mock.getCurrentDownloads).not.toHaveBeenCalled();
    });
  });

  // The poll lists only unfinished downloads; a second request, for the ones that left it,
  // says how each ended. Answers both from one list of what the server holds.
  function serveDownloads(...downloads: Download[]): void {
    posts_service_mock.getCurrentDownloads = vi.fn((uids: string[] | null, only_unfinished = false) => of({
      downloads: downloads.filter(download => (uids ? uids.includes(download.uid) : true)
        && (!only_unfinished || !download.finished))
    }));
  }

  function poll(): void {
    (component as any).refreshActiveDownloads();
  }

  describe('the downloads ring', () => {
    beforeEach(() => vi.useFakeTimers());

    afterEach(() => {
      component.ngOnDestroy();
      vi.useRealTimers();
    });

    it('shows the average of the downloads under way, as in 50% and 60% making 55%', () => {
      serveDownloads(createDownload({ uid: 'a', percent_complete: 50 }), createDownload({ uid: 'b', percent_complete: 60 }));
      poll();

      expect(component.shouldShowActiveDownloadsIndicator()).toBe(true);
      expect(component.downloadRingState).toBe('active');
      expect(component.overallDownloadPercent).toBe(55);
      expect(component.downloadsIndicatorLabel).toBe('Downloads in progress: 2, 55% done');
    });

    it('counts a download that has no percentage yet as not started, and spins while none has one', () => {
      serveDownloads(createDownload({ uid: 'a', percent_complete: 50 }), createDownload({ uid: 'b', step_index: 1, percent_complete: null }));
      poll();
      expect(component.overallDownloadPercent).toBe(25);

      serveDownloads(createDownload({ uid: 'b', step_index: 1, percent_complete: null }));
      poll();
      expect(component.overallDownloadPercent).toBeNull();
      expect(component.downloadsIndicatorLabel).toBe('Downloads in progress: 1');
    });

    it('turns into a check once everything has finished, then goes', () => {
      serveDownloads(createDownload({ uid: 'a', percent_complete: 97 }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true, percent_complete: 100 }));
      poll();

      expect(component.downloadRingState).toBe('complete');
      expect(component.finished_download_count).toBe(1);
      expect(component.downloadsIndicatorLabel).toBe('Downloads finished');
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(true);

      vi.advanceTimersByTime(2499);
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(false);
      expect(component.finished_download_count).toBe(0);
    });

    it('holds its last reading while it looks up how the last download ended', () => {
      const lookup = new Subject<any>();
      serveDownloads(createDownload({ uid: 'a', percent_complete: 97 }));
      poll();
      posts_service_mock.getCurrentDownloads = vi.fn((uids: string[] | null) => uids ? lookup : of({ downloads: [] }));
      poll();

      expect(component.active_download_count).toBe(0);
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(true);
      expect(component.downloadRingState).toBe('active');
      expect(component.downloadRingPercent).toBe(97);

      lookup.next({ downloads: [createDownload({ uid: 'a', finished: true })] });
      expect(component.downloadRingState).toBe('complete');
    });

    it('turns red for a failure and stays that way until the menu has shown it', () => {
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true, error: 'HTTP Error 403: Forbidden' }));
      poll();

      expect(component.downloadRingState).toBe('failed');
      expect(component.failed_downloads.map(download => download.uid)).toEqual(['a']);
      expect(component.downloadsIndicatorLabel).toBe('Failed downloads: 1');

      vi.advanceTimersByTime(60000);
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(true);

      component.activeDownloadsMenuOpened();
      expect(component.failed_downloads).toHaveLength(1);
      component.activeDownloadsMenuClosed();
      expect(component.failed_downloads).toEqual([]);
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(false);
    });

    it('marks a failure while the rest carry on, and does not call the batch finished after it', () => {
      serveDownloads(createDownload({ uid: 'a' }), createDownload({ uid: 'b', percent_complete: 40 }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true, error: 'Gone' }), createDownload({ uid: 'b', percent_complete: 40 }));
      poll();

      expect(component.downloadRingState).toBe('active');
      expect(component.failed_downloads).toHaveLength(1);
      expect(component.downloadsIndicatorLabel).toBe('Downloads in progress: 1, 40% done. Failed downloads: 1');

      serveDownloads(createDownload({ uid: 'a', finished: true, error: 'Gone' }), createDownload({ uid: 'b', finished: true }));
      poll();
      expect(component.downloadRingState).toBe('failed');
      expect(component.finished_download_count).toBe(1);
      expect(component.show_completion).toBe(false);
    });

    it.each([
      ['flagged cancelled', { cancelled: true, error: 'Cancelled', error_type: 'cancelled' }],
      ['filed as a cancel', { error: 'Cancelled', error_type: 'cancelled' }]
    ])('treats a download %s as neither finished nor failed', (unused, state) => {
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true, ...state }));
      poll();

      expect(component.failed_downloads).toEqual([]);
      expect(component.finished_download_count).toBe(0);
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(false);
    });

    it('counts a download already cleared from the queue as finished, as does a lookup that fails', () => {
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads();
      poll();
      expect(component.downloadRingState).toBe('complete');

      vi.advanceTimersByTime(2500);
      serveDownloads(createDownload({ uid: 'b' }));
      poll();
      posts_service_mock.getCurrentDownloads = vi.fn((uids: string[] | null) => uids ? throwError(() => new Error('offline')) : of({ downloads: [] }));
      poll();
      expect(component.downloadRingState).toBe('complete');
    });

    it('takes the check away as soon as another download starts', () => {
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true }));
      poll();
      expect(component.show_completion).toBe(true);

      serveDownloads(createDownload({ uid: 'a', finished: true }), createDownload({ uid: 'b', percent_complete: 10 }));
      poll();
      expect(component.show_completion).toBe(false);
      expect(component.downloadRingState).toBe('active');
    });

    it('stays while its menu is open, whatever happens to the downloads, and goes once it closes', () => {
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      component.activeDownloadsMenuOpened();
      serveDownloads(createDownload({ uid: 'a', finished: true }));
      poll();
      vi.advanceTimersByTime(10000);

      expect(component.shouldShowActiveDownloadsIndicator()).toBe(true);
      expect(component.downloadRingState).toBe('complete');
      component.activeDownloadsMenuClosed();
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(false);
    });

    it('shows a menu left open on nothing as idle', () => {
      component.activeDownloadsMenuOpened();
      expect(component.downloadRingState).toBe('idle');
      expect(component.downloadsIndicatorLabel).toBe('Downloads');
    });

    it('keeps the ten most recent failures', () => {
      const uids = Array.from({ length: 12 }, (unused, index) => `failed-${index}`);
      serveDownloads(...uids.map(uid => createDownload({ uid })));
      poll();
      serveDownloads(...uids.map(uid => createDownload({ uid, finished: true, error: 'Gone' })));
      poll();
      expect(component.failed_downloads).toHaveLength(10);
    });

    it('asks the bell to look again when a download ends, and once more a moment later', () => {
      posts_service_mock.config = { Advanced: { multi_user_mode: false }, Extra: { enable_notifications: true } };
      posts_service_mock.notifications_changed = { next: vi.fn() };
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true }));
      poll();

      expect(posts_service_mock.notifications_changed.next).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5000);
      expect(posts_service_mock.notifications_changed.next).toHaveBeenCalledTimes(2);
    });

    it('leaves the bell alone when notifications are off', () => {
      posts_service_mock.notifications_changed = { next: vi.fn() };
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true }));
      poll();
      vi.advanceTimersByTime(5000);
      expect(posts_service_mock.notifications_changed.next).not.toHaveBeenCalled();
    });

    it('restarts a failed download from the menu and lists it again straight away', () => {
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true, error: 'Gone' }));
      poll();
      posts_service_mock.restartDownload = vi.fn().mockReturnValue(of({ success: true, new_download_uid: 'a2' }));
      serveDownloads(createDownload({ uid: 'a2', percent_complete: 5 }));
      const event = { stopPropagation: vi.fn() } as any;

      component.retryFailedDownload(component.failed_downloads[0], event);

      expect(event.stopPropagation).toHaveBeenCalled();
      expect(posts_service_mock.restartDownload).toHaveBeenCalledWith('a');
      expect(component.failed_downloads).toEqual([]);
      expect(component.active_downloads.map(download => download.uid)).toEqual(['a2']);
    });

    it.each(['refused', 'offline'])('keeps a failure listed when restarting it is %s', failure => {
      serveDownloads(createDownload({ uid: 'a' }));
      poll();
      serveDownloads(createDownload({ uid: 'a', finished: true, error: 'Gone' }));
      poll();
      posts_service_mock.restartDownload = vi.fn().mockReturnValue(failure === 'refused'
        ? of({ success: false }) : throwError(() => new Error('offline')));
      posts_service_mock.openSnackBar = vi.fn();

      component.retryFailedDownload(component.failed_downloads[0], { stopPropagation: vi.fn() } as any);
      component.retryFailedDownload(null, { stopPropagation: vi.fn() } as any);

      expect(posts_service_mock.restartDownload).toHaveBeenCalledTimes(1);
      expect(posts_service_mock.openSnackBar).toHaveBeenCalledWith('Failed to restart download! See server logs for more info.');
      expect(component.failed_downloads).toHaveLength(1);
    });
  });

  it.each([
    [{ type: 'video' }, 'movie'],
    [{ type: 'audio' }, 'music_note'],
    [{ type: 'video', playlist_item_progress: [{ index: 1 }, { index: 2 }] }, 'playlist_play']
  ])('marks each row with what it is downloading (%s)', (fields, icon) => {
    expect(component.downloadTypeIcon(createDownload(fields as any))).toBe(icon);
  });

  it('says how far a row has got, or what it is doing, after its subscription', () => {
    expect(component.getActiveDownloadDetail(createDownload({ percent_complete: 42.9 }))).toBe('42%');
    expect(component.getActiveDownloadDetail(createDownload({ percent_complete: null, step_index: 1 }))).toBe('Getting info');
    expect(component.getActiveDownloadDetail(createDownload({ percent_complete: 7, sub_name: 'Channel' }))).toBe('Channel · 7%');
    expect(component.getActiveDownloadDetail(createDownload({ percent_complete: 40, running: false, retry_at: Date.now() + 60 * 1000,
      sub_name: 'Channel' }))).toBe('Channel · Waiting to retry');
  });

  it('emits file refresh when a download disappears from the unfinished queue', () => {
    const files_changed_spy = vi.spyOn(files_changed_subject, 'next');
    (component as any).active_downloads_initialized = true;
    (component as any).previous_download_states = new Map([
      ['download-1', { finished: false, errored: false, is_playlist: false }]
    ]);
    posts_service_mock.getCurrentDownloads = () => of({ downloads: [] });

    (component as any).refreshActiveDownloads();

    expect(files_changed_spy).toHaveBeenCalledWith(true);
  });

  it('emits playlist refresh when a playlist download disappears from the unfinished queue', () => {
    const files_changed_spy = vi.spyOn(files_changed_subject, 'next');
    const playlists_changed_spy = vi.spyOn(playlists_changed_subject, 'next');
    (component as any).active_downloads_initialized = true;
    (component as any).previous_download_states = new Map([
      ['download-2', { finished: false, errored: false, is_playlist: true }]
    ]);
    posts_service_mock.getCurrentDownloads = () => of({ downloads: [] });

    (component as any).refreshActiveDownloads();

    expect(files_changed_spy).toHaveBeenCalledWith(true);
    expect(playlists_changed_spy).toHaveBeenCalledWith(true);
  });

  it('detects playlist item progress only when multiple playlist items exist', () => {
    expect(component.hasPlaylistItemProgress(createDownload({
      uid: 'playlist-1',
      playlist_item_progress: [{ index: 1 } as any]
    } as any))).toBe(false);

    expect(component.hasPlaylistItemProgress(createDownload({
      uid: 'playlist-2',
      playlist_item_progress: [{ index: 1 } as any, { index: 2 } as any]
    } as any))).toBe(true);
  });

  it('opens playlist progress dialog from topbar row icon', () => {
    const close_subject = new Subject<void>();
    const dialog_ref_mock: any = {
      afterClosed: () => close_subject.asObservable(),
      componentInstance: { updateDownload: vi.fn().mockName('updateDownload') }
    };
    const open_spy = vi.spyOn(dialog_mock, 'open').mockReturnValue(dialog_ref_mock);
    dialog_mock.openDialogs = [dialog_ref_mock];
    const click_event_mock = { stopPropagation: vi.fn().mockName('stopPropagation') } as any;
    const playlist_download = createDownload({
      uid: 'playlist-3'
    } as any) as any;
    playlist_download.playlist_item_progress = [{ index: 1 }, { index: 2 }];

    component.openPlaylistProgress(playlist_download, click_event_mock);

    expect(click_event_mock.stopPropagation).toHaveBeenCalled();
    expect(open_spy).toHaveBeenCalled();
    expect((component as any).playlist_progress_dialog_ref).toBe(dialog_ref_mock);
  });

  it('forgets a playlist progress dialog once it closes, unless a newer one took its place', () => {
    const download = { uid: 'playlist-5', playlist_item_progress: [{ index: 1 }, { index: 2 }] } as any;
    const closed = [new Subject<void>(), new Subject<void>()];
    const opened = closed.map(subject => ({ componentInstance: { updateDownload: vi.fn() }, afterClosed: () => subject, close: vi.fn() }));
    dialog_mock.open = vi.fn().mockReturnValueOnce(opened[0]).mockReturnValueOnce(opened[1]);
    dialog_mock.openDialogs = [];
    component.openPlaylistProgress(download, { stopPropagation: vi.fn() } as any);
    component.openPlaylistProgress(download, { stopPropagation: vi.fn() } as any);

    closed[0].next();
    expect((component as any).playlist_progress_dialog_ref).toBe(opened[1]);
    closed[1].next();
    expect((component as any).playlist_progress_dialog_ref).toBeNull();
    expect((component as any).playlist_progress_dialog_key).toBeNull();
  });

  it('refreshes opened playlist progress dialog with latest matching download data', () => {
    const update_download_spy = vi.fn().mockName('updateDownload');
    const dialog_ref_mock: any = {
      componentInstance: { updateDownload: update_download_spy }
    };
    (component as any).playlist_progress_dialog_ref = dialog_ref_mock;
    (component as any).playlist_progress_dialog_key = 'playlist-4';
    dialog_mock.openDialogs = [dialog_ref_mock];
    component.active_downloads = [
      createDownload({ uid: 'playlist-4' } as any) as any
    ];
    (component.active_downloads[0] as any).playlist_item_progress = [{ index: 1 }, { index: 2 }];

    (component as any).refreshOpenPlaylistProgressDialog();

    expect(update_download_spy).toHaveBeenCalledWith(component.active_downloads[0] as any);
  });

  it('pause action calls pauseDownload for the selected download', () => {
    const pause_spy = vi.spyOn(posts_service_mock, 'pauseDownload').mockReturnValue(of({ success: true }));
    const event_mock = { stopPropagation: vi.fn().mockName('stopPropagation') } as any;

    component.pauseActiveDownload(createDownload({ uid: 'active-1' }), event_mock);

    expect(event_mock.stopPropagation).toHaveBeenCalled();
    expect(pause_spy).toHaveBeenCalledWith('active-1');
  });

  it('cancel action calls cancelDownload for the selected download', () => {
    const cancel_spy = vi.spyOn(posts_service_mock, 'cancelDownload').mockReturnValue(of({ success: true }));
    const event_mock = { stopPropagation: vi.fn().mockName('stopPropagation') } as any;

    component.cancelActiveDownload(createDownload({ uid: 'active-1' }), event_mock);

    expect(event_mock.stopPropagation).toHaveBeenCalled();
    expect(cancel_spy).toHaveBeenCalledWith('active-1');
  });

  describe('subscription checks', () => {
    const check = (name: string, phase: 'waiting' | 'collecting' | 'queueing' = 'collecting', status = {}): Subscription => ({
      id: name.toLowerCase(), name, url: `https://example.com/c/${name}`, type: 'video' as any, user_uid: null, isPlaylist: false, videos: [],
      refresh_status: { active: true, phase, discovered_count: 0, ...status }
    });
    const serveChecks = (...checks: Subscription[]) => posts_service_mock.getSubscriptionChecks.mockReturnValue(of({ subscriptions: checks }));

    beforeEach(() => {
      vi.useFakeTimers();
      posts_service_mock.config = { Advanced: { multi_user_mode: false }, Subscriptions: { allow_subscriptions: true } };
      posts_service_mock.getSubscriptionChecks = vi.fn().mockReturnValue(of({ subscriptions: [] }));
      posts_service_mock.getCurrentDownloads = vi.fn().mockReturnValue(of({ downloads: [] }));
    });

    afterEach(() => {
      component.ngOnDestroy();
      vi.useRealTimers();
    });

    it('take over the ring while nothing downloads, counting down as they finish', () => {
      serveChecks(check('One'), check('Two'), check('Three', 'waiting'), check('Four', 'waiting'));
      component.ngOnInit();

      expect(component.shouldShowActiveDownloadsIndicator()).toBe(true);
      expect(component.downloadRingState).toBe('checking');
      expect(component.downloadRingCount).toBe(4);
      expect(component.downloadsIndicatorLabel).toBe('Checking subscriptions: 4');
      expect(component.running_checks.map(sub => sub.name)).toEqual(['One', 'Two']);
      expect(component.waitingCheckNames).toBe('Three, Four');
      expect(component.showsDownloadsInMenu).toBe(false);

      serveChecks(check('Four'));
      vi.advanceTimersByTime(1000);
      expect(component.downloadRingCount).toBe(1);

      serveChecks();
      vi.advanceTimersByTime(1000);
      expect(component.shouldShowActiveDownloadsIndicator()).toBe(false);
    });

    it('leave the ring to the downloads under way, and are still told of', () => {
      posts_service_mock.getCurrentDownloads.mockReturnValue(of({ downloads: [createDownload({ percent_complete: 40 })] }));
      serveChecks(check('One'), check('Two', 'waiting'));
      component.ngOnInit();

      expect(component.downloadRingState).toBe('active');
      expect(component.downloadRingCount).toBe(1);
      expect(component.downloadsIndicatorLabel).toBe('Downloads in progress: 1, 40% done. Checking subscriptions: 2');
      expect(component.showsDownloadsInMenu).toBe(true);
    });

    it('come back to the ring once finished downloads have had their moment', () => {
      posts_service_mock.getCurrentDownloads.mockReturnValueOnce(of({ downloads: [createDownload({})] }));
      serveChecks(check('One'));
      component.ngOnInit();
      component['setActiveDownloads']([]);
      component['recordEndedDownloads'](['download-1'], []);

      expect(component.downloadRingState).toBe('complete');
      vi.advanceTimersByTime(2500);
      expect(component.downloadRingState).toBe('checking');
    });

    it('are watched closely while there are any, and the queue they fill with them', () => {
      component.ngOnInit();
      vi.advanceTimersByTime(9000);
      expect(posts_service_mock.getSubscriptionChecks).toHaveBeenCalledTimes(1);

      // Asked for from another page, so it is looked up at once.
      serveChecks(check('One'));
      posts_service_mock.getCurrentDownloads.mockClear();
      posts_service_mock.subscription_checks_changed.next();
      expect(component.downloadRingState).toBe('checking');
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(3000);
      expect(posts_service_mock.getSubscriptionChecks).toHaveBeenCalledTimes(5);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(4);

      serveChecks();
      vi.advanceTimersByTime(1000);
      posts_service_mock.getSubscriptionChecks.mockClear();
      vi.advanceTimersByTime(9999);
      expect(posts_service_mock.getSubscriptionChecks).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(posts_service_mock.getSubscriptionChecks).toHaveBeenCalledTimes(1);

      component.ngOnDestroy();
      vi.advanceTimersByTime(30000);
      expect(posts_service_mock.getSubscriptionChecks).toHaveBeenCalledTimes(1);
    });

    it('are gone from the ring when the server stops answering, and an answer overtaken by a newer one is dropped', () => {
      const slow = new Subject<any>();
      posts_service_mock.getSubscriptionChecks.mockReturnValueOnce(slow);
      component.ngOnInit();
      serveChecks(check('One'));
      posts_service_mock.subscription_checks_changed.next();
      slow.next({ subscriptions: [] });
      expect(component.check_count).toBe(1);

      posts_service_mock.getSubscriptionChecks.mockReturnValue(throwError(() => new Error('Offline')));
      vi.advanceTimersByTime(1000);
      expect(component.check_count).toBe(0);
    });

    it.each([
      ['subscriptions are turned off', { Advanced: { multi_user_mode: false }, Subscriptions: { allow_subscriptions: false } }, true, true],
      ['nobody is logged in', { Advanced: { multi_user_mode: true }, Subscriptions: { allow_subscriptions: true } }, false, true],
      ['the account has no subscriptions', { Advanced: { multi_user_mode: true }, Subscriptions: { allow_subscriptions: true } }, true, false]
    ])('are not asked for while %s', (unused, config, logged_in, permitted) => {
      Object.assign(posts_service_mock, { config, isLoggedIn: logged_in, hasPermission: (permission: string) => permission !== 'subscriptions' || permitted });
      component.ngOnInit();
      vi.advanceTimersByTime(20000);
      expect(posts_service_mock.getSubscriptionChecks).not.toHaveBeenCalled();
    });

    it('say what each is doing, and stop from their row', () => {
      expect(component.checkProgress(check('One'))).toBe('Checking for new uploads');
      expect(component.checkProgress(check('One', 'collecting', { discovered_count: 12 }))).toBe('12 found so far');
      expect(component.checkProgress(check('One', 'queueing', { discovered_count: 12 }))).toBe('Queueing new downloads');

      const event = { stopPropagation: vi.fn() } as any;
      component.subscriptionActions.cancelCheck = vi.fn().mockResolvedValue(true);
      const sub = check('One');
      component.stopChecking(sub, event);
      expect(event.stopPropagation).toHaveBeenCalledOnce();
      expect(component.subscriptionActions.cancelCheck).toHaveBeenCalledWith(sub);
    });
  });

  describe('download polling lifecycle', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      posts_service_mock.getCurrentDownloads = vi.fn().mockReturnValue(of({downloads: []}));
    });

    afterEach(() => {
      component.ngOnDestroy();
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('waits for initialization, polls active downloads faster, and stops on destroy', () => {
      const initialized = new Subject<boolean>();
      posts_service_mock.initialized = false;
      posts_service_mock.service_initialized = initialized;
      posts_service_mock.getCurrentDownloads
        .mockReturnValueOnce(of({downloads: [createDownload({})]}));
      component.ngOnInit();
      initialized.next(false);
      expect(posts_service_mock.getCurrentDownloads).not.toHaveBeenCalled();
      initialized.next(true);
      initialized.next(true);
      initialized.complete();
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(1);
      expect(component.active_download_count).toBe(1);

      vi.advanceTimersByTime(999);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      // The poll, then the download that left the list asked for by itself.
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(3);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenLastCalledWith(['download-1']);
      expect(component.active_download_count).toBe(0);
      vi.advanceTimersByTime(9999);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(1);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(4);

      component.ngOnDestroy();
      vi.advanceTimersByTime(20000);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(4);
    });

    it('backs off after a request error and resumes polling after recovery', () => {
      posts_service_mock.getCurrentDownloads
        .mockReturnValueOnce(throwError(() => new Error('Offline')))
        .mockReturnValue(of({downloads: [createDownload({})]}));
      component.ngOnInit();
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(9999);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(2);
      expect(component.active_download_count).toBe(1);
      vi.advanceTimersByTime(1000);
      expect(posts_service_mock.getCurrentDownloads).toHaveBeenCalledTimes(3);
    });
  });

  describe.each([
    ['pause', 'pauseDownload', 'pauseActiveDownload'],
    ['cancel', 'cancelDownload', 'cancelActiveDownload']
  ] as const)('%s failures', (action, request, handler) => {
    it.each(['refused', 'offline'])('reports a %s request', failure => {
      const event = {stopPropagation: vi.fn()} as any;
      posts_service_mock[request] = vi.fn().mockReturnValue(failure === 'refused'
        ? of({success: false}) : throwError(() => new Error('Offline')));
      posts_service_mock.openSnackBar = vi.fn();
      component[handler](createDownload({uid: 'selected'}), event);
      expect(event.stopPropagation).toHaveBeenCalledTimes(1);
      expect(posts_service_mock[request]).toHaveBeenCalledWith('selected');
      expect(posts_service_mock.openSnackBar).toHaveBeenCalledWith(`Failed to ${action} download! See server logs for more info.`);
    });

    it('ignores an absent download', () => {
      posts_service_mock[request] = vi.fn();
      component[handler](null, {stopPropagation: vi.fn()} as any);
      expect(posts_service_mock[request]).not.toHaveBeenCalled();
    });
  });

  it.each([
    [42.567, '42', 42.567], [-3, '0', 0], [120, '100', 100],
    [null, null, null], [undefined, null, null], [NaN, null, null], [Infinity, null, null]
  ])('formats download progress %s safely', (percent_complete, label, progress) => {
    const download = createDownload({percent_complete});
    expect(component.shouldShowActiveDownloadPercent(download)).toBe(label !== null);
    expect(component.getActiveDownloadPercent(download)).toBe(label);
    expect(component.getActiveDownloadProgressValue(download)).toBe(progress);
  });

  it.each([{paused: true}, {finished: true}, {error: 'Failed'}])('hides progress for an inactive download (%s)', state => {
    expect(component.shouldShowActiveDownloadPercent(createDownload(state))).toBe(false);
  });
});

describe('AppComponent notification bell', () => {
  let component: AppComponent;

  beforeEach(() => {
    const posts_service_mock: any = {
      config_reloaded: of(false),
      files_changed: new Subject<boolean>(), subscription_checks_changed: new Subject<void>(),
      open_create_default_admin_dialog: of(false),
      service_initialized: of(true),
      initialized: true,
      config: { Advanced: { multi_user_mode: false } },
      getCurrentDownloads: () => of({ downloads: [] })
    };
    const router_mock: any = { events: of(), navigate: () => { }, url: '/' };
    const element_ref_mock: any = { nativeElement: { ownerDocument: { body: { style: {} } } } };
    component = new AppComponent(posts_service_mock, {} as any, { openDialogs: [] } as any, router_mock, {} as any, element_ref_mock, { artworkURL: () => null } as any, watch_later_stub as any);
  });

  it('counts up to ninety-nine and then stops growing', () => {
    component.notification_count = 0;
    expect(component.notificationBadge).toBe('0');

    component.notification_count = 99;
    expect(component.notificationBadge).toBe('99');

    component.notification_count = 250;
    expect(component.notificationBadge).toBe('99+');
  });

  it('says how many are waiting, for anyone who cannot see the badge', () => {
    component.notification_count = 0;
    expect(component.notificationsLabel).toBe('Notifications');

    component.notification_count = 3;
    expect(component.notificationsLabel).toContain('3');
  });

  it('goes red only when one of the unread says something failed, and says so', () => {
    component.notificationCountUpdate(3);
    component.failedNotificationCountUpdate(0);
    expect(component.notificationsFailed).toBe(false);
    expect(component.notificationsLabel).toBe('Notifications, 3 unread');

    component.failedNotificationCountUpdate(1);
    expect(component.notificationsFailed).toBe(true);
    expect(component.notificationsLabel).toBe('Notifications, 3 unread, 1 failed');

    component.notificationCountUpdate(0);
    expect(component.notificationsFailed).toBe(false);
  });
});

describe('AppComponent themes', () => {
  let component: AppComponent;
  let posts_service_mock: any;
  let overlay: HTMLElement;
  let body_style: any;

  beforeEach(() => {
    localStorage.clear();
    overlay = document.createElement('div');
    body_style = {};
    posts_service_mock = {
      config_reloaded: of(false),
      files_changed: new Subject<boolean>(), subscription_checks_changed: new Subject<void>(),
      open_create_default_admin_dialog: of(false),
      service_initialized: new Subject<boolean>(),
      initialized: false,
      config: { Advanced: { multi_user_mode: false } },
      hasPermission: () => true,
      hasSession: () => false,
      getVersionInfo: () => of({ version_info: {} }),
      // What the real service does, so the toggle can read the theme it was given.
      setTheme: vi.fn((theme: string) => { posts_service_mock.theme = THEMES_CONFIG[theme]; })
    };
    component = new AppComponent(posts_service_mock, {} as any, { openDialogs: [] } as any,
      { events: of(), navigate: vi.fn(), url: '/' } as any, { getContainerElement: () => overlay } as any,
      { nativeElement: { ownerDocument: { body: { style: body_style } } } } as any, { artworkURL: () => null } as any, watch_later_stub as any);
  });

  afterEach(() => {
    localStorage.clear();
    document.body.classList.remove('default-theme', 'dark-theme');
    vi.restoreAllMocks();
  });

  function loadConfig(default_theme: string, allow_theme_change = true) {
    posts_service_mock.config = {
      Advanced: { multi_user_mode: false },
      Extra: { title_top: 'ytdl-material', enable_downloads_manager: false, file_manager_enabled: false },
      Subscriptions: { allow_subscriptions: false },
      Themes: { default_theme, allow_theme_change }
    };
    component.loadConfig();
  }

  // A stored theme this version does not have used to be refused, so no theme was applied at
  // all, and the toggle in the account menu then threw on the theme that was never set.
  it('applies the default theme in place of a stored one it does not know, and can still switch', () => {
    vi.spyOn(console, 'error').mockImplementation(() => { });
    localStorage.setItem('theme', 'retired');

    loadConfig('dark');

    expect(posts_service_mock.setTheme).toHaveBeenCalledWith('dark');
    expect(overlay.classList.contains('dark-theme')).toBe(true);

    component.themeMenuItemClicked({ stopPropagation: () => { } });

    expect(localStorage.getItem('theme')).toBe('default');
    expect(overlay.classList.contains('dark-theme')).toBe(false);
    expect(overlay.classList.contains('default-theme')).toBe(true);
  });

  // The default used to be stored as if it had been picked, so changing it on the server never
  // reached a browser that had opened the app once.
  it('shows the server\'s theme to a browser that never picked one, and follows it when it changes', () => {
    loadConfig('dark');

    expect(component.componentCssClass).toBe('dark-theme');
    expect(localStorage.getItem('theme')).toBeNull();

    loadConfig('default');

    expect(component.componentCssClass).toBe('default-theme');
    expect(overlay.classList.contains('dark-theme')).toBe(false);
  });

  it('keeps the theme picked in this browser over the server\'s', () => {
    localStorage.setItem('theme', 'dark');

    loadConfig('default');

    expect(component.componentCssClass).toBe('dark-theme');
  });

  it('shows everyone the server\'s theme while theme changes are off, and keeps their pick for later', () => {
    localStorage.setItem('theme', 'default');

    loadConfig('dark', false);

    expect(component.componentCssClass).toBe('dark-theme');
    expect(localStorage.getItem('theme')).toBe('default');

    loadConfig('dark', true);

    expect(component.componentCssClass).toBe('default-theme');
  });

  it('falls back to the light theme when the configured default does not exist', () => {
    vi.spyOn(console, 'error').mockImplementation(() => { });

    loadConfig('neon');

    expect(posts_service_mock.setTheme).toHaveBeenCalledWith('default');
    expect(component.componentCssClass).toBe('default-theme');
  });

  it('switches theme before the config has loaded, whatever was stored', () => {
    vi.spyOn(console, 'error').mockImplementation(() => { });
    vi.spyOn(console, 'log').mockImplementation(() => { });
    localStorage.setItem('theme', 'retired');

    component.setTheme('dark');

    expect(localStorage.getItem('theme')).toBe('dark');
    expect(overlay.classList.contains('dark-theme')).toBe(true);
    expect(body_style.backgroundColor).toBe('#0b0b0b');
  });

  it('does not take a name every object has for a theme', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => { });

    component.setTheme('constructor');

    expect(error).toHaveBeenCalledWith('Invalid theme: constructor');
    expect(posts_service_mock.setTheme).not.toHaveBeenCalled();
    expect(localStorage.getItem('theme')).toBeNull();
  });

  it('stores a theme, paints the page with it and swaps the previous theme class out', () => {
    component.setTheme('dark');

    expect(localStorage.getItem('theme')).toBe('dark');
    expect(body_style.backgroundColor).toBe('#0b0b0b');
    expect(posts_service_mock.setTheme).toHaveBeenCalledWith('dark');
    expect(component.componentCssClass).toBe('dark-theme');
    expect(overlay.classList.contains('dark-theme')).toBe(true);

    document.body.classList.add('dark-theme');
    component.setTheme('default');

    expect(localStorage.getItem('theme')).toBe('default');
    expect(overlay.classList.contains('dark-theme')).toBe(false);
    expect(document.body.classList.contains('dark-theme')).toBe(false);
    expect(overlay.classList.contains('default-theme')).toBe(true);
  });

  it('refuses a theme it does not know and leaves the current one alone', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => { });
    localStorage.setItem('theme', 'dark');

    component.setTheme('neon');

    expect(error).toHaveBeenCalledWith('Invalid theme: neon');
    expect(localStorage.getItem('theme')).toBe('dark');
    expect(posts_service_mock.setTheme).not.toHaveBeenCalled();
  });

  it('keeps each user\'s theme apart in multi-user mode and drops the shared one', () => {
    posts_service_mock.config.Advanced.multi_user_mode = true;
    posts_service_mock.user = { uid: 'alice' };
    localStorage.setItem('theme', 'dark');

    expect(component.getThemeStorageKey()).toBe('theme_alice');
    expect(component.getStoredTheme()).toBe('dark');

    component.setTheme('default');

    expect(localStorage.getItem('theme_alice')).toBe('default');
    expect(localStorage.getItem('theme')).toBeNull();
    posts_service_mock.user = null;
    expect(component.getThemeStorageKey()).toBe('theme');
  });

  it('applies the stored theme when it starts', () => {
    localStorage.setItem('theme', 'dark');

    component.ngOnInit();

    expect(posts_service_mock.setTheme).toHaveBeenCalledWith('dark');
    expect(component.componentCssClass).toBe('dark-theme');
  });

  it('flips between light and dark from the menu without closing it', () => {
    const event = { stopPropagation: vi.fn() };
    component.setTheme('default');

    component.themeMenuItemClicked(event);
    expect(posts_service_mock.setTheme).toHaveBeenLastCalledWith('dark');
    expect(event.stopPropagation).toHaveBeenCalled();

    component.flipTheme();
    expect(posts_service_mock.setTheme).toHaveBeenLastCalledWith('default');
  });
});

describe('AppComponent navigation', () => {
  let component: AppComponent;
  let posts_service_mock: any;
  let router_mock: any;
  let router_events: Subject<any>;
  let dialog_mock: any;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    router_events = new Subject();
    router_mock = { events: router_events, navigate: vi.fn(), navigateByUrl: vi.fn(), url: '/' };
    dialog_mock = { open: vi.fn().mockReturnValue({ afterClosed: () => of(false) }), openDialogs: [] };
    posts_service_mock = {
      config_reloaded: of(false),
      files_changed: new Subject<boolean>(), subscription_checks_changed: new Subject<void>(),
      open_create_default_admin_dialog: of(false),
      service_initialized: new Subject<boolean>(),
      initialized: false,
      config: { Advanced: { multi_user_mode: false } }
    };
    component = new AppComponent(posts_service_mock, {} as any, dialog_mock, router_mock, {} as any,
      { nativeElement: { ownerDocument: { body: { style: {} } } } } as any, { artworkURL: () => null } as any, watch_later_stub as any);
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('goes back to the page that opened the player, or home when nothing did', () => {
    component.goBack();
    expect(router_mock.navigate).toHaveBeenCalledWith(['/']);

    sessionStorage.setItem('player_navigator_path', '/playlists?tab=mine');
    router_events.next(new NavigationStart(1, '/player'));
    component.goBack();
    expect(router_mock.navigateByUrl).toHaveBeenCalledWith('/playlists?tab=mine');
  });

  it('takes focus off the menu button once a navigation finishes', () => {
    const button = { blur: vi.fn() };
    component.hamburgerMenuButton = { nativeElement: button } as any;

    router_events.next(new NavigationEnd(1, '/subscriptions', '/subscriptions'));

    expect(button.blur).toHaveBeenCalledOnce();
  });

  it('sends anyone who closes the first-run admin dialog to the login page', () => {
    posts_service_mock.open_create_default_admin_dialog = of(true);

    component.ngOnInit();
    expect(dialog_mock.open).toHaveBeenCalledOnce();
    expect(router_mock.navigate).toHaveBeenCalledWith(['/login']);

    // The account was made, so there is somebody to sign in as.
    router_mock.navigate.mockClear();
    dialog_mock.open.mockReturnValue({ afterClosed: () => of(true) });
    component.ngOnInit();
    expect(router_mock.navigate).toHaveBeenCalledWith(['/login']);

    router_mock.navigate.mockClear();
    router_mock.url = '/login';
    component.ngOnInit();
    expect(router_mock.navigate).not.toHaveBeenCalled();
  });

  it('opens the about, profile, archive and shared links dialogs', () => {
    component.openAboutDialog();
    component.openProfileDialog();
    component.openArchiveDialog();
    component.openSharedLinksDialog();

    expect(dialog_mock.open.mock.calls.map(([dialog]) => dialog))
      .toEqual([AboutDialogComponent, UserProfileDialogComponent, ArchiveViewerComponent, SharedLinksComponent]);
  });

  it('counts unread notifications and marks them read once the menu closes', () => {
    const notifications = { getNotifications: vi.fn(), setNotificationsToRead: vi.fn() };
    component.notifications = notifications as any;

    component.notificationCountUpdate(4);
    component.notificationMenuOpened();
    component.notificationMenuClosed();

    expect(component.notification_count).toBe(4);
    expect(notifications.getNotifications).toHaveBeenCalledOnce();
    expect(notifications.setNotificationsToRead).toHaveBeenCalledOnce();
  });

  it('names the step a download is on, and falls back for one it does not know', () => {
    expect(component.getActiveDownloadStepLabel({ step_index: 1 } as any)).toBe('Getting info');
    expect(component.getActiveDownloadStepLabel({ step_index: 99 } as any)).toBe('Downloading file');
  });
});

describe('AppComponent while browsing someone else\'s library', () => {
  let component: AppComponent;
  let posts_service_mock: any;
  let router_mock: any;

  beforeEach(() => {
    posts_service_mock = {
      config_reloaded: of(false),
      files_changed: new Subject<boolean>(), subscription_checks_changed: new Subject<void>(),
      open_create_default_admin_dialog: of(false),
      service_initialized: of(true),
      initialized: true,
      config: { Advanced: { multi_user_mode: true } },
      getCurrentDownloads: () => of({ downloads: [] }),
      viewed_library: { uid: 'bob', name: 'Bob' },
      viewLibrary: vi.fn()
    };
    router_mock = { events: of(), navigate: vi.fn(), url: '/?uid=file-1' };
    const element_ref_mock: any = { nativeElement: { ownerDocument: { body: { style: {} } } } };
    component = new AppComponent(posts_service_mock, {} as any, { openDialogs: [] } as any, router_mock, {} as any, element_ref_mock, { artworkURL: () => null } as any, watch_later_stub as any);
  });

  it('says whose library it is, and that the button leaves it', () => {
    expect(component.viewingLibraryLabel).toBe('Browsing Bob\'s library. Back to yours');
  });

  it.each(['/?uid=file-1', '/?v=FileLink123', '/?v=AudioLink12', '/?list=ListLink123'])('uses the player navigation controls on %s', url => {
    router_mock.url = url;
    expect(component.isPlayerPage).toBe(true);
    router_mock.url = '/';
    expect(component.isPlayerPage).toBe(false);
  });

  it('goes back to your own library in one press, from wherever you are', () => {
    component.returnToOwnLibrary();

    expect(posts_service_mock.viewLibrary).toHaveBeenCalledWith(null);
    expect(router_mock.navigate).toHaveBeenCalledWith(['/']);
  });

  it('keeps the link to your own downloads out of the toolbar until you are back', () => {
    component.enableDownloadsManager = true;
    posts_service_mock.hasPermission = vi.fn().mockReturnValue(true);
    expect(component.canOpenDownloadsPage()).toBe(false);

    posts_service_mock.viewed_library = null;
    expect(component.canOpenDownloadsPage()).toBe(true);
  });
});

describe('AppComponent shell', () => {
  let component: AppComponent;
  let posts_service_mock: any;
  let dialog_mock: any;
  let reloaded: Subject<boolean>;

  function create(): void {
    component = new AppComponent(posts_service_mock, {} as any, dialog_mock,
      { events: of(), navigate: vi.fn(), url: '/' } as any, { getContainerElement: () => document.createElement('div') } as any,
      { nativeElement: { ownerDocument: { body: { style: {} } } } } as any, { artworkURL: () => null } as any, watch_later_stub as any);
  }

  beforeEach(() => {
    reloaded = new Subject<boolean>();
    posts_service_mock = {
      config_reloaded: reloaded,
      files_changed: new Subject<boolean>(), subscription_checks_changed: new Subject<void>(),
      open_create_default_admin_dialog: of(false),
      service_initialized: new Subject<boolean>(),
      initialized: false,
      isLoggedIn: false,
      config: { Advanced: { multi_user_mode: true }, Extra: { file_manager_enabled: true } },
      hasPermission: () => true,
      getDuplicateSummary: vi.fn(() => of({ has_duplicates: true }))
    };
    dialog_mock = { openDialogs: [], open: vi.fn() };
  });

  afterEach(() => {
    component?.ngOnDestroy();
    vi.restoreAllMocks();
  });

  it('loads its settings again whenever they change', () => {
    const load_spy = vi.spyOn(AppComponent.prototype, 'loadConfig').mockReturnValue(undefined);
    create();
    reloaded.next(false);
    expect(load_spy).not.toHaveBeenCalled();
    reloaded.next(true);
    expect(load_spy).toHaveBeenCalledTimes(1);
  });

  it('opens and closes the side navigation', () => {
    create();
    component.sidenav = { toggle: vi.fn() } as any;
    component.toggleSidenav();
    expect(component.sidenav.toggle).toHaveBeenCalled();
  });

  it('keeps one playlist progress dialog open, follows its download, and closes it on the way out', () => {
    create();
    const opened: any[] = [];
    dialog_mock.open = vi.fn(() => {
      const ref = { close: vi.fn(), afterClosed: () => new Subject<void>(), componentInstance: { updateDownload: vi.fn() } };
      opened.push(ref);
      dialog_mock.openDialogs = [ref];
      return ref;
    });
    const download = { uid: 'download-1', playlist_item_progress: [{ index: 1 }, { index: 2 }] } as any;
    const click = { stopPropagation: vi.fn() } as any;

    component.openPlaylistProgress(download, click);
    component.openPlaylistProgress(download, click);
    expect(opened[0].close).toHaveBeenCalled();

    (component as any).setActiveDownloads([{ ...download, percent_complete: 50 }]);
    expect(opened[1].componentInstance.updateDownload).toHaveBeenCalledWith(expect.objectContaining({ percent_complete: 50 }));

    component.ngOnDestroy();
    expect(opened[1].close).toHaveBeenCalled();

    // Closed by something else, it is forgotten rather than updated.
    dialog_mock.openDialogs = [];
    (component as any).refreshOpenPlaylistProgressDialog();
    expect((component as any).playlist_progress_dialog_ref).toBeNull();
  });

  it('restarts the check\'s timer when another batch finishes', () => {
    vi.useFakeTimers();
    try {
      create();
      component.finished_download_count = 1;
      (component as any).showCompletionTemporarily();
      vi.advanceTimersByTime((component as any).ACTIVE_DOWNLOADS_COMPLETION_MS - 1);
      (component as any).showCompletionTemporarily();
      vi.advanceTimersByTime((component as any).ACTIVE_DOWNLOADS_COMPLETION_MS - 1);
      expect(component.show_completion).toBe(true);
      vi.advanceTimersByTime(1);
      expect(component.show_completion).toBe(false);
      expect(component.finished_download_count).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('links to the duplicates only for those who can see them, once signed in, and while the server answers', () => {
    create();
    const refresh = () => (component as any).refreshDuplicateSummary();

    component.canViewDuplicates = false;
    refresh();
    expect(component.hasDuplicateGroups).toBe(false);

    component.canViewDuplicates = true;
    refresh();
    expect(component.hasDuplicateGroups).toBe(false);
    expect(posts_service_mock.getDuplicateSummary).not.toHaveBeenCalled();

    posts_service_mock.isLoggedIn = true;
    refresh();
    expect(component.hasDuplicateGroups).toBe(true);

    posts_service_mock.getDuplicateSummary.mockReturnValue(throwError(() => new Error('offline')));
    refresh();
    expect(component.hasDuplicateGroups).toBe(false);
  });
});
