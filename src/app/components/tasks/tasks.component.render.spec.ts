import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { Clipboard } from '@angular/cdk/clipboard';
import { of } from 'rxjs';
import { Task } from 'api-types';

import { TasksComponent } from './tasks.component';
import { PostsService } from 'app/posts.services';
import { configureTestBed } from '../../../testing/test-bed';

// The cards as the page draws them.
describe('TasksComponent cards', () => {
  let fixture: ComponentFixture<TasksComponent>;

  const task = (overrides: Partial<Task>): Task => ({
    key: 'backup_local_db', title: 'Backup DB', last_ran: 0, last_confirmed: 0, running: false, confirming: false,
    data: null, error: null, schedule: null, ...overrides
  });
  const result = {tracks: 40, listed: 42, total: 42, complete: true, added: 3, removed: 1, deleted: 1, kept: 0, waiting: 0,
    not_found: 0, failed: 0};
  const spotify = task({
    key: 'spotify_playlist_1', title: 'Spotify: Mix', options: {type: 'audio'}, result,
    spotify: {uid: '1', url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', name: 'Mix', type: 'audio' as any}
  });
  const youtube = task({
    key: 'youtube_playlist_2', title: 'YouTube: Favorites', options: {type: 'video'}, result: {...result, unavailable: 2},
    youtube: {uid: '2', url: 'https://www.youtube.com/playlist?list=PLabc', name: 'Favorites', type: 'video' as any}
  });

  function render(...tasks: Task[]) {
    const postsService = {
      initialized: true,
      service_initialized: of(true),
      config: { Advanced: { default_downloader: 'yt-dlp' } },
      getTasks: vi.fn().mockReturnValue(of({ tasks }))
    };
    TestBed.resetTestingModule();
    configureTestBed({
      imports: [TasksComponent],
      providers: [
        { provide: PostsService, useValue: postsService },
        { provide: MatDialog, useValue: { open: vi.fn() } },
        { provide: Clipboard, useValue: { copy: vi.fn() } }
      ]
    }).compileComponents();
    fixture = TestBed.createComponent(TasksComponent);
    fixture.detectChanges();
  }

  const card = (title: string): HTMLElement => [...fixture.nativeElement.querySelectorAll('.task-card, article, li')]
    .find((element: HTMLElement) => element.textContent.includes(title) && element.querySelector('.task-actions'));
  const text = (element: HTMLElement) => element.textContent.replace(/\s+/g, ' ');
  const link = (element: HTMLElement, label: string): HTMLAnchorElement => [...element.querySelectorAll('a')]
    .find((anchor: HTMLAnchorElement) => anchor.textContent.includes(label));

  afterEach(() => fixture?.destroy());

  it('gives a YouTube playlist its result in videos, a link to YouTube, and Stop syncing', () => {
    render(spotify, youtube);

    const youtube_card = card('YouTube: Favorites');
    expect(text(youtube_card)).toContain('40 of 42 videos in the library · 3 new · 1 removed · 2 private or deleted · 0 failed');
    expect(text(youtube_card)).toContain('with its videos');
    expect(link(youtube_card, 'Open on YouTube').getAttribute('href')).toBe('https://www.youtube.com/playlist?list=PLabc');
    expect(link(youtube_card, 'Open in Spotify')).toBeUndefined();
    expect(text(youtube_card)).toContain('Stop syncing');

    const spotify_card = card('Spotify: Mix');
    expect(text(spotify_card)).toContain('40 of 42 tracks in the library');
    expect(link(spotify_card, 'Open in Spotify').getAttribute('href')).toBe('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M');
    expect(link(spotify_card, 'Open on YouTube')).toBeUndefined();
  });

  it('says when YouTube listed only part of the playlist', () => {
    render({...youtube, result: {...youtube.result, complete: false}});
    expect(text(card('YouTube: Favorites'))).toContain('YouTube listed only part of the playlist, so nothing was removed.');
  });

  it('says what the last trickplay run made and deleted', () => {
    const trickplay = (last_result?: object) => task({key: 'generate_trickplay', title: 'Trickplay', result: last_result as Task['result']});
    render(trickplay());
    expect(text(card('Trickplay'))).not.toContain('skipped ·');

    render(trickplay({generated: 3, skipped: 12, failed: 1}));
    expect(text(card('Trickplay'))).toContain('3 made · 12 skipped · 1 failed');
    expect(text(card('Trickplay'))).not.toContain('Deleted');

    render(trickplay({deleted: 15}));
    expect(text(card('Trickplay'))).toContain('Deleted the images of 15 videos');
    expect(text(card('Trickplay'))).not.toContain('made ·');

    render(trickplay({deleted: 15, generated: 16, skipped: 0, failed: 0}));
    expect(text(card('Trickplay'))).toContain('Deleted the images of 15 videos');
    expect(text(card('Trickplay'))).toContain('16 made · 0 skipped · 0 failed');
  });

  it('opens a task\'s settings under its row, and leaves every card as it was', () => {
    render(task({key: 'missing_files_check', title: 'Missing files check'}), task({}), youtube, spotify);
    const cards = () => [...fixture.nativeElement.querySelectorAll('.task-card')].map((element: HTMLElement) => element.querySelector('.task-title').textContent);
    const order = ['Spotify: Mix', 'YouTube: Favorites', 'Missing files check', 'Backup DB'];
    expect([...fixture.nativeElement.querySelectorAll('.task-group-title')].map((element: HTMLElement) => element.textContent))
      .toEqual(['Subscriptions and playlists', 'Clean up', 'Maintenance']);
    expect(cards()).toEqual(order);

    fixture.componentInstance.toggleSettings(fixture.componentInstance.tasks.find(entry => entry.key === 'spotify_playlist_1'));
    fixture.detectChanges();

    expect(cards()).toEqual(order);
    const panel: HTMLElement = fixture.nativeElement.querySelector('.task-settings-panel');
    expect(panel.id).toBe('task-settings-spotify_playlist_1');
    expect(panel.previousElementSibling).toBe(card('Spotify: Mix'));
    expect(text(panel)).toContain('Spotify: Mix');
    expect(card('Spotify: Mix').querySelector('[aria-controls]').getAttribute('aria-controls')).toBe(panel.id);
  });
});
