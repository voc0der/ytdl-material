import { inject } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, DefaultUrlSerializer, provideRouter, Router, UrlSerializer } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';

import { AppComponent } from './app.component';
import { PostsService } from './posts.services';
import { SubscriptionActionsService } from './subscriptions/subscription-actions.service';
import { configureTestBed } from '../testing/test-bed';

const ARTWORK_URL = 'http://localhost/api/subscriptionArtwork/with-art';

/*************************************************
 * The subscriptions in the side menu, rendered
 * through ngx-avatars: the artwork when there is
 * some, and the name's initials when there is none
 * or it fails to load. A real router, because the
 * menu's links mark the current page.
 ************************************************/
describe('AppComponent menu subscriptions', () => {
  let fixture: ComponentFixture<AppComponent>;
  let postsService: any;

  const entries = () => Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll('a.navigation-link'))
    .filter(link => link.querySelector('ngx-avatars'));
  const avatar = (name: string) => entries().find(link => link.textContent.includes(name)).querySelector('ngx-avatars');
  const initials = (name: string) => avatar(name).querySelector('div.avatar-content')?.textContent.trim();

  beforeEach(async () => {
    await configureTestBed({
      imports: [AppComponent],
      providers: [
        provideRouter([]),
        {provide: Router, useClass: Router},
        {provide: UrlSerializer, useClass: DefaultUrlSerializer},
        {provide: ActivatedRoute, useFactory: () => inject(Router).routerState.root},
        {provide: SubscriptionActionsService, useValue: {artworkURL: (sub: {id: string}) => sub.id === 'with-art' ? ARTWORK_URL : null}}
      ]
    }).compileComponents();

    postsService = TestBed.inject(PostsService);
    postsService.hasPermission = () => true;
    postsService.subscriptions = [{id: 'with-art', name: 'Channel Name'}, {id: 'no-art', name: 'plain'}];
    fixture = TestBed.createComponent(AppComponent);
    fixture.componentInstance.allowSubscriptions = true;
    fixture.detectChanges();
  });

  it('shows a subscription\'s artwork at the menu\'s icon size', () => {
    const image: HTMLImageElement = avatar('Channel Name').querySelector('img');
    expect(image.getAttribute('src')).toBe(ARTWORK_URL);
    expect(image.width).toBe(28);
    expect(image.height).toBe(28);
    expect((avatar('Channel Name').querySelector('.avatar-container') as HTMLElement).style.width).toBe('28px');
  });

  it('falls back to two initials when the artwork does not load', () => {
    avatar('Channel Name').querySelector('img').dispatchEvent(new Event('error'));
    fixture.detectChanges();

    expect(avatar('Channel Name').querySelector('img')).toBeNull();
    expect(initials('Channel Name')).toBe('CN');
  });

  it('uses the initials straight away when there is no artwork', () => {
    expect(avatar('plain').querySelector('img')).toBeNull();
    expect(initials('plain')).toBe('P');
  });

  it('links each subscription to its page', () => {
    expect(entries().map(link => link.getAttribute('href'))).toEqual(['/subscription;id=with-art', '/subscription;id=no-art']);
  });

  it('lists none while you are browsing someone else\'s library', () => {
    postsService.viewed_library = {uid: 'alice', name: 'Alice'};
    fixture.detectChanges();
    expect(entries()).toEqual([]);
  });

  it('identifies a shadow session and offers an administrator a return to their account', () => {
    postsService.user = {uid: 'bob', name: 'Bob', shadow_session: {actor_uid: 'alice', actor_name: 'Alice', access: 'read_only', can_stop: true}};
    postsService.stopShadow = vi.fn();
    fixture.detectChanges();
    const banner: HTMLElement = fixture.nativeElement.querySelector('.shadow-banner');
    expect(banner.textContent).toContain('Shadowing Bob · Read only');
    expect(banner.textContent).toContain('Signed in as Alice.');
    banner.querySelector('button').click();
    expect(postsService.stopShadow).toHaveBeenCalledOnce();
  });

  it('gives an account that is not an administrator no way to end its shadow', () => {
    postsService.user = {uid: 'bob', name: 'Bob', shadow_session: {actor_uid: 'alice', actor_name: 'Alice', access: 'full', can_stop: false}};
    fixture.detectChanges();
    const banner: HTMLElement = fixture.nativeElement.querySelector('.shadow-banner');
    expect(banner.textContent).toContain('Shadowing Bob · Full library access');
    expect(banner.querySelector('button')).toBeNull();
    expect(banner.textContent).not.toContain('Ask an administrator');
  });

  it('still offers an administrator an exit when the shadow target is unavailable', () => {
    postsService.user = {uid: 'missing', shadow_session: {actor_name: 'Alice', unavailable: true, can_stop: true}};
    fixture.detectChanges();
    const banner: HTMLElement = fixture.nativeElement.querySelector('.shadow-banner');
    expect(banner.textContent).toContain('The shadow account is unavailable.');
    expect(banner.querySelector('button').textContent).toContain('Use my account');
  });

  it('sends anyone else to an administrator when the shadow target is unavailable', () => {
    postsService.user = {uid: 'missing', shadow_session: {actor_name: 'Alice', unavailable: true, can_stop: false}};
    fixture.detectChanges();
    const banner: HTMLElement = fixture.nativeElement.querySelector('.shadow-banner');
    expect(banner.textContent).toContain('Ask an administrator to return you to your own account.');
    expect(banner.querySelector('button')).toBeNull();
  });
});

