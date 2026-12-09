import { of, Subject } from 'rxjs';
import { FileType } from 'api-types';
import { MainComponent } from './main.component';
import { PlaylistSyncDialogComponent } from 'app/dialogs/playlist-sync-dialog/playlist-sync-dialog.component';

// A Spotify playlist pasted where a link goes: yt-dlp cannot download one, so it is synced,
// and Download asks first whether as audio or video.
describe('Home page with a Spotify playlist', () => {
  const URL = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc';
  let component: MainComponent;
  let posts: any;
  let dialog: any;
  let closed: Subject<any>;

  beforeEach(() => {
    closed = new Subject();
    posts = {
      config: { Advanced: {}, Downloader: {}, Extra: {}, API: {} },
      hasPermission: () => true,
      config_reloaded: new Subject(),
      service_initialized: new Subject(),
      files_changed: { next: vi.fn() },
      playlists_changed: { next: vi.fn() },
      openSnackBar: vi.fn(),
      getFileFormats: vi.fn(),
      downloadFile: vi.fn(),
      generateArgs: vi.fn().mockReturnValue(of({ args: [] }))
    };
    dialog = { open: vi.fn().mockReturnValue({ afterClosed: () => closed }) };
    component = new MainComponent(posts, {} as any, {} as any, {} as any, dialog, {} as any, {} as any);
    component.url = URL;
  });

  afterEach(() => {
    component.ngOnDestroy();
    vi.restoreAllMocks();
  });

  it('asks how to sync it rather than downloading it', () => {
    component.audioOnly = true;
    component.downloadClicked();

    expect(posts.downloadFile).not.toHaveBeenCalled();
    expect(dialog.open).toHaveBeenCalledTimes(1);
    expect(dialog.open.mock.calls[0][0]).toBe(PlaylistSyncDialogComponent);
    expect(dialog.open.mock.calls[0][1].data).toEqual({source: 'spotify', url: URL, preferredType: FileType.AUDIO});
  });

  it('says the sync has started and clears the box', () => {
    component.downloadClicked();
    closed.next({success: true, created: true, already_running: false, playlist: {name: 'Today’s Top Hits'}});

    expect(posts.openSnackBar).toHaveBeenCalledWith('Syncing Today’s Top Hits. Its tracks show up in Downloads as they are found.');
    expect(component.url).toBe('');
  });

  it('says so when the playlist was syncing already', () => {
    component.downloadClicked();
    closed.next({success: true, already_running: true, playlist: {name: 'Mix'}});
    expect(posts.openSnackBar).toHaveBeenCalledWith('Mix is syncing already.');
  });

  it('leaves the box alone when the dialog is dismissed', () => {
    component.downloadClicked();
    closed.next(undefined);
    expect(posts.openSnackBar).not.toHaveBeenCalled();
    expect(component.url).toBe(URL);
  });

  it('looks up no formats for it, and offers no stream', () => {
    component.allowQualitySelect = true;
    component.getURLInfo(URL);
    expect(posts.getFileFormats).not.toHaveBeenCalled();
    expect(component.canStream()).toBe(false);
    expect(component.isSpotifyPlaylistInInput()).toBe(true);
  });

  it('downloads a pasted list containing one as links, as before', () => {
    component.inputChanged(`${URL}\nhttps://www.youtube.com/watch?v=abcdefghijk`);
    expect(component.isSpotifyPlaylistInInput()).toBe(false);
  });
});
