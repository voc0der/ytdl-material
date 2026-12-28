import { ApplicationRef } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef, MatDialogState } from '@angular/material/dialog';
import { HttpErrorResponse } from '@angular/common/http';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
import { configureTestBed } from '../../../testing/test-bed';
import { AUTO_THEATER_REST_DELAY_MS, AUTO_THEATER_RETRY_MS } from 'app/player/auto-theater';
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

  async function configure(data?: StreamPlayerData) {
    created = new Subject();
    posts = {
      auto_theater: new BehaviorSubject(false),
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
  }

  async function render(data: StreamPlayerData = {url: 'https://youtu.be/abc', title: 'From the search'}) {
    await configure(data);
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

  // In a real dialog, whose panel theater mode widens and whose Escape it takes.
  describe('theater mode', () => {
    let opened: MatDialogRef<StreamPlayerDialogComponent>;
    let paused: boolean;

    const page = (): HTMLElement => document.querySelector('app-stream-player-dialog');
    const panel = (): HTMLElement => document.querySelector('.stream-player-panel');
    const inTheater = (): boolean => {
      const [on_page, on_panel] = [page(), panel()].map(element => element.classList.contains('theater-mode-active'));
      expect(on_page).toBe(on_panel);
      return on_page;
    };
    const theaterButton = () => page().querySelector<HTMLButtonElement>('.theater-button');
    const detect = () => TestBed.inject(ApplicationRef).tick();
    const press = (key: string, keyCode = 0) => {
      const event = new KeyboardEvent('keydown', {key, keyCode, bubbles: true, cancelable: true});
      (document.activeElement ?? document.body).dispatchEvent(event);
      detect();
    };
    const escape = () => press('Escape', 27);
    const move = (x: number, y: number) => {
      window.dispatchEvent(new PointerEvent('pointermove', {clientX: x, clientY: y}));
      detect();
    };
    const wait = (ms: number) => {
      vi.advanceTimersByTime(ms);
      detect();
    };

    // A stream that plays, its controls gone again before theater mode could come on by itself.
    async function play(overrides = {}, switch_on = false) {
      await configure();
      vi.useFakeTimers();
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      opened = openStreamPlayer(TestBed.inject(MatDialog), {url: 'https://youtu.be/abc'});
      if (switch_on) posts.auto_theater.next(true);
      detect();
      created.next({stream: stream(overrides)});
      detect();
      paused = false;
      const media = page().querySelector('video');
      Object.defineProperty(media, 'paused', {configurable: true, get: () => paused});
      vi.spyOn(media, 'load').mockImplementation(() => undefined);
      vi.spyOn(media, 'pause').mockImplementation(() => undefined);
      media.dispatchEvent(new Event('play'));
      detect();
    }

    afterEach(() => {
      opened.close();
      wait(1000);
      document.querySelectorAll('.test-backdrop').forEach(element => element.remove());
      delete (window as {matchMedia?: unknown}).matchMedia;
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('fills the window with the stream, and names it below as the header is gone', async () => {
      await play();
      expect(inTheater()).toBe(false);
      expect(page().querySelector('.stream-now')).toBeNull();

      theaterButton().focus();
      theaterButton().click();
      detect();
      expect(inTheater()).toBe(true);
      expect(theaterButton().getAttribute('aria-pressed')).toBe('true');
      // Focus left on the button would keep the controls over the picture.
      expect(document.activeElement).toBe(document.querySelector('mat-dialog-container'));
      expect(page().querySelector('.stream-now').textContent).toContain('A clip');
      expect(page().querySelector('.stream-now .stream-uploader').textContent).toBe('Someone');

      theaterButton().click();
      detect();
      expect(inTheater()).toBe(false);
    });

    it('is on the t key, with the focus in the dialog', async () => {
      await play();
      (document.querySelector('mat-dialog-container') as HTMLElement).focus();
      press('t');
      expect(inTheater()).toBe(true);
      press('t');
      expect(inTheater()).toBe(false);
    });

    it('goes back to the dialog on Escape, which closes it only from there', async () => {
      await play();
      theaterButton().click();
      detect();
      press('m');
      expect(inTheater()).toBe(true);

      escape();
      expect(inTheater()).toBe(false);
      expect(opened.getState()).toBe(MatDialogState.OPEN);

      escape();
      expect(opened.getState()).not.toBe(MatDialogState.OPEN);
    });

    it('is not offered for a stream of audio', async () => {
      await play({type: 'audio'});
      expect(theaterButton()).toBeNull();
      press('t');
      expect(inTheater()).toBe(false);
    });

    it('comes on by itself once the mouse is left alone, and goes as soon as it moves', async () => {
      await play({}, true);
      wait(AUTO_THEATER_REST_DELAY_MS - 1);
      expect(inTheater()).toBe(false);
      wait(1);
      expect(inTheater()).toBe(true);

      move(200, 150);
      expect(inTheater()).toBe(false);
      wait(AUTO_THEATER_REST_DELAY_MS);
      expect(inTheater()).toBe(true);
    });

    // The bar can come up right under the mouse that opened the stream, and Play is on it.
    it('comes on by itself over a live stream while the mouse lies on its controls', async () => {
      await play({is_live: true, duration: null}, true);
      page().querySelector('.chrome').dispatchEvent(new PointerEvent('pointerenter'));
      wait(AUTO_THEATER_REST_DELAY_MS - 1);
      expect(page().querySelector('app-media-controls.controls-visible')).not.toBeNull();
      expect(inTheater()).toBe(false);
      wait(1);
      expect(inTheater()).toBe(true);
      expect(page().querySelector('app-media-controls.controls-visible')).toBeNull();

      move(200, 150);
      expect(inTheater()).toBe(false);
    });

    it('stays on when the mouse moves after it was turned on by hand', async () => {
      await play({}, true);
      theaterButton().click();
      move(200, 150);
      expect(inTheater()).toBe(true);
      // Left alone again, there is nothing to turn on.
      wait(AUTO_THEATER_REST_DELAY_MS);
      move(210, 150);
      expect(inTheater()).toBe(true);
    });

    it('waits by itself while the stream is stopped or another dialog is open', async () => {
      await play({}, true);
      paused = true;
      wait(20000);
      expect(inTheater()).toBe(false);

      paused = false;
      const backdrop = document.createElement('div');
      backdrop.className = 'cdk-overlay-backdrop test-backdrop';
      document.body.appendChild(backdrop);
      wait(20000);
      expect(inTheater()).toBe(false);

      backdrop.remove();
      wait(AUTO_THEATER_RETRY_MS);
      expect(inTheater()).toBe(true);
    });

    it('does not come on when the mouse moves while the page is being captured to fade', async () => {
      let update: () => void;
      const transition = {finished: Promise.resolve(), skipTransition: vi.fn()};
      Object.defineProperty(document, 'startViewTransition', {configurable: true, value: (callback: () => void) => {
        update = callback;
        return transition;
      }});
      try {
        await play({}, true);
        wait(AUTO_THEATER_REST_DELAY_MS);
        move(200, 150);
        update();
        detect();
        expect(inTheater()).toBe(false);
      } finally {
        delete (document as {startViewTransition?: unknown}).startViewTransition;
      }
    });

    it('does not come on by itself while the switch is off, or on a touch screen', async () => {
      await play();
      wait(20000);
      expect(inTheater()).toBe(false);

      Object.defineProperty(window, 'matchMedia', {configurable: true, value: (query: string) => ({matches: query === '(hover: none), (pointer: coarse)'})});
      posts.auto_theater.next(true);
      wait(20000);
      expect(inTheater()).toBe(false);
    });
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
