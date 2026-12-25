import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { Subject, of, throwError } from 'rxjs';
import { FileType, SpotifyPlaylist, YouTubePlaylist } from 'api-types';

import { PlaylistSyncDialogComponent, PlaylistSyncDialogData } from './playlist-sync-dialog.component';
import { PostsService } from 'app/posts.services';
import { configureTestBed } from '../../../testing/test-bed';

describe('PlaylistSyncDialogComponent', () => {
  let fixture: ComponentFixture<PlaylistSyncDialogComponent>;
  let component: PlaylistSyncDialogComponent;
  let postsService: any;
  let dialogRef: any;

  const URL = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M';
  const playlist = (overrides: Partial<SpotifyPlaylist> = {}): SpotifyPlaylist => ({
    id: '37i9dQZF1DXcBWIGoYBM5M', url: URL, name: 'Today’s Top Hits', owner: 'Spotify', cover_url: 'https://i.scdn.co/image/large',
    track_count: 50, total: 50, complete: true, ...overrides
  });

  function open(response: any, data: Partial<PlaylistSyncDialogData> = {}) {
    postsService.getSpotifyPlaylist.mockReturnValue(response);
    postsService.getYouTubePlaylist.mockReturnValue(response);
    TestBed.resetTestingModule();
    configureTestBed({
      imports: [PlaylistSyncDialogComponent],
      providers: [
        { provide: MAT_DIALOG_DATA, useValue: {source: 'spotify', url: URL, preferredType: FileType.AUDIO, ...data} },
        { provide: MatDialogRef, useValue: dialogRef },
        { provide: PostsService, useValue: postsService }
      ]
    }).compileComponents();
    fixture = TestBed.createComponent(PlaylistSyncDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  const text = () => fixture.nativeElement.textContent.replace(/\s+/g, ' ');
  const button = (label: string): HTMLButtonElement => [...fixture.nativeElement.querySelectorAll('button')]
    .find((candidate: HTMLButtonElement) => candidate.textContent.trim().endsWith(label));

  beforeEach(() => {
    postsService = {
      getSpotifyPlaylist: vi.fn().mockName('getSpotifyPlaylist'),
      syncSpotifyPlaylist: vi.fn().mockName('syncSpotifyPlaylist'),
      getYouTubePlaylist: vi.fn().mockName('getYouTubePlaylist'),
      syncYouTubePlaylist: vi.fn().mockName('syncYouTubePlaylist')
    };
    dialogRef = { close: vi.fn().mockName('close') };
  });

  it('shows the playlist and asks whether to sync it as audio or video', () => {
    open(of({success: true, playlist: playlist(), sync: null}));

    expect(postsService.getSpotifyPlaylist).toHaveBeenCalledWith(URL);
    expect(text()).toContain('Today’s Top Hits');
    expect(text()).toContain('50 tracks · Spotify');
    expect(text()).toContain('Download its tracks as audio or video?');
    expect(text()).not.toContain('only the first');
    expect(fixture.nativeElement.querySelector('.playlist-cover img').getAttribute('src')).toBe('https://i.scdn.co/image/large');
    // Only Audio was on, so audio is the suggestion.
    expect(button('Audio').classList).toContain('kit-primary');
    expect(button('Video').classList).not.toContain('kit-primary');
  });

  it('starts the sync with the type picked and closes with the answer', () => {
    open(of({success: true, playlist: playlist(), sync: null}));
    const answer = {success: true, created: true, already_running: false, task_key: 'spotify_playlist_1', playlist: playlist()};
    postsService.syncSpotifyPlaylist.mockReturnValue(of(answer));

    button('Video').click();

    expect(postsService.syncSpotifyPlaylist).toHaveBeenCalledWith(URL, FileType.VIDEO);
    expect(dialogRef.close).toHaveBeenCalledWith(answer);
  });

  it('suggests the type a playlist is synced as already, and says it is synced', () => {
    open(of({success: true, playlist: playlist(), sync: {uid: '1', url: URL, name: 'Today’s Top Hits', type: FileType.VIDEO}}));
    expect(text()).toContain('You sync this playlist already.');
    expect(button('Video').classList).toContain('kit-primary');
    expect(button('Audio').classList).not.toContain('kit-primary');
  });

  it('warns that only part of a long playlist is synced', () => {
    open(of({success: true, playlist: playlist({track_count: 100, total: 150, complete: false}), sync: null}));
    expect(text()).toContain('150 tracks');
    expect(text()).toContain('Spotify shares only the first 100 tracks of this playlist');
  });

  it('says why the playlist could not be read, and offers nothing to sync', () => {
    open(of({success: false, error: 'Spotify has no public playlist at that link. A private playlist cannot be read.'}));
    expect(text()).toContain('Spotify has no public playlist at that link.');
    expect(button('Audio')).toBeUndefined();

    open(throwError(() => ({error: {}})));
    expect(text()).toContain('Couldn\'t read the playlist.');
  });

  it('stays open with the reason when the sync could not start', () => {
    open(of({success: true, playlist: playlist(), sync: null}));
    postsService.syncSpotifyPlaylist.mockReturnValue(of({success: false, error: 'Could not reach Spotify: timeout'}));

    button('Audio').click();
    fixture.detectChanges();

    expect(dialogRef.close).not.toHaveBeenCalled();
    expect(text()).toContain('Could not reach Spotify: timeout');
    expect(button('Audio').disabled).toBe(false);
  });

  it('can be tried again when the request to start the sync fails', () => {
    open(of({success: true, playlist: playlist(), sync: null}));
    postsService.syncSpotifyPlaylist.mockReturnValueOnce(throwError(() => ({error: {}})))
      .mockReturnValueOnce(throwError(() => ({error: {error: 'You may not sync playlists.'}})));

    button('Audio').click();
    fixture.detectChanges();
    expect(text()).toContain('Couldn\'t start syncing the playlist.');

    button('Audio').click();
    fixture.detectChanges();
    expect(text()).toContain('You may not sync playlists.');
    expect(text()).not.toContain('Couldn\'t start syncing the playlist.');
    expect(button('Audio').disabled).toBe(false);
    expect(dialogRef.close).not.toHaveBeenCalled();
  });

  describe('for a YouTube playlist', () => {
    const YT_URL = 'https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI';
    const youtubePlaylist = (overrides: Partial<YouTubePlaylist> = {}): YouTubePlaylist => ({
      id: 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI', url: YT_URL, name: 'Popular Music Videos', owner: 'Music',
      cover_url: 'https://i.ytimg.com/vi/fOT0BUpITw8/hqdefault.jpg', track_count: 182, total: 182, complete: true, ...overrides
    });

    it('reads it from YouTube and asks about its videos, not tracks', () => {
      open(of({success: true, playlist: youtubePlaylist(), sync: null}), {source: 'youtube', url: YT_URL, preferredType: FileType.VIDEO});

      expect(postsService.getYouTubePlaylist).toHaveBeenCalledWith(YT_URL);
      expect(postsService.getSpotifyPlaylist).not.toHaveBeenCalled();
      expect(text()).toContain('Popular Music Videos');
      expect(text()).toContain('182 videos · Music');
      expect(text()).toContain('Download its videos as audio or video?');
      expect(text()).toContain('A video made private or deleted keeps its file.');
      expect(text()).not.toContain('YouTube Music');
      expect(button('Video').classList).toContain('kit-primary');
    });

    it('syncs it through the YouTube route', () => {
      open(of({success: true, playlist: youtubePlaylist(), sync: null}), {source: 'youtube', url: YT_URL});
      const answer = {success: true, created: true, already_running: false, task_key: 'youtube_playlist_1', playlist: youtubePlaylist()};
      postsService.syncYouTubePlaylist.mockReturnValue(of(answer));

      button('Audio').click();

      expect(postsService.syncYouTubePlaylist).toHaveBeenCalledWith(YT_URL, FileType.AUDIO);
      expect(postsService.syncSpotifyPlaylist).not.toHaveBeenCalled();
      expect(dialogRef.close).toHaveBeenCalledWith(answer);
    });

    it('says when YouTube listed fewer videos than the playlist has, or did not say how many', () => {
      open(of({success: true, playlist: youtubePlaylist({track_count: 150, total: 182, complete: false}), sync: null}),
        {source: 'youtube', url: YT_URL});
      expect(text()).toContain('YouTube lists 150 of the 182 videos in this playlist, so the sync deletes none until it lists them all.');

      open(of({success: true, playlist: youtubePlaylist({total: null, complete: false}), sync: null}), {source: 'youtube', url: YT_URL});
      expect(text()).toContain('182 videos');
      expect(text()).toContain('YouTube doesn\'t say how many videos this playlist has, so the sync deletes none.');
    });

    it('is headed as a YouTube playlist while it is read', () => {
      open(new Subject(), {source: 'youtube', url: YT_URL});
      expect(text()).toContain('YouTube playlist');
      expect(text()).toContain('Reading the playlist…');
    });
  });
});
