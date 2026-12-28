import { NO_ERRORS_SCHEMA } from '@angular/core';
import { ComponentFixture, TestBed, fakeAsync, tick, waitForAsync } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { MatDialog } from '@angular/material/dialog';
import { MatMenuTrigger } from '@angular/material/menu';
import { OverlayContainer } from '@angular/cdk/overlay';
import { of } from 'rxjs';

import { getListCardHeight, UnifiedFileCardComponent } from './unified-file-card.component';
import { configureTestBed } from '../../../testing/test-bed';

describe('UnifiedFileCardComponent', () => {
  let component: UnifiedFileCardComponent;
  let fixture: ComponentFixture<UnifiedFileCardComponent>;

  beforeEach(waitForAsync(() => {
    configureTestBed({
      imports: [ UnifiedFileCardComponent ],
      providers: [
        { provide: MatDialog, useValue: {} }
      ],
      schemas: [NO_ERRORS_SCHEMA]
    })
    .compileComponents();
  }));

  beforeEach(() => {
    // jsdom does not implement media playback. The browser harness checks actual requests.
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    fixture = TestBed.createComponent(UnifiedFileCardComponent);
    component = fixture.componentInstance;
    component.theme = {
      ghost_primary: '#000000',
      ghost_secondary: '#111111'
    } as any;
  });

  afterEach(() => {
    fixture.destroy();
    vi.restoreAllMocks();
  });

  describe.each(['grid', 'list'] as const)('hover previews in the %s layout', layout => {
    const file = {uid: 'f1', title: 'A video', isAudio: false, duration: 90, registered: 0, thumbnailURL: '/thumbnail.jpg'};
    let otherFixtures: ComponentFixture<UnifiedFileCardComponent>[];

    beforeEach(() => {
      otherFixtures = [];
      component.layout = layout;
      component.baseStreamPath = '/api';
      setUpFileCard(file);
    });

    afterEach(() => otherFixtures.forEach(other => other.destroy()));

    function anotherCard(): ComponentFixture<UnifiedFileCardComponent> {
      const other = TestBed.createComponent(UnifiedFileCardComponent);
      otherFixtures.push(other);
      other.componentInstance.loading = false;
      other.componentInstance.layout = layout;
      other.componentInstance.file_obj = {...file, uid: `f${otherFixtures.length + 1}`};
      other.componentInstance.baseStreamPath = '/api';
      other.detectChanges();
      return other;
    }

    function startPreview(card = fixture): HTMLVideoElement {
      card.debugElement.query(By.css('div')).triggerEventHandler('mouseenter');
      tick(500);
      card.detectChanges();
      return card.nativeElement.querySelector('video.preview-video');
    }

    function expectUnloaded(video: HTMLVideoElement): void {
      expect(video.hasAttribute('src')).toBe(false);
      expect(video.pause).toHaveBeenCalled();
      expect(video.load).toHaveBeenCalled();
    }

    it('does not start a stream when the pointer only passes over a card', fakeAsync(() => {
      component.onMouseOver();
      tick(499);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('video')).toBeNull();
      expect(component.streamURL).toBeNull();

      component.onMouseOut();
      tick(500);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('video')).toBeNull();
      expect(component.streamURL).toBeNull();
    }));

    it('unloads the stream on mouse leave and can preview the same file again', fakeAsync(() => {
      const video = startPreview();
      expect(video.getAttribute('src')).toContain('uid=f1');
      expect(video.autoplay && video.loop && video.muted).toBe(true);
      vi.mocked(video.load).mockImplementationOnce(() => expect(video.hasAttribute('src')).toBe(false));

      fixture.debugElement.query(By.css('div')).triggerEventHandler('mouseleave');
      // The request must be aborted synchronously, before the next render removes the video.
      expectUnloaded(video);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('video')).toBeNull();

      const nextVideo = startPreview();
      expect(nextVideo).not.toBe(video);
      expect(nextVideo.getAttribute('src')).toContain('uid=f1');
    }));

    it('unloads the previous card before starting another, even without mouse leave', fakeAsync(() => {
      const video = startPreview();
      const second = anotherCard();
      second.componentInstance.onMouseOver();
      expectUnloaded(video);
      expect(component.showPreview).toBe(false);
      expect(second.componentInstance.showPreview).toBe(false);
      tick(500);
      second.detectChanges();
      const secondVideo = second.nativeElement.querySelector('video');
      expect(secondVideo.getAttribute('src')).toContain('uid=f2');

      // Destroying the old card must not release the newer card's ownership.
      fixture.destroy();
      const third = anotherCard();
      startPreview(third);
      expectUnloaded(secondVideo);
      expect(second.componentInstance.showPreview).toBe(false);
    }));

    it('cancels another card\'s pending preview when ownership changes', fakeAsync(() => {
      component.onMouseOver();
      tick(300);
      const second = anotherCard();
      second.componentInstance.onMouseOver();
      tick(200);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('video')).toBeNull();
      tick(300);
      second.detectChanges();
      expect(second.nativeElement.querySelector('video')).not.toBeNull();
      expect(component.streamURL).toBeNull();
    }));

    it('cancels a pending start when the card is destroyed', fakeAsync(() => {
      component.onMouseOver();
      fixture.destroy();
      tick(500);
      expect(component.showPreview).toBe(false);
      expect(component.streamURL).toBeNull();
    }));

    it('unloads an active stream when the card is destroyed', fakeAsync(() => {
      const video = startPreview();
      fixture.destroy();
      expectUnloaded(video);
    }));

    it('unloads the stream when the window loses focus', fakeAsync(() => {
      const video = startPreview();
      window.dispatchEvent(new Event('blur'));
      expectUnloaded(video);
      expect(component.showPreview).toBe(false);
    }));

    it('unloads the old video when the layout changes', fakeAsync(() => {
      const video = startPreview();
      fixture.componentRef.setInput('layout', layout === 'grid' ? 'list' : 'grid');
      fixture.detectChanges();
      expectUnloaded(video);
      expect(fixture.nativeElement.querySelector('video')).toBeNull();
    }));

    it('unloads the old file when a card is reused and previews its new file', fakeAsync(() => {
      const video = startPreview();
      fixture.componentRef.setInput('file_obj', {...file, uid: 'replacement'});
      fixture.detectChanges();
      expectUnloaded(video);
      expect(startPreview().getAttribute('src')).toContain('uid=replacement');
    }));

    it('keeps playing when a refresh only updates the same file\'s metadata', fakeAsync(() => {
      fixture.componentRef.setInput('file_obj', file);
      fixture.detectChanges();
      const video = startPreview();
      fixture.componentRef.setInput('file_obj', {...file, title: 'Updated title'});
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('video')).toBe(video);
      expect(video.getAttribute('src')).toContain('uid=f1');
      expect(video.load).not.toHaveBeenCalled();
    }));
  });


  // "Add to playlist" is a nested lazy menu inside the card's own lazy action menu, so both
  // have to be opened before the playlist buttons exist anywhere to assert on.
  function openAddToPlaylistMenu(): HTMLButtonElement[] {
    const outer = fixture.debugElement.query(By.css('button.menuButton'));
    outer.injector.get(MatMenuTrigger).openMenu();
    fixture.detectChanges();

    const nested = fixture.debugElement.queryAll(By.directive(MatMenuTrigger))
      .find(candidate => candidate.nativeElement.textContent.includes('Add to playlist'));
    expect(nested).toBeDefined();
    nested.injector.get(MatMenuTrigger).openMenu();
    fixture.detectChanges();

    const panels = TestBed.inject(OverlayContainer).getContainerElement()
      .querySelectorAll('.mat-mdc-menu-panel');
    const playlist_panel = panels[panels.length - 1];
    return Array.from(playlist_panel.querySelectorAll('button.mat-mdc-menu-item'));
  }

  function setUpFileCard(file_obj: any, playlists: any[] = [{id: 'p1', name: 'Alpha', uids: []}, {id: 'p2', name: 'Beta', uids: []}]): void {
    component.loading = false;
    component.is_playlist = false;
    component.availablePlaylists = playlists as any;
    component.file_obj = file_obj;
    fixture.detectChanges();
  }

  describe.each(['grid', 'list'] as const)('on Discover in the %s layout', layout => {
    const found = {uid: 'abcdefghijk', title: 'Found video', uploader: 'A channel', thumbnailURL: 'https://i.ytimg.com/vi/abcdefghijk/mq.jpg',
      duration: 61, upload_date: null, view_count: 1234567, isAudio: false, url: 'https://www.youtube.com/watch?v=abcdefghijk'};

    beforeEach(() => {
      component.discover = true;
      component.layout = layout;
      component.displayDateProperty = 'upload_date';
      component.locale = {ngID: 'en-US'};
      setUpFileCard(found);
    });

    const button = (): HTMLButtonElement => fixture.nativeElement.querySelector('button.menuButton');

    it('puts a download button where the menu would be, and hands the video back without opening the card', () => {
      const downloads: any[] = [];
      const opened: any[] = [];
      component.download.subscribe(file => downloads.push(file));
      component.goToFile.subscribe(file => opened.push(file));

      expect(button().classList).toContain('discover-download');
      expect(button().getAttribute('aria-label')).toBe('Download');
      expect(fixture.debugElement.query(By.directive(MatMenuTrigger))?.query(By.css('.menuButton'))).toBeFalsy();
      button().click();

      expect(downloads).toEqual([found]);
      expect(opened).toEqual([]);
    });

    it('shows the channel and views under the title', () => {
      expect(fixture.nativeElement.textContent).toContain('A channel');
      expect(fixture.nativeElement.textContent).toContain('1.2M views');
    });

    it('writes counts out in full for a locale the browser does not know', () => {
      component.locale = {ngID: 'not a locale!'} as any;
      component.file_obj = {...component.file_obj, view_count: 1234567} as any;
      expect(component.discoverDetail).toContain('1234567 views');
    });

    it('says when it is queued, and cannot be pressed again until it fails', () => {
      component.downloadState = 'queuing';
      fixture.detectChanges();
      expect(button().disabled).toBe(true);
      expect(button().textContent.trim()).toBe('hourglass_top');
      expect(button().getAttribute('aria-label')).toBe('Queuing…');

      component.downloadState = 'queued';
      fixture.detectChanges();
      expect(button().disabled).toBe(true);
      expect(button().textContent.trim()).toBe('check');

      component.downloadState = 'failed';
      fixture.detectChanges();
      expect(button().disabled).toBe(false);
      expect(button().getAttribute('aria-label')).toBe('Try download again');
    });

    it('badges a video the library already has', () => {
      expect(fixture.nativeElement.querySelector('.in-library-badge')).toBeNull();
      component.inLibrary = true;
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.in-library-badge').textContent).toContain('In library');
      expect(button().getAttribute('aria-label')).toBe('In your library. Download again');
    });

    it('starts no preview and leaves right-clicks to the browser', fakeAsync(() => {
      component.onMouseOver();
      tick(600);
      fixture.detectChanges();
      expect(component.streamURL).toBeNull();
      expect(fixture.nativeElement.querySelector('video')).toBeNull();

      const event = new MouseEvent('contextmenu', {cancelable: true});
      component.onRightClick(event);
      expect(event.defaultPrevented).toBe(false);
      component.onMouseOut();
    }));

    it('says how many are watching a live stream, and leaves the download button out where it only streams', () => {
      const other = TestBed.createComponent(UnifiedFileCardComponent);
      Object.assign(other.componentInstance, {discover: true, streamOnly: true, layout, loading: false, displayDateProperty: 'upload_date',
        locale: {ngID: 'en-US'}, file_obj: {...found, duration: 'LIVE', view_count: null, viewer_count: 35846}});
      other.detectChanges();
      const element: HTMLElement = other.nativeElement;
      expect(element.textContent).toContain('35.8K watching');
      expect(element.textContent).not.toContain('views');
      expect(element.querySelector('.duration-time, .list-duration').textContent.trim()).toBe('LIVE');
      expect(element.querySelector('button.menuButton')).toBeNull();

      const opened: any[] = [];
      other.componentInstance.goToFile.subscribe(file => opened.push(file));
      element.querySelector<HTMLElement>('mat-card, .list-card').click();
      expect(opened).toHaveLength(1);
      other.destroy();
    });

    it('hides the duration badge when the length is not known', () => {
      const other = TestBed.createComponent(UnifiedFileCardComponent);
      Object.assign(other.componentInstance, {discover: true, layout, loading: false, file_obj: {...found, duration: ''}});
      other.detectChanges();
      expect(other.nativeElement.querySelector('.duration-time, .list-duration')).toBeNull();
      other.destroy();
    });
  });

  it('offers only media information while a shadow library is read only', () => {
    component.readOnly = true;
    setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, duration: 5});
    fixture.debugElement.query(By.css('button.menuButton')).injector.get(MatMenuTrigger).openMenu();
    fixture.detectChanges();
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    expect(Array.from(overlay.querySelectorAll('button.mat-mdc-menu-item')).map(button => button.textContent.trim()))
      .toEqual(['infoMedia info']);
  });

  it('offers no playlist editing menu in a read-only shadow library', () => {
    setUpFileCard({id: 'p1', name: 'Playlist', uids: ['f1']});
    component.is_playlist = true;
    component.readOnly = true;
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('button.menuButton')).toBeNull();
  });

  it('should offer every playlist for a video file', () => {
    setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, registered: Date.now(), duration: 5});

    expect(openAddToPlaylistMenu().map(button => button.textContent.trim())).toEqual(['Alpha', 'Beta']);
  });

  it('should offer every playlist for an audio file', () => {
    // A playlist's type is never written, so matching the file's type against it left this
    // menu empty for everything that was not strictly video.
    setUpFileCard({uid: 'f1', title: 'A song', isAudio: true, registered: Date.now(), duration: 5});

    expect(openAddToPlaylistMenu().map(button => button.textContent.trim())).toEqual(['Alpha', 'Beta']);
  });

  it('should offer every playlist for a record that has no isAudio at all', () => {
    setUpFileCard({uid: 'f1', title: 'An older record', registered: Date.now(), duration: 5});

    expect(openAddToPlaylistMenu().map(button => button.textContent.trim())).toEqual(['Alpha', 'Beta']);
  });

  it('should disable a playlist that already holds the file', () => {
    setUpFileCard(
      {uid: 'f1', title: 'A video', isAudio: false, registered: Date.now(), duration: 5},
      [{id: 'p1', name: 'Holds it', uids: ['f1']}, {id: 'p2', name: 'Does not', uids: ['other']}]
    );

    const buttons = openAddToPlaylistMenu();
    expect(buttons.map(button => button.textContent.trim())).toEqual(['Holds it', 'Does not']);
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[1].disabled).toBe(false);
  });

  it('should leave a playlist enabled when it carries no uids array', () => {
    component.file_obj = {uid: 'f1'} as any;

    expect(component.playlistContainsFile({name: 'No uids'} as any)).toBe(false);
  });

  it('should treat a missing playlist list as nothing to add to', () => {
    component.availablePlaylists = null;

    expect(component.playlistsToAddTo).toEqual([]);
  });

  // The placeholders are content-loader's, drawn in the theme's ghost colours.
  it.each(['grid', 'list'] as const)('draws placeholders while it loads, in the %s layout', layout => {
    component.loading = true;
    component.layout = layout;
    fixture.detectChanges();

    const loaders = fixture.nativeElement.querySelectorAll('content-loader svg');
    expect(loaders.length).toBeGreaterThan(0);
    const colours = Array.from<Element>(fixture.nativeElement.querySelectorAll('content-loader stop'))
      .map(stop => stop.getAttribute('stop-color'));
    expect(new Set(colours)).toEqual(new Set(['#000000', '#111111']));
    expect(fixture.nativeElement.querySelector('img')).toBeNull();
  });

  it('should create', () => {
    fixture.detectChanges();
    expect(component).toBeTruthy();
  });

  it('should build preview stream URLs without a trailing slash before the query string', () => {
    component.baseStreamPath = '/api/';
    component.file_obj = {
      uid: 'uid with spaces',
      isAudio: false
    } as any;

    expect(component.generateStreamURL()).toBe('/api/stream?uid=uid%20with%20spaces&type=video&t=,10');
  });

  describe('its menus', () => {
    // The last panel opened, since a closed one can linger while it animates away.
    function openActionMenu(): HTMLButtonElement[] {
      fixture.debugElement.query(By.css('button.menuButton')).injector.get(MatMenuTrigger).openMenu();
      fixture.detectChanges();
      const panels = TestBed.inject(OverlayContainer).getContainerElement().querySelectorAll('.mat-mdc-menu-panel');
      return Array.from(panels[panels.length - 1].querySelectorAll<HTMLButtonElement>('button.mat-mdc-menu-item'));
    }
    const choose = (label: string) => {
      const item = openActionMenu().find(button => button.textContent.trim().endsWith(label));
      expect(item).toBeDefined();
      item.click();
      fixture.detectChanges();
    };

    it('sends each action on a subscription\'s file up with that file', () => {
      const file = {uid: 'f1', title: 'A video', isAudio: false, duration: 3725, sub_id: 'sub-1'};
      component.index = 3;
      setUpFileCard(file);
      const emitted: unknown[] = [];
      component.toggleFavorite.subscribe(value => emitted.push(['favorite', value]));
      component.goToSubscription.subscribe(value => emitted.push(['subscription', value]));
      component.deleteFile.subscribe(value => emitted.push(['delete', value]));

      choose('Favorite');
      choose('Go to subscription');
      choose('Delete and redownload');
      choose('Delete and don\'t download again');

      expect(emitted).toEqual([
        ['favorite', file],
        ['subscription', file],
        ['delete', {file, index: 3, blacklistMode: false}],
        ['delete', {file, index: 3, blacklistMode: true}]
      ]);
      expect(component.file_length).toBe('1:02:05');
    });

    it('offers Watch later right above Add to playlist, and to take the file out again once it is there', () => {
      const file = {uid: 'f1', title: 'A video', isAudio: false, duration: 5, watch_later: false};
      setUpFileCard(file);
      const emitted: unknown[] = [];
      component.toggleWatchLater.subscribe(value => emitted.push(value));
      const labels = () => openActionMenu().map(button => button.textContent.replace(button.querySelector('mat-icon')?.textContent, '').trim());

      expect(labels().slice(2, 4)).toEqual(['Watch later', 'Add to playlist']);
      choose('Watch later');
      expect(emitted).toEqual([file]);

      setUpFileCard({...file, watch_later: true});
      expect(labels().slice(2, 4)).toEqual(['Remove from Watch later', 'Add to playlist']);
    });

    it('adds a file to a playlist, and edits a playlist', () => {
      const file = {uid: 'f1', title: 'A video', isAudio: false, duration: 5};
      setUpFileCard(file);
      const emitted: unknown[] = [];
      component.addFileToPlaylist.subscribe(value => emitted.push(['add', value]));
      component.editPlaylist.subscribe(value => emitted.push(['edit', value]));
      component.emitAddFileToPlaylist('p2');

      const playlist = {id: 'p1', name: 'Alpha', uids: ['f1']};
      component.index = 1;
      component.is_playlist = true;
      component.file_obj = playlist as any;
      fixture.detectChanges();
      choose('Edit');

      expect(emitted).toEqual([['add', {file, playlist_id: 'p2'}], ['edit', {playlist, index: 1}]]);
    });

    it('opens its own menu where it is right-clicked', () => {
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, duration: 5});
      const event = new MouseEvent('contextmenu', {clientX: 40, clientY: 60, bubbles: true, cancelable: true});

      fixture.nativeElement.firstElementChild.dispatchEvent(event);
      fixture.detectChanges();

      expect(event.defaultPrevented).toBe(true);
      expect(component.contextMenuPosition).toEqual({x: '40px', y: '60px'});
      const panels = TestBed.inject(OverlayContainer).getContainerElement().querySelectorAll('.mat-mdc-menu-panel');
      expect(Array.from(panels[panels.length - 1].querySelectorAll('button.mat-mdc-menu-item')).map(button => button.textContent.trim()))
        .toEqual(['open_in_browserOpen file', 'open_in_newOpen file in new tab']);
    });

    it('shows what the info dialog saved once it closes', () => {
      const edited = {uid: 'f1', title: 'Renamed', isAudio: false, duration: 5};
      (TestBed.inject(MatDialog) as any).open = vi.fn().mockReturnValue({afterClosed: () => of(true), componentInstance: {file: edited}});
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, duration: 5});

      component.openFileInfoDialog();

      expect(component.file_obj).toBe(edited);
    });
  });

  describe('in someone else\'s library', () => {
    function openActionMenuItems(): string[] {
      fixture.debugElement.query(By.css('button.menuButton')).injector.get(MatMenuTrigger).openMenu();
      fixture.detectChanges();
      const panels = TestBed.inject(OverlayContainer).getContainerElement().querySelectorAll('.mat-mdc-menu-panel');
      return Array.from(panels[panels.length - 1].querySelectorAll('button.mat-mdc-menu-item'))
        .map(button => button.textContent.trim());
    }

    beforeEach(() => {
      component.library = 'bob';
    });

    it('should offer nothing but its media info', () => {
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, registered: Date.now(), duration: 5});

      expect(openActionMenuItems()).toEqual(['infoMedia info']);
    });

    it('should give a playlist no menu at all', () => {
      component.loading = false;
      component.is_playlist = true;
      component.file_obj = {id: 'p1', name: 'Road trip', uids: []};
      fixture.detectChanges();

      expect(fixture.debugElement.query(By.css('button.menuButton'))).toBeNull();
    });

    it('should ask for its thumbnail and preview from that library', () => {
      component.baseStreamPath = '/api/';
      component.jwtString = 'token';
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, registered: Date.now(), duration: 5, thumbnailPath: 'video/f1.jpg'});

      expect(component.thumbnailBlobURL).toBe('/api/thumbnail/f1?jwt=token&library=bob');
      expect(component.generateStreamURL()).toBe('/api/stream?uid=f1&type=video&jwt=token&library=bob&t=,10');
    });

    it('should open the media info read only, from that library', () => {
      const open = vi.fn().mockReturnValue({afterClosed: () => ({subscribe: () => undefined})});
      (TestBed.inject(MatDialog) as any).open = open;
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, registered: Date.now(), duration: 5});

      component.openFileInfoDialog();

      expect(open.mock.lastCall[1].data.library).toBe('bob');
    });
  });

  it('should use the upload date as the displayed date when requested', () => {
    component.displayDateProperty = 'upload_date';
    component.locale = { ngID: 'en-US' } as any;
    component.file_obj = {
      upload_date: '2020-01-02',
      registered: 1713715200000
    } as any;

    expect(component.displayedDateValue).toBe('2020-01-02');
    expect(component.displayedDateTimezone).toBe('UTC');
    expect(component.displayedDateLocale).toBe('en-US');
  });

  it('should fall back to the registered date when the upload date is unavailable', () => {
    component.displayDateProperty = 'upload_date';
    component.file_obj = {
      upload_date: 'N/A',
      registered: 1713715200000
    } as any;

    expect(component.displayedDateValue).toBe(1713715200000);
    expect(component.displayedDateTimezone).toBeUndefined();
  });

  it('should count a playlist by the uids it holds', () => {
    component.is_playlist = true;
    component.file_obj = {
      name: 'Example playlist',
      uids: ['one', 'two', 'three']
    } as any;

    expect(component.playlistItemCount).toBe(3);
    expect(component.playlistItemCountLabel).toBe('3 items');
  });

  it('should count an automatic playlist by the file count the server sent', () => {
    component.is_playlist = true;
    component.file_obj = {
      name: 'Music',
      auto: true,
      file_count: 157
    } as any;

    expect(component.playlistItemCount).toBe(157);
    expect(component.playlistItemCountLabel).toBe('157 items');
  });

  it('should count an empty playlist rather than treating it as unknown', () => {
    component.is_playlist = true;
    component.file_obj = {
      name: 'Empty playlist',
      uids: []
    } as any;

    expect(component.playlistItemCount).toBe(0);
    expect(component.playlistItemCountLabel).toBe('0 items');
  });

  it('should say item rather than items for a playlist holding one file', () => {
    component.is_playlist = true;
    component.file_obj = {
      name: 'Single',
      uids: ['only']
    } as any;

    expect(component.playlistItemCountLabel).toBe('1 item');
  });

  it('should not count a playlist whose size is unknown', () => {
    component.is_playlist = true;
    component.file_obj = {
      name: 'Unknown size'
    } as any;

    expect(component.playlistItemCount).toBeNull();
    expect(component.playlistItemCountLabel).toBeNull();
  });

  it('should not count a card that is not a playlist', () => {
    component.is_playlist = false;
    component.file_obj = {
      title: 'Example video',
      uids: ['one', 'two']
    } as any;

    expect(component.playlistItemCount).toBeNull();
  });

  it.each(['small', 'medium', 'large'])('should badge the count on a %s playlist thumbnail, opposite the duration', card_size => {
    component.loading = false;
    component.is_playlist = true;
    component.card_size = card_size;
    component.file_obj = {
      name: 'Example playlist',
      thumbnailURL: 'https://example.com/thumbnail.jpg',
      duration: 90,
      registered: Date.now(),
      uids: ['one', 'two', 'three']
    } as any;
    fixture.detectChanges();

    const badges = fixture.debugElement.query(By.css('.img-div')).queryAll(By.css('.item-count, .duration-time'));
    expect(badges.map(badge => badge.nativeElement.className)).toEqual(['item-count', 'duration-time']);
    expect(badges[0].nativeElement.textContent.trim()).toBe('3 items');
  });

  it('should show a playlist with the art of the file it borrows, at an address that changes with the art', () => {
    component.loading = false;
    component.is_playlist = true;
    component.baseStreamPath = '/api/';
    component.jwtString = 'token';
    component.file_obj = {
      id: 'p1', name: 'Road trip', uids: ['f1'], duration: 5, registered: Date.now(),
      thumbnailURL: 'local', thumbnailPath: 'video/f1.webp', thumbnailFileUid: 'f1', thumbnail_updated_at: 1700000000000
    } as any;
    fixture.detectChanges();

    expect(component.thumbnailBlobURL).toBe('/api/thumbnail/f1?jwt=token&v=1700000000000');
    expect(fixture.debugElement.query(By.css('img')).nativeElement.getAttribute('src')).toBe(component.thumbnailBlobURL);
  });

  it('should follow new art when the library hands the same card a refreshed playlist', () => {
    // The library tracks its cards by id, so a refresh changes the input of the card it has.
    component.loading = false;
    component.is_playlist = true;
    component.baseStreamPath = '/api';
    fixture.componentRef.setInput('file_obj', {
      id: 'p1', name: 'Road trip', uids: ['f1'], duration: 5, registered: Date.now(), thumbnailURL: 'https://example.com/stale.jpg'
    });
    fixture.detectChanges();
    expect(component.thumbnailBlobURL).toBeNull();

    fixture.componentRef.setInput('file_obj', {
      id: 'p1', name: 'Road trip', uids: ['f1'], duration: 5, registered: Date.now(),
      thumbnailURL: 'local', thumbnailPath: 'video/f1.webp', thumbnailFileUid: 'f1', thumbnail_updated_at: 2
    });
    fixture.detectChanges();
    expect(component.thumbnailBlobURL).toBe('/api/thumbnail/f1?v=2');
  });

  it('should badge the count on a playlist with no thumbnail', () => {
    component.loading = false;
    component.is_playlist = true;
    component.file_obj = {name: 'Empty playlist', duration: 0, registered: Date.now(), uids: []} as any;
    fixture.detectChanges();

    const fallback = fixture.debugElement.query(By.css('.thumbnail-fallback'));
    expect(fallback.query(By.css('mat-icon')).nativeElement.textContent.trim()).toBe('playlist_play');
    expect(fallback.query(By.css('.item-count')).nativeElement.textContent.trim()).toBe('0 items');
  });

  it('should render a file card title without a count', () => {
    component.loading = false;
    component.is_playlist = false;
    component.file_obj = {
      uid: 'example-uid',
      title: 'Example title',
      duration: 90,
      registered: Date.now()
    } as any;
    fixture.detectChanges();

    expect(fixture.debugElement.query(By.css('.item-count'))).toBeNull();
    expect(fixture.debugElement.query(By.css('.max-two-lines'))).not.toBeNull();
  });

  it('should keep the thumbnail rendered while the hover preview is active', () => {
    component.loading = false;
    component.locale = { ngID: 'en-GB' } as any;
    component.file_obj = {
      uid: 'example-uid',
      duration: 90,
      type: 'video',
      isAudio: false,
      title: 'Example title',
      registered: Date.now(),
      thumbnailURL: 'https://example.com/thumb.jpg'
    } as any;
    component.elevated = true;
    component.showPreview = true;
    component.streamURL = 'https://example.com/preview.mp4';
    fixture.detectChanges();

    const thumbnail = fixture.debugElement.query(By.css('img'));
    const preview = fixture.debugElement.query(By.css('video.preview-video'));
    expect(thumbnail).not.toBeNull();
    expect(preview).not.toBeNull();
    expect(thumbnail.nativeElement.compareDocumentPosition(preview.nativeElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  describe('grid card', () => {
    beforeEach(() => {
      component.displayDateProperty = 'upload_date';
      component.locale = { ngID: 'en-US' } as any;
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 18, 12));
    });

    afterEach(() => vi.restoreAllMocks());

    it('shows the media icon and relative age below the title', () => {
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, upload_date: '2024-09-18', registered: Date.now()});

      expect(fixture.debugElement.query(By.css('.download-time'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.file-details')).nativeElement.textContent).toContain('A video');
      expect(fixture.debugElement.query(By.css('.file-metadata mat-icon')).nativeElement.textContent.trim()).toBe('movie');
      expect(fixture.debugElement.query(By.css('.file-metadata span')).nativeElement.textContent.trim()).toBe('2 years ago');
    });

    it('keeps the menu functional without navigating to the file', () => {
      setUpFileCard({uid: 'f1', title: 'A song', isAudio: true, duration: 5, upload_date: '2024-09-18', registered: Date.now()});
      const navigate = vi.fn();
      component.goToFile.subscribe(navigate);

      fixture.debugElement.query(By.css('button.menuButton')).nativeElement.click();
      expect(navigate).not.toHaveBeenCalled();
      expect(openAddToPlaylistMenu().map(button => button.textContent.trim())).toEqual(['Alpha', 'Beta']);
      expect(fixture.debugElement.query(By.css('.file-metadata mat-icon')).nativeElement.textContent.trim()).toBe('audiotrack');

      fixture.debugElement.query(By.css('.file-metadata')).nativeElement.click();
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it.each(['N/A', undefined, '2026-02-30', '2026-13-01'])('keeps the download-date fallback absolute for %s', upload_date => {
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, upload_date, registered: Date.UTC(2026, 8, 16, 12)});

      expect(fixture.debugElement.query(By.css('.file-metadata span')).nativeElement.textContent.trim()).toBe('9/16/26');
    });

    it.each(['registered', 'title', 'size', 'duration'])('keeps the layout under the %s sort, with the download date as a date', sort => {
      component.displayDateProperty = sort;
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, upload_date: '2024-09-18', registered: Date.UTC(2026, 8, 4, 12)});

      expect(fixture.debugElement.query(By.css('.file-grid-layout'))).not.toBeNull();
      expect(fixture.debugElement.query(By.css('.download-time'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.file-metadata span')).nativeElement.textContent.trim()).toBe('9/4/26');
    });

    it('stops counting the upload age when the sort moves off upload date', () => {
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, upload_date: '2024-09-18', registered: Date.UTC(2026, 8, 16, 12)});
      expect(fixture.debugElement.query(By.css('.file-metadata span')).nativeElement.textContent.trim()).toBe('2 years ago');

      component.displayDateProperty = 'registered';
      fixture.detectChanges();
      expect(fixture.debugElement.query(By.css('.file-metadata span')).nativeElement.textContent.trim()).toBe('9/16/26');
    });

    it('shows the placeholder footer while loading, whatever the sort', () => {
      component.displayDateProperty = 'registered';
      component.loading = true;
      component.theme = { ghost_primary: '#111', ghost_secondary: '#222' };
      fixture.detectChanges();

      expect(fixture.debugElement.query(By.css('content-loader.file-metadata'))).not.toBeNull();
      expect(fixture.debugElement.query(By.css('.download-time'))).toBeNull();
    });

    it('gives a playlist the same layout, with its icon and the date it was made', () => {
      component.is_playlist = true;
      component.loading = false;
      component.file_obj = {name: 'Playlist', uids: ['f1'], duration: 5, registered: Date.UTC(2026, 8, 4, 12)};
      fixture.detectChanges();

      expect(fixture.debugElement.query(By.css('.file-grid-layout'))).not.toBeNull();
      expect(fixture.debugElement.query(By.css('.download-time'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.file-details')).nativeElement.textContent).toContain('Playlist');
      expect(fixture.debugElement.query(By.css('.file-metadata mat-icon')).nativeElement.textContent.trim()).toBe('playlist_play');
      expect(fixture.debugElement.query(By.css('.file-metadata span')).nativeElement.textContent.trim()).toBe('9/4/26');
    });

    it('says an automatic playlist is auto-generated rather than giving it a date', () => {
      component.is_playlist = true;
      component.loading = false;
      component.file_obj = {name: 'Music', auto: true, file_count: 12, duration: 5};
      fixture.detectChanges();

      expect(fixture.debugElement.query(By.css('.file-metadata span')).nativeElement.textContent.trim()).toBe('Auto-generated');
      expect(fixture.debugElement.query(By.css('.item-count')).nativeElement.textContent.trim()).toBe('12 items');
    });

    it('leaves the list layout unchanged', () => {
      component.layout = 'list';
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, upload_date: '2024-09-18', registered: Date.now()});
      expect(fixture.debugElement.query(By.css('.list-detail')).nativeElement.textContent.trim()).toBe('9/18/24');
      expect(fixture.debugElement.query(By.css('.file-details'))).toBeNull();
    });
  });

  describe('list layout', () => {
    beforeEach(() => {
      component.layout = 'list';
      component.loading = false;
      component.locale = { ngID: 'en-US' } as any;
    });

    it('should lay a file out as a thumbnail with its details beside it', () => {
      setUpFileCard({
        uid: 'f1',
        title: 'A video',
        uploader: 'An uploader',
        isAudio: false,
        duration: 90,
        registered: Date.UTC(2026, 2, 25, 12),
        thumbnailURL: 'https://example.com/thumb.jpg'
      });

      expect(fixture.nativeElement.classList).toContain('list-layout');
      expect(fixture.debugElement.query(By.css('mat-card'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.download-time'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.list-thumbnail img'))).not.toBeNull();
      expect(fixture.debugElement.query(By.css('.list-duration')).nativeElement.textContent.trim()).toBe('1:30');
      expect(fixture.debugElement.query(By.css('.list-title')).nativeElement.textContent.trim()).toBe('A video');
      const details = fixture.debugElement.queryAll(By.css('.list-detail')).map(detail => detail.nativeElement.textContent.trim());
      expect(details).toEqual(['An uploader', '3/25/26']);
    });

    it('should size the thumbnail from the shared share and aspect ratio', () => {
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, registered: Date.now()});

      const thumbnail: HTMLElement = fixture.debugElement.query(By.css('.list-thumbnail')).nativeElement;
      // jsdom drops aspect-ratio as an unknown property, so only the share can be read back here.
      expect(thumbnail.style.flexBasis).toBe('60%');
      // 388px of row: a 232.8px wide thumbnail, 130.95px tall, rounded up so a row is never short.
      expect(getListCardHeight(388)).toBe(131);
    });

    it('should mark an audio file in its duration badge', () => {
      setUpFileCard({uid: 'f1', title: 'A song', isAudio: true, duration: 5, registered: Date.now(), thumbnailURL: 'https://example.com/thumb.jpg'});

      expect(fixture.debugElement.query(By.css('.list-duration mat-icon')).nativeElement.textContent.trim()).toBe('audiotrack');
    });

    it('should keep the thumbnail rendered under the hover preview', () => {
      component.elevated = true;
      component.showPreview = true;
      component.streamURL = 'https://example.com/preview.mp4';
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, duration: 5, registered: Date.now(), thumbnailURL: 'https://example.com/thumb.jpg'});

      const thumbnail = fixture.debugElement.query(By.css('.list-thumbnail img'));
      const preview = fixture.debugElement.query(By.css('.list-thumbnail video.preview-video'));
      expect(thumbnail).not.toBeNull();
      expect(preview).not.toBeNull();
      expect(thumbnail.nativeElement.compareDocumentPosition(preview.nativeElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('should stand an icon in for a file with no thumbnail, so the row keeps its height', () => {
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, duration: 5, registered: Date.now()});

      expect(fixture.debugElement.query(By.css('.list-thumbnail img'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.list-thumbnail-fallback')).nativeElement.textContent.trim()).toBe('movie');
    });

    it('should show a playlist with its item count', () => {
      component.is_playlist = true;
      component.file_obj = {name: 'A playlist', duration: 0, registered: Date.now(), uids: ['one', 'two']} as any;
      fixture.detectChanges();

      expect(fixture.debugElement.query(By.css('.list-title')).nativeElement.textContent.trim()).toBe('A playlist');
      expect(fixture.debugElement.query(By.css('.list-detail')).nativeElement.textContent.trim()).toBe('2 items');
      expect(fixture.debugElement.query(By.css('.list-thumbnail-fallback')).nativeElement.textContent.trim()).toBe('playlist_play');
    });

    it('should open the file from the row but not from its menu button', () => {
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, registered: Date.now()});
      const go_to_file = vi.fn();
      component.goToFile.subscribe(go_to_file);

      // The button is a sibling of the row rather than inside it, so its click never reaches
      // the row's handler.
      fixture.debugElement.query(By.css('button.menuButton')).nativeElement.click();
      expect(go_to_file).not.toHaveBeenCalled();

      fixture.debugElement.query(By.css('.list-card')).nativeElement.click();
      expect(go_to_file).toHaveBeenCalledTimes(1);
    });

    it('should open the file from the gap beside the row too', () => {
      setUpFileCard({uid: 'f1', title: 'A video', duration: 5, registered: Date.now()});
      const go_to_file = vi.fn();
      component.goToFile.subscribe(go_to_file);

      const hit_area: HTMLElement = fixture.debugElement.query(By.css('.list-card-hit-area')).nativeElement;
      const row: HTMLElement = fixture.debugElement.query(By.css('.list-card')).nativeElement;
      // Ahead of the row, so the row is painted over it and it is left only the gaps.
      expect(hit_area.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      hit_area.click();
      expect(go_to_file).toHaveBeenCalledTimes(1);
    });

    it('should keep every action in the menu', () => {
      setUpFileCard({uid: 'f1', title: 'A video', isAudio: false, registered: Date.now(), duration: 5});

      expect(openAddToPlaylistMenu().map(button => button.textContent.trim())).toEqual(['Alpha', 'Beta']);
    });

    it('should render a loading placeholder in the same shape', () => {
      component.loading = true;
      fixture.detectChanges();

      expect(fixture.debugElement.query(By.css('.list-thumbnail content-loader'))).not.toBeNull();
      expect(fixture.debugElement.query(By.css('.list-details content-loader'))).not.toBeNull();
      expect(fixture.debugElement.query(By.css('mat-card'))).toBeNull();
    });
  });
});
