import { NO_ERRORS_SCHEMA, NgZone } from '@angular/core';
import { By } from '@angular/platform-browser';
import { ComponentFixture, TestBed, fakeAsync, flush, flushMicrotasks, tick, waitForAsync } from '@angular/core/testing';
import { Router } from '@angular/router';
import { BehaviorSubject, of, Subject, throwError } from 'rxjs';
import { MatDialog } from '@angular/material/dialog';
import { MatBottomSheet } from '@angular/material/bottom-sheet';
import { MatPaginatorIntl } from '@angular/material/paginator';
import { PostsService } from 'app/posts.services';
import { MediaLibraryNavigationStateService, PLAYER_NAVIGATOR_STORAGE_KEY } from 'app/media-library-navigation-state.service';

import { MediaLibraryComponent } from './media-library.component';
import { DiscoverComponent } from '../discover/discover.component';
import { NARROW_SCREEN_QUERY } from 'app/utils/narrow-screen';
import { PickerSheetData } from '../picker/picker-sheet.component';
import { configureTestBed } from '../../../testing/test-bed';

describe('MediaLibraryComponent', () => {
  let component: MediaLibraryComponent;
  let fixture: ComponentFixture<MediaLibraryComponent>;
  let dialogStub: any;
  let postsServiceStub: any;
  let routerStub: any;
  let navigationStateService: MediaLibraryNavigationStateService;

  beforeEach(waitForAsync(() => {
    localStorage.clear();
    sessionStorage.clear();

    postsServiceStub = {
      initialized: false,
      service_initialized: of(true),
      config: {
        Downloader: {
          use_youtubedl_archive: false
        },
        Extra: {
          download_only_mode: false
        }
      },
      card_size: 'medium',
      locale: 'en',
      categories: [],
      theme: {
        ghost_primary: '#000',
        ghost_secondary: '#111'
      },
      path: '/api/',
      isLoggedIn: false,
      token: '',
      removePlaylist: vi.fn().mockName('removePlaylist').mockReturnValue(of({
        success: true,
        playlist_removed: true,
        failed_file_count: 0
      })),
      openSnackBar: vi.fn().mockName('openSnackBar'),
      getAllFiles: vi.fn().mockName('getAllFiles').mockReturnValue(of({ files: [], file_count: 0 })),
      getPlaylists: vi.fn().mockName('getPlaylists').mockReturnValue(of({ playlists: [] })),
      files_changed: new BehaviorSubject(false),
      playlists_changed: new BehaviorSubject(false),
      categories_changed: new BehaviorSubject(false),
      library_changed: new Subject(),
      viewed_library: null,
      viewedLibraryUid: null,
      viewLibrary: vi.fn().mockName('viewLibrary')
    };
    routerStub = {
      url: '/',
      navigate: vi.fn().mockName('navigate'),
      createUrlTree: vi.fn().mockName('createUrlTree').mockReturnValue('/?uid=file-1'),
      serializeUrl: vi.fn().mockName('serializeUrl').mockReturnValue('/?uid=file-1')
    };
    dialogStub = {
      open: vi.fn().mockName('open')
    };

    configureTestBed({
      imports: [MediaLibraryComponent],
      providers: [
        { provide: PostsService, useValue: postsServiceStub },
        { provide: Router, useValue: routerStub },
        { provide: MatDialog, useValue: dialogStub }
      ],
      schemas: [NO_ERRORS_SCHEMA]
    })
      .compileComponents();
  }));

  beforeEach(() => {
    fixture = TestBed.createComponent(MediaLibraryComponent);
    component = fixture.componentInstance;
    navigationStateService = TestBed.inject(MediaLibraryNavigationStateService);
    navigationStateService.clearPendingRestoreState();
  });

  // A spy on localStorage outlived its test, and every later one ran with writes dropped.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should migrate legacy stored page size preferences', () => {
    localStorage.setItem(component.legacyPageSizeStorageKey, `${component.autoPageSizeOption}`);

    fixture = TestBed.createComponent(MediaLibraryComponent);
    component = fixture.componentInstance;

    expect(component.autoPaginationEnabled).toBe(true);
    expect(localStorage.getItem(component.pageSizeStorageKey)).toBe(`${component.autoPageSizeOption}`);
  });

  it('should request the first auto-pagination batch from the server', () => {
    vi.spyOn(component, 'getAutoPageBatchSize').mockReturnValue(12);
    vi.spyOn(component, 'getAutoPageColumns').mockReturnValue(3);
    postsServiceStub.getAllFiles.mockReturnValue(of({
      files: [
        { uid: 'file-1', duration: 12 },
        { uid: 'file-2', duration: 18 }
      ],
      file_count: 40
    }));
    component.autoPaginationEnabled = true;

    component.getAllFiles();

    expect(postsServiceStub.getAllFiles).toHaveBeenCalledWith({ by: 'registered', order: -1 }, [0, 12], null, 'both', false, null, false, [], null, false);
    expect(component.paged_data.length).toBe(2);
    expect(component.file_count).toBe(40);
  });

  it('should append the next auto-pagination batch without duplicating files', () => {
    vi.spyOn(component, 'getAutoPageBatchSize').mockReturnValue(12);
    vi.spyOn(component, 'getAutoPageColumns').mockReturnValue(2);
    component.autoPaginationEnabled = true;
    component.normal_files_received = true;
    component.file_count = 50;
    component.paged_data = [
      { uid: 'file-1', duration: 12 } as any,
      { uid: 'file-2', duration: 18 } as any
    ];
    postsServiceStub.getAllFiles.mockClear();
    postsServiceStub.getAllFiles.mockReturnValue(of({
      files: [
        { uid: 'file-2', duration: 18 },
        { uid: 'file-3', duration: 24 }
      ],
      file_count: 50
    }));

    component.loadMoreAutoFiles();

    expect(postsServiceStub.getAllFiles).toHaveBeenCalledWith({ by: 'registered', order: -1 }, [2, 14], null, 'both', false, null, false, [], null, false);
    expect(component.paged_data.map(file => file.uid)).toEqual(['file-1', 'file-2', 'file-3']);
  });

  it('should keep the current library visible when a background refresh fails', () => {
    vi.spyOn(console, 'error').mockReturnValue(undefined);
    component.normal_files_received = true;
    component.paged_data = [
      { uid: 'file-1', duration: 12 } as any
    ];
    postsServiceStub.getAllFiles.mockReturnValue(throwError(() => new Error('refresh failed')));

    try {
      component.getAllFiles();

      expect(component.normal_files_received).toBe(true);
      expect(component.paged_data.map(file => file.uid)).toEqual(['file-1']);
    }
    finally {
      postsServiceStub.getAllFiles.mockReturnValue(of({ files: [], file_count: 0 }));
    }
  });

  it('should request selected category filters from the server', () => {
    postsServiceStub.categories = [
      { uid: 'cat-music', name: 'Music', show_as_filter: true },
      { uid: 'cat-sports', name: 'Sports', show_as_filter: false }
    ];
    component.selectedFilters = ['category:cat-music', 'category:cat-sports', 'favorited'];
    postsServiceStub.getAllFiles.mockClear();

    component.getAllFiles();

    expect(postsServiceStub.getAllFiles).toHaveBeenCalledWith({ by: 'registered', order: -1 }, [0, 10], null, 'both', true, null, false, ['cat-music'], null, false);
  });

  it('should expose only categories marked as library filters', () => {
    postsServiceStub.categories = [
      { uid: 'cat-music', name: 'Music', show_as_filter: true },
      { uid: 'cat-sports', name: 'Sports', show_as_filter: false }
    ];

    const category_filters = component.getCategoryFilterOptions();

    expect(category_filters.map(filter => filter.key)).toEqual(['category:cat-music']);
    expect(category_filters[0].label).toBe('Music');
  });

  it('should queue one follow-up full refresh instead of overlapping concurrent refreshes', () => {
    const first_response = new Subject<any>();
    const second_response = new Subject<any>();
    let request_count = 0;
    postsServiceStub.getAllFiles.mockImplementation(() => {
      request_count += 1;
      return request_count === 1 ? first_response.asObservable() : second_response.asObservable();
    });
    component.normal_files_received = true;
    component.paged_data = [];
    component.file_count = 0;

    try {
      component.getAllFiles();
      component.getAllFiles();

      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(1);

      first_response.next({
        files: [
          { uid: 'file-1', duration: 12 }
        ],
        file_count: 1
      });
      first_response.complete();

      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(2);

      second_response.next({
        files: [
          { uid: 'file-1', duration: 12 },
          { uid: 'file-2', duration: 18 }
        ],
        file_count: 2
      });
      second_response.complete();

      expect(component.paged_data.map(file => file.uid)).toEqual(['file-1', 'file-2']);
      expect(component.file_count).toBe(2);
    }
    finally {
      postsServiceStub.getAllFiles.mockReturnValue(of({ files: [], file_count: 0 }));
    }
  });

  it('should not start an auto-load append while a full refresh (e.g. a filter change) is in flight', () => {
    const refresh_response = new Subject<any>();
    component.autoPaginationEnabled = true;
    component.normal_files_received = true;
    component.file_count = 50;
    component.paged_data = [
      { uid: 'file-1', duration: 12 } as any
    ];
    postsServiceStub.getAllFiles.mockClear();
    postsServiceStub.getAllFiles.mockReturnValue(refresh_response.asObservable());

    try {
      component.getAllFiles();
      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(1);

      // A scroll/resize-triggered auto-load-more must not race ahead of the pending refresh -
      // its stale paged_data.length would otherwise be sent as the range offset for the new filter.
      component.loadMoreAutoFiles();
      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(1);

      refresh_response.next({
        files: [{ uid: 'file-2', duration: 18 }],
        file_count: 1
      });
      refresh_response.complete();

      expect(component.paged_data.map(file => file.uid)).toEqual(['file-2']);
      expect(component.file_count).toBe(1);
    }
    finally {
      postsServiceStub.getAllFiles.mockReturnValue(of({ files: [], file_count: 0 }));
    }
  });

  it('should not leave auto-load state stuck when a full refresh preempts a pending append response', () => {
    const append_response = new Subject<any>();
    const refresh_response = new Subject<any>();
    let call_count = 0;
    component.autoPaginationEnabled = true;
    component.normal_files_received = true;
    component.file_count = 50;
    component.paged_data = [
      { uid: 'file-1', duration: 12 } as any
    ];
    postsServiceStub.getAllFiles.mockClear();
    postsServiceStub.getAllFiles.mockImplementation(() => {
      call_count += 1;
      return call_count === 1 ? append_response.asObservable() : refresh_response.asObservable();
    });

    try {
      component.loadMoreAutoFiles();
      component.getAllFiles();
      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(2);

      // The append's response is now stale (superseded by the refresh) - it must not apply its
      // data, but it must still release autoPageLoadInProgress instead of leaving it stuck.
      append_response.next({
        files: [{ uid: 'file-2', duration: 18 }],
        file_count: 50
      });
      append_response.complete();

      refresh_response.next({
        files: [{ uid: 'file-3', duration: 24 }],
        file_count: 5
      });
      refresh_response.complete();

      expect(component.paged_data.map(file => file.uid)).toEqual(['file-3']);
      expect(component.autoPageLoadInProgress).toBe(false);

      postsServiceStub.getAllFiles.mockClear();
      postsServiceStub.getAllFiles.mockReturnValue(of({ files: [], file_count: 5 }));
      component.loadMoreAutoFiles();
      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(1);
    }
    finally {
      postsServiceStub.getAllFiles.mockReturnValue(of({ files: [], file_count: 0 }));
    }
  });

  it('should persist auto page size selection and reset paging', () => {
    vi.spyOn(localStorage, 'setItem').mockReturnValue(undefined);
    component.manualPageIndex = 4;
    vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);
    vi.spyOn(component, 'getAutoPageBatchSize').mockReturnValue(12);

    component.pageSizeOptionChanged(component.autoPageSizeOption);

    expect(component.autoPaginationEnabled).toBe(true);
    expect(component.manualPageIndex).toBe(0);
    expect(localStorage.setItem).toHaveBeenCalledWith(component.pageSizeStorageKey, 'auto');
    expect(component.getAllFiles).toHaveBeenCalled();
  });

  it('should page from the footer and disable navigation at each end', () => {
    const files = Array.from({ length: 12 }, (_, index) => ({ uid: `file-${index}`, duration: 12 }));
    postsServiceStub.getAllFiles.mockImplementation((_sort, range) => of({
      files: files.slice(range[0], range[1]), file_count: files.length
    }));
    fixture.detectChanges();
    component.getAllFiles();
    fixture.detectChanges();

    const footer: HTMLElement = fixture.nativeElement.querySelector('.library-pagination');
    const previous = footer.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]');
    const next = footer.querySelector<HTMLButtonElement>('button[aria-label="Next page"]');
    const range = footer.querySelector('[role="status"]');
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(range.textContent).toBe('1 – 10 of 12');

    next.click();
    fixture.detectChanges();
    expect(postsServiceStub.getAllFiles.mock.lastCall[1]).toEqual([10, 20]);
    expect(range.textContent).toBe('11 – 12 of 12');
    expect(previous.disabled).toBe(false);
    expect(next.disabled).toBe(true);

    previous.click();
    fixture.detectChanges();
    expect(postsServiceStub.getAllFiles.mock.lastCall[1]).toEqual([0, 10]);
    expect(range.textContent).toBe('1 – 10 of 12');
    expect(previous.disabled).toBe(true);
  });

  it('should show loaded items in the same footer when switching to Auto and back', () => {
    fixture.detectChanges();
    const savePreference = vi.spyOn(localStorage, 'setItem');
    const files = Array.from({ length: 30 }, (_, index) => ({ uid: `file-${index}`, duration: 12 }));
    postsServiceStub.getAllFiles.mockImplementation((_sort, range) => of({
      files: files.slice(range[0], range[1]), file_count: files.length
    }));
    vi.spyOn(component, 'getAutoPageBatchSize').mockReturnValue(2);
    vi.spyOn(component, 'getAutoPageColumns').mockReturnValue(2);

    component.pageSizeOptionChanged('auto');
    fixture.detectChanges();
    const footer: HTMLElement = fixture.nativeElement.querySelector('.library-pagination');
    expect(footer.querySelector('[role="status"]').textContent).toBe('1 – 2 of 30');
    expect(footer.querySelector('.pagination-actions')).toBeNull();

    postsServiceStub.getAllFiles.mockClear();
    component.changePage(1);
    expect(postsServiceStub.getAllFiles).not.toHaveBeenCalled();

    component.pageSizeOptionChanged(5);
    fixture.detectChanges();
    expect(footer.querySelector('[role="status"]').textContent).toBe('1 – 5 of 30');
    expect(footer.querySelector('.pagination-actions')).not.toBeNull();
    expect(savePreference).toHaveBeenCalledWith(component.pageSizeStorageKey, '5');
  });

  it('should not request pages outside an empty library', () => {
    component.file_count = 0;
    const fetch = vi.spyOn(component, 'getAllFiles');
    component.changePage(-1);
    component.changePage(0);
    component.changePage(1);
    expect(component.manualPageIndex).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(component.getPaginationRangeLabel()).toBe('0 of 0');
  });

  describe('empty states', () => {
    const element = (): HTMLElement => fixture.nativeElement;
    const emptyTitle = (): string => element().querySelector('.library-empty-state h2')?.textContent.trim();

    for (const narrow of [false, true]) {
      it(`should greet an empty library instead of offering tools for it on a ${narrow ? 'narrow' : 'wide'} screen`, () => {
        component.narrowScreen = narrow;
        fixture.detectChanges();
        fixture.detectChanges();

        expect(component.libraryIsEmpty).toBe(true);
        expect(emptyTitle()).toBe('Your library is empty');
        expect(element().querySelector('.library-switcher')).not.toBeNull();
        expect(element().querySelector('.library-search')).toBeNull();
        expect(element().querySelector('app-sort-property')).toBeNull();
        expect(element().querySelector('.library-filters')).toBeNull();
        expect(element().querySelector('.library-pagination')).toBeNull();
      });
    }

    it('should say a subscription has downloaded nothing yet', () => {
      component.sub_id = 'sub-1';
      fixture.detectChanges();
      fixture.detectChanges();

      expect(emptyTitle()).toBe('Nothing downloaded yet');
      expect(element().querySelector('.library-switcher')).not.toBeNull();
    });

    it('should list only the playlists a subscription keeps', () => {
      postsServiceStub.getPlaylists.mockReturnValue(of({ playlists: [
        { id: 'own', name: 'Own', uids: [], source_sub_id: 'sub-1' },
        { id: 'channel', name: 'From the channel', uids: [], source_sub_id: 'sub-1', source_playlist_id: 'PL-a' },
        { id: 'other', name: 'Other', uids: [] }
      ] }));
      component.sub_id = 'sub-1';
      fixture.detectChanges();

      expect(postsServiceStub.getPlaylists).toHaveBeenCalledWith(false, null);
      expect(component.playlistLibraryItems.map(playlist => playlist.id)).toEqual(['own', 'channel']);
    });

    it('should keep the tools when a search or filter matches nothing', () => {
      component.narrowScreen = false;
      fixture.detectChanges();
      component.search_text = 'nothing like it';
      component.search_mode = true;
      component.getAllFiles();
      fixture.detectChanges();

      expect(component.libraryIsEmpty).toBe(false);
      expect(emptyTitle()).toBe('No files found');
      expect(element().querySelector('.library-empty-state p').textContent).toContain('Try another search');
      expect(element().querySelector('.library-search')).not.toBeNull();
      expect(element().querySelector('.library-pagination')).not.toBeNull();

      component.search_text = '';
      component.search_mode = false;
      component.selectedFilters = ['favorited'];
      component.getAllFiles();
      fixture.detectChanges();

      expect(emptyTitle()).toBe('No files found');
      expect(element().querySelector('.library-filters')).not.toBeNull();
    });

    it('should offer to create the first playlist, and not while a search hides the rest', () => {
      component.activeLibraryTab = 1;
      fixture.detectChanges();
      fixture.detectChanges();
      const create_playlist = vi.spyOn(component, 'openCreatePlaylistDialog').mockReturnValue(undefined);

      expect(emptyTitle()).toBe('No playlists yet');
      expect(element().querySelector('.library-search')).toBeNull();
      (element().querySelector('.library-empty-state .kit-chip') as HTMLButtonElement).click();
      expect(create_playlist).toHaveBeenCalled();

      component.playlistLibraryItems = [{ id: 'playlist-1', name: 'Road trip' } as any];
      component.playlistSearchText = 'nothing like it';
      fixture.detectChanges();

      expect(emptyTitle()).toBe('No playlists found');
      expect(element().querySelector('.library-empty-state .kit-chip')).toBeNull();
      expect(element().querySelector('.library-search')).not.toBeNull();
    });
  });

  describe('the Discover tab', () => {
    const switches = () => Array.from((fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('.library-switch'))
      .map(button => button.querySelector('span').textContent.trim());

    beforeEach(() => {
      postsServiceStub.getDiscoverOptions = vi.fn().mockReturnValue(of({ recommended: false, popular_source: 'chart' }));
      postsServiceStub.discover = vi.fn().mockReturnValue(of({ feed: 'popular', source: 'chart', items: [], next_cursor: null }));
    });

    it('is not offered until Discover is turned on in Settings', () => {
      fixture.detectChanges();
      expect(switches()).toEqual(['Videos', 'Playlists']);
      expect(component.discoverEnabled).toBe(false);
    });

    it('comes after Videos and Playlists, and shows Discover under the same switch', () => {
      postsServiceStub.config.Discover = { enabled: true };
      fixture.detectChanges();
      expect(switches()).toEqual(['Videos', 'Playlists', 'Discover']);

      fixture.nativeElement.querySelector('.library-switch-discover').click();
      fixture.detectChanges();

      expect(component.activeLibraryTab).toBe(2);
      expect(localStorage.getItem('media_library_tab')).toBe('2');
      const discover = fixture.nativeElement.querySelector('app-discover');
      expect(discover).not.toBeNull();
      expect(discover.querySelector('.library-switch-discover').getAttribute('aria-pressed')).toBe('true');
      expect(postsServiceStub.discover).toHaveBeenCalledWith({ feed: 'popular', cursor: null });

      discover.querySelector('.library-switch').click();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('app-discover')).toBeNull();
      expect(component.activeLibraryTab).toBe(0);
    });

    it('has Discover load as it scrolls when Videos are paged on Auto, and not otherwise', () => {
      const discover = () => fixture.debugElement.query(By.directive(DiscoverComponent)).componentInstance as DiscoverComponent;
      postsServiceStub.config.Discover = { enabled: true };
      component.activeLibraryTab = 2;
      fixture.detectChanges();
      expect(discover().autoLoad).toBe(false);

      fixture.destroy();
      localStorage.setItem(component.pageSizeStorageKey, `${component.autoPageSizeOption}`);
      localStorage.setItem(component.libraryTabStorageKey, '2');
      fixture = TestBed.createComponent(MediaLibraryComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      expect(discover().autoLoad).toBe(true);
    });

    it('shows Videos in place of a remembered Discover once it is turned off, and is never offered for someone else\'s library', () => {
      postsServiceStub.config.Discover = { enabled: false };
      component.activeLibraryTab = 2;
      fixture.detectChanges();
      expect(component.shownLibraryTab).toBe(0);
      expect(fixture.nativeElement.querySelector('app-discover')).toBeNull();
      expect(fixture.nativeElement.querySelector('.library-switch.active').textContent).toContain('Videos');

      postsServiceStub.config.Discover = { enabled: true };
      postsServiceStub.viewedLibraryUid = 'someone-else';
      postsServiceStub.viewed_library = { uid: 'someone-else', name: 'Someone' };
      fixture.detectChanges();
      expect(component.discoverEnabled).toBe(false);
      expect(fixture.nativeElement.querySelector('app-discover')).toBeNull();
    });
  });

  describe('paging while the search and filters change', () => {
    // Twelve files: the first three are about the Moon, and the first two are favorites.
    const files = Array.from({ length: 12 }, (_, index) => ({
      uid: `file-${index}`, title: `${index < 3 ? 'Moon' : 'Mars'} ${index}`, duration: 12, favorite: index < 2
    }));
    const lastRange = (): number[] => postsServiceStub.getAllFiles.mock.lastCall[1];
    const shownUids = (): string[] => component.paged_data.map(file => file.uid);

    beforeEach(() => {
      postsServiceStub.getAllFiles.mockImplementation((_sort, range, search, _type, favorites_only) => {
        const matching = files.filter(file => (!search || file.title.includes(search)) && (!favorites_only || file.favorite));
        return of({ files: matching.slice(range[0], range[1]), file_count: matching.length });
      });
    });

    function searchFor(text: string): void {
      component.search_text = text;
      component.onSearchInputChanged(text);
      tick(500);
      fixture.detectChanges();
    }

    it('should go back to the first page when the search changes', fakeAsync(() => {
      fixture.detectChanges();
      component.changePage(1);
      expect(lastRange()).toEqual([10, 20]);

      searchFor('Moon');

      expect(component.manualPageIndex).toBe(0);
      expect(lastRange()).toEqual([0, 10]);
      expect(shownUids()).toEqual(['file-0', 'file-1', 'file-2']);
      expect(fixture.nativeElement.querySelector('.library-empty-state')).toBeNull();
      flush();
    }));

    it('should go back to the first page when a filter changes', fakeAsync(() => {
      fixture.detectChanges();
      component.changePage(1);

      component.toggleFilter('favorited');
      tick(150);
      fixture.detectChanges();

      expect(component.manualPageIndex).toBe(0);
      expect(lastRange()).toEqual([0, 10]);
      expect(shownUids()).toEqual(['file-0', 'file-1']);
      expect(fixture.nativeElement.querySelector('.library-empty-state')).toBeNull();
      flush();
    }));

    it('should stay on its page when the files change underneath it', fakeAsync(() => {
      fixture.detectChanges();
      component.changePage(1);

      postsServiceStub.files_changed.next(true);
      flush();

      expect(component.manualPageIndex).toBe(1);
      expect(lastRange()).toEqual([10, 20]);
    }));

    it('should keep the page of a search it returns to from the player', fakeAsync(() => {
      navigationStateService.savePendingRestoreState({
        snapshot: {
          routeKey: '/',
          activeLibraryTab: 0,
          sortProperty: 'registered',
          descendingMode: true,
          selectedFilters: [],
          searchText: 'Mars',
          playlistSearchText: '',
          autoPaginationEnabled: false,
          pageSize: 5,
          manualPageIndex: 1,
          subId: null,
          fileCount: 9,
          loadedCount: 4,
          anchorUid: 'file-8',
          anchorOffset: 0,
          scrollTop: 0
        },
        files: files.slice(8) as any,
        playlistLibraryItems: [],
        playlistLibraryReceived: false
      });
      // Files changed while the player was open, so the page is fetched again rather than restored.
      postsServiceStub.files_changed.next(true);
      postsServiceStub.getAllFiles.mockClear();

      fixture.detectChanges();
      flush();

      expect(component.manualPageIndex).toBe(1);
      expect(lastRange()).toEqual([5, 10]);
      expect(postsServiceStub.getAllFiles.mock.lastCall[2]).toBe('Mars');
      expect(shownUids()).toEqual(['file-8', 'file-9', 'file-10', 'file-11']);
    }));

    it('should still load the first batch afresh on a search with Auto paging', fakeAsync(() => {
      vi.spyOn(component, 'getAutoPageBatchSize').mockReturnValue(4);
      vi.spyOn(component, 'getAutoPageColumns').mockReturnValue(2);
      component.autoPaginationEnabled = true;
      fixture.detectChanges();
      component.loadMoreAutoFiles();
      expect(shownUids().length).toBe(8);

      searchFor('Moon');

      expect(component.manualPageIndex).toBe(0);
      expect(lastRange()).toEqual([0, 4]);
      expect(shownUids()).toEqual(['file-0', 'file-1', 'file-2']);
      expect(component.getPaginationRangeLabel()).toBe('1 – 3 of 3');
      flush();
    }));
  });

  it('should calculate an auto batch size that fills full rows', () => {
    postsServiceStub.card_size = 'medium';
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    (component as any).videoGridContainerElement = {
      getBoundingClientRect: () => ({ top: 240, width: 941 })
    };

    expect(component.getAutoPageColumns()).toBe(4);
    expect(component.getAutoPageBatchSize()).toBe(20);
  });

  it('should keep appended auto batches viewport-sized after the grid scrolls above the viewport', () => {
    postsServiceStub.card_size = 'medium';
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    let grid_top = -840;
    (component as any).videoGridContainerElement = {
      getBoundingClientRect: () => ({ top: grid_top, width: 941 })
    };
    component.autoPaginationEnabled = true;
    component.paged_data = Array.from({ length: 20 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;

    expect(component.getAutoPageBatchSize(true)).toBe(24);
    expect(component.getRequestedFileRange(false, true)).toEqual([20, 44]);

    grid_top = -3000;
    component.paged_data = Array.from({ length: 44 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;

    expect(component.getAutoPageBatchSize(true)).toBe(24);
    expect(component.getRequestedFileRange(false, true)).toEqual([44, 68]);
  });

  it('should keep subscription auto-pagination requests scoped and bounded', () => {
    component.sub_id = 'network-chuck';
    component.autoPaginationEnabled = true;
    component.file_count = 400;
    component.paged_data = Array.from({ length: 24 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;
    vi.spyOn(component, 'getAutoPageBatchSize').mockReturnValue(24);
    vi.spyOn(component, 'getAutoPageColumns').mockReturnValue(4);
    postsServiceStub.getAllFiles.mockClear();
    postsServiceStub.getAllFiles.mockReturnValue(of({
      files: [],
      file_count: 400
    }));

    component.loadMoreAutoFiles();

    expect(postsServiceStub.getAllFiles).toHaveBeenCalledWith({ by: 'registered', order: -1 }, [24, 48], null, 'both', false, 'network-chuck', false, [], null, false);
  });

  describe('list layout', () => {
    afterEach(() => {
      delete (window as any).matchMedia;
    });

    it('should list one file per row, each as tall as a list card at the grid width', () => {
      const grid_element = document.createElement('div');
      grid_element.style.padding = '0 12px';
      Object.defineProperty(grid_element, 'clientWidth', { configurable: true, value: 412 });
      // Computed styles resolve only for an element in a document; detached, the padding reads as 0.
      document.body.appendChild(grid_element);
      onTestFinished(() => grid_element.remove());
      (component as any).videoGridContainerElement = grid_element;

      component.setNarrowScreen(true);

      expect(component.cardLayout).toBe('list');
      expect(component.cardColumnClass).toBe('col-12');
      expect(component.getAutoPageColumns()).toBe(1);
      // 388px of card width makes a 131px thumbnail, and the row pads it 8px either side.
      expect(component.getAutoCardRowHeight()).toBe(147);
      expect(component.getVirtualizedRowTemplateColumns({ startIndex: 0, items: [{}, {}] } as any)).toBe('minmax(0, 1fr)');
    });

    it('should size list rows from the viewport until the grid has been measured', () => {
      (component as any).videoGridContainerElement = {
        getBoundingClientRect: () => ({ top: 0, width: 400 })
      };
      component.narrowScreen = true;

      expect(component.getAutoCardRowHeight()).toBe(143);
    });

    it('should follow the narrow-screen media query, and stop listening when destroyed', () => {
      let change_listener: (event: { matches: boolean }) => void = null;
      const media_query = {
        matches: true,
        addEventListener: vi.fn((_type, listener) => { change_listener = listener; }),
        removeEventListener: vi.fn()
      };
      (window as any).matchMedia = vi.fn().mockReturnValue(media_query);

      fixture = TestBed.createComponent(MediaLibraryComponent);
      component = fixture.componentInstance;

      expect(window.matchMedia).toHaveBeenCalledWith(NARROW_SCREEN_QUERY);
      expect(component.narrowScreen).toBe(true);

      const refresh_spy = vi.spyOn(component, 'scheduleVirtualVideoWindowUpdate');
      change_listener({ matches: false });

      expect(component.narrowScreen).toBe(false);
      expect(component.cardColumnClass).toBe('col-6 col-lg-4 medium-col');
      expect(refresh_spy).toHaveBeenCalled();

      fixture.destroy();
      expect(media_query.removeEventListener).toHaveBeenCalledWith('change', change_listener);
    });

    it('should render every file card in the list layout', () => {
      // After the first pass, whose initial fetch would otherwise replace the files set here.
      fixture.detectChanges();
      component.autoPaginationEnabled = false;
      component.narrowScreen = true;
      component.normal_files_received = true;
      component.paged_data = [
        { uid: 'file-1', title: 'One', duration: 12, registered: Date.now() },
        { uid: 'file-2', title: 'Two', duration: 12, registered: Date.now() }
      ] as any;
      fixture.detectChanges();

      const cards: HTMLElement[] = Array.from(fixture.nativeElement.querySelectorAll('[data-file-uid] app-unified-file-card'));
      expect(cards.length).toBe(2);
      expect(cards.every(card => card.classList.contains('list-layout'))).toBe(true);
      expect(cards.every(card => card.parentElement.classList.contains('col-12'))).toBe(true);
    });
  });

  // Videos on Auto fit (width + 16) / (card + 16) columns; Bootstrap's 240px columns fit 4 of
  // those 5 in a 1140px container. Playlists follow the Videos tab, as Discover does.
  it.each([
    [{ autoPaginationEnabled: true, narrowScreen: false }, true, ''],
    [{ autoPaginationEnabled: false, narrowScreen: false }, false, 'col-6 col-lg-4 medium-col'],
    [{ autoPaginationEnabled: true, narrowScreen: true }, false, 'col-12']
  ])('lays playlists out in the same columns as Videos with %o', (fields, auto_grid, cell_columns) => {
    // After the first pass, whose initial fetch would otherwise replace the playlists set here.
    fixture.detectChanges();
    component.activeLibraryTab = 1;
    Object.assign(component, fields);
    component.playlistLibraryReceived = true;
    component.playlistLibraryItems = [{ id: 'p1', name: 'Road trip' }, { id: 'p2', name: 'Chores' }, { id: 'p3', name: 'Gym' }] as any;
    fixture.detectChanges();

    const cards: HTMLElement[] = Array.from(fixture.nativeElement.querySelectorAll('app-unified-file-card'));
    expect(cards).toHaveLength(3);
    const row = cards[0].parentElement.parentElement;
    expect(row.classList.contains('library-auto-grid')).toBe(auto_grid);
    for (const card of cards) {
      expect(card.parentElement.parentElement).toBe(row);
      expect(Array.from(card.parentElement.classList).filter(name => name.includes('col')).join(' ')).toBe(cell_columns);
    }
  });

  describe('search, sort and filters', () => {
    beforeEach(() => {
      postsServiceStub.categories = [{ uid: 'music', name: 'Music', show_as_filter: true }];
    });

    const header = (): HTMLElement => fixture.nativeElement.querySelector('.library-header');

    it('should turn off a filter that cannot be combined with the one turned on', () => {
      const filter_changed = vi.spyOn(component, 'filterChanged').mockReturnValue(undefined);
      component.selectedFilters = ['video_only', 'favorited'];

      component.toggleFilter('audio_only');
      expect(component.selectedFilters).toEqual(['favorited', 'audio_only']);

      component.toggleFilter('favorited');
      expect(component.selectedFilters).toEqual(['audio_only']);
      expect(filter_changed).toHaveBeenLastCalledWith('["audio_only"]');
    });

    it('should clear every filter at once', () => {
      const filter_changed = vi.spyOn(component, 'filterChanged').mockReturnValue(undefined);
      component.selectedFilters = ['video_only', 'category:music'];

      expect(component.activeFilterLabels).toEqual(['Video only', 'Music']);
      component.clearFilters();

      expect(component.selectedFilters).toEqual([]);
      expect(filter_changed).toHaveBeenCalledWith('[]');
    });

    it('should offer the filters in a sheet that stays open while they change', () => {
      const bottom_sheet = TestBed.inject(MatBottomSheet);
      const open_spy = vi.spyOn(bottom_sheet, 'open').mockReturnValue(undefined);
      vi.spyOn(component, 'filterChanged').mockReturnValue(undefined);

      component.openFilterSheet();

      const data = open_spy.mock.calls[0][1].data as PickerSheetData;
      expect(data.multiple).toBe(true);
      expect(data.options.map(option => option.label)).toEqual(['Video only', 'Audio only', 'Favorited', 'Music']);
      data.select('category:music');
      expect(data.isSelected('category:music')).toBe(true);
      expect(component.selectedFilters).toEqual(['category:music']);
    });

    it('should lay the filters out as chips beside the search on a wide screen', () => {
      fixture.detectChanges();
      component.narrowScreen = false;
      component.selectedFilters = ['favorited'];
      fixture.detectChanges();
      const toggle_filter = vi.spyOn(component, 'toggleFilter').mockReturnValue(undefined);

      const chips: HTMLButtonElement[] = Array.from(header().querySelectorAll('.library-filters .kit-chip'));
      expect(chips.map(chip => chip.textContent.replace('check', '').trim())).toEqual(['Video only', 'Audio only', 'Favorited', 'Music']);
      expect(chips.map(chip => chip.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true', 'false']);
      expect(header().querySelector('.library-header-tools .library-search')).not.toBeNull();
      expect(header().querySelector('button[aria-label="Filters"]')).toBeNull();

      chips[3].click();
      expect(toggle_filter).toHaveBeenCalledWith('category:music');
    });

    it('should fold sort and filters into the search field on a narrow screen', () => {
      fixture.detectChanges();
      component.narrowScreen = true;
      component.selectedFilters = ['favorited'];
      fixture.detectChanges();
      const clear_filters = vi.spyOn(component, 'clearFilters').mockReturnValue(undefined);

      const field = header().querySelector('.library-search');
      expect(header().querySelector('.library-filters')).toBeNull();
      expect(field.querySelector('app-sort-property')).not.toBeNull();
      const filter_button = field.querySelector('button[aria-label="Filters"]');
      expect(filter_button.classList).toContain('kit-badge');
      expect(header().querySelector('.library-filter-summary-text').textContent).toBe('Favorited');

      (header().querySelector('.library-filter-summary button') as HTMLButtonElement).click();
      expect(clear_filters).toHaveBeenCalled();
    });

    it('should offer a clear button in the search field on a wide screen once something is typed', fakeAsync(() => {
      postsServiceStub.getAllFiles.mockReturnValue(of({ files: [{ uid: 'file-1', title: 'Cats', duration: 12 }], file_count: 1 }));
      fixture.detectChanges();
      component.narrowScreen = false;
      fixture.detectChanges();
      const clear_button = (): HTMLButtonElement => header().querySelector('.library-search button[aria-label="Clear search"]');
      expect(clear_button()).toBeNull();

      component.search_text = 'cats';
      component.onSearchInputChanged('cats');
      tick(500);
      fixture.detectChanges();
      const input: HTMLInputElement = header().querySelector('.library-search input');
      expect(component.search_mode).toBe(true);

      clear_button().click();
      tick(500);
      fixture.detectChanges();

      expect(component.search_text).toBe('');
      expect(component.search_mode).toBe(false);
      expect(postsServiceStub.getAllFiles.mock.lastCall[2]).toBeNull();
      expect(document.activeElement).toBe(input);
      expect(clear_button()).toBeNull();
      flush();
    }));

    it('should clear the playlist search from its own clear button on a wide screen', () => {
      fixture.detectChanges();
      component.activeLibraryTab = 1;
      component.narrowScreen = false;
      component.playlistLibraryReceived = true;
      component.playlistLibraryItems = [{ id: 'p1', name: 'Road trip' }, { id: 'p2', name: 'Chores' }] as any;
      component.playlistSearchText = 'road';
      fixture.detectChanges();
      expect(component.visiblePlaylists.map(playlist => playlist.id)).toEqual(['p1']);

      (header().querySelector('.library-search button[aria-label="Clear search"]') as HTMLButtonElement).click();
      fixture.detectChanges();

      expect(component.playlistSearchText).toBe('');
      expect(component.visiblePlaylists.map(playlist => playlist.id)).toEqual(['p1', 'p2']);
      expect(header().querySelector('.library-search button[aria-label="Clear search"]')).toBeNull();
    });

    it('should leave clearing the search to the browser on a narrow screen', () => {
      fixture.detectChanges();
      component.narrowScreen = true;
      component.search_text = 'cats';
      fixture.detectChanges();

      expect(header().querySelector('.library-search button[aria-label="Clear search"]')).toBeNull();
    });
  });

  it('should window auto-loaded video rows instead of rendering every loaded row', () => {
    component.autoPaginationEnabled = true;
    component.normal_files_received = true;
    component.paged_data = Array.from({ length: 12 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;
    vi.spyOn(component, 'getAutoPageColumns').mockReturnValue(2);
    vi.spyOn(component, 'getAutoCardRowHeight').mockReturnValue(200);
    vi.spyOn(component, 'getViewportHeight').mockReturnValue(400);
    vi.spyOn(component, 'getViewportScrollTop').mockReturnValue(0);
    vi.spyOn(component, 'getVideoGridDocumentTop').mockReturnValue(0);

    component.rebuildVideoRows();

    expect(component.videoRows.length).toBe(6);
    expect(component.renderedVideoRows.length).toBe(4);
    expect(component.virtualizedTopSpacerHeight).toBe(0);
    expect(component.virtualizedBottomSpacerHeight).toBe(400);
  });

  it('should prefetch another auto batch when the visible window reaches the loaded tail', fakeAsync(() => {
    component.autoPaginationEnabled = true;
    component.normal_files_received = true;
    component.file_count = 20;
    component.paged_data = Array.from({ length: 6 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;
    vi.spyOn(component, 'getAutoPageColumns').mockReturnValue(2);
    vi.spyOn(component, 'getAutoCardRowHeight').mockReturnValue(200);
    vi.spyOn(component, 'getViewportHeight').mockReturnValue(800);
    vi.spyOn(component, 'getViewportScrollTop').mockReturnValue(0);
    vi.spyOn(component, 'getVideoGridDocumentTop').mockReturnValue(0);
    const load_more_spy = vi.spyOn(component, 'loadMoreAutoFiles').mockReturnValue(undefined);

    component.rebuildVideoRows();
    flushMicrotasks();

    expect(load_more_spy).toHaveBeenCalled();
  }));

  it('should restore cached library state without refetching files', () => {
    navigationStateService.savePendingRestoreState({
      snapshot: {
        routeKey: '/',
        activeLibraryTab: 0,
        sortProperty: 'registered',
        descendingMode: true,
        selectedFilters: ['favorited'],
        searchText: 'cats',
        playlistSearchText: '',
        autoPaginationEnabled: true,
        pageSize: 10,
        manualPageIndex: 0,
        subId: null,
        fileCount: 2,
        loadedCount: 2,
        anchorUid: 'file-2',
        anchorOffset: 24,
        scrollTop: 320
      },
      files: [
        { uid: 'file-1', duration: 12 } as any,
        { uid: 'file-2', duration: 18 } as any
      ],
      playlistLibraryItems: [],
      playlistLibraryReceived: false
    });
    postsServiceStub.getAllFiles.mockClear();

    fixture.detectChanges();

    expect(postsServiceStub.getAllFiles).not.toHaveBeenCalled();
    expect(component.autoPaginationEnabled).toBe(true);
    expect(component.search_text).toBe('cats');
    expect(component.selectedFilters).toEqual(['favorited']);
    expect(component.paged_data.map(file => file.uid)).toEqual(['file-1', 'file-2']);
    expect(component.normal_files_received).toBe(true);
  });

  it('should refetch files instead of restoring stale cached library data after background file changes', () => {
    navigationStateService.savePendingRestoreState({
      snapshot: {
        routeKey: '/',
        activeLibraryTab: 0,
        sortProperty: 'registered',
        descendingMode: true,
        selectedFilters: [],
        searchText: '',
        playlistSearchText: '',
        autoPaginationEnabled: true,
        pageSize: 10,
        manualPageIndex: 0,
        subId: null,
        fileCount: 2,
        loadedCount: 2,
        anchorUid: 'file-2',
        anchorOffset: 24,
        scrollTop: 320
      },
      files: [
        { uid: 'file-1', duration: 12 } as any,
        { uid: 'file-2', duration: 18 } as any
      ],
      playlistLibraryItems: [],
      playlistLibraryReceived: false
    });
    postsServiceStub.getAllFiles.mockClear();
    postsServiceStub.getAllFiles.mockReturnValue(of({
      files: [
        { uid: 'file-3', duration: 24 }
      ],
      file_count: 3
    }));
    postsServiceStub.files_changed.next(true);

    fixture.detectChanges();

    expect(postsServiceStub.getAllFiles).toHaveBeenCalled();
    expect(component.paged_data.map(file => file.uid)).toEqual(['file-3']);
    expect((component as any).pendingScrollRestoreSnapshot?.anchorUid).toBe('file-2');
  });

  it('should capture the visible anchor from rendered card positions', () => {
    const manualComponent = new MediaLibraryComponent(postsServiceStub, routerStub, dialogStub, TestBed.inject(NgZone), navigationStateService, TestBed.inject(MatBottomSheet), TestBed.inject(MatPaginatorIntl), {refresh: () => undefined} as any);
    manualComponent.autoPaginationEnabled = true;
    manualComponent.normal_files_received = true;
    manualComponent.paged_data = Array.from({ length: 4 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;
    vi.spyOn(manualComponent, 'getAutoPageColumns').mockReturnValue(2);
    vi.spyOn(manualComponent, 'getViewportScrollTop').mockReturnValue(500);

    const anchor_slots = [
      {
        getAttribute: () => 'file-1',
        getBoundingClientRect: () => ({ top: -220, bottom: -20 })
      },
      {
        getAttribute: () => 'file-2',
        getBoundingClientRect: () => ({ top: -220, bottom: -20 })
      },
      {
        getAttribute: () => 'file-3',
        getBoundingClientRect: () => ({ top: 60, bottom: 260 })
      },
      {
        getAttribute: () => 'file-4',
        getBoundingClientRect: () => ({ top: 60, bottom: 260 })
      }
    ] as any;

    (manualComponent as any).scrollListenerTarget = window;
    (manualComponent as any).videoGridContainerElement = {
      querySelectorAll: () => anchor_slots
    };

    const anchor = (manualComponent as any).getVisibleVideoAnchor();

    expect(anchor.anchorUid).toBe('file-3');
    expect(anchor.anchorOffset).toBe(-60);
  });

  it('should correct restored scroll using the rendered anchor element position', () => {
    const manualComponent = new MediaLibraryComponent(postsServiceStub, routerStub, dialogStub, TestBed.inject(NgZone), navigationStateService, TestBed.inject(MatBottomSheet), TestBed.inject(MatPaginatorIntl), {refresh: () => undefined} as any);
    manualComponent.autoPaginationEnabled = true;
    manualComponent.normal_files_received = true;
    manualComponent.file_count = 4;
    manualComponent.paged_data = Array.from({ length: 4 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;
    vi.spyOn(manualComponent, 'getAutoPageColumns').mockReturnValue(2);
    vi.spyOn(manualComponent, 'getViewportScrollTop').mockReturnValue(500);
    vi.spyOn(manualComponent, 'scheduleVirtualVideoWindowUpdate').mockReturnValue(undefined);
    const set_scroll_spy = vi.spyOn(manualComponent as any, 'setViewportScrollTop').mockReturnValue(undefined);

    const anchor_element = {
      getAttribute: () => 'file-3',
      getBoundingClientRect: () => ({ top: 140, bottom: 340 })
    } as any;

    (manualComponent as any).scrollListenerTarget = window;
    (manualComponent as any).videoGridContainerElement = {
      querySelectorAll: () => [anchor_element]
    };
    (manualComponent as any).pendingScrollRestoreSnapshot = {
      routeKey: '/',
      activeLibraryTab: 0,
      sortProperty: 'registered',
      descendingMode: true,
      selectedFilters: [],
      searchText: '',
      playlistSearchText: '',
      autoPaginationEnabled: true,
      pageSize: 10,
      manualPageIndex: 0,
      subId: null,
      fileCount: 4,
      loadedCount: 4,
      anchorUid: 'file-3',
      anchorOffset: 24,
      scrollTop: 320
    };

    (manualComponent as any).restorePendingScrollPosition();

    expect(set_scroll_spy).toHaveBeenCalledWith(664);
    expect((manualComponent as any).pendingScrollRestoreSnapshot).toBeNull();
  });

  it('should keep the clicked file uid as the anchor when the rendered lookup misses', () => {
    const manualComponent = new MediaLibraryComponent(postsServiceStub, routerStub, dialogStub, TestBed.inject(NgZone), navigationStateService, TestBed.inject(MatBottomSheet), TestBed.inject(MatPaginatorIntl), {refresh: () => undefined} as any);
    manualComponent.autoPaginationEnabled = true;
    manualComponent.normal_files_received = true;
    manualComponent.paged_data = Array.from({ length: 4 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;
    vi.spyOn(manualComponent, 'getAutoPageColumns').mockReturnValue(2);
    vi.spyOn(manualComponent, 'getViewportScrollTop').mockReturnValue(500);
    vi.spyOn(manualComponent, 'getVideoGridDocumentTop').mockReturnValue(100);

    (manualComponent as any).scrollListenerTarget = window;
    (manualComponent as any).videoGridContainerElement = {
      querySelectorAll: () => [{
          getAttribute: () => 'file-1',
          getBoundingClientRect: () => ({ top: 0, bottom: 200 })
        }]
    };

    const anchor = (manualComponent as any).getNavigationRestoreAnchor('file-3', null);

    expect(anchor.anchorUid).toBe('file-3');
  });

  it('should rebuild cached auto rows when the grid container becomes available', () => {
    component.autoPaginationEnabled = true;
    component.normal_files_received = true;
    component.paged_data = Array.from({ length: 8 }, (_, index) => ({
      uid: `file-${index + 1}`,
      duration: 12
    })) as any;
    const column_spy = vi.spyOn(component, 'getAutoPageColumns').mockReturnValueOnce(4).mockReturnValueOnce(2);

    component.rebuildVideoRows();
    expect(component.videoRows[0].items.length).toBe(4);

    component.videoGridContainer = {
      nativeElement: document.createElement('div')
    } as any;

    expect(column_spy).toHaveBeenCalledTimes(2);
    expect(component.videoRows[0].items.length).toBe(2);
  });

  it('should cache the current library view before navigating to the player', () => {
    component.normal_files_received = true;
    component.file_count = 2;
    component.search_text = 'cats';
    component.search_mode = true;
    component.autoPaginationEnabled = true;
    component.selectedFilters = ['favorited'];
    component.paged_data = [
      { uid: 'file-1', duration: 12, isAudio: false } as any,
      { uid: 'file-2', duration: 18, isAudio: false } as any
    ];
    vi.spyOn(component, 'getViewportScrollTop').mockReturnValue(500);
    (component as any).scrollListenerTarget = window;
    (component as any).videoGridContainerElement = {
      querySelectorAll: () => [{
          getAttribute: () => 'file-1',
          getBoundingClientRect: () => ({ top: 140, bottom: 340 })
        }]
    };

    component.navigateToFile(component.paged_data[0], false);

    expect(sessionStorage.getItem(PLAYER_NAVIGATOR_STORAGE_KEY)).toBe('/');
    expect(routerStub.navigate).toHaveBeenCalled();
    const restored = navigationStateService.consumePendingRestoreState('/', null);
    expect(restored.snapshot.searchText).toBe('cats');
    expect(restored.snapshot.selectedFilters).toEqual(['favorited']);
    expect(restored.snapshot.anchorUid).toBe('file-1');
    expect(restored.files.map(file => file.uid)).toEqual(['file-1', 'file-2']);
  });

  it('should carry category filters in history state rather than the player URL', () => {
    postsServiceStub.categories = [
      { uid: 'cat-music', name: 'Music', show_as_filter: true }
    ];
    component.selectedFilters = ['category:cat-music'];

    component.navigateToFile({uid: 'file-1', share_id: 'FileLink123', isAudio: false} as any, false);
    expect(routerStub.navigate).toHaveBeenCalledWith(['/'], {
      queryParams: {v: 'FileLink123'},
      state: {playerQueue: expect.objectContaining({queue_category_filter_uids: 'cat-music'})}
    });
  });

  it('should not save restore state when opening the player in a new tab', () => {
    component.normal_files_received = true;
    component.paged_data = [
      { uid: 'file-1', duration: 12, isAudio: false } as any
    ];
    const window_open_spy = vi.spyOn(window, 'open').mockReturnValue(undefined);

    component.navigateToFile(component.paged_data[0], true);

    expect(window_open_spy).toHaveBeenCalled();
    expect(sessionStorage.getItem(PLAYER_NAVIGATOR_STORAGE_KEY)).toBeNull();
    expect(navigationStateService.consumePendingRestoreState('/', null)).toBeNull();
    expect(routerStub.navigate).not.toHaveBeenCalled();
  });

  describe('someone else\'s library', () => {
    const element = (): HTMLElement => fixture.nativeElement;
    const emptyState = (): HTMLElement => element().querySelector('.library-empty-state');

    beforeEach(() => {
      postsServiceStub.viewed_library = { uid: 'bob', name: 'Bob' };
      postsServiceStub.viewedLibraryUid = 'bob';
    });

    it('should read its files and playlists, and open them from it', () => {
      component.getAllFiles();
      component.getPlaylistLibraryItems();

      expect(postsServiceStub.getAllFiles.mock.lastCall[8]).toBe('bob');
      expect(postsServiceStub.getPlaylists).toHaveBeenCalledWith(true, 'bob');
      expect(component.getPlayerRouteParams().library).toBe('bob');
      expect(component.getPlaylistRouteParams({ id: 'playlist-1' } as any).library).toBe('bob');
    });

    it('should keep a subscription\'s files the viewer\'s own', () => {
      component.sub_id = 'sub-1';

      component.getAllFiles();

      expect(component.libraryUid).toBeNull();
      expect(postsServiceStub.getAllFiles.mock.lastCall[8]).toBeNull();
      expect(component.getPlayerRouteParams().library).toBeUndefined();
    });

    it('should load the other library from its first page when it is switched to', () => {
      fixture.detectChanges();
      component.manualPageIndex = 3;
      postsServiceStub.getAllFiles.mockClear();
      postsServiceStub.getPlaylists.mockClear();

      postsServiceStub.library_changed.next({ uid: 'bob', name: 'Bob' });

      expect(component.manualPageIndex).toBe(0);
      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(1);
      expect(postsServiceStub.getAllFiles.mock.lastCall[8]).toBe('bob');
      expect(postsServiceStub.getPlaylists).toHaveBeenCalledWith(true, 'bob');
    });

    it('should say whose library is empty, and offer nothing to create in it', () => {
      fixture.detectChanges();
      fixture.detectChanges();

      expect(emptyState().querySelector('h2').textContent.trim()).toBe('Nothing here yet');
      expect(emptyState().textContent).toContain('Bob has not downloaded anything.');

      component.activeLibraryTab = 1;
      fixture.detectChanges();

      expect(emptyState().textContent).toContain('Bob has not made any playlists.');
      expect(emptyState().querySelector('.kit-chip')).toBeNull();
    });

    it('should go back to the viewer\'s own library when the other one cannot be read', () => {
      postsServiceStub.getAllFiles.mockReturnValue(throwError(() => 'That library is not shared'));
      vi.spyOn(console, 'error').mockReturnValue(undefined);

      component.getAllFiles();

      expect(postsServiceStub.viewLibrary).toHaveBeenCalledWith(null);
      expect(postsServiceStub.openSnackBar).toHaveBeenCalledWith(expect.stringContaining('Bob'));
    });
  });

  it('removes only the playlist when the default delete action is chosen', () => {
    const playlist = {
      id: 'playlist-1',
      name: 'Playlist 1',
      uids: ['file-1', 'file-2']
    } as any;
    component.playlists = [playlist];
    component.playlistLibraryItems = [playlist];
    dialogStub.open.mockReturnValue({ afterClosed: () => of('playlist_only') });
    const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);
    const get_all_playlists_spy = vi.spyOn(component, 'getAllPlaylists').mockReturnValue(undefined);

    component.deletePlaylist({ file: playlist, index: 0 });

    expect(postsServiceStub.removePlaylist).toHaveBeenCalledWith('playlist-1', false);
    expect(get_all_files_spy).not.toHaveBeenCalled();
    expect(component.playlists).toEqual([]);
    expect(component.playlistLibraryItems).toEqual([]);
    expect(postsServiceStub.openSnackBar).toHaveBeenCalledWith('Playlist successfully removed.');
    expect(get_all_playlists_spy).toHaveBeenCalled();
  });

  it('refreshes files and reports partial failures when deleting playlist files too', () => {
    const playlist = {
      id: 'playlist-1',
      name: 'Playlist 1',
      uids: ['file-1', 'file-2']
    } as any;
    component.playlists = [playlist];
    component.playlistLibraryItems = [playlist];
    postsServiceStub.removePlaylist.mockReturnValue(of({
      success: false,
      playlist_removed: true,
      failed_file_count: 2
    }));
    dialogStub.open.mockReturnValue({ afterClosed: () => of('playlist_and_files') });
    const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);
    vi.spyOn(component, 'getAllPlaylists').mockReturnValue(undefined);

    component.deletePlaylist({ file: playlist, index: 0 });

    expect(postsServiceStub.removePlaylist).toHaveBeenCalledWith('playlist-1', true);
    expect(get_all_files_spy).toHaveBeenCalled();
    expect(postsServiceStub.openSnackBar).toHaveBeenCalledWith('Playlist removed, but 2 file(s) could not be deleted.');
  });
  describe('background refreshes during a press', () => {
    let gridElement: HTMLElement;

    const pressGrid = () => gridElement.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    const releasePointer = () => window.dispatchEvent(new Event('pointerup'));

    beforeEach(() => {
      fixture.detectChanges();
      gridElement = document.createElement('div');
      document.body.appendChild(gridElement);
      component.videoGridContainer = { nativeElement: gridElement } as any;
    });

    afterEach(() => {
      gridElement.remove();
    });

    it('should hold a background file refresh until the pointer is released', () => {
      const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);

      pressGrid();
      postsServiceStub.files_changed.next(true);

      // Rebuilding here would detach the card being pressed, and a browser fires no click at
      // all when the pressed element leaves the document before the release.
      expect(get_all_files_spy).not.toHaveBeenCalled();

      releasePointer();

      expect(get_all_files_spy).toHaveBeenCalledTimes(1);
    });

    it('should refresh straight away when nothing is being pressed', () => {
      const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);

      postsServiceStub.files_changed.next(true);

      expect(get_all_files_spy).toHaveBeenCalledTimes(1);
    });

    it('should collapse repeated background events into a single deferred refresh', () => {
      const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);

      pressGrid();
      postsServiceStub.files_changed.next(true);
      postsServiceStub.files_changed.next(true);
      postsServiceStub.files_changed.next(true);
      releasePointer();

      expect(get_all_files_spy).toHaveBeenCalledTimes(1);
    });

    it('should keep a deferred refresh queued when the grid container is swapped mid-press', () => {
      const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);

      pressGrid();
      postsServiceStub.files_changed.next(true);

      // Switching library tabs swaps which element the view query resolves to, which rebinds
      // the press listeners. A refresh already waiting must survive that, not be thrown away.
      const replacement_grid = document.createElement('div');
      document.body.appendChild(replacement_grid);
      component.videoGridContainer = { nativeElement: replacement_grid } as any;

      expect(get_all_files_spy).not.toHaveBeenCalled();

      releasePointer();

      expect(get_all_files_spy).toHaveBeenCalledTimes(1);
      replacement_grid.remove();
    });

    it('should hold a refresh already in flight when its response lands mid-press', () => {
      const response_subject = new Subject<any>();
      postsServiceStub.getAllFiles.mockReturnValue(response_subject);

      // The request goes out before the press starts, so deferring the request is not enough:
      // it is applying the response that rebuilds the grid and detaches the pressed card.
      component.getAllFiles();
      const rebuild_spy = vi.spyOn(component, 'rebuildVideoRows');

      pressGrid();
      response_subject.next({ files: [{ uid: 'file-1', duration: 10 }], file_count: 1 });

      expect(rebuild_spy).not.toHaveBeenCalled();

      releasePointer();

      expect(rebuild_spy).toHaveBeenCalledTimes(1);
      expect(component.paged_data.map(file => file.uid)).toEqual(['file-1']);
    });

    it('should not start an auto-load append while a file response waits on the press', fakeAsync(() => {
      component.autoPaginationEnabled = true;
      component.file_count = 100;
      const response_subject = new Subject<any>();
      postsServiceStub.getAllFiles.mockReturnValue(response_subject);

      component.getAllFiles();
      pressGrid();
      response_subject.next({ files: [{ uid: 'file-1', duration: 10 }], file_count: 100 });

      // An append here would be ranged off paged_data that the waiting response has not
      // updated yet, and would supersede that response by bumping the request id.
      const load_more_spy = vi.spyOn(component, 'loadMoreAutoFiles').mockReturnValue(undefined);
      component.maybeLoadMoreAutoFiles();
      flushMicrotasks();

      expect(load_more_spy).not.toHaveBeenCalled();

      releasePointer();
      component.maybeLoadMoreAutoFiles();
      flushMicrotasks();

      expect(load_more_spy).toHaveBeenCalledTimes(1);
    }));

    it('should drop a deferred refresh when the library is torn down mid-press', () => {
      const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);

      pressGrid();
      postsServiceStub.files_changed.next(true);
      component.ngOnDestroy();
      releasePointer();

      expect(get_all_files_spy).not.toHaveBeenCalled();
    });

    it('should do nothing on release when nothing was held back', () => {
      const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);

      pressGrid();
      releasePointer();

      expect(get_all_files_spy).not.toHaveBeenCalled();
    });
  });

  describe('what it remembers, and what it follows', () => {
    function recreate(): void {
      fixture = TestBed.createComponent(MediaLibraryComponent);
      component = fixture.componentInstance;
    }

    it('starts with the page size, sort, filters and order it was left with', () => {
      localStorage.setItem(component.pageSizeStorageKey, '25');
      localStorage.setItem('cached_file_count', '40');
      localStorage.setItem('sort_property', 'title');
      localStorage.setItem('file_filter', JSON.stringify(['audio_only', 'not-a-filter']));
      localStorage.setItem(component.sortOrderStorageKey, 'ascending');
      recreate();

      expect(component.pageSize).toBe(25);
      // A placeholder per file it had last time, up to a screenful.
      expect(component.loading_files.length).toBe(10);
      expect(component.sortProperty).toBe('title');
      expect(component.selectedFilters).toEqual(['audio_only']);
      expect(component.descendingMode).toBe(false);
    });

    it('uses the server\'s page size until one is picked here, including one given as text', () => {
      postsServiceStub.config.Themes = { default_library_page_size: '25' };
      recreate();

      expect(component.pageSize).toBe(25);
      expect(component.autoPaginationEnabled).toBe(false);
      expect(localStorage.getItem(component.pageSizeStorageKey)).toBeNull();

      postsServiceStub.config.Themes = { default_library_page_size: 'auto' };
      recreate();

      expect(component.autoPaginationEnabled).toBe(true);
    });

    it('keeps the page size picked here over the server\'s', () => {
      postsServiceStub.config.Themes = { default_library_page_size: 'auto' };
      localStorage.setItem(component.pageSizeStorageKey, '5');
      recreate();

      expect(component.autoPaginationEnabled).toBe(false);
      expect(component.pageSize).toBe(5);
    });

    it('stays on ten a page when the server\'s page size is not one it offers', () => {
      postsServiceStub.config.Themes = { default_library_page_size: '7' };
      recreate();

      expect(component.pageSize).toBe(10);
      expect(component.autoPaginationEnabled).toBe(false);
    });

    // The cached file manager flag puts the library on the home page before the config loads.
    it('takes the server\'s page size when the config arrives after it was built', () => {
      const config = postsServiceStub.config;
      postsServiceStub.config = null;
      recreate();
      expect(component.pageSize).toBe(10);

      postsServiceStub.config = { ...config, Themes: { default_library_page_size: 100 } };
      fixture.detectChanges();

      expect(component.pageSize).toBe(100);
      expect(postsServiceStub.getAllFiles).toHaveBeenCalledWith({ by: 'registered', order: -1 }, [0, 100], null, 'both', false, null, false, [], null, false);
    });

    it('starts unfiltered when the stored filters cannot be read', () => {
      localStorage.setItem('file_filter', '{not json');
      recreate();

      expect(component.selectedFilters).toEqual([]);
    });

    it('loads at once when the app has already started', () => {
      postsServiceStub.initialized = true;
      fixture.detectChanges();

      expect(postsServiceStub.getAllFiles).toHaveBeenCalledTimes(1);
      expect(postsServiceStub.getPlaylists).toHaveBeenCalledTimes(2);
    });

    it('reloads its playlists when they change', () => {
      fixture.detectChanges();
      postsServiceStub.getPlaylists.mockClear();

      postsServiceStub.playlists_changed.next(true);

      expect(postsServiceStub.getPlaylists).toHaveBeenCalledTimes(2);
    });

    it('drops the filter of a category no longer shown as one, and reloads the files', () => {
      postsServiceStub.categories = [{ uid: 'music', name: 'Music', show_as_filter: true }];
      localStorage.setItem('file_filter', JSON.stringify(['favorited', 'category:music']));
      recreate();
      fixture.detectChanges();
      expect(component.selectedFilters).toEqual(['favorited', 'category:music']);
      const get_all_files_spy = vi.spyOn(component, 'getAllFiles').mockReturnValue(undefined);

      postsServiceStub.categories_changed.next(true);
      expect(get_all_files_spy).not.toHaveBeenCalled();

      postsServiceStub.categories = [];
      postsServiceStub.categories_changed.next(true);
      expect(component.selectedFilters).toEqual(['favorited']);
      expect(JSON.parse(localStorage.getItem('file_filter'))).toEqual(['favorited']);
      expect(get_all_files_spy).toHaveBeenCalledTimes(1);
    });
  });
});
