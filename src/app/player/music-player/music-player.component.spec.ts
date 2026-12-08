import { inject } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, DefaultUrlSerializer, provideRouter, Router, UrlSerializer } from '@angular/router';
import { MusicPlayerComponent, MusicShelfItem } from './music-player.component';
import type { IMedia } from '../player.component';
import { configureTestBed } from '../../../testing/test-bed';

// What the player hands over: a media element that plays, here one that only says it does.
class FakeMedia extends EventTarget {
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 200;
  volume = 1;
  muted = false;
  play = vi.fn(() => {
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  });
  pause = vi.fn(() => {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  });
}

describe('MusicPlayerComponent', () => {
  let fixture: ComponentFixture<MusicPlayerComponent>;
  let component: MusicPlayerComponent;
  let media: FakeMedia;

  const track = (n: number, extra: Partial<IMedia> = {}): IMedia => ({uid: `t${n}`, title: `Song ${n}`, label: `Song ${n}`,
    src: `/t${n}`, type: 'audio/mp3', url: `https://music.youtube.com/watch?v=t${n}`, uploader: `Artist ${n}`, duration: '3:05',
    thumbnail: `/art/t${n}.jpg`, ...extra});
  const shelf: MusicShelfItem[] = [
    {id: 'p2', name: 'Chill', cover: '/art/p2.jpg', count: 1, commands: ['/'], queryParams: {list: 'ChillLink'}},
    {id: 'p3', name: 'Old songs', cover: null, count: 12, commands: ['/'], queryParams: {playlist_id: 'p3'}}
  ];
  const query = (selector: string): HTMLElement => fixture.nativeElement.querySelector(selector);
  const queryAll = (selector: string): HTMLElement[] => [...fixture.nativeElement.querySelectorAll(selector)];
  const text = (selector: string) => query(selector)?.textContent.replace(/\s+/g, ' ').trim();

  function show(inputs: Partial<Record<'items' | 'currentIndex' | 'title' | 'playlists' | 'repeat', unknown>> = {}) {
    const values = {media, items: [track(1), track(2), track(3)], currentIndex: 0, title: 'Road trip', playlists: shelf, repeat: false, ...inputs};
    for (const [name, value] of Object.entries(values)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  }

  beforeEach(async () => {
    // The real router, in place of the shared stub, so that the pane's links have addresses.
    await configureTestBed({imports: [MusicPlayerComponent], providers: [
      provideRouter([]),
      {provide: Router, useClass: Router},
      {provide: UrlSerializer, useClass: DefaultUrlSerializer},
      {provide: ActivatedRoute, useFactory: () => inject(Router).routerState.root}
    ]}).compileComponents();
    media = new FakeMedia();
    fixture = TestBed.createComponent(MusicPlayerComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    fixture.destroy();
    delete (navigator as any).mediaSession;
    delete (globalThis as any).MediaMetadata;
  });

  it('shows the playlist with its tracks in the middle, and what plays in the bar', () => {
    show({currentIndex: 1});

    expect(text('.music-title')).toBe('Road trip');
    expect(text('.music-meta')).toBe('3 tracks · 9:15');
    expect((query('.music-cover img') as HTMLImageElement).getAttribute('src')).toBe('/art/t1.jpg');
    const rows = queryAll('.music-track');
    expect(rows.map(row => row.querySelector('.music-track-title').textContent)).toEqual(['Song 1', 'Song 2', 'Song 3']);
    expect(rows.map(row => row.getAttribute('aria-current'))).toEqual([null, 'true', null]);
    expect(rows[1].querySelector('.music-eq')).not.toBeNull();
    expect(text('.music-now-title')).toBe('Song 2');
    expect(text('.music-now-artist')).toBe('Artist 2');
  });

  it('shows one track as one, and an icon for art that is missing or does not load', () => {
    show({items: [track(1, {thumbnail: null})], playlists: []});
    expect(text('.music-meta')).toBe('1 track · 3:05');
    expect(query('.music-cover img')).toBeNull();
    expect(query('.music-cover mat-icon').textContent).toBe('queue_music');

    show({items: [track(1)]});
    query('.music-now-art img').dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(query('.music-now-art img')).toBeNull();
    expect(query('.music-track-art img')).toBeNull();
  });

  it('lists the other playlists of audio, each linking to it, and has no pane without any', () => {
    show();
    const links = queryAll('.music-shelf-item');
    expect(links.map(link => [link.querySelector('.music-shelf-name').textContent, link.querySelector('.music-shelf-meta').textContent]))
      .toEqual([['Chill', '1 track'], ['Old songs', '12 tracks']]);
    expect(links.map(link => link.getAttribute('href'))).toEqual(['/?list=ChillLink', '/?playlist_id=p3']);
    expect(query('.music-layout').classList).toContain('with-shelf');

    show({playlists: []});
    expect(query('.music-shelf')).toBeNull();
    expect(query('.music-layout').classList).not.toContain('with-shelf');
  });

  it('plays and pauses from either button, the current track, and Space, and follows the media', () => {
    show();
    const play = query('.music-play') as HTMLButtonElement;
    expect(play.getAttribute('aria-label')).toBe('Play');

    play.click();
    fixture.detectChanges();
    expect(media.play).toHaveBeenCalledTimes(1);
    expect(play.getAttribute('aria-label')).toBe('Pause');
    expect(query('.music-play-all').getAttribute('aria-label')).toBe('Pause');
    expect(query('.music-eq').classList).not.toContain('paused');

    (queryAll('.music-track')[0] as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(media.pause).toHaveBeenCalledTimes(1);
    expect(query('.music-eq').classList).toContain('paused');

    document.body.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', code: 'Space', bubbles: true}));
    expect(media.play).toHaveBeenCalledTimes(2);
    // On a control that has focus, Space is the control's.
    play.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', code: 'Space', bubbles: true}));
    expect(media.play).toHaveBeenCalledTimes(2);
    expect(media.pause).toHaveBeenCalledTimes(1);
  });

  it('asks for another track, and starts this one again once it is under way', () => {
    show({currentIndex: 1});
    const asked: number[] = [];
    component.selectItem.subscribe(index => asked.push(index));

    (queryAll('.music-track')[2] as HTMLButtonElement).click();
    (query('.music-next') as HTMLButtonElement).click();
    (query('.music-previous') as HTMLButtonElement).click();
    expect(asked).toEqual([2, 2, 0]);

    media.currentTime = 42;
    (query('.music-previous') as HTMLButtonElement).click();
    expect(media.currentTime).toBe(0);
    expect(asked).toEqual([2, 2, 0]);

    show({currentIndex: 2});
    expect((query('.music-next') as HTMLButtonElement).disabled).toBe(true);
    show({currentIndex: 0});
    media.currentTime = 1;
    (query('.music-previous') as HTMLButtonElement).click();
    expect(media.currentTime).toBe(0);
    expect(asked).toEqual([2, 2, 0]);
  });

  it('seeks, sets the volume, mutes, and asks for Loop', () => {
    show();
    const seek = query('.music-seek input') as HTMLInputElement;
    media.currentTime = 50;
    media.dispatchEvent(new Event('timeupdate'));
    fixture.detectChanges();
    expect(queryAll('.music-time').map(time => time.textContent)).toEqual(['0:50', '3:20']);
    expect(seek.style.getPropertyValue('--fill')).toBe('25%');

    seek.value = '120';
    seek.dispatchEvent(new Event('input'));
    expect(media.currentTime).toBe(120);

    const volume = query('.music-volume') as HTMLInputElement;
    volume.value = '0.3';
    volume.dispatchEvent(new Event('input'));
    expect([media.volume, media.muted]).toEqual([0.3, false]);
    volume.value = '0';
    volume.dispatchEvent(new Event('input'));
    expect(media.muted).toBe(true);
    media.dispatchEvent(new Event('volumechange'));
    fixture.detectChanges();
    expect(query('.music-mute mat-icon').textContent).toBe('volume_off');

    // Unmuted from all the way down, it can be heard again.
    (query('.music-mute') as HTMLButtonElement).click();
    expect([media.volume, media.muted]).toEqual([1, false]);

    let loops = 0;
    component.toggleRepeat.subscribe(() => loops++);
    (query('.music-loop') as HTMLButtonElement).click();
    expect(loops).toBe(1);
    show({repeat: true});
    expect(query('.music-loop').getAttribute('aria-pressed')).toBe('true');
  });

  it('puts the track and its keys on the system\'s media controls, and takes them off again', () => {
    type Handler = ((details?: {seekTime?: number}) => void) | null;
    const handlers = new Map<string, Handler>();
    (navigator as any).mediaSession = {metadata: null, playbackState: 'none',
      setActionHandler: vi.fn((action: string, handler: Handler) => handlers.set(action, handler))};
    (globalThis as any).MediaMetadata = class { constructor(init: object) { Object.assign(this, init); } };
    const asked: number[] = [];
    component.selectItem.subscribe(index => asked.push(index));

    show({currentIndex: 1});
    const session = (navigator as any).mediaSession;
    expect(session.metadata).toEqual(expect.objectContaining({title: 'Song 2', artist: 'Artist 2', album: 'Road trip',
      artwork: [{src: new URL('/art/t2.jpg', document.baseURI).href}]}));

    handlers.get('nexttrack')();
    handlers.get('play')();
    expect(asked).toEqual([2]);
    expect(media.play).toHaveBeenCalled();
    expect(session.playbackState).toBe('playing');
    handlers.get('seekto')({seekTime: 30});
    expect(media.currentTime).toBe(30);

    show({currentIndex: 2});
    expect(handlers.get('nexttrack')).toBeNull();

    fixture.destroy();
    expect(session.metadata).toBeNull();
    expect([...handlers.values()].every(handler => handler === null)).toBe(true);
  });

  it('stops following a media element it no longer shows', () => {
    show();
    fixture.componentRef.setInput('media', null);
    fixture.detectChanges();
    media.play();
    fixture.detectChanges();
    expect(query('.music-play').getAttribute('aria-label')).toBe('Play');
  });
});
