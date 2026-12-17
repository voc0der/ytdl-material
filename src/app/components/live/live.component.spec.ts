import { BreakpointObserver } from '@angular/cdk/layout';
import { MatDialog } from '@angular/material/dialog';
import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { configureTestBed } from '../../../testing/test-bed';
import { StreamPlayerDialogComponent } from 'app/dialogs/stream-player-dialog/stream-player-dialog.component';
import { PostsService } from 'app/posts.services';
import { DiscoverStateService } from '../discover/discover-state.service';
import { LiveComponent } from './live.component';

describe('LiveComponent', () => {
  let fixture: ComponentFixture<LiveComponent>;
  let posts: any;
  let dialog: any;
  let narrow: BehaviorSubject<{matches: boolean}>;

  const stream = (id: string, viewer_count: number, overrides = {}) => ({
    kind: 'video', id, url: `https://www.youtube.com/watch?v=${id}`, title: `Stream ${id}`, uploader: 'Someone',
    channel_url: null, thumbnail: `https://i.ytimg.com/vi/${id}/mq.jpg`, follower_count: null, duration: null, view_count: null,
    viewer_count, upload_date: null, live: true, in_library: false, ...overrides
  });
  const page = (items: any[], next_cursor: string | null = null) => ({feed: 'live', source: 'yt-dlp', items, next_cursor});
  const host = (): HTMLElement => fixture.nativeElement;
  const titles = () => Array.from(host().querySelectorAll('app-unified-file-card')).map(card => card.querySelector('strong, .list-title')?.textContent);

  async function render(answer = of(page([stream('aaa', 35846), stream('bbb', 900, {in_library: true})]))) {
    dialog = {open: vi.fn()};
    narrow = new BehaviorSubject({matches: false});
    posts = {
      theme: {ghost_primary: '#000', ghost_secondary: '#111'}, locale: null, card_size: 'medium',
      getDiscoverOptions: vi.fn(), discover: vi.fn().mockReturnValue(answer)
    };
    configureTestBed({
      imports: [LiveComponent],
      providers: [{provide: PostsService, useValue: posts}, {provide: MatDialog, useValue: dialog},
        {provide: BreakpointObserver, useValue: {observe: () => narrow}}]
    });
    await TestBed.compileComponents();
    create();
  }

  function create() {
    fixture = TestBed.createComponent(LiveComponent);
    fixture.detectChanges();
  }

  it('lists what is live under its own title, with none of Discover\'s pills, search or downloads', async () => {
    await render();
    expect(posts.discover.mock.calls).toEqual([[{feed: 'live', cursor: null}]]);
    // Refused by the server while Discover itself is off.
    expect(posts.getDiscoverOptions).not.toHaveBeenCalled();
    expect(host().querySelector('h1').textContent).toBe('Live');
    expect(host().querySelector('.discover-pills, .discover-search, .discover-download, .discover-note')).toBeNull();
    // One already downloaded is still shown: there is no filter here to turn off.
    expect(titles()).toEqual(['Stream aaa', 'Stream bbb']);
    expect(host().textContent).toContain('35.8K watching');
  });

  it('plays a stream over the page', async () => {
    await render();
    host().querySelector<HTMLElement>('app-unified-file-card mat-card').click();
    expect(dialog.open).toHaveBeenCalledWith(StreamPlayerDialogComponent, expect.objectContaining({
      data: {url: 'https://www.youtube.com/watch?v=aaa', title: 'Stream aaa', uploader: 'Someone', thumbnail: 'https://i.ytimg.com/vi/aaa/mq.jpg'}
    }));
  });

  it('asks again on each visit, and leaves the home page\'s Discover as it was', async () => {
    await render();
    fixture.destroy();
    create();
    expect(posts.discover).toHaveBeenCalledTimes(2);
    const home = TestBed.inject(DiscoverStateService);
    expect(home.source).toEqual({feed: 'popular'});
    expect(home.items).toEqual([]);
    expect(home.notInLibrary).toBe(true);
  });

  it('lists a stream per row on a phone', async () => {
    await render();
    expect(host().querySelector('.list-card')).toBeNull();
    narrow.next({matches: true});
    fixture.detectChanges();
    expect(host().querySelectorAll('.list-card')).toHaveLength(2);
    expect(host().querySelector('.discover-results > .row > .col-12')).not.toBeNull();
    expect(host().querySelector('.discover-search')).toBeNull();
  });

  it('says why it could not load, and tries the same feed again', async () => {
    await render(throwError(() => new HttpErrorResponse({status: 404, error: {error: 'Live is turned off.'}})));
    expect(host().querySelector('[role="alert"]').textContent).toContain('Live is turned off.');
    posts.discover.mockReturnValue(of(page([stream('ccc', 5)])));
    host().querySelector<HTMLButtonElement>('[role="alert"] button').click();
    fixture.detectChanges();
    expect(posts.getDiscoverOptions).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Stream ccc']);
  });

  it('says so when nothing is listed', async () => {
    await render(of(page([])));
    expect(host().querySelector('.empty-state').textContent).toContain('YouTube listed no live streams.');
    expect(host().querySelector('.empty-state').textContent).not.toContain('Try another search');
  });
});
