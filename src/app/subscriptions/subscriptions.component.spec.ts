import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BehaviorSubject, NEVER, Subject, of, throwError } from 'rxjs';

import { PostsService } from 'app/posts.services';
import { configureTestBed } from '../../testing/test-bed';
import { SubscriptionActionsService } from './subscription-actions.service';
import { SubscriptionsComponent } from './subscriptions.component';

describe('SubscriptionsComponent', () => {
  let component: SubscriptionsComponent;
  let postsService: any;
  let actions: any;
  let router: any;

  const channel = (overrides: Record<string, unknown> = {}) => ({
    id: 'sub-1',
    name: 'A channel',
    url: 'https://example.com/channel',
    isPlaylist: false,
    file_count: 3,
    refresh_status: { phase: 'complete', completed_at: Date.now() },
    ...overrides
  });
  const playlist = (overrides: Record<string, unknown> = {}) => channel({ id: 'sub-2', name: 'B playlist', isPlaylist: true, ...overrides });

  const listReturns = (...subscriptions: unknown[]) => {
    postsService.getAllSubscriptions.mockReturnValue(of({ subscriptions }));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    postsService = {
      service_initialized: new BehaviorSubject<boolean>(false),
      files_changed: new BehaviorSubject<boolean>(false),
      getAllSubscriptions: vi.fn().mockName('getAllSubscriptions').mockReturnValue(of({ subscriptions: [] })),
      createSubscription: vi.fn().mockName('createSubscription'),
      reloadSubscriptions: vi.fn().mockName('reloadSubscriptions'),
      openSnackBar: vi.fn().mockName('openSnackBar')
    };
    actions = {
      check: vi.fn().mockName('check').mockResolvedValue(true),
      cancelCheck: vi.fn().mockName('cancelCheck').mockResolvedValue(true),
      setPaused: vi.fn().mockName('setPaused').mockResolvedValue(true),
      redownload: vi.fn().mockName('redownload').mockResolvedValue(true),
      unsubscribe: vi.fn().mockName('unsubscribe').mockResolvedValue(true),
      coverURL: vi.fn().mockName('coverURL').mockReturnValue(null),
      artworkURL: vi.fn().mockName('artworkURL').mockReturnValue(null)
    };
    router = { navigate: vi.fn().mockName('navigate') };

    component = new SubscriptionsComponent(postsService, actions, router);
  });

  afterEach(() => {
    component.ngOnDestroy();
    vi.useRealTimers();
  });

  it('waits for the service before asking for subscriptions', () => {
    component.ngOnInit();
    expect(postsService.getAllSubscriptions).not.toHaveBeenCalled();

    postsService.service_initialized.next(true);

    expect(postsService.getAllSubscriptions).toHaveBeenCalled();
  });

  it('lists subscriptions by name', async () => {
    listReturns(playlist(), channel());

    await component.loadSubscriptions();

    expect(component.subscriptions.map(sub => sub.name)).toEqual(['A channel', 'B playlist']);
  });

  it('counts and filters each kind', async () => {
    listReturns(channel(), playlist());
    await component.loadSubscriptions();

    expect(component.channelCount).toBe(1);
    expect(component.playlistCount).toBe(1);
    expect(component.visibleSubscriptions.length).toBe(2);

    component.filter = 'playlists';
    expect(component.visibleSubscriptions.map(sub => sub.id)).toEqual(['sub-2']);

    component.filter = 'channels';
    expect(component.visibleSubscriptions.map(sub => sub.id)).toEqual(['sub-1']);
  });

  it('says so when the list cannot be loaded', async () => {
    postsService.getAllSubscriptions.mockReturnValue(throwError(() => new Error('nope')));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await component.loadSubscriptions();

    expect(component.loadFailed).toBe(true);
    expect(component.subscriptions).toEqual([]);
  });

  it('keeps a busy subscription up to date, and stops once it settles', async () => {
    listReturns(channel({ refresh_status: { phase: 'collecting', active: true } }));
    await component.loadSubscriptions();
    expect(postsService.getAllSubscriptions).toHaveBeenCalledTimes(1);

    listReturns(channel());
    await vi.advanceTimersByTimeAsync(5000);
    expect(postsService.getAllSubscriptions).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30000);
    expect(postsService.getAllSubscriptions).toHaveBeenCalledTimes(2);
  });

  it('subscribes with what was chosen on the page, then clears the form', async () => {
    component.url = '  https://example.com/playlist  ';
    component.name = ' My name ';
    component.settings.maxQuality = '720';
    component.settings.timerange = 'now-1week';
    component.settings.auto_create_playlist = true;
    component.settings.title_include = ' Interview ';
    component.settings.title_exclude = 'trailer';
    postsService.createSubscription.mockReturnValue(of({ new_sub: { id: 'sub-9', name: 'Subscribed' } }));

    await component.subscribe();

    expect(postsService.createSubscription).toHaveBeenCalledWith(
      'https://example.com/playlist', 'My name', 'now-1week', '720', false, '', '', true, true, false, 'Interview', 'trailer'
    );
    expect(component.settings.title_include).toBe('');
    expect(component.url).toBe('');
    expect(component.name).toBe('');
    expect(component.settings.maxQuality).toBe('best');
    expect(component.subscribeError).toBeNull();
    expect(postsService.reloadSubscriptions).toHaveBeenCalled();
  });

  it('subscribes without a custom name when none was given', async () => {
    component.url = 'https://example.com/channel';
    postsService.createSubscription.mockReturnValue(of({ new_sub: { id: 'sub-9' } }));

    await component.subscribe();

    expect(postsService.createSubscription.mock.calls[0][1]).toBeNull();
  });

  it('keeps the link and explains when subscribing fails', async () => {
    component.url = 'https://example.com/nope';
    postsService.createSubscription.mockReturnValue(of({ new_sub: null, error: 'Unsupported URL' }));

    await component.subscribe();

    expect(component.subscribeError).toBe('Unsupported URL');
    expect(component.url).toBe('https://example.com/nope');
    // The failed link is saved without a name, so the list is reloaded to show it.
    expect(postsService.getAllSubscriptions).toHaveBeenCalled();
  });

  it('explains a request that never answered', async () => {
    component.url = 'https://example.com/nope';
    postsService.createSubscription.mockReturnValue(throwError(() => new Error('offline')));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await component.subscribe();

    expect(component.subscribeError).toBe('Couldn\'t subscribe. Try again in a moment.');
    expect(component.subscribing).toBe(false);
  });

  it('does nothing without a link', async () => {
    component.url = '   ';

    await component.subscribe();

    expect(postsService.createSubscription).not.toHaveBeenCalled();
  });

  it('reads a link as a playlist the way the backend does', () => {
    component.url = 'https://example.com/playlist?list=abc';
    expect(component.urlIsPlaylist).toBe(true);

    component.url = 'https://example.com/channel';
    expect(component.urlIsPlaylist).toBe(false);
  });

  it('marks the options chip when something other than the defaults is set', () => {
    expect(component.hasCustomOptions).toBe(false);

    component.settings.custom_args = '--verbose';

    expect(component.hasCustomOptions).toBe(true);
  });

  it('marks the options chip for a title filter, but not for spaces alone', () => {
    component.settings.title_exclude = '   ';
    expect(component.hasCustomOptions).toBe(false);

    component.settings.title_exclude = 'trailer';
    expect(component.hasCustomOptions).toBe(true);
  });

  it('opens a subscription on its own page with the settings showing', () => {
    component.openSettings(channel() as any);

    expect(router.navigate).toHaveBeenCalledWith(['/subscription', { id: 'sub-1', settings: true }]);
  });

  it('reloads after an action that changed something', async () => {
    listReturns(channel());
    await component.loadSubscriptions();
    const loads = postsService.getAllSubscriptions.mock.calls.length;

    await component.setPaused(channel() as any, true);

    expect(actions.setPaused).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-1' }), true);
    expect(postsService.getAllSubscriptions.mock.calls.length).toBe(loads + 1);
  });

  it('runs each action on the card it was asked from', async () => {
    const sub = channel() as any;

    await component.check(sub);
    await component.cancelCheck(sub);
    await component.redownload(sub);
    component.watch(sub);

    expect(actions.check).toHaveBeenCalledWith(sub);
    expect(actions.cancelCheck).toHaveBeenCalledWith(sub);
    expect(actions.redownload).toHaveBeenCalledWith(sub);
    expect(router.navigate).toHaveBeenCalledWith(['/'], {queryParams: {sub_id: 'sub-1'}});
    expect(postsService.getAllSubscriptions).toHaveBeenCalledTimes(3);
  });

  it('clears the form when subscribing is called off', () => {
    component.url = 'https://example.com/channel';
    component.name = 'Custom name';

    component.cancelSubscribe();

    expect(component.url).toBe('');
    expect(component.name).toBe('');
  });

  it('stops polling once the page is closed', async () => {
    listReturns(channel({ downloading: true, refresh_status: { phase: 'collecting', active: true } }));
    await component.loadSubscriptions();
    const loads = postsService.getAllSubscriptions.mock.calls.length;

    component.ngOnDestroy();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(postsService.getAllSubscriptions).toHaveBeenCalledTimes(loads);
  });

  it('does not reload when an action was cancelled', async () => {
    actions.unsubscribe.mockResolvedValue(false);
    listReturns(channel());
    await component.loadSubscriptions();
    const loads = postsService.getAllSubscriptions.mock.calls.length;

    await component.unsubscribe(channel() as any);

    expect(postsService.getAllSubscriptions.mock.calls.length).toBe(loads);
  });

  describe('the channels the link field offers', () => {
    const offered = (number: number, title: string) => {
      const id = `UC${String(number).padStart(22, '0')}`;
      return { id, title, handle: `@channel${number}`, url: `https://www.youtube.com/channel/${id}`, thumbnail: 'https://example.com/a.jpg' };
    };
    const [quiet, alpine] = [offered(1, 'Quiet Kitchen'), offered(2, 'Alpine Woodworks')];
    let answer: Subject<any>;
    let openPanel: any;

    beforeEach(() => {
      answer = new Subject();
      openPanel = vi.fn().mockName('openPanel');
      postsService.getAccountChannels = vi.fn().mockName('getAccountChannels').mockReturnValue(answer);
      component.channelsTrigger = { openPanel } as any;
    });

    it('are asked for once, when the field is first used', async () => {
      await component.loadSubscriptions();
      expect(postsService.getAccountChannels).not.toHaveBeenCalled();

      component.fieldFocused();
      answer.next({ channels: [quiet, alpine] });
      component.fieldFocused();

      expect(postsService.getAccountChannels).toHaveBeenCalledTimes(1);
      expect(component.channelOptions).toEqual([alpine, quiet]);
      expect(openPanel).toHaveBeenCalledTimes(1);
    });

    it('are only for an administrator when there are accounts', () => {
      postsService.config = { Advanced: { multi_user_mode: true } };
      postsService.user = { role: 'user' };
      component.fieldFocused();
      expect(postsService.getAccountChannels).not.toHaveBeenCalled();

      postsService.user = { role: 'admin' };
      component.fieldFocused();
      expect(postsService.getAccountChannels).toHaveBeenCalledTimes(1);
    });

    it('say that they are being read when that takes a moment', () => {
      component.fieldFocused();
      vi.advanceTimersByTime(299);
      expect(component.offersChannels).toBe(false);

      vi.advanceTimersByTime(1);
      expect(component.readingChannels).toBe(true);
      expect(openPanel).toHaveBeenCalledTimes(1);

      // Whoever closed the list meanwhile does not get it opened again.
      answer.next({ channels: [quiet] });
      expect(component.readingChannels).toBe(false);
      expect(component.offersChannels).toBe(true);
      expect(openPanel).toHaveBeenCalledTimes(1);
    });

    it('leave the field as it is when there are none, or they cannot be read', () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      component.fieldFocused();
      answer.error('YouTube did not answer. Try again in a moment.');
      vi.advanceTimersByTime(1000);

      expect(component.offersChannels).toBe(false);
      expect(component.subscribeError).toBeNull();
      expect(openPanel).not.toHaveBeenCalled();
    });

    it('do not open after the field was left', () => {
      component.fieldFocused();
      component.isFieldFocused = false;
      answer.next({ channels: [quiet] });

      expect(component.offersChannels).toBe(true);
      expect(openPanel).not.toHaveBeenCalled();
    });

    it('stop being read once the page is closed', () => {
      component.fieldFocused();
      component.ngOnDestroy();
      vi.advanceTimersByTime(1000);

      expect(answer.observed).toBe(false);
      expect(component.readingChannels).toBe(false);
    });

    it('are searched by what is typed, which is no link to subscribe to', async () => {
      component.fieldFocused();
      answer.next({ channels: [quiet, alpine] });
      component.url = 'quiet';
      component.urlChanged();

      expect(component.channelOptions).toEqual([quiet]);
      expect(component.isChannelSearch).toBe(true);
      await component.subscribe();
      expect(postsService.createSubscription).not.toHaveBeenCalled();

      component.url = 'https://www.youtube.com/@quiet';
      component.urlChanged();
      expect(component.channelOptions).toEqual([]);
      expect(component.isChannelSearch).toBe(false);
    });

    it('no longer have one that was subscribed to', async () => {
      component.fieldFocused();
      answer.next({ channels: [quiet, alpine] });
      postsService.createSubscription.mockReturnValue(of({ new_sub: { id: 'sub-9', name: quiet.title } }));
      listReturns(channel({ channel_id: quiet.id }));
      component.url = quiet.url;

      await component.subscribe();

      expect(postsService.createSubscription.mock.calls[0][0]).toBe(quiet.url);
      expect(component.channelOptions).toEqual([alpine]);
    });

    describe('on the page', () => {
      let fixture: ComponentFixture<SubscriptionsComponent>;
      const input = () => fixture.nativeElement.querySelector('input[name=url]') as HTMLInputElement;
      const options = () => Array.from(document.querySelectorAll<HTMLElement>('mat-option'));
      const button = () => fixture.nativeElement.querySelector('.subscribe-action') as HTMLButtonElement;
      const settle = async () => {
        fixture.detectChanges();
        await vi.advanceTimersByTimeAsync(10);
        fixture.detectChanges();
      };
      const type = async (text: string) => {
        input().value = text;
        input().dispatchEvent(new Event('input'));
        await settle();
      };

      beforeEach(async () => {
        postsService.service_initialized.next(true);
        postsService.createSubscription.mockReturnValue(NEVER);
        configureTestBed({
          imports: [SubscriptionsComponent],
          providers: [{ provide: PostsService, useValue: postsService }, { provide: SubscriptionActionsService, useValue: actions }]
        });
        fixture = TestBed.createComponent(SubscriptionsComponent);
        document.body.appendChild(fixture.nativeElement);
        await settle();
        input().focus();
        await settle();
      });

      afterEach(() => {
        fixture.destroy();
      });

      it('show the name of the one picked, and subscribe with its link', async () => {
        expect(input().getAttribute('role')).toBeNull();
        answer.next({ channels: [quiet, alpine] });
        await settle();
        expect(input().getAttribute('role')).toBe('combobox');
        expect(options().map(option => option.querySelector('.channel-title').textContent)).toEqual(['Alpine Woodworks', 'Quiet Kitchen']);

        await type('kitch');
        expect(options().length).toBe(1);
        expect(button()).toBeNull();

        options()[0].click();
        await settle();
        expect(input().value).toBe('Quiet Kitchen');
        expect(options().length).toBe(0);

        button().click();
        expect(postsService.createSubscription.mock.calls[0][0]).toBe(quiet.url);
      });

      it('say when none matches, and leave a link alone', async () => {
        answer.next({ channels: [quiet] });
        await type('nobody');
        expect(options().map(option => option.textContent.trim())).toEqual(['No channel matches that search.']);

        await type('https://www.youtube.com/@nobody');
        expect(options().length).toBe(0);
        expect(input().value).toBe('https://www.youtube.com/@nobody');
        expect(button()).not.toBeNull();
      });

      it('are not mentioned to somebody without any', async () => {
        answer.next({ channels: [] });
        await type('something');

        expect(input().getAttribute('role')).toBeNull();
        expect(options().length).toBe(0);
        expect(button()).not.toBeNull();
      });
    });
  });

  describe('what a card says', () => {
    it('names the state of a subscription that needs attention', () => {
      expect(component.statusText(channel({ name: null }) as any)).toBe('Couldn\'t read this link');
      expect(component.statusText(channel({ paused: true }) as any)).toBe('Paused');
      expect(component.statusText(channel({ refresh_status: { phase: 'error' } }) as any)).toBe('Last check didn\'t finish');
    });

    it('counts what is still downloading', () => {
      const sub = channel({ refresh_status: { phase: 'queued', pending_download_count: 2 } });

      expect(component.statusText(sub as any)).toBe('Downloading 2 new');
      expect(component.state(sub as any)).toBe('downloading');
      expect(component.isBusy(sub as any)).toBe(true);
      expect(component.isChecking(sub as any)).toBe(false);
    });

    it('says a check is under way', () => {
      const sub = channel({ downloading: true, refresh_status: { phase: 'collecting', active: true } });

      expect(component.statusText(sub as any)).toBe('Checking for new uploads');
      expect(component.isChecking(sub as any)).toBe(true);
    });

    it('says a subscription is in line for its check', () => {
      const sub = channel({ refresh_status: { phase: 'waiting', active: true } });

      expect(component.statusText(sub as any)).toBe('Waiting to check');
      expect(component.state(sub as any)).toBe('waiting');
      expect(component.isChecking(sub as any)).toBe(true);
    });

    it('says when a quiet subscription was last checked', () => {
      const sub = channel({ refresh_status: { phase: 'complete', completed_at: Date.now() - 5 * 60_000 } });

      expect(component.statusText(sub as any)).toContain('Checked');
      expect(component.statusText(channel({ refresh_status: { phase: 'idle' } }) as any)).toBe('Not checked yet');
    });

    it('stands in for a cover with the first letter of the name', () => {
      expect(component.initial(channel() as any)).toBe('A');
      expect(component.initial(channel({ name: null }) as any)).toBe('?');
    });

    it('previews the newest download, and shows the channel\'s avatar until there is one', () => {
      actions.artworkURL.mockReturnValue('/api/subscriptionArtwork/sub-1?v=1');

      expect(component.coverURL(channel() as any)).toBe('/api/subscriptionArtwork/sub-1?v=1');
      expect(component.coverIsAvatar(channel() as any)).toBe(true);
      // A playlist's own image is a cover like any thumbnail, not an avatar.
      expect(component.coverIsAvatar(playlist() as any)).toBe(false);

      actions.coverURL.mockReturnValue('/api/thumbnail/file-1');
      expect(component.coverURL(channel() as any)).toBe('/api/thumbnail/file-1');
      expect(component.coverIsAvatar(channel() as any)).toBe(false);
    });
  });
});