/*************************************************
 * The side menu's link to the Live page, which has
 * to be turned on in Settings.
 ************************************************/
describe('AppComponent Live link', () => {
  let fixture: ComponentFixture<AppComponent>;
  let postsService: any;

  const paths = () => Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll('a.navigation-link')).map(link => link.getAttribute('href'));

  beforeEach(async () => {
    await configureTestBed({
      imports: [AppComponent],
      providers: [
        provideRouter([]),
        {provide: Router, useClass: Router},
        {provide: UrlSerializer, useClass: DefaultUrlSerializer},
        {provide: ActivatedRoute, useFactory: () => inject(Router).routerState.root}
      ]
    }).compileComponents();

    postsService = TestBed.inject(PostsService);
    postsService.hasPermission = () => true;
    postsService.subscriptions = [];
    postsService.user = null;
    postsService.viewed_library = null;
    postsService.isLoggedIn = false;
    postsService.isShadowReadOnly = false;
    postsService.config = {...postsService.config, Discover: {enabled: false, live: true}};
    fixture = TestBed.createComponent(AppComponent);
    fixture.componentInstance.allowSubscriptions = true;
    fixture.componentInstance.enableDownloadsManager = true;
  });

  it('sits between Subscriptions and Downloads once it is turned on, without needing Discover', () => {
    fixture.detectChanges();
    expect(paths()).toEqual(['/', '/subscriptions', '/live', '/downloads', '/tasks', '/settings']);
  });

  it.each([[{enabled: true, live: false}], [{enabled: true}], [undefined]])('is left out with the settings %o', discover => {
    postsService.config = {...postsService.config, Discover: discover};
    fixture.detectChanges();
    expect(paths()).toContain('/subscriptions');
    expect(paths()).not.toContain('/live');
  });

  it('is only offered to someone signed in, in multi-user mode', () => {
    postsService.config = {...postsService.config, Advanced: {multi_user_mode: true}};
    fixture.detectChanges();
    expect(paths()).not.toContain('/live');
    postsService.isLoggedIn = true;
    fixture.detectChanges();
    expect(paths()).toContain('/live');
  });

  it.each([['viewed_library', {uid: 'bob', name: 'Bob'}], ['isShadowReadOnly', true]])('is left out with %s set, as Discover is', (name, value) => {
    postsService[name] = value;
    fixture.detectChanges();
    expect(paths()).not.toContain('/live');
  });
});

