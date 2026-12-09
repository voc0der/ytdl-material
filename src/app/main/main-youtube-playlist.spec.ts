import { of, Subject } from 'rxjs';
import { FileType } from 'api-types';
import { MainComponent } from './main.component';
import { PlaylistSyncDialogComponent } from 'app/dialogs/playlist-sync-dialog/playlist-sync-dialog.component';

// A YouTube playlist downloaded from Home is synced, as a Spotify playlist is: Download asks first
// whether its videos come as audio or video, and a task keeps the library playlist in step.
describe('Home page with a YouTube playlist', () => {
  const PLAYLIST_URL = 'https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI';
  const VIDEO_IN_PLAYLIST_URL = 'https://www.youtube.com/watch?v=fOT0BUpITw8&list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI&index=1';
  const MIX_URL = 'https://www.youtube.com/watch?v=fOT0BUpITw8&list=RDfOT0BUpITw8';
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
      downloadFile: vi.fn().mockReturnValue(new Subject()),
      generateArgs: vi.fn().mockReturnValue(of({ args: [] }))
    };
    dialog = { open: vi.fn().mockReturnValue({ afterClosed: () => closed }) };
    component = new MainComponent(posts, {} as any, {} as any, {} as any, dialog, {} as any, {} as any);
    component.url = PLAYLIST_URL;
  });

  afterEach(() => {
    component.ngOnDestroy();
    vi.restoreAllMocks();
  });

  it('asks how to sync a playlist link rather than downloading it once', () => {
    component.downloadClicked();

    expect(posts.downloadFile).not.toHaveBeenCalled();
    expect(dialog.open).toHaveBeenCalledTimes(1);
    expect(dialog.open.mock.calls[0][0]).toBe(PlaylistSyncDialogComponent);
    expect(dialog.open.mock.calls[0][1].data).toEqual({source: 'youtube', url: PLAYLIST_URL, preferredType: FileType.VIDEO});
    expect(component.isYouTubePlaylistInInput()).toBe(true);
    expect(component.isSyncedPlaylistInInput()).toBe(true);
  });

  it('says the sync has started, in videos, and clears the box', () => {
    component.downloadClicked();
    closed.next({success: true, created: true, already_running: false, playlist: {name: 'Popular Music Videos'}});

    expect(posts.openSnackBar).toHaveBeenCalledWith('Syncing Popular Music Videos. Its videos show up in Downloads as they are queued.');
    expect(component.url).toBe('');
  });

  it('downloads only the video of a link to a video in a playlist, and syncs the playlist from the menu', () => {
    component.url = VIDEO_IN_PLAYLIST_URL;
    expect(component.isYouTubePlaylistInInput()).toBe(false);
    expect(component.hasPlaylistUrlInInput()).toBe(true);

    component.downloadPlaylistClicked();

    expect(posts.downloadFile).not.toHaveBeenCalled();
    expect(dialog.open.mock.calls[0][1].data).toEqual({source: 'youtube', url: PLAYLIST_URL, preferredType: FileType.VIDEO});
    closed.next({success: true, already_running: false, playlist: {name: 'Popular Music Videos'}});
    // What was typed is what gets cleared, not the playlist link the dialog was given.
    expect(component.url).toBe('');
  });

  it('downloads a Mix once, as before, since it changes every time it is opened', () => {
    component.url = MIX_URL;
    component.downloadPlaylistClicked();

    expect(dialog.open).not.toHaveBeenCalled();
    expect(posts.downloadFile).toHaveBeenCalledTimes(1);
    expect(posts.downloadFile.mock.calls[0][0]).toBe('https://www.youtube.com/playlist?list=RDfOT0BUpITw8');

    component.url = 'https://www.youtube.com/playlist?list=RDfOT0BUpITw8';
    expect(component.isYouTubePlaylistInInput()).toBe(false);
  });

  it('looks up no formats for a playlist link, and offers no stream', () => {
    component.allowQualitySelect = true;
    component.getURLInfo(PLAYLIST_URL);
    expect(posts.getFileFormats).not.toHaveBeenCalled();
    expect(component.canStream()).toBe(false);
  });

  it('syncs a YouTube Music playlist, curated ones included, which start with RDCLAK', () => {
    const music_url = 'https://music.youtube.com/playlist?list=RDCLAK5uy_lxFy22_u1ew69yeuNCkIy3CbtOdelW6U4';
    component.url = music_url;
    expect(component.isYouTubePlaylistInInput()).toBe(true);

    component.downloadClicked();

    expect(posts.downloadFile).not.toHaveBeenCalled();
    expect(dialog.open.mock.calls[0][1].data).toEqual({source: 'youtube', url: music_url, preferredType: FileType.VIDEO});
  });

  it('downloads a pasted list containing one as links, as before', () => {
    component.inputChanged(`${PLAYLIST_URL}\nhttps://www.youtube.com/watch?v=abcdefghijk`);
    expect(component.isYouTubePlaylistInInput()).toBe(false);
  });
});
