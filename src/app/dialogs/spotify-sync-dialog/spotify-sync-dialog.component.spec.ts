import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { of, throwError } from 'rxjs';
import { FileType, SpotifyPlaylist } from 'api-types';

import { SpotifySyncDialogComponent, SpotifySyncDialogData } from './spotify-sync-dialog.component';
import { PostsService } from 'app/posts.services';
import { configureTestBed } from '../../../testing/test-bed';

describe('SpotifySyncDialogComponent', () => {
  let fixture: ComponentFixture<SpotifySyncDialogComponent>;
  let component: SpotifySyncDialogComponent;
  let postsService: any;
  let dialogRef: any;

  const URL = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M';
  const playlist = (overrides: Partial<SpotifyPlaylist> = {}): SpotifyPlaylist => ({
    id: '37i9dQZF1DXcBWIGoYBM5M', url: URL, name: 'Today’s Top Hits', owner: 'Spotify', cover_url: 'https://i.scdn.co/image/large',
    track_count: 50, total: 50, complete: true, ...overrides
  });

  function open(response: any, data: Partial<SpotifySyncDialogData> = {}) {
    postsService.getSpotifyPlaylist.mockReturnValue(response);
    TestBed.resetTestingModule();
    configureTestBed({
      imports: [SpotifySyncDialogComponent],
      providers: [
        { provide: MAT_DIALOG_DATA, useValue: {url: URL, preferredType: FileType.AUDIO, ...data} },
        { provide: MatDialogRef, useValue: dialogRef },
        { provide: PostsService, useValue: postsService }
      ]
    }).compileComponents();
    fixture = TestBed.createComponent(SpotifySyncDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  const text = () => fixture.nativeElement.textContent.replace(/\s+/g, ' ');
  const button = (label: string): HTMLButtonElement => [...fixture.nativeElement.querySelectorAll('button')]
    .find((candidate: HTMLButtonElement) => candidate.textContent.trim().endsWith(label));

  beforeEach(() => {
    postsService = {
      getSpotifyPlaylist: vi.fn().mockName('getSpotifyPlaylist'),
      syncSpotifyPlaylist: vi.fn().mockName('syncSpotifyPlaylist')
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
    expect(fixture.nativeElement.querySelector('.spotify-cover img').getAttribute('src')).toBe('https://i.scdn.co/image/large');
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
});