describe('AppComponent Watch later link', () => {
  let fixture: ComponentFixture<AppComponent>;
  let postsService: any;
  let count: number;

  const paths = () => Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll('a.navigation-link')).map(link => link.getAttribute('href'));

  beforeEach(async () => {
    await configureTestBed({
      imports: [AppComponent],
      providers: [
        provideRouter([]),
        {provide: Router, useClass: Router},
        {provide: UrlSerializer, useClass: DefaultUrlSerializer},
        {provide: ActivatedRoute, useFactory: () => inject(Router).routerState.root}
      ]
    }).compileComponents();

    count = 0;
    postsService = TestBed.inject(PostsService);
    Object.assign(postsService, {
      hasPermission: () => true, subscriptions: [], user: null, viewed_library: null, isLoggedIn: false,
      files_changed: new Subject<boolean>(), getAllFiles: vi.fn(() => of({files: [], file_count: count}))
    });
    fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
  });

  const filesChanged = (now: number) => {
    count = now;
    postsService.files_changed.next(true);
    fixture.detectChanges();
  };

  it('is under Home while there is something to watch later', () => {
    expect(paths()).not.toContain('/watch-later');
    filesChanged(2);
    expect(postsService.getAllFiles).toHaveBeenLastCalledWith(null, [0, 1], null, undefined, false, null, false, null, null, true);
    expect(paths().slice(0, 2)).toEqual(['/', '/watch-later']);
    filesChanged(0);
    expect(paths()).not.toContain('/watch-later');
  });

  it('is left out in a library somebody shared', () => {
    filesChanged(2);
    postsService.viewed_library = {uid: 'bob', name: 'Bob'};
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    expect(paths()).not.toContain('/watch-later');
  });

  it('keeps the last count when the server cannot be asked', () => {
    filesChanged(2);
    postsService.getAllFiles.mockReturnValue(throwError(() => new Error('offline')));
    filesChanged(0);
    expect(paths()).toContain('/watch-later');
  });

  it.each([
    ['without the permission it takes', () => { postsService.hasPermission = () => false; }],
    ['before signing in', () => { postsService.config = {...postsService.config, Advanced: {multi_user_mode: true}}; }]
  ])('asks for nothing %s', (_when, set_up) => {
    set_up();
    filesChanged(2);
    expect(postsService.getAllFiles).not.toHaveBeenCalled();
    expect(paths()).not.toContain('/watch-later');
  });
});

/*************************************************
 * The toolbar's overflow menu, opened the way a
 * person would, and its switches.
 ************************************************/
describe('AppComponent toolbar menu', () => {
  let fixture: ComponentFixture<AppComponent>;
  let postsService: any;

  const items = () => Array.from<HTMLElement>(document.querySelectorAll('.cdk-overlay-container [mat-menu-item]'));
  const item = (label: string) => items().find(element => element.textContent.includes(label));

  beforeEach(async () => {
    await configureTestBed({
      imports: [AppComponent],
      providers: [
        provideRouter([]),
        {provide: Router, useClass: Router},
        {provide: UrlSerializer, useClass: DefaultUrlSerializer},
        {provide: ActivatedRoute, useFactory: () => inject(Router).routerState.root}
      ]
    }).compileComponents();

    postsService = TestBed.inject(PostsService);
    postsService.hasPermission = () => true;
    postsService.auto_theater = new BehaviorSubject(false);
    postsService.setAutoTheater = vi.fn((enabled: boolean) => postsService.auto_theater.next(enabled));
    fixture = TestBed.createComponent(AppComponent);
    fixture.componentInstance.allowThemeChange = true;
    fixture.detectChanges();
    fixture.nativeElement.querySelector('button[aria-label="More options"]').click();
    fixture.detectChanges();
  });

  it('offers auto theater right above the dark theme, and switches it without closing the menu', () => {
    const labels = items().map(element => element.textContent);
    const auto_theater = labels.findIndex(label => label.includes('Auto theater'));
    expect(auto_theater).toBeGreaterThan(-1);
    expect(labels[auto_theater + 1]).toContain('Dark');
    expect(item('Auto theater').getAttribute('aria-checked')).toBe('false');

    item('Auto theater').click();
    fixture.detectChanges();

    expect(postsService.setAutoTheater).toHaveBeenCalledWith(true);
    expect(item('Auto theater').getAttribute('aria-checked')).toBe('true');
  });
});

/*************************************************
 * The toolbar's downloads ring, rendered: it shows
 * the average of what is downloading, opens nothing
 * by itself, and its menu lists the downloads when
 * it is clicked. Beside it, the bell, quiet unless
 * something failed.
 ************************************************/
