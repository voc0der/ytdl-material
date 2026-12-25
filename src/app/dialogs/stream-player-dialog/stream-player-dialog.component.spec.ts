import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA } from '@angular/material/dialog';
import { HttpErrorResponse } from '@angular/common/http';
import { Subject, of, throwError } from 'rxjs';
import { configureTestBed } from '../../../testing/test-bed';
import { PostsService } from 'app/posts.services';
import { StreamDownloadsService } from 'app/stream-downloads.service';
import { StreamPlayerDialogComponent, StreamPlayerData, openStreamPlayer } from './stream-player-dialog.component';

describe('StreamPlayerDialogComponent', () => {
  let fixture: ComponentFixture<StreamPlayerDialogComponent>;
  let component: StreamPlayerDialogComponent;
  let posts: any;
  let created: Subject<any>;

  const stream = (overrides = {}) => ({
    id: 'abc', title: 'A clip', uploader: 'Someone', thumbnail: 'https://img.test/abc.jpg', duration: 600,
    webpage_url: 'https://www.youtube.com/watch?v=abc', is_live: false, mode: 'remux', type: 'video', ...overrides
  });

  async function render(data: StreamPlayerData = {url: 'https://youtu.be/abc', title: 'From the search'}) {
    created = new Subject();
    posts = {
      path: '/api/',
      isLoggedIn: true,
      token: 'tok',
      createStream: vi.fn().mockReturnValue(created),
      streamRemoteURL: vi.fn((id: string, start = 0) => `/api/streamRemote/${id}?start=${start}`),
      downloadFile: vi.fn().mockReturnValue(of({download: {uid: 'd1'}})),
      openSnackBar: vi.fn()
    };
    configureTestBed({
      imports: [StreamPlayerDialogComponent],
      providers: [
        {provide: PostsService, useValue: posts},
        {provide: MAT_DIALOG_DATA, useValue: data}
      ]
    });
    await TestBed.compileComponents();
    fixture = TestBed.createComponent(StreamPlayerDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  const host = (): HTMLElement => fixture.nativeElement;
  const video = (): HTMLVideoElement => host().querySelector('video');

  it('shows what it was given while the link is looked up', async () => {
    await render();
    expect(posts.createStream).toHaveBeenCalledWith('https://youtu.be/abc', 'video', null);
    expect(host().querySelector('.stream-title').textContent).toBe('From the search');
    expect(host().querySelector('[role="status"]').textContent).toContain('Getting the stream');
    expect(video().getAttribute('src')).toBeNull();
  });

  it('plays a remuxed stream from the start, and loads it again from wherever it is sought', async () => {
    await render();
    created.next({stream: stream()});
    fixture.detectChanges();

    expect(host().querySelector('.stream-title').textContent).toBe('A clip');
    expect(host().querySelector('.stream-uploader').textContent).toBe('Someone');
    expect(video().getAttribute('src')).toBe('/api/streamRemote/abc?start=0');
    expect(host().querySelector('app-media-controls')).not.toBeNull();
    expect(component.timeline).toEqual(expect.objectContaining({offset: 0, duration: 600}));

    component.timeline.seek(321);
    fixture.detectChanges();
    expect(component.timeline.offset).toBe(321);
    expect(video().getAttribute('src')).toBe('/api/streamRemote/abc?start=321');
  });

  it('leaves seeking in a direct stream to the browser', async () => {
    await render();
    created.next({stream: stream({mode: 'direct'})});
    fixture.detectChanges();
    expect(component.timeline).toBeNull();
    expect(video().getAttribute('src')).toBe('/api/streamRemote/abc?start=0');
  });

  it('streams audio when it was asked for audio, at the height it was given', async () => {
    await render({url: 'https://youtu.be/abc', type: 'audio' as any, maxHeight: 720});
    expect(posts.createStream).toHaveBeenCalledWith('https://youtu.be/abc', 'audio', 720);
  });

  it('says why a link could not be streamed, and tries again from the start', async () => {
    await render();
    created.error(new HttpErrorResponse({status: 422, error: {error: 'That link is a playlist. Stream one of its videos instead.'}}));
    fixture.detectChanges();
    expect(host().querySelector('[role="alert"]').textContent).toContain('That link is a playlist');
    expect(video()).toBeNull();

    posts.createStream.mockReturnValue(of({stream: stream()}));
    host().querySelector<HTMLButtonElement>('.stream-retry').click();
    fixture.detectChanges();
    expect(posts.createStream).toHaveBeenCalledTimes(2);
    expect(video().getAttribute('src')).toBe('/api/streamRemote/abc?start=0');
  });

  it('says so when the stream stops while it plays', async () => {
    await render();
    created.next({stream: stream()});
    fixture.detectChanges();
    video().dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(host().querySelector('[role="alert"]').textContent).toContain('The stream stopped');
  });

  it('queues the page the stream came from once, and keeps playing', async () => {
    await render();
    created.next({stream: stream()});
    fixture.detectChanges();
    const button = () => host().querySelector<HTMLButtonElement>('.stream-download');

    button().click();
    button().click();
    fixture.detectChanges();

    expect(posts.downloadFile).toHaveBeenCalledTimes(1);
    expect(posts.downloadFile).toHaveBeenCalledWith('https://www.youtube.com/watch?v=abc', 'video', null, null);
    expect(button().disabled).toBe(true);
    expect(button().textContent).toContain('Queued');
    expect(video().getAttribute('src')).toBe('/api/streamRemote/abc?start=0');
    expect(TestBed.inject(StreamDownloadsService).state('https://www.youtube.com/watch?v=abc')).toBe('queued');
  });

  it('says while a download is being queued, and offers it again when that fails', async () => {
    await render();
    created.next({stream: stream()});
    const queued = new Subject<any>();
    posts.downloadFile.mockReturnValue(queued);
    fixture.detectChanges();
    const button = () => host().querySelector<HTMLButtonElement>('.stream-download');

    button().click();
    fixture.detectChanges();
    expect(button().textContent).toContain('Queuing…');
    expect(button().querySelector('mat-icon').textContent).toBe('hourglass_top');

    queued.error(new Error('offline'));
    fixture.detectChanges();
    expect(button().textContent).toContain('Try download again');
    expect(button().querySelector('mat-icon').textContent).toBe('refresh');
    expect(button().disabled).toBe(false);
  });

  it('lets the source page go when it is closed', async () => {
    await render();
    created.next({stream: stream()});
    fixture.detectChanges();
    const element = video();
    const load = vi.spyOn(element, 'load').mockImplementation(() => undefined);
    vi.spyOn(element, 'pause').mockImplementation(() => undefined);
    fixture.destroy();
    expect(element.getAttribute('src')).toBeNull();
    expect(load).toHaveBeenCalled();
  });

  it('opens over the page in the kit dialog panel', () => {
    const dialog: any = {open: vi.fn().mockReturnValue('ref')};
    expect(openStreamPlayer(dialog, {url: 'https://youtu.be/abc'})).toBe('ref');
    expect(dialog.open).toHaveBeenCalledWith(StreamPlayerDialogComponent, expect.objectContaining({
      data: {url: 'https://youtu.be/abc'}, panelClass: ['kit-dialog-panel', 'stream-player-panel']
    }));
  });
});

describe('StreamDownloadsService', () => {
  let posts: any;
  let service: StreamDownloadsService;

  beforeEach(() => {
    posts = {downloadFile: vi.fn(), openSnackBar: vi.fn()};
    service = new StreamDownloadsService(posts);
  });

  it('queues each link once, however fast it is pressed, and keeps video and audio apart', () => {
    const pending = new Subject<any>();
    posts.downloadFile.mockReturnValue(pending);
    service.download('https://youtu.be/a');
    service.download('https://youtu.be/a');
    expect(service.state('https://youtu.be/a')).toBe('queuing');
    pending.next({download: {uid: 'd1'}});
    service.download('https://youtu.be/a');
    expect(service.state('https://youtu.be/a')).toBe('queued');
    expect(posts.downloadFile).toHaveBeenCalledTimes(1);

    posts.downloadFile.mockReturnValue(of({downloads: [{uid: 'd2'}]}));
    service.download('https://youtu.be/a', 'audio' as any);
    expect(service.state('https://youtu.be/a', 'audio' as any)).toBe('queued');
    expect(posts.downloadFile).toHaveBeenCalledTimes(2);
  });

  it('lets a failed link be tried again, and says which one failed', () => {
    posts.downloadFile.mockReturnValue(throwError(() => new Error('offline')));
    service.download('https://youtu.be/b', 'video' as any, 'Clip B');
    expect(service.state('https://youtu.be/b')).toBe('failed');
    expect(posts.openSnackBar).toHaveBeenCalledWith('Couldn\'t queue Clip B');

    posts.downloadFile.mockReturnValue(of({download: null}));
    service.download('https://youtu.be/b');
    expect(service.state('https://youtu.be/b')).toBe('failed');
    expect(posts.downloadFile).toHaveBeenCalledTimes(2);
  });
});
