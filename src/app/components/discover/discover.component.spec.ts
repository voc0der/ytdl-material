import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { HttpErrorResponse } from '@angular/common/http';
import { Subject, of, throwError } from 'rxjs';
import { configureTestBed } from '../../../testing/test-bed';
import { PostsService } from 'app/posts.services';
import { StreamPlayerDialogComponent } from 'app/dialogs/stream-player-dialog/stream-player-dialog.component';
import { DiscoverComponent } from './discover.component';
import { DiscoverStateService } from './discover-state.service';

describe('DiscoverComponent', () => {
  let fixture: ComponentFixture<DiscoverComponent>;
  let posts: any;
  let dialog: any;
  let pages: Record<string, any>;
  let observers: {callback: (entries: any[]) => void; options: IntersectionObserverInit; targets: Element[]; connected: boolean}[];

  const video = (id: string, overrides = {}) => ({
    kind: 'video', id, url: `https://www.youtube.com/watch?v=${id}`, title: `Video ${id}`, uploader: 'Someone',
    channel_url: 'https://www.youtube.com/channel/UCchannel', thumbnail: `https://i.ytimg.com/vi/${id}/mq.jpg`,
    follower_count: null, duration: 61, view_count: 1500, upload_date: null, live: false, in_library: false, ...overrides
  });
  const channel = {
    kind: 'channel', id: 'UCXuqSBlHAE6Xw-yeJA0Tunw', url: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw', title: 'Linus Tech Tips',
    uploader: 'Linus Tech Tips', channel_url: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw', thumbnail: 'https://yt3.example/avatar',
    follower_count: 16900000, duration: null, view_count: null, upload_date: null, live: false, in_library: false
  };
  const videos = (prefix: string, count: number) => Array.from({length: count}, (_, index) => video(`${prefix}${index}`));
  const page = (items: any[], next_cursor: string | null = null, extra = {}) => ({feed: 'x', source: 'yt-dlp', items, next_cursor, ...extra});
  const key = (request: any) => [request.feed, request.query ?? request.channel ?? '', request.cursor ?? ''].join('|');

  async function render(options = {recommended: false, popular_source: 'youtube_api'}, inputs: Record<string, unknown> = {}) {
    dialog = {open: vi.fn()};
    posts = {
      theme: {ghost_primary: '#000', ghost_secondary: '#111'},
      locale: null,
      getDiscoverOptions: vi.fn().mockReturnValue(of(options)),
      discover: vi.fn((request: any) => {
        const answer = pages[key(request)];
        if (answer instanceof HttpErrorResponse) return throwError(() => answer);
        return answer?.subscribe ? answer : of(answer ?? page([]));
      }),
      downloadFile: vi.fn().mockReturnValue(of({download: {uid: 'd'}})),
      openSnackBar: vi.fn()
    };
    configureTestBed({
      imports: [DiscoverComponent],
      providers: [{provide: PostsService, useValue: posts}, {provide: MatDialog, useValue: dialog}]
    });
    await TestBed.compileComponents();
    create(inputs);
  }

  function create(inputs: Record<string, unknown> = {}) {
    fixture = TestBed.createComponent(DiscoverComponent);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  }

  const host = (): HTMLElement => fixture.nativeElement;
  const pill = (name: string) => host().querySelector<HTMLButtonElement>(`.discover-pill-${name}`);
  const cards = () => Array.from(host().querySelectorAll('app-unified-file-card'));
  const titles = () => cards().map(card => card.querySelector('strong')?.textContent);
  const update = () => fixture.detectChanges();
  // The newest observer reports the end of the results coming within reach, or leaving it.
  const scrollNear = (near = true) => {
    const observer = observers[observers.length - 1];
    observer.callback([{isIntersecting: near, target: observer.targets[0]}]);
    update();
  };

  beforeEach(() => {
    pages = {};
    observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      private record: (typeof observers)[number];
      constructor(callback: (entries: any[]) => void, options: IntersectionObserverInit) {
        this.record = {callback, options, targets: [], connected: true};
        observers.push(this.record);
      }
      observe(target: Element) { this.record.targets.push(target); }
      disconnect() { this.record.connected = false; }
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('starts on Popular with Not in Library on, and hides what the library has', async () => {
    pages['popular||'] = page([video('aaa'), video('bbb', {in_library: true}), video('ccc')]);
    await render();

    expect(posts.discover).toHaveBeenCalledWith({feed: 'popular', cursor: null});
    expect(pill('popular').getAttribute('aria-pressed')).toBe('true');
    expect(pill('not-in-library').getAttribute('aria-pressed')).toBe('true');
    expect(titles()).toEqual(['Video aaa', 'Video ccc']);
    expect(host().querySelector('.discover-hidden-note').textContent).toContain('1 video you already have is hidden.');

    pill('not-in-library').click();
    update();
    expect(titles()).toEqual(['Video aaa', 'Video bbb', 'Video ccc']);
    expect(host().querySelector('.in-library-badge')).not.toBeNull();
  });

  it('offers Recommended only when the server has cookies', async () => {
    await render();
    expect(pill('recommended')).toBeNull();

    TestBed.resetTestingModule();
    await render({recommended: true, popular_source: 'youtube_api'});
    pill('recommended').click();
    update();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'recommended', cursor: null});
    expect(pill('recommended').getAttribute('aria-pressed')).toBe('true');
    expect(pill('popular').getAttribute('aria-pressed')).toBe('false');
  });

  it('says where Popular comes from without an API key', async () => {
    await render({recommended: false, popular_source: 'chart'});
    expect(host().querySelector('.discover-note').textContent).toContain('most played music videos');
  });

  it('makes a search its own pill in place of the feed, with channels first and browsable', async () => {
    pages['popular||'] = page([video('aaa')]);
    pages['search|nvidia|'] = page([channel, video('ddd')]);
    pages['channel|https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw|'] = page([video('eee', {uploader: 'Linus Tech Tips'})], null, {
      channel: {title: 'Linus Tech Tips', url: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw', follower_count: 16900000, thumbnail: null}
    });
    await render();

    const input = host().querySelector<HTMLInputElement>('.discover-search input');
    input.value = '  nvidia ';
    input.dispatchEvent(new Event('input'));
    host().querySelector('form').dispatchEvent(new Event('submit'));
    update();

    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'search', query: 'nvidia', cursor: null});
    expect(pill('popular').getAttribute('aria-pressed')).toBe('false');
    expect(pill('search').getAttribute('aria-pressed')).toBe('true');
    expect(pill('search').textContent).toContain('nvidia');
    const first = host().querySelector('.row').firstElementChild;
    expect(first.querySelector('.discover-channel-card').textContent).toContain('Linus Tech Tips');
    expect(first.textContent).toContain('16.9M subscribers');
    expect(titles()).toEqual(['Video ddd']);

    host().querySelector<HTMLButtonElement>('.discover-channel-card').click();
    update();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'channel', channel: 'https://www.youtube.com/channel/UCXuqSBlHAE6Xw-yeJA0Tunw', cursor: null});
    expect(pill('channel').getAttribute('aria-pressed')).toBe('true');
    expect(pill('search').getAttribute('aria-pressed')).toBe('false');
    expect(host().querySelector('.discover-channel-title').textContent).toBe('Linus Tech Tips');
    expect(titles()).toEqual(['Video eee']);

    // The search is still there to go back to, until it is closed.
    pill('search').click();
    update();
    expect(titles()).toEqual(['Video ddd']);
    host().querySelector<HTMLButtonElement>('.discover-pill-search + .discover-pill-remove').click();
    update();
    expect(pill('search')).toBeNull();
    expect(pill('popular').getAttribute('aria-pressed')).toBe('true');
    expect(titles()).toEqual(['Video aaa']);
  });

  it('plays a card as a stream over the page', async () => {
    pages['popular||'] = page([video('aaa')]);
    await render();
    host().querySelector<HTMLElement>('app-unified-file-card mat-card').click();
    expect(dialog.open).toHaveBeenCalledWith(StreamPlayerDialogComponent, expect.objectContaining({
      data: {url: 'https://www.youtube.com/watch?v=aaa', title: 'Video aaa', uploader: 'Someone', thumbnail: 'https://i.ytimg.com/vi/aaa/mq.jpg'}
    }));
  });

  it('downloads card after card from the button where the menu would be, each once, without opening anything', async () => {
    pages['popular||'] = page([video('aaa'), video('bbb'), video('ccc')]);
    await render();
    const buttons = () => Array.from(host().querySelectorAll<HTMLButtonElement>('.discover-download'));
    expect(host().querySelector('.menuButton:not(.discover-download)')).toBeNull();

    for (const button of buttons()) button.click();
    buttons()[0].click();
    update();

    expect(posts.downloadFile.mock.calls.map(call => call[0])).toEqual([
      'https://www.youtube.com/watch?v=aaa', 'https://www.youtube.com/watch?v=bbb', 'https://www.youtube.com/watch?v=ccc'
    ]);
    expect(buttons().every(button => button.disabled)).toBe(true);
    expect(dialog.open).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Video aaa', 'Video bbb', 'Video ccc']);
  });

  it('loads more from the cursor, and fetches ahead when the filter leaves a page sparse', async () => {
    pages['popular||'] = page([video('aaa'), video('bbb', {in_library: true})], '24');
    pages['popular||24'] = page([video('ccc')], '48');
    pages['popular||48'] = page([video('ddd')], '72');
    pages['popular||72'] = page([video('eee')], null);
    await render();

    // Two pages are fetched ahead on their own, then it waits to be asked.
    expect(posts.discover.mock.calls.map(call => call[0].cursor)).toEqual([null, '24', '48']);
    expect(titles()).toEqual(['Video aaa', 'Video ccc', 'Video ddd']);
    host().querySelector<HTMLButtonElement>('.discover-more button').click();
    update();
    expect(titles()).toEqual(['Video aaa', 'Video ccc', 'Video ddd', 'Video eee']);
    expect(host().querySelector('.discover-more')).toBeNull();
    expect(host().querySelector('.discover-end').textContent).toContain("That's the end of this feed.");
    // Off Auto, scrolling never loads anything.
    expect(observers).toEqual([]);
  });

  it('on Auto, loads the next page as the end of the results scrolls near, in place of Load more', async () => {
    const second = new Subject<any>();
    pages['popular||'] = page(videos('a', 12), '24');
    pages['popular||24'] = second;
    pages['popular||48'] = page(videos('c', 12), null);
    await render(undefined, {autoLoad: true});

    expect(host().querySelector('.discover-more button')).toBeNull();
    expect(observers.length).toBe(1);
    expect(observers[0].targets).toEqual([host().querySelector('.discover-more .discover-auto-load-line')]);
    expect(observers[0].options).toEqual({root: null, rootMargin: '0px 0px 50% 0px'});

    scrollNear(false);
    expect(posts.discover).toHaveBeenCalledTimes(1);

    scrollNear();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'popular', cursor: '24'});
    expect(host().querySelector('.discover-more mat-spinner')).not.toBeNull();
    expect(host().querySelector('.discover-auto-load-line')).toBeNull();
    expect(observers[0].connected).toBe(false);

    // Where the page scrolls in an element, the reach is measured from that element's bottom.
    host().style.overflowY = 'auto';
    second.next(page(videos('b', 12), '48'));
    update();
    expect(observers.length).toBe(2);
    expect(observers[1].options.root).toBe(host());

    // A page too short to push the end out of reach asks for the next at once.
    scrollNear();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'popular', cursor: '48'});
    expect(titles().length).toBe(36);
    expect(host().querySelector('.discover-more')).toBeNull();
    expect(observers.every(observer => !observer.connected)).toBe(true);
  });

  it('on Auto, keeps loading past what the filter hides, says so above the results, and says where the feed ends', async () => {
    pages['popular||'] = page([...videos('a', 12), video('had', {in_library: true})], '24');
    pages['popular||24'] = page([...videos('b', 12), video('got', {in_library: true})], '48');
    pages['popular||48'] = page(videos('c', 12), null);
    await render(undefined, {autoLoad: true});
    const results = host().querySelector('.discover-results');
    const hiddenNotes = () => Array.from(host().querySelectorAll('.discover-hidden-note'));

    // By the filter, not under the results where the next page loads.
    expect(hiddenNotes().map(note => note.textContent.trim())).toEqual(['1 video you already have is hidden.']);
    expect(hiddenNotes()[0].closest('.library-header')).not.toBeNull();
    expect(results.lastElementChild.classList.contains('discover-more')).toBe(true);

    scrollNear();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'popular', cursor: '24'});
    expect(hiddenNotes().map(note => note.textContent.trim())).toEqual(['2 videos you already have are hidden.']);
    expect(results.lastElementChild.classList.contains('discover-more')).toBe(true);
    expect(host().querySelector('.discover-end')).toBeNull();

    scrollNear();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'popular', cursor: '48'});
    expect(titles().length).toBe(36);

    // Out of pages: the end is said where the next one would have loaded.
    expect(host().querySelector('.discover-more')).toBeNull();
    expect(results.lastElementChild.classList.contains('discover-end')).toBe(true);
    expect(results.lastElementChild.textContent).toContain("That's the end of this feed.");
    expect(hiddenNotes()).toHaveLength(1);
  });

  it('says in place of the results when the filter hides all of them, and nothing else', async () => {
    pages['popular||'] = page([video('aaa', {in_library: true})]);
    await render(undefined, {autoLoad: true});

    expect(titles()).toEqual([]);
    expect(host().querySelector('.discover-results .empty-state').textContent).toContain('1 video you already have is hidden.');
    expect(host().querySelector('.discover-hidden-note')).toBeNull();
    expect(host().querySelector('.discover-end')).toBeNull();
  });

  it.each([
    [{autoLoad: true, cardLayout: 'grid'}, true, ''],
    [{autoLoad: false, cardLayout: 'grid'}, false, 'col-6 col-lg-4 medium-col'],
    [{autoLoad: true, cardLayout: 'list', cardColumnClass: 'col-12'}, false, 'col-12']
  ])('lays the cards out as the library does with %o', async (inputs, auto_grid, cell_columns) => {
    pages['popular||'] = page([channel, ...videos('a', 3)]);
    await render(undefined, {cardColumnClass: 'col-6 col-lg-4 medium-col', ...inputs});

    const row = host().querySelector('.discover-results > .row');
    expect(row.classList.contains('discover-auto-grid')).toBe(auto_grid);
    const cells = Array.from(row.children);
    expect(cells).toHaveLength(4);
    for (const cell of cells) {
      expect(Array.from(cell.classList).filter(name => name.includes('col')).join(' ')).toBe(cell_columns);
    }
  });

  it('lays the loading cards out the same way', async () => {
    pages['popular||'] = new Subject<any>();
    await render(undefined, {autoLoad: true, cardColumnClass: 'col-6 col-lg-4 medium-col'});

    const row = host().querySelector('.discover-results > .row');
    expect(row.classList).toContain('discover-auto-grid');
    expect(row.children.length).toBeGreaterThan(0);
    expect(Array.from(row.children).every(cell => !cell.className.includes('col'))).toBe(true);
  });

  it('says why it could not load, and tries again', async () => {
    pages['popular||'] = new HttpErrorResponse({status: 502, error: {error: 'YouTube did not answer. Try again in a moment.'}}) as any;
    await render();
    expect(host().querySelector('[role="alert"]').textContent).toContain('YouTube did not answer');

    pages['popular||'] = page([video('aaa')]);
    host().querySelector<HTMLButtonElement>('[role="alert"] button').click();
    update();
    expect(titles()).toEqual(['Video aaa']);
  });

  it('says why the options could not be read, and asks for them again', async () => {
    await render();
    fixture.destroy();
    const state = TestBed.inject(DiscoverStateService);
    state.options = null;
    state.clearResults();
    posts.getDiscoverOptions.mockReturnValue(throwError(() => new HttpErrorResponse({status: 500, error: {error: 'The server is starting.'}})));
    create();
    expect(host().querySelector('[role="alert"]').textContent).toContain('The server is starting.');

    posts.getDiscoverOptions.mockReturnValue(of({recommended: false, popular_source: 'youtube_api'}));
    pages['popular||'] = page([video('aaa')]);
    host().querySelector<HTMLButtonElement>('[role="alert"] button').click();
    update();
    expect(host().querySelector('[role="alert"]')).toBeNull();
    expect(titles()).toEqual(['Video aaa']);
  });

  it('goes back to Popular when the cookies Recommended needs have been removed', async () => {
    await render({recommended: true, popular_source: 'youtube_api'});
    pill('recommended').click();
    fixture.destroy();
    TestBed.inject(DiscoverStateService).options = null;
    posts.getDiscoverOptions.mockReturnValue(of({recommended: false, popular_source: 'youtube_api'}));

    create();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'popular', cursor: null});
    expect(pill('popular').getAttribute('aria-pressed')).toBe('true');
    expect(pill('recommended')).toBeNull();
  });

  it('keeps a browsed channel a press away until it is removed, and clears the search field without leaving the feed', async () => {
    const channel_request = {feed: 'channel', channel: channel.url, cursor: null};
    await render();
    fixture.componentInstance.browseChannel(channel as any);
    update();
    expect(posts.discover).toHaveBeenLastCalledWith(channel_request);

    pill('popular').click();
    update();
    expect(pill('channel').getAttribute('aria-pressed')).toBe('false');
    pill('channel').click();
    update();
    expect(posts.discover).toHaveBeenLastCalledWith(channel_request);
    expect(pill('channel').getAttribute('aria-pressed')).toBe('true');

    fixture.componentInstance.query = 'half typed';
    fixture.changeDetectorRef.markForCheck();
    update();
    host().querySelector<HTMLButtonElement>('.discover-search .kit-icon-button').click();
    update();
    expect(host().querySelector<HTMLInputElement>('.discover-search input').value).toBe('');
    expect(pill('channel').getAttribute('aria-pressed')).toBe('true');

    host().querySelector<HTMLButtonElement>('.discover-pill-channel + .discover-pill-remove').click();
    update();
    expect(pill('channel')).toBeNull();
    expect(posts.discover).toHaveBeenLastCalledWith({feed: 'popular', cursor: null});
  });

  it('writes a subscriber count out in full where the browser cannot shorten it', async () => {
    await render();
    const format = vi.spyOn(Intl, 'NumberFormat').mockImplementation(() => { throw new RangeError('Unsupported notation'); });
    expect(fixture.componentInstance.followersLabel(16900000)).toBe('16900000 subscribers');
    format.mockRestore();
  });

  it('ignores an answer for a feed that has since been left', async () => {
    const slow = new Subject<any>();
    pages['popular||'] = slow;
    pages['search|cats|'] = page([video('cat')]);
    await render();
    const component = fixture.componentInstance;
    component.query = 'cats';
    component.submitSearch();
    update();
    slow.next(page([video('aaa')]));
    update();
    expect(titles()).toEqual(['Video cat']);
  });

  it('comes back to the same feed and results after the tab is left', async () => {
    pages['search|nvidia|'] = page([video('ddd')]);
    await render();
    fixture.componentInstance.query = 'nvidia';
    fixture.componentInstance.submitSearch();
    update();
    const calls = posts.discover.mock.calls.length;

    fixture.destroy();
    create();
    await fixture.whenStable();
    expect(posts.discover.mock.calls.length).toBe(calls);
    expect(posts.getDiscoverOptions).toHaveBeenCalledTimes(1);
    expect(pill('search').getAttribute('aria-pressed')).toBe('true');
    expect(host().querySelector<HTMLInputElement>('.discover-search input').value).toBe('nvidia');
    expect(titles()).toEqual(['Video ddd']);
    expect(TestBed.inject(DiscoverStateService).sourceKey()).toBe('search:nvidia');
  });
});