describe('AppComponent downloads ring and bell', () => {
  let fixture: ComponentFixture<AppComponent>;
  let postsService: any;
  let downloads: any[];

  const toolbar = (): HTMLElement => fixture.nativeElement.querySelector('.top-toolbar');
  const ring = (): HTMLButtonElement => toolbar().querySelector('.downloads-ring-button');
  const menu = () => document.querySelector('.cdk-overlay-container .active-downloads-menu');
  const bell = (): HTMLElement => toolbar().querySelector('.notification-bell');
  const download = (uid: string, fields = {}) => ({
    uid, title: `Video ${uid}`, url: `https://example.com/${uid}`, type: 'video', step_index: 2, percent_complete: 0,
    running: true, finished: false, paused: false, finished_step: false, timestamp_start: 1, ...fields
  });
  const poll = () => {
    (fixture.componentInstance as any).refreshActiveDownloads();
    fixture.detectChanges();
  };

  beforeEach(async () => {
    await configureTestBed({
      imports: [AppComponent],
      providers: [
        provideRouter([]),
        {provide: Router, useClass: Router},
        {provide: UrlSerializer, useClass: DefaultUrlSerializer},
        {provide: ActivatedRoute, useFactory: () => inject(Router).routerState.root}
      ]
    }).compileComponents();

    postsService = TestBed.inject(PostsService);
    postsService.hasPermission = () => true;
    postsService.hasSession = () => true;
    postsService.config.Extra.enable_notifications = true;
    downloads = [];
    postsService.getCurrentDownloads = vi.fn((uids: string[] | null) => of({
      downloads: downloads.filter(entry => uids ? uids.includes(entry.uid) : !entry.finished)
    }));
    fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
  });

  afterEach(() => fixture.componentInstance.ngOnDestroy());

  it('shows the average of what is downloading in a ring, and opens nothing until it is clicked', () => {
    poll();
    expect(ring()).toBeNull();

    downloads = [download('a', {percent_complete: 50}), download('b', {percent_complete: 60, type: 'audio'})];
    poll();

    expect(ring().getAttribute('aria-label')).toBe('Downloads in progress: 2, 55% done');
    expect(ring().querySelector('.ring-center').textContent.trim()).toBe('55%');
    expect(ring().querySelector('.ring-count').textContent.trim()).toBe('2');
    expect(menu()).toBeNull();

    ring().click();
    fixture.detectChanges();

    expect(menu()).not.toBeNull();
    expect(menu().querySelector('.downloads-panel-summary').textContent).toContain('2 downloading');
    const rows = Array.from(menu().querySelectorAll('.download-row'));
    expect(rows.map(row => row.querySelector('.download-title').textContent.trim())).toEqual(['Video a', 'Video b']);
    expect(rows.map(row => row.querySelector('.download-detail').textContent.trim())).toEqual(['50%', '60%']);
    expect(rows.map(row => row.querySelector('.download-symbol').textContent.trim())).toEqual(['movie', 'music_note']);
  });

  it('lists a failure in the menu with a way to restart it', () => {
    downloads = [download('a')];
    poll();
    downloads = [download('a', {finished: true, error: 'HTTP Error 403: Forbidden'})];
    poll();

    expect(ring().getAttribute('aria-label')).toBe('Failed downloads: 1');
    expect(ring().querySelector('app-download-progress-ring').getAttribute('data-state')).toBe('failed');

    ring().click();
    fixture.detectChanges();
    const row = menu().querySelector('.download-row.is-failed');
    expect(row.querySelector('.download-detail').textContent).toContain('HTTP Error 403: Forbidden');
    expect(row.querySelector('button').getAttribute('aria-label')).toBe('Restart');
    expect(menu().querySelector('.downloads-panel-summary').textContent).toContain('1 failed');
  });

  it('keeps the bell\'s count quiet for finished downloads, and turns it red for a failure', () => {
    const app = fixture.componentInstance;
    app.notificationCountUpdate(2);
    app.failedNotificationCountUpdate(0);
    fixture.detectChanges();

    expect(bell().classList).not.toContain('is-failed');
    expect(bell().classList).not.toContain('mat-badge-warn');
    expect(bell().textContent).toContain('notifications');

    app.failedNotificationCountUpdate(1);
    fixture.detectChanges();

    expect(bell().classList).toContain('is-failed');
    expect(bell().classList).toContain('mat-badge-warn');
    expect(bell().textContent).toContain('notification_important');
  });
});
