import { Clipboard } from '@angular/cdk/clipboard';
import { ComponentFixture, TestBed, fakeAsync, flush, tick } from '@angular/core/testing';
import { configureTestBed } from '../../../testing/test-bed';
import { MediaControlsComponent, MediaTimeline, formatMediaTime } from './media-controls.component';

// Enough of a media element for the controls: the state they read, and the events that say it
// changed.
class FakeMedia extends EventTarget {
  paused = true;
  ended = false;
  seeking = false;
  currentTime = 0;
  duration = 60;
  volume = 1;
  muted = false;
  playbackRate = 1;
  readyState = 4;
  error: MediaError | null = null;
  currentSrc = '/stream/a';
  disablePictureInPicture = false;
  buffered = {length: 1, start: () => 0, end: () => 30};
  play = vi.fn().mockName('play').mockImplementation(() => {
    this.paused = false;
    this.ended = false;
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  });
  pause = vi.fn().mockName('pause').mockImplementation(() => {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  });
}

describe('MediaControlsComponent', () => {
  let fixture: ComponentFixture<MediaControlsComponent>;
  let component: MediaControlsComponent;
  let media: FakeMedia;
  // Stands in for the player element the controls sit in, which is what goes full screen and what
  // counts as inside the player.
  let player: HTMLElement;

  beforeEach(async () => {
    configureTestBed({imports: [MediaControlsComponent]});
    await TestBed.compileComponents();
    media = new FakeMedia();
    fixture = TestBed.createComponent(MediaControlsComponent);
    component = fixture.componentInstance;
    player = document.createElement('div');
    document.body.appendChild(player);
    player.appendChild(fixture.nativeElement);
    fixture.componentRef.setInput('media', media as unknown as HTMLVideoElement);
    fixture.detectChanges();
  });

  afterEach(() => {
    player.remove();
  });

  const host = (): HTMLElement => fixture.nativeElement;
  const surface = (): HTMLElement => host().querySelector('.surface');
  const button = (label: string): HTMLButtonElement =>
    Array.from(host().querySelectorAll<HTMLButtonElement>('button')).find(candidate => candidate.getAttribute('aria-label') === label);

  function press(pointerType = 'mouse', init: PointerEventInit = {}): void {
    surface().dispatchEvent(new PointerEvent('pointerdown', {pointerType, button: 0, isPrimary: true, clientX: 100, clientY: 100, bubbles: true, ...init}));
  }

  function release(): void {
    window.dispatchEvent(new Event('pointerup'));
  }

  function key(value: string, target: EventTarget = document.body, init: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {key: value, bubbles: true, cancelable: true, ...init});
    target.dispatchEvent(event);
    fixture.detectChanges();
    return event;
  }

  function startPlaying(): void {
    media.play();
    fixture.detectChanges();
  }

  it('formats times the way the rest of the player does', () => {
    expect(formatMediaTime(0)).toBe('0:00');
    expect(formatMediaTime(65.9)).toBe('1:05');
    expect(formatMediaTime(3725)).toBe('1:02:05');
    expect(formatMediaTime(Number.NaN)).toBe('0:00');
  });

  describe('the picture', () => {
    it('pauses and plays on a click', fakeAsync(() => {
      startPlaying();
      press();
      release();
      surface().click();
      expect(media.pause).toHaveBeenCalled();
      expect(media.paused).toBe(true);

      tick();
      press();
      release();
      surface().click();
      expect(media.paused).toBe(false);
      tick(3000);
    }));

    it('only shows the controls on a tap, since a finger cannot hover', fakeAsync(() => {
      startPlaying();
      tick(3000);
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(false);

      press('touch');
      release();
      surface().click();
      fixture.detectChanges();
      expect(media.pause).not.toHaveBeenCalled();
      expect(host().classList.contains('controls-visible')).toBe(true);
      tick(3000);
    }));

    it('plays at 2x while held, then goes back to the old rate without the release pausing it', fakeAsync(() => {
      startPlaying();
      media.playbackRate = 1.5;
      press();
      tick(399);
      expect(media.playbackRate).toBe(1.5);

      tick(1);
      fixture.detectChanges();
      expect(media.playbackRate).toBe(2);
      expect(host().querySelector('.speed-hold-badge')?.textContent).toContain('2x');

      release();
      fixture.detectChanges();
      expect(media.playbackRate).toBe(1.5);
      expect(host().querySelector('.speed-hold-badge')).toBeNull();
      // The click that comes with the release is not a request to pause.
      surface().click();
      expect(media.paused).toBe(false);
      tick();
      tick(3000);
    }));

    it('plays a paused video while held and pauses it again on release', fakeAsync(() => {
      press();
      tick(400);
      expect(media.paused).toBe(false);
      release();
      expect(media.paused).toBe(true);
      tick();
      tick(3000);
    }));

    it('leaves a short press as a click', fakeAsync(() => {
      startPlaying();
      press();
      tick(100);
      release();
      tick(1000);
      expect(media.playbackRate).toBe(1);
      expect(component.speed_hold_active).toBe(false);
      tick(3000);
    }));

    it('treats a press that drifts before the hold engages as a drag', fakeAsync(() => {
      startPlaying();
      press();
      window.dispatchEvent(new MouseEvent('pointermove', {clientX: 130, clientY: 100}));
      tick(1000);
      expect(media.playbackRate).toBe(1);
      tick(3000);
    }));

    it('leaves the next file alone when the hold outlasts the one it started on', fakeAsync(() => {
      media.playbackRate = 1.5;
      press();
      tick(400);
      media.currentSrc = '/stream/b';
      media.playbackRate = 1;
      release();
      expect(media.playbackRate).toBe(1);
      expect(media.pause).not.toHaveBeenCalled();
      tick();
      tick(3000);
    }));
  });

  describe('showing the controls', () => {
    it('keeps them up while paused', fakeAsync(() => {
      tick(5000);
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(true);
    }));

    it('hides them a while after playback starts, and brings them back when the mouse moves', fakeAsync(() => {
      startPlaying();
      expect(host().classList.contains('controls-visible')).toBe(true);
      tick(2500);
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(false);

      host().dispatchEvent(new PointerEvent('pointermove', {pointerType: 'mouse', bubbles: true}));
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(true);
      tick(2500);
    }));

    it('hides them as soon as the mouse leaves the player, but not when a finger lifts', fakeAsync(() => {
      startPlaying();
      host().dispatchEvent(new PointerEvent('pointerleave', {pointerType: 'touch'}));
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(true);

      host().dispatchEvent(new PointerEvent('pointerleave', {pointerType: 'mouse'}));
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(false);
      tick(2500);
    }));

    it('keeps them up while the mouse is over the bar, and for the usual while after', fakeAsync(() => {
      startPlaying();
      const chrome = host().querySelector<HTMLElement>('.chrome');
      chrome.dispatchEvent(new PointerEvent('pointerenter'));
      tick(5000);
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(true);

      chrome.dispatchEvent(new PointerEvent('pointerleave'));
      tick(2000);
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(true);
      tick(500);
      fixture.detectChanges();
      expect(host().classList.contains('controls-visible')).toBe(false);
    }));

    it('lets go of a mouse left on the bar when it is told to, until the mouse is back on it', fakeAsync(() => {
      startPlaying();
      const chrome = host().querySelector<HTMLElement>('.chrome');
      const isVisible = () => {
        fixture.detectChanges();
        return host().classList.contains('controls-visible');
      };
      chrome.dispatchEvent(new PointerEvent('pointerenter'));
      tick(5000);
      expect(isVisible() && !component.inUse).toBe(true);

      component.letGoOfPointer();
      expect(isVisible()).toBe(false);
      // Hidden, the bar is no longer under the mouse, which the browser reports as it leaving.
      chrome.dispatchEvent(new PointerEvent('pointerleave'));
      expect(isVisible()).toBe(false);

      chrome.dispatchEvent(new PointerEvent('pointerenter'));
      expect(isVisible()).toBe(true);
    }));
  });

  describe('the bar', () => {
    it('lays one scrubber segment per chapter over the whole file', () => {
      fixture.componentRef.setInput('chapters', [
        {title: 'Intro', start_time: 0, end_time: 10},
        {title: 'Middle', start_time: 12, end_time: 40},
        {title: 'End', start_time: 40, end_time: 55}
      ]);
      fixture.detectChanges();

      expect(component.segments).toEqual([
        {start: 0, end: 12, title: 'Intro'},
        {start: 12, end: 40, title: 'Middle'},
        {start: 40, end: 60, title: 'End'}
      ]);
      expect(host().querySelectorAll('.segment').length).toBe(3);
      media.currentTime = 20;
      media.dispatchEvent(new Event('timeupdate'));
      fixture.detectChanges();
      expect(host().querySelector('.chapter-title')?.textContent).toBe('Middle');
    });

    it('jumps to a chapter picked from its menu', () => {
      fixture.componentRef.setInput('chapters', [
        {title: 'Intro', start_time: 0, end_time: 10},
        {title: 'Middle', start_time: 12, end_time: 40}
      ]);
      fixture.detectChanges();
      component.toggleMenu('chapters', new MouseEvent('click'));
      fixture.detectChanges();
      const middle = Array.from(host().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
        .find(item => item.textContent.includes('Middle'));
      middle.click();
      fixture.detectChanges();

      expect(media.currentTime).toBe(12);
      expect(component.menu).toBeNull();
    });

    it('drops the hover time once the pointer leaves, but not in the middle of a drag', () => {
      const scrubber = host().querySelector<HTMLElement>('.scrubber');
      component.hover_time = 20;
      component.scrubbing = true;
      scrubber.dispatchEvent(new PointerEvent('pointerleave'));
      expect(component.hover_time).toBe(20);

      // A drag the browser takes the pointer from ends there, as if it had been let go.
      scrubber.dispatchEvent(new PointerEvent('lostpointercapture'));
      expect(component.scrubbing).toBe(false);
      expect(component.hover_time).toBeNull();
      expect(component.hover_segment).toBe(-1);

      component.hover_time = 30;
      scrubber.dispatchEvent(new PointerEvent('lostpointercapture'));
      expect(component.hover_time).toBe(30);
    });

    it('holds a dragged seek until the one before it lands', () => {
      media.seeking = true;
      component.seekTo(30, true);
      expect(media.currentTime).toBe(0);

      media.seeking = false;
      media.dispatchEvent(new Event('seeked'));
      expect(media.currentTime).toBe(30);
    });

    it('keeps the time beside the pointer inside the scrubber', () => {
      media.duration = 200;
      media.dispatchEvent(new Event('durationchange'));
      fixture.detectChanges();
      const scrubber = host().querySelector<HTMLElement>('.scrubber');
      const segment = (component as any).segmentElements()[0] as HTMLElement;
      vi.spyOn(segment, 'getBoundingClientRect').mockReturnValue({left: 0, right: 200, width: 200} as DOMRect);
      Object.defineProperty(segment, 'offsetWidth', {value: 200});
      Object.defineProperty(scrubber, 'clientWidth', {value: 200});
      Object.defineProperty(host().querySelector('.scrub-tooltip'), 'offsetWidth', {value: 60});

      const left = [5, 100, 198].map(clientX => {
        scrubber.dispatchEvent(new PointerEvent('pointermove', {clientX, bubbles: true}));
        return component.hover_left;
      });
      expect(left).toEqual([30, 100, 170]);
    });

    describe('with trickplay images', () => {
      // 25 pictures of a vertical video, 2 seconds apart, on sheets of 4 by 3.
      const trickplay = {interval: 2, count: 25, columns: 4, rows: 3, width: 180, height: 320, sheetURL: (sheet: number) => `/sheet-${sheet}.jpg`};
      const preview = (): HTMLElement => host().querySelector('.scrub-preview');
      const image = (): HTMLImageElement => host().querySelector('.scrub-preview img');
      const mouse = {pointerId: 1, pointerType: 'mouse', button: 0, bubbles: true};

      // Each second of the video is 10 pixels of the scrubber.
      function point(time: number, type = 'pointermove'): void {
        host().querySelector('.scrubber').dispatchEvent(new PointerEvent(type, {...mouse, clientX: time * 10}));
        fixture.detectChanges();
      }

      beforeEach(() => {
        fixture.componentRef.setInput('trickplay', trickplay);
        fixture.detectChanges();
        Object.defineProperty(host(), 'clientWidth', {value: 1000, configurable: true});
        Object.defineProperty(host(), 'clientHeight', {value: 400, configurable: true});
        Object.defineProperty(host().querySelector('.scrubber'), 'clientWidth', {value: 600});
        const segment = (component as any).segmentElements()[0] as HTMLElement;
        vi.spyOn(segment, 'getBoundingClientRect').mockReturnValue({left: 0, right: 600, width: 600} as DOMRect);
        Object.defineProperty(segment, 'offsetWidth', {value: 600});
      });

      it('loads none until the scrubber is pointed at, and shows the picture of that time', () => {
        startPlaying();
        expect(preview()).toBeNull();

        // Picture 6 of the first sheet: the third of the second row.
        point(13);
        expect(image().getAttribute('src')).toBe('/sheet-0.jpg');
        // 35% of the player's height, as that is what there is the least of.
        expect([preview().style.width, preview().style.height]).toEqual(['79px', '140px']);
        expect([image().style.width, image().style.height]).toEqual(['316px', '420px']);
        expect([image().style.left, image().style.top]).toEqual(['-158px', '-140px']);

        // Picture 13 is the second on the second sheet.
        point(26);
        expect(image().getAttribute('src')).toBe('/sheet-1.jpg');
        expect([parseFloat(image().style.left), parseFloat(image().style.top)]).toEqual([-79, 0]);

        // The pictures end 10 seconds before the video, so its end has the last of them.
        point(60);
        expect(image().getAttribute('src')).toBe('/sheet-2.jpg');
        expect([parseFloat(image().style.left), parseFloat(image().style.top)]).toEqual([0, 0]);
      });

      it('never shows a picture larger than it is', () => {
        Object.defineProperty(host(), 'clientHeight', {value: 2000, configurable: true});
        point(1);
        expect([preview().style.width, preview().style.height]).toEqual(['180px', '320px']);
      });

      it('shows a picture once its sheet is here, and only the time without it', () => {
        point(1);
        expect(image().classList.contains('loaded')).toBe(false);
        image().dispatchEvent(new Event('load'));
        fixture.detectChanges();
        expect(image().classList.contains('loaded')).toBe(true);

        point(26);
        expect(image().classList.contains('loaded')).toBe(false);
        image().dispatchEvent(new Event('error'));
        fixture.detectChanges();
        expect(preview()).toBeNull();
        expect(host().querySelector('.scrub-tooltip').textContent).toContain('0:26');

        point(1);
        expect(preview()).not.toBeNull();
      });

      it('keeps the picture inside the scrubber from the first time it is shown', () => {
        point(1);
        expect(component.hover_left).toBe(79 / 2);
        point(59);
        expect(component.hover_left).toBe(600 - 79 / 2);
      });

      it('shows it where a finger lands, and forgets it with the file', () => {
        point(13, 'pointerdown');
        expect(preview()).not.toBeNull();
        expect(component.hover_left).toBe(130);
        point(13, 'pointerup');

        fixture.componentRef.setInput('trickplay', null);
        fixture.detectChanges();
        expect(preview()).toBeNull();
        point(13);
        expect(preview()).toBeNull();
      });
    });

    it('seeks where the scrubber is pressed', () => {
      const segment = host().querySelector<HTMLElement>('.segment');
      vi.spyOn(segment, 'getBoundingClientRect').mockReturnValue({left: 0, right: 200, width: 200} as DOMRect);
      const scrubber = host().querySelector<HTMLElement>('.scrubber');
      // The press captures its pointer, and jsdom lets only its mouse (pointerId 1) be captured.
      const mouse = {pointerId: 1, pointerType: 'mouse', button: 0, bubbles: true};
      scrubber.dispatchEvent(new PointerEvent('pointerdown', {...mouse, clientX: 50}));
      scrubber.dispatchEvent(new PointerEvent('pointerup', {...mouse, clientX: 150}));
      expect(media.currentTime).toBe(45);
      expect(component.scrubbing).toBe(false);
    });

    it('sets the speed from its menu, and says so on the button', () => {
      button('Playback speed').click();
      fixture.detectChanges();
      const option = Array.from(host().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
        .find(item => item.textContent.trim() === '1.5x');
      option.click();
      media.dispatchEvent(new Event('ratechange'));
      fixture.detectChanges();

      expect(media.playbackRate).toBe(1.5);
      expect(host().querySelector('.controls-menu')).toBeNull();
      expect(host().querySelector('.rate-badge')?.textContent).toBe('1.5x');
    });

    it('mutes and unmutes', () => {
      button('Mute').click();
      media.dispatchEvent(new Event('volumechange'));
      fixture.detectChanges();
      expect(media.muted).toBe(true);
      button('Unmute').click();
      expect(media.muted).toBe(false);
    });

    it('offers subtitles, theater mode and the next file only when there are any', () => {
      expect(button('Subtitles')).toBeUndefined();
      expect(button('Theater mode')).toBeUndefined();
      expect(button('Next')).toBeUndefined();

      fixture.componentRef.setInput('subtitlesAvailable', true);
      fixture.componentRef.setInput('theaterAvailable', true);
      fixture.componentRef.setInput('hasNext', true);
      fixture.detectChanges();
      const emitted: string[] = [];
      component.toggleSubtitles.subscribe(() => emitted.push('subtitles'));
      component.toggleTheater.subscribe(() => emitted.push('theater'));
      component.playNext.subscribe(() => emitted.push('next'));
      button('Subtitles').click();
      button('Theater mode').click();
      button('Next').click();
      expect(emitted).toEqual(['subtitles', 'theater', 'next']);
    });

    it('takes the whole player full screen, not only the video', () => {
      const request = vi.fn().mockName('requestFullscreen').mockResolvedValue(undefined);
      player.requestFullscreen = request;
      button('Full screen').click();
      expect(request).toHaveBeenCalled();
    });
  });

  describe('full screen and picture-in-picture', () => {
    let fullscreen_element: Element | null;
    let pip_element: Element | null;

    beforeEach(() => {
      fullscreen_element = null;
      pip_element = null;
      Object.defineProperty(document, 'fullscreenElement', {configurable: true, get: () => fullscreen_element});
      Object.defineProperty(document, 'pictureInPictureElement', {configurable: true, get: () => pip_element});
    });

    afterEach(() => {
      delete (document as unknown as Record<string, unknown>)['fullscreenElement'];
      delete (document as unknown as Record<string, unknown>)['pictureInPictureElement'];
      delete (document as unknown as Record<string, unknown>)['exitFullscreen'];
      delete (document as unknown as Record<string, unknown>)['exitPictureInPicture'];
    });

    it('follows the page in and out of full screen, and leaves it from the same button', () => {
      const exit = vi.fn().mockName('exitFullscreen').mockResolvedValue(undefined);
      (document as unknown as {exitFullscreen: () => Promise<void>}).exitFullscreen = exit;
      fullscreen_element = player;
      document.dispatchEvent(new Event('fullscreenchange'));
      fixture.detectChanges();
      expect(component.fullscreen).toBe(true);

      button('Exit full screen').click();
      expect(exit).toHaveBeenCalled();

      // Something else on the page going full screen is not the player doing so.
      fullscreen_element = document.body;
      document.dispatchEvent(new Event('fullscreenchange'));
      expect(component.fullscreen).toBe(false);
    });

    it('falls back to the video\'s own full screen where the player cannot have it', () => {
      const enter = vi.fn().mockName('webkitEnterFullscreen');
      (media as unknown as {webkitEnterFullscreen: () => void}).webkitEnterFullscreen = enter;
      (player as unknown as {requestFullscreen: unknown}).requestFullscreen = undefined;
      component.toggleFullscreen();
      expect(enter).toHaveBeenCalled();
    });

    it('goes full screen on a double click with the mouse, but not on a double tap', () => {
      const request = vi.fn().mockName('requestFullscreen').mockResolvedValue(undefined);
      player.requestFullscreen = request;
      press('touch');
      surface().dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
      expect(request).not.toHaveBeenCalled();

      press('mouse');
      surface().dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
      expect(request).toHaveBeenCalledTimes(1);
      release();
    });

    it('moves the video into picture-in-picture and back', () => {
      const request = vi.fn().mockName('requestPictureInPicture').mockResolvedValue(undefined);
      const exit = vi.fn().mockName('exitPictureInPicture').mockResolvedValue(undefined);
      (media as unknown as {requestPictureInPicture: () => Promise<void>}).requestPictureInPicture = request;
      (document as unknown as {exitPictureInPicture: () => Promise<void>}).exitPictureInPicture = exit;

      component.togglePictureInPicture();
      expect(request).toHaveBeenCalled();
      pip_element = media as unknown as Element;
      component.togglePictureInPicture();
      expect(exit).toHaveBeenCalled();
    });
  });

  describe('the right-click menu', () => {
    const LINK = 'https://media.example.com/s/AbCdEf12345';
    let copy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      copy = vi.spyOn(TestBed.inject(Clipboard), 'copy').mockReturnValue(true) as unknown as ReturnType<typeof vi.fn>;
      fixture.componentRef.setInput('shareLink', LINK);
      fixture.detectChanges();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function rightClick(target: EventTarget = surface(), init: MouseEventInit = {}): MouseEvent {
      const event = new MouseEvent('contextmenu', {button: 2, clientX: 100, clientY: 100, bubbles: true, cancelable: true, ...init});
      target.dispatchEvent(event);
      fixture.detectChanges();
      return event;
    }

    const contextMenu = (): HTMLElement | null => host().querySelector('.context-menu');
    const items = (): string[] => Array.from(host().querySelectorAll('.context-menu .menu-label')).map(label => label.textContent.trim());
    const item = (label: string): HTMLButtonElement => Array.from(host().querySelectorAll<HTMLButtonElement>('.context-menu .menu-item'))
      .find(candidate => candidate.querySelector('.menu-label').textContent.trim() === label);
    const flashLabel = (): string | undefined => host().querySelector('.flash-label')?.textContent;

    // A scrubber `width` pixels wide at the left of the page, over the whole minute-long file,
    // so the knob of a video 30 seconds in is at width / 2.
    function layOutScrubber(width = 200): HTMLElement {
      const scrubber = host().querySelector<HTMLElement>('.scrubber');
      const segment = host().querySelector<HTMLElement>('.segment');
      vi.spyOn(segment, 'getBoundingClientRect').mockReturnValue({left: 0, right: width, width} as DOMRect);
      vi.spyOn(scrubber, 'getBoundingClientRect').mockReturnValue({left: 0, right: width, width} as DOMRect);
      Object.defineProperty(segment, 'offsetWidth', {value: width, configurable: true});
      return scrubber;
    }

    // As a mouse does it: the pointer is over the scrubber first, which gives it its time.
    function rightClickScrubber(scrubber: HTMLElement, client_x: number): MouseEvent {
      scrubber.dispatchEvent(new PointerEvent('pointermove', {clientX: client_x, bubbles: true}));
      return rightClick(scrubber, {clientX: client_x});
    }

    it('opens in place of the browser\'s, with the time to copy a link at', () => {
      media.currentTime = 83.6;
      const event = rightClick();

      expect(event.defaultPrevented).toBe(true);
      expect(items()).toEqual(['Loop', 'Copy video URL', 'Copy video URL at 1:23']);
      expect(contextMenu().getAttribute('role')).toBe('menu');
    });

    it('leaves a second right-click to the browser, and takes the one after that again', () => {
      rightClick();
      // The press of the second one closes the menu before the browser asks for one.
      surface().dispatchEvent(new PointerEvent('pointerdown', {button: 2, bubbles: true}));
      const second = rightClick();
      expect(second.defaultPrevented).toBe(false);
      expect(contextMenu()).toBeNull();

      expect(rightClick().defaultPrevented).toBe(true);
      // On the menu itself, the press leaves it open.
      const on_menu = rightClick(contextMenu());
      expect(on_menu.defaultPrevented).toBe(false);
      expect(contextMenu()).toBeNull();
    });

    it('copies the link, or the link at the time the menu opened at', () => {
      media.currentTime = 83.6;
      rightClick();
      // The video plays on while the menu is open.
      media.currentTime = 90;
      item('Copy video URL at 1:23').click();
      fixture.detectChanges();
      expect(copy).toHaveBeenLastCalledWith(`${LINK}?t=83`);
      expect(contextMenu()).toBeNull();
      expect(flashLabel()).toBe('Link copied');

      rightClick();
      item('Copy video URL').click();
      expect(copy).toHaveBeenLastCalledWith(LINK);
    });

    it('says so when the link could not be copied', () => {
      copy.mockReturnValue(false);
      rightClick();
      item('Copy video URL').click();
      fixture.detectChanges();
      expect(flashLabel()).toBe('Couldn\'t copy');
    });

    it('leaves the link to the player when there is a kind of link to choose', () => {
      const requested = vi.fn();
      component.linkRequested.subscribe(requested);
      fixture.componentRef.setInput('chooseLink', true);
      media.currentTime = 30;
      rightClick();
      item('Copy video URL').click();
      fixture.detectChanges();
      expect(requested).toHaveBeenLastCalledWith({start: null, end: null});
      expect(contextMenu()).toBeNull();

      rightClick();
      item('Copy video URL at 0:30').click();
      expect(requested).toHaveBeenLastCalledWith({start: 30, end: null});

      const scrubber = layOutScrubber();
      rightClickScrubber(scrubber, 150);
      item('Copy video URL at 0:30–0:45').click();
      expect(requested).toHaveBeenLastCalledWith({start: 30, end: 45});
      expect(copy).not.toHaveBeenCalled();
    });

    it('offers only Loop without a link to copy', () => {
      fixture.componentRef.setInput('shareLink', null);
      rightClick();
      expect(items()).toEqual(['Loop']);
    });

    it('turns looping on and off, and shows which it is', () => {
      const toggled = vi.fn();
      component.toggleLoop.subscribe(toggled);
      rightClick();
      expect(item('Loop').getAttribute('aria-checked')).toBe('false');
      expect(item('Loop').querySelector('.menu-check')).toBeNull();

      item('Loop').click();
      fixture.detectChanges();
      expect(toggled).toHaveBeenCalledTimes(1);
      expect(contextMenu()).toBeNull();
      expect(flashLabel()).toBe('Loop on');

      fixture.componentRef.setInput('loop', true);
      rightClick();
      expect(item('Loop').getAttribute('aria-checked')).toBe('true');
      expect(item('Loop').querySelector('.menu-check')).not.toBeNull();
      item('Loop').click();
      fixture.detectChanges();
      expect(flashLabel()).toBe('Loop off');
    });

    it('takes the time under the pointer on the scrubber, and where the video is on its knob', () => {
      const scrubber = layOutScrubber();
      // Halfway through, so the knob is at 100px.
      media.currentTime = 30;

      rightClickScrubber(scrubber, 150);
      expect(items()).toContain('Copy video URL at 0:45');
      key('Escape');

      rightClickScrubber(scrubber, 106);
      expect(items()).toContain('Copy video URL at 0:30');
    });

    describe('for a part of the video', () => {
      const PART = 'Copy video URL at 0:30–0:45';
      let scrubber: HTMLElement;

      beforeEach(() => {
        scrubber = layOutScrubber();
        // Halfway through, so the knob is at 100px, and 150px is 0:45.
        media.currentTime = 30;
      });

      it('offers the part from where the video is to a time ahead of it on the scrubber', () => {
        rightClickScrubber(scrubber, 150);
        expect(items()).toEqual(['Loop', 'Copy video URL', 'Copy video URL at 0:45', PART]);

        item(PART).click();
        fixture.detectChanges();
        expect(copy).toHaveBeenLastCalledWith(`${LINK}?t=30&end=45`);
        expect(contextMenu()).toBeNull();
        expect(flashLabel()).toBe('Link copied');
      });

      it('offers none for a time behind the video, on its knob, or anywhere off the scrubber', () => {
        rightClickScrubber(scrubber, 50);
        expect(items()).toEqual(['Loop', 'Copy video URL', 'Copy video URL at 0:15']);
        key('Escape');

        // Ahead of the video's time, but on the knob, which stands for that time.
        rightClickScrubber(scrubber, 106);
        expect(items()).toEqual(['Loop', 'Copy video URL', 'Copy video URL at 0:30']);
        key('Escape');

        rightClick();
        expect(items()).toEqual(['Loop', 'Copy video URL', 'Copy video URL at 0:30']);
      });

      it('offers none ahead by less than the whole second the menu would show it as', () => {
        // 30px a second, so a pointer clear of the knob can still be in the video's second.
        scrubber = layOutScrubber(1800);
        media.currentTime = 30.1;

        // 0:30.8, 22px past the knob.
        rightClickScrubber(scrubber, 925);
        expect(items()).toEqual(['Loop', 'Copy video URL', 'Copy video URL at 0:30']);
        key('Escape');

        rightClickScrubber(scrubber, 935);
        expect(items()).toContain('Copy video URL at 0:30–0:31');
      });

      it('copies the part it showed when clicked long after, though the video has played past its end', fakeAsync(() => {
        media.paused = false;
        rightClickScrubber(scrubber, 150);
        expect(items()).toContain(PART);

        // Ten minutes away, while the video plays on past 0:45.
        tick(10 * 60 * 1000);
        media.currentTime = 50;
        media.dispatchEvent(new Event('timeupdate'));
        fixture.detectChanges();
        expect(items()).toContain(PART);

        item(PART).click();
        fixture.detectChanges();
        expect(copy).toHaveBeenLastCalledWith(`${LINK}?t=30&end=45`);
        expect(flashLabel()).toBe('Link copied');
        tick(1000);
      }));

      it('closes, rather than copy a part of the file before, when the next one loads in the meantime', () => {
        rightClickScrubber(scrubber, 150);
        media.dispatchEvent(new Event('emptied'));
        fixture.detectChanges();
        expect(contextMenu()).toBeNull();
        expect(copy).not.toHaveBeenCalled();
      });
    });

    it('opens at the pointer, and inside the player near its edges', () => {
      vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240);
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(160);
      Object.defineProperty(host(), 'clientWidth', {value: 400, configurable: true});
      Object.defineProperty(host(), 'clientHeight', {value: 300, configurable: true});

      rightClick(surface(), {clientX: 20, clientY: 30});
      expect([contextMenu().style.left, contextMenu().style.top]).toEqual(['20px', '30px']);
      key('Escape');

      // No room to the right or below, so it opens to the left of the pointer and above it.
      rightClick(surface(), {clientX: 380, clientY: 280});
      expect([contextMenu().style.left, contextMenu().style.top]).toEqual(['140px', '120px']);
    });

    it('closes on a click away without pausing or playing', () => {
      startPlaying();
      rightClick();
      press();
      release();
      surface().click();
      fixture.detectChanges();
      expect(contextMenu()).toBeNull();
      expect(media.pause).not.toHaveBeenCalled();
      expect(component.speed_hold_active).toBe(false);

      // The next click is an ordinary one.
      press();
      release();
      surface().click();
      expect(media.pause).toHaveBeenCalled();
    });

    it('closes with Escape, and when the next file loads', () => {
      rightClick();
      key('Escape');
      expect(contextMenu()).toBeNull();

      rightClick();
      media.dispatchEvent(new Event('emptied'));
      fixture.detectChanges();
      expect(contextMenu()).toBeNull();
    });

    it('keeps the browser\'s menu shut during a hold, and opens none of its own', fakeAsync(() => {
      press('touch');
      tick(400);
      const event = rightClick();
      expect(event.defaultPrevented).toBe(true);
      expect(contextMenu()).toBeNull();
      release();
      tick();
      tick(3000);
    }));
  });

  describe('the keyboard', () => {
    it('plays and pauses with k and space', () => {
      key('k');
      expect(media.paused).toBe(false);
      expect(key(' ').defaultPrevented).toBe(true);
      expect(media.paused).toBe(true);
    });

    it('seeks with the arrows and j and l', () => {
      media.currentTime = 20;
      key('ArrowRight');
      expect(media.currentTime).toBe(25);
      key('j');
      expect(media.currentTime).toBe(15);
      key('5');
      expect(media.currentTime).toBe(30);
    });

    it('steps back with the left arrow and jumps ahead with l', () => {
      media.currentTime = 20;
      key('ArrowLeft');
      expect(media.currentTime).toBe(15);
      key('l');
      expect(media.currentTime).toBe(25);
    });

    it('goes full screen with f', () => {
      const request = vi.fn().mockName('requestFullscreen').mockResolvedValue(undefined);
      player.requestFullscreen = request;
      key('f');
      expect(request).toHaveBeenCalled();
    });

    it('toggles subtitles with c, theater mode with t and plays the next file with shift+n, only where there are any', () => {
      const emitted: string[] = [];
      component.toggleSubtitles.subscribe(() => emitted.push('subtitles'));
      component.toggleTheater.subscribe(() => emitted.push('theater'));
      component.playNext.subscribe(() => emitted.push('next'));
      key('c');
      key('t');
      key('N', document.body, {shiftKey: true});
      expect(emitted).toEqual([]);

      fixture.componentRef.setInput('subtitlesAvailable', true);
      fixture.componentRef.setInput('theaterAvailable', true);
      fixture.componentRef.setInput('hasNext', true);
      fixture.detectChanges();
      key('c');
      key('t');
      key('n');
      key('N', document.body, {shiftKey: true});
      expect(emitted).toEqual(['subtitles', 'theater', 'next']);
    });

    it('mutes with m and steps the speed with < and >', () => {
      key('m');
      expect(media.muted).toBe(true);
      key('>');
      expect(media.playbackRate).toBe(1.25);
      key('<');
      key('<');
      expect(media.playbackRate).toBe(0.75);
    });

    it('changes the volume with up and down only inside the player, so the page still scrolls', () => {
      const event = key('ArrowDown');
      expect(media.volume).toBe(1);
      expect(event.defaultPrevented).toBe(false);

      host().querySelector<HTMLElement>('.scrubber').focus();
      key('ArrowDown', host().querySelector('.scrubber'));
      expect(media.volume).toBe(0.95);
    });

    it('leaves typing, and space on a button, alone', () => {
      const input = document.createElement('input');
      document.body.appendChild(input);
      key('k', input);
      expect(media.play).not.toHaveBeenCalled();
      input.remove();

      key(' ', button('Play'));
      expect(media.play).not.toHaveBeenCalled();
      key('k', document.body, {ctrlKey: true});
      expect(media.play).not.toHaveBeenCalled();
    });

    it('leaves keys to a dialog over the page, but takes them in one it is in itself', () => {
      const overlay = document.createElement('div');
      overlay.className = 'cdk-overlay-container';
      const dialog = overlay.appendChild(document.createElement('div'));
      document.body.appendChild(overlay);
      key('k', dialog);
      expect(media.play).not.toHaveBeenCalled();

      const page = host().parentElement;
      dialog.appendChild(host());
      key('k', dialog);
      expect(media.play).toHaveBeenCalledTimes(1);
      page.appendChild(host());
      overlay.remove();
    });
  });

  describe('casting', () => {
    // The Remote Playback API as Chrome has it: devices come and go through the availability
    // callbacks, and a session through its state.
    class FakeRemote extends EventTarget {
      state: RemotePlaybackState = 'disconnected';
      private callbacks = new Map<number, (available: boolean) => void>();
      private next_id = 1;
      watchAvailability = vi.fn().mockName('watchAvailability').mockImplementation((callback: (available: boolean) => void) => {
        const id = this.next_id++;
        this.callbacks.set(id, callback);
        return Promise.resolve(id);
      });
      cancelWatchAvailability = vi.fn().mockName('cancelWatchAvailability').mockImplementation((id: number) => {
        this.callbacks.delete(id);
        return Promise.resolve();
      });
      prompt = vi.fn().mockName('prompt').mockResolvedValue(undefined);

      setAvailable(available: boolean): void {
        this.callbacks.forEach(callback => callback(available));
      }

      setState(state: RemotePlaybackState, type: string): void {
        this.state = state;
        this.dispatchEvent(new Event(type));
      }
    }

    let remote: FakeRemote;
    // Stands in for the H.264 clip the controls watch to find a device the file cannot go to.
    let probe_remote: FakeRemote;

    beforeEach(() => {
      remote = new FakeRemote();
      probe_remote = new FakeRemote();
      vi.spyOn(component as any, 'createCastProbe').mockReturnValue({
        remote: probe_remote,
        removeAttribute: vi.fn(),
        load: vi.fn()
      });
      const castable = new FakeMedia();
      (castable as any).remote = remote;
      fixture.componentRef.setInput('media', castable as unknown as HTMLVideoElement);
      fixture.detectChanges();
    });

    const castButton = (): HTMLButtonElement => host().querySelector('.cast-button');

    function devices(file: boolean, copy = file): void {
      remote.setAvailable(file);
      probe_remote.setAvailable(copy);
      fixture.detectChanges();
    }

    function source(value: string): void {
      fixture.componentRef.setInput('castSource', value);
      fixture.detectChanges();
    }

    it('offers nothing where the browser has no Remote Playback API, as in Firefox', () => {
      fixture.componentRef.setInput('media', new FakeMedia() as unknown as HTMLVideoElement);
      fixture.detectChanges();
      expect(castButton()).toBeNull();
    });

    it('shows the button only while a device is around, and opens the browser\'s picker', () => {
      expect(castButton()).toBeNull();
      devices(true);
      expect(castButton().getAttribute('aria-label')).toBe('Cast');

      castButton().click();
      expect(remote.prompt).toHaveBeenCalled();

      devices(false);
      expect(castButton()).toBeNull();
    });

    it('asks the player for a link first when the URL carries the login, then opens the picker once the browser has taken it in', fakeAsync(() => {
      const requests: unknown[] = [];
      component.prepareCast.subscribe(request => requests.push(request));
      source('needs-link');
      devices(true);

      castButton().click();
      expect(requests).toEqual([{transcode: false}]);
      expect(remote.prompt).not.toHaveBeenCalled();

      source('preparing');
      expect(castButton().getAttribute('aria-label')).toBe('Getting the file ready to cast');
      expect(castButton().classList).toContain('pending');
      castButton().click();
      expect(requests.length).toBe(1);

      // Loaded, but until the browser reports on the new source Chrome would turn the picker
      // down before it showed.
      source('ready');
      expect(remote.prompt).not.toHaveBeenCalled();
      tick(500);
      remote.setAvailable(true);
      expect(remote.prompt).toHaveBeenCalledTimes(1);
      flush();
    }));

    it('opens the picker as soon as the player is done when the browser reported on the new source first', fakeAsync(() => {
      source('needs-link');
      devices(true);
      castButton().click();
      source('preparing');
      remote.setAvailable(true);
      expect(remote.prompt).not.toHaveBeenCalled();

      source('ready');
      expect(remote.prompt).toHaveBeenCalledTimes(1);
      flush();
    }));

    it('asks for the H.264 copy when the device around cannot play the file as it is', () => {
      const requests: unknown[] = [];
      component.prepareCast.subscribe(request => requests.push(request));
      devices(false, true);

      castButton().click();
      expect(requests).toEqual([{transcode: true}]);
      expect(remote.prompt).not.toHaveBeenCalled();
    });

    it('leaves the picker to a second click once the click that asked is too old to open it', fakeAsync(() => {
      const messages: string[] = [];
      component.castMessage.subscribe(message => messages.push(message));
      source('needs-link');
      devices(true);
      castButton().click();
      source('preparing');

      // A copy that took a minute to make.
      tick(60000);
      source('ready');
      expect(remote.prompt).not.toHaveBeenCalled();
      expect(messages).toEqual(['Select the cast button again to pick a device.']);

      castButton().click();
      expect(remote.prompt).toHaveBeenCalled();
      flush();
    }));

    it('stops waiting for the browser to report on the new source once the click no longer counts', fakeAsync(() => {
      const messages: string[] = [];
      component.castMessage.subscribe(message => messages.push(message));
      source('needs-link');
      devices(true);
      castButton().click();
      source('preparing');
      tick(1000);
      source('ready');

      tick(2999);
      expect(messages).toEqual([]);
      tick(1);
      expect(messages).toEqual(['Select the cast button again to pick a device.']);
      remote.setAvailable(true);
      expect(remote.prompt).not.toHaveBeenCalled();
    }));

    it('says so when the browser turns its picker down unseen, and not when the picker is closed', fakeAsync(() => {
      const messages: string[] = [];
      component.castMessage.subscribe(message => messages.push(message));
      devices(true);

      remote.prompt.mockRejectedValueOnce(new DOMException('The prompt was dismissed.', 'NotAllowedError'));
      castButton().click();
      flush();
      expect(messages).toEqual(['Your browser did not open its cast picker.']);

      remote.prompt.mockImplementationOnce(() => new Promise((_resolve, reject) =>
        setTimeout(() => reject(new DOMException('The prompt was dismissed.', 'NotAllowedError')), 3000)));
      castButton().click();
      tick(3000);
      expect(messages.length).toBe(1);

      // A picker asked for earlier that never answered did not show either.
      remote.prompt.mockRejectedValueOnce(new DOMException('A prompt is already being shown for this media element.', 'OperationError'));
      castButton().click();
      flush();
      expect(messages).toEqual(['Your browser did not open its cast picker.', 'Your browser did not open its cast picker.']);
    }));

    it('says why casting could not start', fakeAsync(() => {
      const messages: string[] = [];
      component.castMessage.subscribe(message => messages.push(message));
      devices(true);
      for (const name of ['NotFoundError', 'NotSupportedError', 'InvalidAccessError', 'AbortError']) {
        remote.prompt.mockRejectedValueOnce(new DOMException('Refused.', name));
        castButton().click();
        flush();
      }
      // A browser that throws rather than rejecting is told apart from none of them.
      remote.prompt.mockImplementationOnce(() => { throw new Error('not a DOMException'); });
      castButton().click();
      flush();

      expect(messages).toEqual([
        'No cast device found.',
        'This file can\'t be cast.',
        'Select the cast button again to pick a device.',
        'Couldn\'t start casting.',
        'Couldn\'t start casting.'
      ]);
    }));

    it('stops waiting to open the picker once the player gives up on the source it asked for', fakeAsync(() => {
      const messages: string[] = [];
      component.castMessage.subscribe(message => messages.push(message));
      source('needs-link');
      devices(true);
      castButton().click();
      source('preparing');
      source('unavailable');

      tick(10000);
      remote.setAvailable(true);
      expect(remote.prompt).not.toHaveBeenCalled();
      expect(messages).toEqual([]);
    }));

    it('lets the picker look for devices where the browser cannot watch for them in the background', fakeAsync(() => {
      const unwatched = new FakeRemote();
      unwatched.watchAvailability.mockRejectedValue(new DOMException('Not supported.', 'NotSupportedError'));
      const castable = new FakeMedia();
      (castable as any).remote = unwatched;
      fixture.componentRef.setInput('media', castable as unknown as HTMLVideoElement);
      fixture.detectChanges();
      flush();
      fixture.detectChanges();

      castButton().click();
      expect(unwatched.prompt).toHaveBeenCalled();
    }));

    it('looks for devices with a short silent clip that only loads its metadata', () => {
      const probe = (MediaControlsComponent.prototype as any).createCastProbe.call(component) as HTMLVideoElement;
      expect(probe.muted).toBe(true);
      expect(probe.preload).toBe('metadata');
      expect(probe.getAttribute('src')).toBeTruthy();
    });

    it('offers no cast for a file too short for Chrome to look for devices for', () => {
      devices(true);
      expect(castButton()).not.toBeNull();
      const castable = (component as any).media as FakeMedia;
      castable.duration = 12;
      castable.dispatchEvent(new Event('durationchange'));
      fixture.detectChanges();
      expect(castButton()).toBeNull();
    });

    it('says when it is casting, and opens the picker to stop it', () => {
      devices(true);
      remote.setState('connected', 'connect');
      fixture.detectChanges();
      expect(castButton().getAttribute('aria-label')).toBe('Casting');
      expect(castButton().getAttribute('aria-pressed')).toBe('true');
      expect(castButton().querySelector('mat-icon').textContent).toBe('cast_connected');

      castButton().click();
      expect(remote.prompt).toHaveBeenCalled();
    });

    it('watches for devices again once a session ends, since ending one drops the watch', () => {
      devices(true);
      remote.setState('connected', 'connect');
      const watches = remote.watchAvailability.mock.calls.length;
      remote.setState('disconnected', 'disconnect');
      expect(remote.watchAvailability.mock.calls.length).toBe(watches + 1);
    });

    it('hides the button for a file that cannot be cast', () => {
      devices(true);
      source('unavailable');
      expect(castButton()).toBeNull();
    });

    it('cancels a watch for devices that starts only after the video has gone', async () => {
      const slow = new FakeRemote();
      let started: (id: number) => void;
      slow.watchAvailability.mockReturnValue(new Promise<number>(resolve => started = resolve));
      (component as any).stopCastProbe();
      (component as any).createCastProbe.mockReturnValue({remote: slow, removeAttribute: vi.fn(), load: vi.fn()});
      (component as any).startCastProbe();
      component.ngOnDestroy();
      expect(slow.cancelWatchAvailability).not.toHaveBeenCalled();

      started(9);
      await Promise.resolve();
      await Promise.resolve();
      expect(slow.cancelWatchAvailability).toHaveBeenCalledExactlyOnceWith(9);
    });

    it('still offers a cast the file itself can make when the clip cannot be watched for one', async () => {
      const refused = new FakeRemote();
      refused.watchAvailability.mockRejectedValue(new DOMException('Not supported.', 'NotSupportedError'));
      (component as any).stopCastProbe();
      (component as any).createCastProbe.mockReturnValue({remote: refused, removeAttribute: vi.fn(), load: vi.fn()});
      (component as any).startCastProbe();
      await Promise.resolve();
      await Promise.resolve();

      remote.setAvailable(true);
      fixture.detectChanges();
      expect(refused.watchAvailability).toHaveBeenCalledTimes(1);
      expect(castButton()).not.toBeNull();
    });

    it('stops watching when the video goes', () => {
      component.ngOnDestroy();
      expect(remote.cancelWatchAvailability).toHaveBeenCalled();
      expect(probe_remote.cancelWatchAvailability).toHaveBeenCalled();
    });
  });
  // A remuxed stream: each response starts at the timeline's offset, and its own clock at 0.
  describe('on a timeline', () => {
    let timeline: MediaTimeline;

    beforeEach(() => {
      timeline = {offset: 100, duration: 600, seek: vi.fn().mockName('seek')};
      media.duration = Infinity;
      fixture.componentRef.setInput('timeline', timeline);
      media.dispatchEvent(new Event('durationchange'));
      fixture.detectChanges();
    });

    it('shows the whole video\'s length and where the response is in it', () => {
      media.currentTime = 12;
      media.dispatchEvent(new Event('timeupdate'));
      fixture.detectChanges();
      expect(component.duration).toBe(600);
      expect(component.current_time).toBe(112);
      expect(host().querySelector('.time-duration').textContent).toBe('10:00');
    });

    it('seeks within what has arrived on the element itself', () => {
      component.seekTo(120);
      expect(media.currentTime).toBe(20);
      expect(timeline.seek).not.toHaveBeenCalled();

      component.seekBy(5);
      expect(media.currentTime).toBe(25);
    });

    it('asks for the stream again from a time that has not arrived, behind it or ahead', () => {
      component.seekTo(50);
      expect(timeline.seek).toHaveBeenLastCalledWith(50);
      component.seekTo(500);
      expect(timeline.seek).toHaveBeenLastCalledWith(500);
      expect(media.currentTime).toBe(0);
      expect(component.current_time).toBe(500);
    });

    it('waits for the drop before asking again during a drag', () => {
      component.seekTo(500, true);
      expect(timeline.seek).not.toHaveBeenCalled();
      component.seekTo(510);
      expect(timeline.seek).toHaveBeenCalledTimes(1);
      expect(timeline.seek).toHaveBeenCalledWith(510);
    });

    it('plays again from the very start, not from where this response began', () => {
      media.ended = true;
      media.dispatchEvent(new Event('ended'));
      component.togglePlay();
      expect(timeline.seek).toHaveBeenCalledWith(0);
      expect(media.play).not.toHaveBeenCalled();
    });
  });
});
