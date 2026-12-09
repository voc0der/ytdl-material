import { Component, OnInit, ElementRef, ViewChild, ViewChildren, QueryList, ChangeDetectionStrategy } from '@angular/core';
import {PostsService} from '../posts.services';
import { EMPTY, from, Observable, of, Subject, timer } from 'rxjs';
import { UntypedFormControl, Validators, FormsModule } from '@angular/forms';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { saveBlob } from '../utils/save-blob';
import { playerLink } from '../utils/player-link';
import { YoutubeSearchService, Result } from '../youtube-search.service';
import { YoutubeSearchResultsComponent } from '../components/youtube-search-results/youtube-search-results.component';
import { Router, ActivatedRoute } from '@angular/router';
import { Platform } from '@angular/cdk/platform';
import { ArgModifierDialogComponent } from 'app/dialogs/arg-modifier-dialog/arg-modifier-dialog.component';
import { openConfirmDialog } from 'app/dialogs/confirm-dialog/confirm-dialog.component';
import { MediaLibraryComponent } from 'app/components/media-library/media-library.component';
import { PLAYER_NAVIGATOR_STORAGE_KEY } from 'app/media-library-navigation-state.service';
import { DatabaseFile, Download, FileType, Playlist } from 'api-types';
import { catchError, concatMap, debounceTime, filter, map, reduce, switchMap, take, takeUntil } from 'rxjs/operators';
import { MatCard } from '@angular/material/card';
import { MatFormField, MatInput, MatLabel, MatHint } from '@angular/material/input';
import { CdkTextareaAutosize } from '@angular/cdk/text-field';
import { MatIconButton } from '@angular/material/button';
import { MatTooltip } from '@angular/material/tooltip';
import { MatMenuTrigger, MatMenu, MatMenuItem } from '@angular/material/menu';
import { MatIcon } from '@angular/material/icon';
import { MatDivider } from '@angular/material/list';
import { MatCheckbox } from '@angular/material/checkbox';
import { MediaLibraryComponent as MediaLibraryComponent_1 } from '../components/media-library/media-library.component';
import { PickerComponent, type PickerOption } from '../components/picker/picker.component';
import { openStreamPlayer } from 'app/dialogs/stream-player-dialog/stream-player-dialog.component';
import { PlaylistSyncSource, openPlaylistSyncDialog } from 'app/dialogs/playlist-sync-dialog/playlist-sync-dialog.component';
import { isSpotifyPlaylistLink } from 'app/utils/spotify-link';
import { isSyncableYouTubePlaylist } from 'app/utils/youtube-playlist-link';

// Links per request, which keeps each well inside the server's request body limit.
const LIST_REQUEST_SIZE = 250;
// Where a link starts within a word, and the punctuation it may have been written next to, such
// as a list's comma or the bracket closing a Markdown link.
const LINK_START = /https?:\/\/|www\./i;
const LINK_TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/;

@Component({
    selector: 'app-root',
    templateUrl: './main.component.html',
    styleUrls: ['./main.component.css'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [MatCard, FormsModule, MatFormField, CdkTextareaAutosize, MatInput, MatTooltip, MatMenuTrigger, MatIcon, MatMenu, MatMenuItem, MatDivider, MatIconButton, MatCheckbox, MatLabel, MatHint, MediaLibraryComponent_1, YoutubeSearchResultsComponent, PickerComponent]
})
export class MainComponent implements OnInit {
  youtubeAuthDisabledOverride = false;

  iOS = false;

  // local settings
  determinateProgress = false;
  downloadingfile = false;
  audioOnly: boolean;
  autoplay = false;
  customArgsEnabled = false;
  customArgs = null;
  customOutputEnabled = false;
  replaceArgs = false;
  customOutput = null;
  youtubeAuthEnabled = false;
  youtubeUsername = null;
  youtubePassword = null;
  cropFile = false;
  cropFileStart = null;
  cropFileEnd = null;
  advancedMode = false;
  urlError = false;
  path: string | string[] = '';
  url = '';
  exists = '';
  autoStartDownload = false;
  // The links of a pasted list, each once; empty unless the URL box holds more than one link.
  pastedLinks: string[] = [];
  private pastedRepeatCount = 0;

  // global settings
  fileManagerEnabled = false;
  allowQualitySelect = false;
  downloadOnlyMode = false;
  forceAutoplay = false;
  sponsorBlockDownloadsEnabled = false;
  globalCustomArgs = null;
  allowAdvancedDownload = false;
  useDefaultDownloadingAgent = true;
  customDownloadingAgent = null;

  // cache
  cachedAvailableFormats: { [key: string]: any } = Object.create(null);
  cachedFileManagerEnabled = localStorage.getItem('cached_filemanager_enabled') === 'true';

  // youtube api
  inputMode: 'url' | 'search' = 'url';
  searchQuery = '';
  readonly inputLabels = { url: $localize`:URL input placeholder:URL`, search: $localize`:YouTube search input placeholder:Search` };
  readonly toggleLabels = { url: $localize`:Switch input to search:Switch to Search`, search: $localize`:Switch input to URL:Switch to URL` };
  readonly downloadLabel = $localize`:Main download button:Download`;
  readonly moreDownloadOptionsLabel = $localize`:More download options button label:More download options`;
  readonly createPlaylistLabel = $localize`:Create playlist button:New playlist`;
  readonly clearLinksLabel = $localize`:Clear a pasted list of links:Clear links`;
  readonly qualityLabel = $localize`:Quality select label:Quality`;
  readonly audioLanguageLabel = $localize`:Audio language select label:Language`;
  readonly subtitleLanguageLabel = $localize`:Subtitle select label:Subtitles`;
  private readonly bestQualityLabel = $localize`:Best:Best`;
  private readonly defaultAudioLanguageLabel = $localize`:Default audio language option:Default`;
  private readonly defaultSubtitleLanguageLabel = $localize`:Default subtitle option:Default`;
  youtubeSearchEnabled = false;
  youtubeAPIKey = null;
  results_loading = false;
  results_showing = false;
  searchFailed = false;
  results: Result[] = [];
  private readonly searchChangedSubject = new Subject<string>();

  playlists = {'audio': [], 'video': []};
  playlist_thumbnails = {};
  downloads: Download[] = [];
  download_uids: string[] = [];
  current_download: Download = null;

  urlForm = new UntypedFormControl('', [Validators.required]);

  qualityOptions = {
    'video': [
      {
        'resolution': '3840x2160',
        'value': '2160',
        'label': '2160p (4K)'
      },
      {
        'resolution': '2560x1440',
        'value': '1440',
        'label': '1440p'
      },
      {
        'resolution': '1920x1080',
        'value': '1080',
        'label': '1080p'
      },
      {
        'resolution': '1280x720',
        'value': '720',
        'label': '720p'
      },
      {
        'resolution': '720x480',
        'value': '480',
        'label': '480p'
      },
      {
        'resolution': '480x360',
        'value': '360',
        'label': '360p'
      },
      {
        'resolution': '360x240',
        'value': '240',
        'label': '240p'
      },
      {
        'resolution': '256x144',
        'value': '144',
        'label': '144p'
      }
    ],
    'audio': [
      // TODO: implement
      // {
      //   'kbitrate': '256',
      //   'value': '256K',
      //   'label': '256 Kbps'
      // },
      // {
      //   'kbitrate': '160',
      //   'value': '160K',
      //   'label': '160 Kbps'
      // },
      // {
      //   'kbitrate': '128',
      //   'value': '128K',
      //   'label': '128 Kbps'
      // },
      // {
      //   'kbitrate': '96',
      //   'value': '96K',
      //   'label': '96 Kbps'
      // },
      // {
      //   'kbitrate': '70',
      //   'value': '70K',
      //   'label': '70 Kbps'
      // },
      // {
      //   'kbitrate': '50',
      //   'value': '50K',
      //   'label': '50 Kbps'
      // },
      // {
      //   'kbitrate': '32',
      //   'value': '32K',
      //   'label': '32 Kbps'
      // }
    ]
  }

  selectedMaxQuality = '';
  selectedQuality: string | unknown = '';
  selectedAudioLanguage = '';
  selectedSubtitleLanguage = '';
  selectedSubtitleSource = '';
  formats_loading = false;

  @ViewChild('urlinput', { read: ElementRef }) urlInput: ElementRef;
  @ViewChild('mediaLibrary') mediaLibrary: MediaLibraryComponent;
  last_valid_url = '';
  last_url_check = 0;

  argsChangedSubject: Subject<boolean> = new Subject<boolean>();
  private readonly destroy$ = new Subject<void>();
  simulatedOutput = '';

  interval_id = null;

  constructor(public postsService: PostsService, private youtubeSearch: YoutubeSearchService, public snackBar: MatSnackBar,
    private router: Router, public dialog: MatDialog, private platform: Platform, private route: ActivatedRoute) {
    this.audioOnly = false;
  }

  get listMode(): boolean {
    return this.inputMode === 'url' && this.pastedLinks.length > 0;
  }

  get listDownloadLabel(): string {
    return this.pastedLinks.length === 1
      ? $localize`:Download the one link in a pasted list:Download 1 link`
      : $localize`:Download every link in a pasted list:Download all ${this.pastedLinks.length}:count: links`;
  }

  get listMoreLabel(): string {
    const more = this.pastedLinks.length - 1;
    return more === 1
      ? $localize`:The other link in a pasted list:1 more link`
      : $localize`:Count of the other links in a pasted list:${more}:count: more links`;
  }

  get showCreatePlaylistShortcut(): boolean {
    // A playlist is made from your own files, so there is nothing to make one from while
    // someone else's library is showing.
    return !!this.mediaLibrary && this.mediaLibrary.activeLibraryTab === 1
      && !this.mediaLibrary.libraryUid;
  }

  openCreatePlaylistDialog(): void {
    this.mediaLibrary?.openCreatePlaylistDialog();
  }

  async configLoad(): Promise<void> {
    await this.loadConfig();
    if (!this.autoStartDownload) return;
    this.autoStartDownload = false;
    if (!this.postsService.isShadowReadOnly) {
      // A link from the browser extension or the bookmarklet, which can send the same link
      // twice: a video the library already has is not downloaded a second time.
      this.downloadClicked(false, null, true, false, true);
    }
    this.clearAddressedLink();
  }

  /**
   * Takes the extension's or bookmarklet's link out of the address once it is in the box. Left
   * there, every way back to Home (the player's back button, the browser's, a reload) would land
   * on it and send it again. Any other part of the address stays, and nothing is added to history.
   */
  private clearAddressedLink(): void {
    this.router.navigate([], {relativeTo: this.route, queryParams: {url: null, audioOnly: null},
      queryParamsHandling: 'merge', replaceUrl: true});
  }

  async loadConfig(): Promise<boolean> {
    // loading config
    this.fileManagerEnabled = this.postsService.config['Extra']['file_manager_enabled']
                              && (this.postsService.hasPermission('filemanager') || this.postsService.isShadowReadOnly);
    this.downloadOnlyMode = this.postsService.config['Extra']['download_only_mode'];
    this.forceAutoplay = this.postsService.config['Extra']['force_autoplay'];
    this.globalCustomArgs = this.postsService.config['Downloader']['custom_args'];
    this.youtubeSearchEnabled = !!(this.postsService.config['API'] && this.postsService.config['API']['use_youtube_API'] &&
        this.postsService.config['API']['youtube_API_key']);
    this.youtubeAPIKey = this.youtubeSearchEnabled ? this.postsService.config['API']['youtube_API_key'] : null;
    this.youtubeSearch.initializeAPI(this.youtubeAPIKey);
    this.searchChangedSubject.next('');
    if (this.inputMode === 'search' && this.youtubeSearchEnabled) this.searchChangedSubject.next(this.searchQuery.trim());
    this.sponsorBlockDownloadsEnabled = !!(this.postsService.config['API'] && this.postsService.config['API']['use_sponsorblock_API']);
    this.allowQualitySelect = this.postsService.config['Extra']['allow_quality_select'];
    // Advanced download mode is always available; access is governed by the per-user
    // permission alone, not by a global on/off setting.
    this.allowAdvancedDownload = this.postsService.hasPermission('advanced_download');
    this.useDefaultDownloadingAgent = this.postsService.config['Advanced']['use_default_downloading_agent'];
    this.customDownloadingAgent = this.postsService.config['Advanced']['custom_downloading_agent'];

    // set final cache items

    localStorage.setItem('cached_filemanager_enabled', this.fileManagerEnabled.toString());
    this.cachedFileManagerEnabled = this.fileManagerEnabled;

    this.advancedMode = this.allowAdvancedDownload && localStorage.getItem('advancedMode') === 'true';

    // Advanced options only exist while advanced mode is open. Restoring them otherwise
    // would leave hidden options silently applied to every download.
    if (this.isAdvancedModeActive()) {
      if (localStorage.getItem('customArgsEnabled') !== null) {
        this.customArgsEnabled = localStorage.getItem('customArgsEnabled') === 'true';
      }

      if (localStorage.getItem('customOutputEnabled') !== null) {
        this.customOutputEnabled = localStorage.getItem('customOutputEnabled') === 'true';
      }

      if (localStorage.getItem('replaceArgs') !== null) {
        this.replaceArgs = localStorage.getItem('replaceArgs') === 'true';
      }

      if (localStorage.getItem('youtubeAuthEnabled') !== null) {
        this.youtubeAuthEnabled = localStorage.getItem('youtubeAuthEnabled') === 'true';
      }

      // set advanced inputs
      const customArgs = localStorage.getItem('customArgs');
      const customOutput = localStorage.getItem('customOutput');
      const youtubeUsername = localStorage.getItem('youtubeUsername');

      if (customArgs && customArgs !== 'null') { this.customArgs = customArgs }
      if (customOutput && customOutput !== 'null') { this.customOutput = customOutput }
      if (youtubeUsername && youtubeUsername !== 'null') { this.youtubeUsername = youtubeUsername }

      this.getSimulatedOutput();
    }

    // get downloads routine
    if (this.interval_id) { clearInterval(this.interval_id) }
    this.interval_id = setInterval(() => {
      if (this.current_download) {
        this.getCurrentDownload();
      }
    }, 1000);

    return true;
  }

  // app initialization.
  ngOnInit(): void {
    this.attachToInput();
    if (this.postsService.initialized) {
      this.configLoad();
    } else {
      this.postsService.service_initialized
        .pipe(filter(Boolean), take(1), takeUntil(this.destroy$))
        .subscribe(() => this.configLoad());
    }

    this.postsService.config_reloaded
      .pipe(takeUntil(this.destroy$))
      .subscribe(changed => {
        if (changed) {
          this.loadConfig();
        }
      });

    this.iOS = this.platform.IOS;

    // get checkboxes
    if (localStorage.getItem('audioOnly') !== null) {
      this.audioOnly = localStorage.getItem('audioOnly') === 'true';
    }

    this.autoplay = this.forceAutoplay;
    if (!this.forceAutoplay && localStorage.getItem('autoplay') !== null) {
      this.autoplay = localStorage.getItem('autoplay') === 'true';
    }

    // check if params exist
    if (this.route.snapshot.queryParamMap.get('url')) {
      this.url = this.route.snapshot.queryParamMap.get('url');
      this.setPastedLinks(this.url);
      this.audioOnly = this.route.snapshot.queryParamMap.get('audioOnly') === 'true';

      // set auto start flag to true
      this.autoStartDownload = true;
    }

    this.argsChangedSubject
      .pipe(debounceTime(500), takeUntil(this.destroy$))
      .subscribe((should_simulate) => {
        if (should_simulate) this.getSimulatedOutput();
    });
  }

  ngOnDestroy(): void {
    if (this.interval_id) { clearInterval(this.interval_id) }
    this.destroy$.next();
    this.destroy$.complete();
  }

  // download helpers
  // A finished download refers to what it made by id alone: {uid} for a file, {id} for a
  // playlist. Neither carries a name, so the download's title names the saved copy.
  downloadHelper(container: DatabaseFile | Playlist, type: string, is_playlist = false, title = ''): void {
    this.downloadingfile = false;
    if (!this.autoplay && !this.downloadOnlyMode) {
      // do nothing
      this.reloadMediaLibrary(is_playlist);
    } else {
      // if download only mode, just download the file. no redirect
      if (this.downloadOnlyMode && !this.iOS) {
        if (is_playlist) {
          this.downloadPlaylist(container['id'], title);
        } else {
          this.downloadFileFromServer(container['uid'], title, type);
        }
        this.reloadMediaLibrary(is_playlist);
      } else {
        this.reloadMediaLibrary(is_playlist);
        sessionStorage.setItem(PLAYER_NAVIGATOR_STORAGE_KEY, this.router.url.split(';')[0]);
        const link = playerLink(container as DatabaseFile | Playlist, is_playlist);
        this.router.navigate(link.commands, {queryParams: link.queryParams});
      }
    }
  }

  /**
   * Stream plays the link in the box without downloading it. It is offered once the link's
   * formats have been looked up, which is also what says yt-dlp can play it at all, and never for
   * a playlist or a pasted list. Where looking formats up is turned off, any one link qualifies.
   */
  canStream(): boolean {
    if (this.inputMode !== 'url' || !this.url || this.listMode) return false;
    const url = this.url.trim();
    if (this.isYouTubePlaylistUrl(url) || this.isYouTubeChannelSearchPlaylistUrl(url) || isSpotifyPlaylistLink(url)) return false;
    if (!this.allowQualitySelect) return !!this.safeParseURL(url);
    const entry = this.getCachedFormatsEntry(url);
    return !!entry?.['formats'] && !entry['formats_loading'] && !entry['formats_failed'];
  }

  streamClicked(): void {
    if (!this.canStream()) return;
    const url = this.sanitizeYouTubeWatchUrl(this.url.trim());
    const entry = this.getCachedFormatsEntry(this.url);
    openStreamPlayer(this.dialog, {
      url,
      title: entry?.['title'] ?? null,
      uploader: entry?.['uploader'] ?? null,
      thumbnail: entry?.['thumbnail'] ?? null,
      type: this.audioOnly ? FileType.AUDIO : FileType.VIDEO,
      maxHeight: this.getSelectedStreamHeight()
    });
  }

  // Play here on a search result: the result plays over the page, which keeps the results.
  playSearchResult(result: Result): void {
    if (!result?.videoUrl) return;
    openStreamPlayer(this.dialog, {
      url: result.videoUrl,
      title: result.title,
      uploader: result.channelTitle,
      thumbnail: result.thumbnailUrl,
      type: this.audioOnly ? FileType.AUDIO : FileType.VIDEO
    });
  }

  // The picked quality as a height to stream at, or null for the server's default.
  private getSelectedStreamHeight(): number | null {
    const selected = this.selectedQuality;
    const height = typeof selected === 'string' ? parseInt(selected, 10)
      : (selected && typeof selected === 'object' ? Number(selected['height']) : NaN);
    return Number.isFinite(height) && height > 0 ? height : null;
  }

  // secondary download menu actions beyond the always-available audio toggle
  hasAdditionalDownloadMenuActions(): boolean {
    return this.sponsorBlockDownloadsEnabled || this.hasPlaylistUrlInInput() || this.hasChannelSearchPlaylistUrlInInput();
  }

  // Advanced options apply only while the panel is open and the feature is permitted.
  // Everything that reads an advanced field goes through this so a hidden panel can
  // never contribute args to a download.
  isAdvancedModeActive(): boolean {
    return this.allowAdvancedDownload && this.advancedMode;
  }

  toggleAdvancedMode(): void {
    this.setAdvancedMode(!this.advancedMode);
  }

  closeAdvancedMode(): void {
    this.setAdvancedMode(false);
  }

  private setAdvancedMode(next_value: boolean): void {
    if (!this.allowAdvancedDownload) next_value = false;
    this.advancedMode = next_value;
    localStorage.setItem('advancedMode', next_value.toString());

    // Closing the panel clears the options rather than hiding them, so what the user
    // sees and what gets downloaded cannot drift apart.
    if (!next_value) this.resetAdvancedOptions();

    this.argsChanged();
  }

  private resetAdvancedOptions(): void {
    this.customArgsEnabled = false;
    this.customArgs = null;
    this.replaceArgs = false;
    this.customOutputEnabled = false;
    this.customOutput = null;
    this.youtubeAuthEnabled = false;
    this.youtubeUsername = null;
    this.youtubePassword = null;
    this.cropFile = false;
    this.cropFileStart = null;
    this.cropFileEnd = null;

    localStorage.setItem('customArgsEnabled', 'false');
    localStorage.setItem('replaceArgs', 'false');
    localStorage.setItem('customOutputEnabled', 'false');
    localStorage.setItem('youtubeAuthEnabled', 'false');
  }

  // Single source of truth for the advanced values a download should use. Shared by the
  // real download and the simulated command so the preview cannot disagree with reality.
  getAdvancedDownloadOptions(): {
    customArgs: string,
    additionalArgs: string,
    customOutput: string,
    youtubeUsername: string,
    youtubePassword: string,
    cropFileSettings: {cropFileStart: number, cropFileEnd: number}
  } {
    if (!this.isAdvancedModeActive()) {
      return {
        customArgs: null,
        additionalArgs: null,
        customOutput: null,
        youtubeUsername: null,
        youtubePassword: null,
        cropFileSettings: null
      };
    }

    return {
      customArgs: (this.customArgsEnabled && this.replaceArgs ? this.customArgs : null),
      additionalArgs: (this.customArgsEnabled && !this.replaceArgs ? this.customArgs : null),
      customOutput: (this.customOutputEnabled ? this.customOutput : null),
      youtubeUsername: (this.youtubeAuthEnabled && this.youtubeUsername ? this.youtubeUsername : null),
      youtubePassword: (this.youtubeAuthEnabled && this.youtubePassword ? this.youtubePassword : null),
      cropFileSettings: (this.cropFile ? {cropFileStart: this.cropFileStart, cropFileEnd: this.cropFileEnd} : null)
    };
  }

  hasPlaylistUrlInInput(): boolean {
    return this.getPlaylistDownloadUrl(this.url || '') !== null;
  }

  hasChannelSearchPlaylistUrlInInput(): boolean {
    return this.getYouTubeChannelSearchPlaylistRequest(this.url || '') !== null;
  }

  // A video's link that names a playlist too. The playlist is synced, unless it is a Mix, which
  // changes each time it is opened and is downloaded once instead.
  downloadPlaylistClicked(): void {
    const playlist_url = this.getPlaylistDownloadUrl(this.url || '');
    if (!playlist_url) {
      this.downloadClicked();
      return;
    }
    if (isSyncableYouTubePlaylist(playlist_url)) {
      this.syncPlaylist('youtube', playlist_url, this.url.trim());
      return;
    }
    this.downloadClicked(false, playlist_url, false);
  }

  downloadChannelSearchPlaylistClicked(): void {
    const channel_search_request = this.getYouTubeChannelSearchPlaylistRequest(this.url || '');
    if (!channel_search_request) {
      this.downloadClicked();
      return;
    }
    this.downloadClicked(false, channel_search_request.url, false, true);
  }

  downloadClicked(disableSponsorBlock = false, urlOverride: string | null = null, sanitizeSingleWatchUrl = true, channelSearchPlaylist = false,
    skipDuplicates = false): void {
    if (this.inputMode === 'search' && urlOverride === null) return;
    if (this.pastedLinks.length > 0 && urlOverride === null) {
      this.downloadPastedLinks();
      return;
    }
    if (urlOverride === null && this.isSpotifyPlaylistInInput()) {
      this.syncPlaylist('spotify', this.url.trim());
      return;
    }
    if (urlOverride === null && this.isYouTubePlaylistInInput()) {
      this.syncPlaylist('youtube', this.url.trim());
      return;
    }
    // More than one link is a list, so this is one link.
    let effective_url = (typeof urlOverride === 'string' ? urlOverride : (this.url || '')).trim();

    // Sanitize single YouTube watch URLs (keep only v=...)
    if (sanitizeSingleWatchUrl) {
      const sanitized = this.sanitizeYouTubeWatchUrl(effective_url);
      if (sanitized && sanitized !== effective_url) {
        effective_url = sanitized;
        if (urlOverride === null) {
          this.url = sanitized;
        }
      }
    }

    if (!this.ValidURL(effective_url)) {
      this.urlError = true;
      return;
    }

    this.urlError = false;

    // get common args
    const {customArgs, additionalArgs, customOutput, youtubeUsername, youtubePassword, cropFileSettings}
      = this.getAdvancedDownloadOptions();

    // set advanced inputs
    if (this.isAdvancedModeActive()) {
      if (customArgs) {
        localStorage.setItem('customArgs', customArgs);
      }
      if (customOutput) {
        localStorage.setItem('customOutput', customOutput);
      }
      if (youtubeUsername) {
        localStorage.setItem('youtubeUsername', youtubeUsername);
      }
    }

    const type = this.audioOnly ? 'audio' : 'video';

    const customQualityConfiguration = type === 'audio' ? this.getSelectedAudioFormat() : this.getSelectedVideoFormat();
    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    const selectedSubtitleLanguage = this.audioOnly ? null : this.getSelectedSubtitleLanguage();
    const selectedSubtitleType = this.audioOnly ? null : this.getSelectedSubtitleType();

    const selected_quality = this.selectedQuality;
    const selected_audio_language = selectedAudioLanguage;
    const selected_subtitle_language = selectedSubtitleLanguage;
    const selected_subtitle_type = selectedSubtitleType;
    this.selectedQuality = '';
    this.selectedAudioLanguage = '';
    this.selectedSubtitleLanguage = '';
    this.selectedSubtitleSource = '';
    this.downloadingfile = true;

    this.postsService.downloadFile(effective_url, type as FileType, (customQualityConfiguration || selected_quality === '' || typeof selected_quality !== 'string' ? null : selected_quality),
      customQualityConfiguration, customArgs, additionalArgs, customOutput, youtubeUsername, youtubePassword, cropFileSettings, disableSponsorBlock, channelSearchPlaylist, selected_audio_language, selected_subtitle_language, selected_subtitle_type, skipDuplicates).subscribe(res => {
        const queued_downloads = Array.isArray(res['downloads']) && res['downloads'].length > 0
          ? res['downloads']
          : (res['download'] ? [res['download']] : []);
        if (queued_downloads.length === 0) {
          this.downloadingfile = false;
          this.current_download = null;
          this.postsService.openSnackBar($localize`Download failed!`, 'OK.');
          return;
        }

        for (const queued_download of queued_downloads) {
          if (!queued_download || !queued_download.uid) continue;
          const existing_download = this.getDownloadByUID(queued_download.uid);
          if (existing_download) {
            Object.assign(existing_download, queued_download);
          } else {
            this.downloads.push(queued_download);
          }
          if (!this.download_uids.includes(queued_download.uid)) {
            this.download_uids.push(queued_download.uid);
          }
        }
        if (!this.current_download) this.setNextCurrentDownload();
    }, () => { // can't access server
      this.downloadingfile = false;
      this.current_download = null;
      this.postsService.openSnackBar($localize`Download failed!`, 'OK.');
    });

    if (!this.autoplay) {
      const download_queued_message = $localize`Download for ${effective_url}:url: has been queued!`;
      this.postsService.openSnackBar(download_queued_message);
      this.url = '';
      this.downloadingfile = false;
    }
  }

  /**
   * A Spotify playlist in the box. yt-dlp cannot download one, so it is synced instead: the server
   * looks each track up on YouTube and keeps a library playlist in step with it. Download asks
   * first whether its tracks come as audio or video.
   */
  isSpotifyPlaylistInInput(): boolean {
    return this.inputMode === 'url' && !this.listMode && isSpotifyPlaylistLink(this.url || '');
  }

  /**
   * A link to a YouTube playlist itself, rather than to a video in one. It is synced like a
   * Spotify playlist, its videos downloaded as they are: Download asks first whether they come as
   * audio or video. A Mix changes each time it is opened, so it is downloaded once as before.
   */
  isYouTubePlaylistInInput(): boolean {
    if (this.inputMode !== 'url' || this.listMode) return false;
    const url = (this.url || '').trim();
    return this.isYouTubePlaylistUrl(url) && isSyncableYouTubePlaylist(url);
  }

  // Either kind of playlist that Download syncs, which has no formats or download options.
  isSyncedPlaylistInInput(): boolean {
    return this.isSpotifyPlaylistInInput() || this.isYouTubePlaylistInInput();
  }

  // typed_url is what was in the box, cleared once the sync has started.
  private syncPlaylist(source: PlaylistSyncSource, url: string, typed_url = url): void {
    openPlaylistSyncDialog(this.dialog, {source, url, preferredType: this.audioOnly ? FileType.AUDIO : FileType.VIDEO})
      .afterClosed().subscribe(res => {
        if (!res?.success) return;
        const name = res.playlist?.name || res.sync?.name || '';
        let message: string;
        if (res.already_running) {
          message = $localize`${name}:playlist name: is syncing already.`;
        } else if (source === 'youtube') {
          message = $localize`Syncing ${name}:playlist name:. Its videos show up in Downloads as they are queued.`;
        } else {
          message = $localize`Syncing ${name}:playlist name:. Its tracks show up in Downloads as they are found.`;
        }
        this.postsService.openSnackBar(message);
        if (this.url.trim() === typed_url) this.url = '';
      });
  }

  /**
   * The whole list at the default settings, as audio if Only Audio is on, sent LIST_REQUEST_SIZE
   * links at a time. Anything already queued or downloaded comes back counted as a duplicate
   * instead of being queued again, so sending a list twice, or again after a failure, is harmless.
   */
  private downloadPastedLinks(): void {
    const links = this.pastedLinks;
    const type = (this.audioOnly ? 'audio' : 'video') as FileType;
    const requests: string[][] = [];
    for (let i = 0; i < links.length; i += LIST_REQUEST_SIZE) {
      requests.push(links.slice(i, i + LIST_REQUEST_SIZE));
    }

    this.downloadingfile = true;
    from(requests).pipe(
      concatMap(request => this.postsService.downloadFiles(request, type)),
      reduce((totals, res) => ({
        queued: totals.queued + res.queued_count,
        duplicates: totals.duplicates + res.duplicate_count
      }), {queued: 0, duplicates: this.pastedRepeatCount})
    ).subscribe({
      next: ({queued, duplicates}) => {
        this.downloadingfile = false;
        // Unless the box was given something else meanwhile, the list is done with.
        if (this.pastedLinks === links) {
          this.url = '';
          this.pastedLinks = [];
          this.pastedRepeatCount = 0;
        }
        this.postsService.openSnackBar(this.getListQueuedMessage(queued, duplicates));
      },
      error: () => {
        this.downloadingfile = false;
        this.postsService.openSnackBar($localize`Download failed!`, 'OK.');
      }
    });
  }

  private getListQueuedMessage(queued: number, duplicates: number): string {
    const queued_text = queued === 0 ? $localize`Nothing new to download`
      : queued === 1 ? $localize`1 download queued`
      : $localize`${queued}:count: downloads queued`;
    if (duplicates === 0) return queued_text;

    const skipped_text = duplicates === 1 ? $localize`1 duplicate skipped` : $localize`${duplicates}:count: duplicates skipped`;
    return `${queued_text}, ${skipped_text}`;
  }

  // More than one link is a list, and so is a link with a line of something else, such as its
  // title, which the link alone is downloaded for.
  private setPastedLinks(text: string): void {
    const links = this.findLinks(text);
    const line_count = text.split('\n').filter(line => line.trim() !== '').length;
    if (links.length === 0 || (links.length === 1 && line_count < 2)) {
      this.pastedLinks = [];
      this.pastedRepeatCount = 0;
      return;
    }

    this.pastedLinks = [...new Set(links)];
    this.pastedRepeatCount = links.length - this.pastedLinks.length;
  }

  /**
   * Every link in some text, in the form a single download would send it, so one video linked two
   * ways is the same link: anything from http(s):// or www. to the next space, and a watch link
   * written without either. A list copied out of a chat or a document works as well as one link
   * per line.
   */
  private findLinks(text: string): string[] {
    const links: string[] = [];
    for (const word of text.split(/\s+/)) {
      const start = word.search(LINK_START);
      const candidate = word.slice(Math.max(start, 0)).replace(LINK_TRAILING_PUNCTUATION, '');
      if (!candidate) continue;

      if (start !== -1) {
        links.push(this.sanitizeYouTubeWatchUrl(/^www\./i.test(candidate) ? `https://${candidate}` : candidate));
        continue;
      }
      const watch_link = this.sanitizeYouTubeWatchUrl(candidate);
      if (watch_link !== candidate) links.push(watch_link);
    }
    return links;
  }

  // The box is read-only while it holds a list, so a paste adds to the list instead. Anything else
  // is the box's own paste.
  addPastedText(event: ClipboardEvent): void {
    if (!this.listMode) return;
    event.preventDefault();
    const text = event.clipboardData?.getData('text') ?? '';
    if (text.trim()) this.inputChanged(`${this.url}\n${text}`);
  }

  getSelectedAudioFormat(): string {
    const cachedFormats = this.cachedAvailableFormats[this.url] && this.cachedAvailableFormats[this.url]['formats'];
    if (!cachedFormats) return null;

    if (typeof this.selectedQuality === 'string') {
      return this.getDefaultAudioFormatForSelection();
    }

    const selectedAudioFormat = this.getPreferredAudioFormatForSelection(this.selectedQuality);
    return selectedAudioFormat ? selectedAudioFormat['format_id'] : null;
  }

  getSelectedVideoFormat(): string {
    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    const cachedFormats = this.cachedAvailableFormats[this.url] && this.cachedAvailableFormats[this.url]['formats'];
    if (!cachedFormats) return null;

    if (typeof this.selectedQuality === 'string') {
      return this.getDefaultVideoFormatForSelection();
    }

    if (!this.selectedQuality) return null;

    const preferredVideoFormat = this.getPreferredVideoFormatForSelection(this.selectedQuality);
    if (selectedAudioLanguage && preferredVideoFormat?.['language'] === selectedAudioLanguage && preferredVideoFormat?.['acodec'] && preferredVideoFormat['acodec'] !== 'none') {
      return preferredVideoFormat['format_id'];
    }

    let selected_video_format = preferredVideoFormat?.['format_id'] || this.selectedQuality['format_id'];
    const mergeAudioFormat = this.getPreferredMergeAudioFormatForSelection();

    if (selectedAudioLanguage && mergeAudioFormat?.['format_id']) {
      selected_video_format = preferredVideoFormat?.['video_only_format_id'] || this.selectedQuality['video_only_format_id'] || selected_video_format;
      return `${selected_video_format}+${mergeAudioFormat['format_id']}`;
    }

    // add in audio format if necessary
    const audio_missing = !preferredVideoFormat?.['acodec'] || preferredVideoFormat['acodec'] === 'none';
    if (audio_missing && mergeAudioFormat?.['format_id']) selected_video_format += `+${mergeAudioFormat['format_id']}`;
    return selected_video_format;
  }

  private getDefaultAudioFormatForSelection(): string | null {
    const cachedFormats = this.getCurrentCachedFormats();
    if (!cachedFormats) return null;

    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    if (!selectedAudioLanguage) return null;

    const selectedAudioFormat = cachedFormats['best_audio_formats_by_language']?.[selectedAudioLanguage]
      || cachedFormats['best_muxed_formats_by_language']?.[selectedAudioLanguage];

    return selectedAudioFormat?.['format_id'] || null;
  }

  private getDefaultVideoFormatForSelection(): string | null {
    const cachedFormats = this.getCurrentCachedFormats();
    if (!cachedFormats) return null;

    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    if (!selectedAudioLanguage) return null;

    const preferredMuxedFormat = cachedFormats['best_muxed_formats_by_language']?.[selectedAudioLanguage];
    if (preferredMuxedFormat?.['format_id']) {
      return preferredMuxedFormat['format_id'];
    }

    const highestQualityVideo = Array.isArray(cachedFormats['video']) ? cachedFormats['video'][0] : null;
    const mergeAudioFormat = cachedFormats['best_merge_audio_formats_by_language']?.[selectedAudioLanguage];
    const videoFormatId = highestQualityVideo?.['video_only_format_id'] || highestQualityVideo?.['format_id'] || null;

    if (videoFormatId && mergeAudioFormat?.['format_id']) {
      return `${videoFormatId}+${mergeAudioFormat['format_id']}`;
    }

    return null;
  }

  getDownloadByUID(uid: string): Download {
    const index = this.downloads.findIndex(download => download.uid === uid);
    if (index !== -1) {
      return this.downloads[index];
    } else {
      return null;
    }
  }

  removeDownloadFromCurrentDownloads(download_to_remove: Download): boolean {
    if (!download_to_remove || !download_to_remove.uid) return false;
    if (this.current_download && this.current_download.uid === download_to_remove.uid) {
      this.current_download = null;
    }
    this.download_uids = this.download_uids.filter(uid => uid !== download_to_remove.uid);
    const index = this.downloads.findIndex(download => download.uid === download_to_remove.uid);
    if (index !== -1) {
      this.downloads.splice(index, 1);
      this.setNextCurrentDownload();
      return true;
    } else {
      this.setNextCurrentDownload();
      return false;
    }
  }

  downloadFileFromServer(file_uid: string, name: string, type: string): void {
    const ext = type === 'audio' ? 'mp3' : 'mp4'
    this.postsService.downloadFileFromServer(file_uid).subscribe(res => {
      const blob: Blob = res;
      saveBlob(blob, `${name || file_uid}.${ext}`);

      if (!this.fileManagerEnabled) {
        // tell server to delete the file once downloaded
        this.postsService.deleteFile(file_uid).subscribe(() => {});
      }
    });
  }

  downloadPlaylist(playlist_id: string, name: string): void {
    this.postsService.downloadPlaylistFromServer(playlist_id).subscribe(res => {
      const blob: Blob = res;
      saveBlob(blob, `${name || playlist_id}.zip`);
    });
  }

  clearInput(): void {
    this.inputChanged('');
  }

  toggleInputMode(): void {
    this.inputMode = this.inputMode === 'url' ? 'search' : 'url';
    this.searchChangedSubject.next(this.inputMode === 'search' && this.youtubeSearchEnabled ? this.searchQuery.trim() : '');
    this.urlInput.nativeElement.focus();
  }

  submitSearch(event: Event): void {
    event.preventDefault();
    // API results already follow the input; without a key, Enter is what runs the search.
    if (!this.youtubeSearchEnabled) this.searchChangedSubject.next(this.searchQuery.trim());
  }

  dismissSearch(): void {
    this.searchChangedSubject.next('');
    this.urlInput.nativeElement.focus();
  }

  useURL(url: string): void {
    this.inputMode = 'url';
    this.searchChangedSubject.next('');
    this.inputChanged(url);
    this.urlInput.nativeElement.focus();
  }

  inputChanged(new_val: string): void {
    if (this.inputMode === 'search') {
      const query = new_val.trim();
      const query_changed = query !== this.searchQuery.trim();
      this.searchQuery = new_val;
      // Without an API key each search starts yt-dlp on the server, so edits wait for Enter;
      // emptying the box still clears.
      if (query_changed && (this.youtubeSearchEnabled || !query)) this.searchChangedSubject.next(query);
      return;
    }

    this.url = new_val;
    this.selectedQuality = '';
    this.selectedAudioLanguage = '';
    this.selectedSubtitleLanguage = '';
    this.selectedSubtitleSource = '';
    this.setPastedLinks(new_val || '');
    if (this.pastedLinks.length > 0) return;
    if (new_val === '' || !new_val) {
      this.results_showing = false;
    } else {
      if (this.ValidURL(new_val)) {
        this.results_showing = false;
      }
    }
  }

  // checks if url is a valid URL
  ValidURL(str: string): boolean {
    // tslint:disable-next-line: max-line-length
    const strRegex = /((([A-Za-z]{3,9}:(?:\/\/)?)(?:[-;:&=\+\$,\w]+@)?[A-Za-z0-9.-]+|(?:www.|[-;:&=\+\$,\w]+@)[A-Za-z0-9.-]+)((?:\/[\+~%\/.\w-_]*)?\??(?:[-\+=&;%@.\w_]*)#?(?:[\w]*))?)/;
    const re = new RegExp(strRegex);
    const valid = re.test(str);

    if (!valid) { return false; }

    // tslint:disable-next-line: max-line-length
    const youtubeStrRegex = /(?:http(?:s)?:\/\/)?(?:www\.)?(?:youtu\.be\/|youtube\.com\/(?:(?:watch)?\?(?:.*&)?v(?:i)?=|(?:embed|v|vi|user)\/))([^\?&\"'<> #]+)/;
    const reYT = new RegExp(youtubeStrRegex);
    const ytValid = true;
    if (valid && ytValid && Date.now() - this.last_url_check > 1000) {
      if (str !== this.last_valid_url && this.allowQualitySelect) {
        // get info
        this.getURLInfo(str);
        this.argsChanged();
      }
      this.last_valid_url = str;
    }
    return valid;
  }

  getURLInfo(url: string): void {
    if (!this.cachedAvailableFormats[url]) {
      this.cachedAvailableFormats[url] = Object.create(null);
    }
    const probe_url = this.sanitizeSingleVideoProbeUrl(url);
    // If URL resolves to a playlist-like feed, skip per-file format probing. A Spotify playlist
    // has no formats either: Download asks how to sync it.
    if (this.isYouTubePlaylistUrl(probe_url) || this.isYouTubeChannelSearchPlaylistUrl(probe_url) || isSpotifyPlaylistLink(probe_url)) {
      // make it think that formats errored so that users have options
      this.cachedAvailableFormats[url]['formats_loading'] = false;
      this.cachedAvailableFormats[url]['formats_failed'] = true;
      return;
    }
    if (!(this.cachedAvailableFormats[url] && this.cachedAvailableFormats[url]['formats'])) {
      this.cachedAvailableFormats[url]['formats_loading'] = true;
      this.postsService.getFileFormats(probe_url).subscribe(res => {
        this.cachedAvailableFormats[url]['formats_loading'] = false;
        const infos = res['result'];
        if (!infos || !infos.formats) {
          this.errorFormats(url);
          return;
        }
        this.cachedAvailableFormats[url]['formats'] = this.getAudioAndVideoFormats(infos.formats, infos);
        // For the stream player to show while it looks the link up again.
        for (const field of ['title', 'uploader', 'thumbnail']) {
          this.cachedAvailableFormats[url][field] = typeof infos[field] === 'string' ? infos[field] : null;
        }
      }, () => {
        this.errorFormats(url);
      });
    }
  }

  private safeParseURL(raw: string): URL | null {
    try {
      const hasScheme = /^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//.test(raw);
      return new URL(hasScheme ? raw : `https://${raw}`);
    } catch {
      return null;
    }
  }

  private getPlaylistDownloadUrl(raw: string): string | null {
    const playlist_id = this.getYouTubePlaylistId((raw || '').trim());
    if (!playlist_id) return null;
    return `https://www.youtube.com/playlist?list=${encodeURIComponent(playlist_id)}`;
  }

  private getYouTubeChannelSearchPlaylistRequest(raw: string): { url: string } | null {
    const parsed_url = this.safeParseURL((raw || '').trim());
    if (!parsed_url) return null;

    const host = parsed_url.hostname.replace(/^www\./, '').toLowerCase();
    const is_youtube_host = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com';
    if (!is_youtube_host) return null;

    const query = parsed_url.searchParams.get('query')?.trim();
    if (!query) return null;

    const path_segments = parsed_url.pathname.split('/').filter(Boolean);
    if (path_segments.length < 2 || path_segments[path_segments.length - 1] !== 'search') return null;

    const channel_segment = path_segments[path_segments.length - 2];
    const parent_segment = path_segments.length > 2 ? path_segments[path_segments.length - 3] : '';
    const is_channel_search_path = channel_segment.startsWith('@') || ['channel', 'c', 'user'].includes(parent_segment);
    if (!is_channel_search_path) return null;

    return { url: parsed_url.toString() };
  }

  private getYouTubePlaylistId(raw: string): string | null {
    const parsed_url = this.safeParseURL(raw);
    if (!parsed_url) return null;
    const host = parsed_url.hostname.replace(/^www\./, '').toLowerCase();
    const is_youtube_host = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be';
    if (!is_youtube_host) return null;
    const playlist_id = parsed_url.searchParams.get('list');
    return playlist_id || null;
  }

  // If this is a YouTube watch URL (or youtu.be), return a canonical single-video URL with ONLY v=
  // Otherwise return the input unchanged.
  private sanitizeYouTubeWatchUrl(raw: string): string {
    const u = this.safeParseURL(raw);
    if (!u) return raw;

    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const isYouTubeHost = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be';
    if (!isYouTubeHost) return raw;

    let videoId: string;

    if (host === 'youtu.be') {
      videoId = u.pathname.replace(/^\/+/, '').split('/')[0] || '';
    } else {
      videoId = u.searchParams.get('v') || '';

      // Support common alternate URL shapes
      if (!videoId && u.pathname.startsWith('/shorts/')) {
        const parts = u.pathname.split('/').filter(Boolean);
        videoId = parts[1] || '';
      }
      if (!videoId) {
        const parts = u.pathname.split('/').filter(Boolean);
        if ((parts[0] === 'embed' || parts[0] === 'v' || parts[0] === 'vi') && parts[1]) {
          videoId = parts[1];
        }
      }
    }

    if (!videoId) return raw;
    return `https://www.youtube.com/watch?v=${videoId}`;
  }

  private sanitizeSingleVideoProbeUrl(raw: string): string {
    const parsed_url = this.safeParseURL(raw);
    if (!parsed_url) return raw;

    if (parsed_url.searchParams.has('v')) {
      return this.sanitizeYouTubeWatchUrl(raw);
    }

    return raw;
  }

  // Detect actual playlist pages / pure playlist links.
  // NOTE: watch?v=...&list=... is treated as a single video (we sanitize it above).
  private isYouTubePlaylistUrl(raw: string): boolean {
    const u = this.safeParseURL(raw);
    if (!u) {
      return raw.includes('youtube.com/playlist') || raw.includes('/playlist?');
    }

    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const isYouTubeHost = host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com';
    if (!isYouTubeHost) return false;

    const sp = u.searchParams;

    // https://www.youtube.com/playlist?list=...
    if (u.pathname.startsWith('/playlist') && sp.has('list')) return true;

    // Any URL with list= but no v= is effectively a playlist request
    if (sp.has('list') && !sp.has('v')) return true;

    return false;
  }

  private isYouTubeChannelSearchPlaylistUrl(raw: string): boolean {
    return this.getYouTubeChannelSearchPlaylistRequest(raw) !== null;
  }


  getSimulatedOutput(): void {
    if (this.pastedLinks.length > 0) return;

    // shares getAdvancedDownloadOptions() with downloadClicked() so the previewed command
    // always matches what an actual download would run
    const {customArgs, additionalArgs, customOutput, youtubeUsername, youtubePassword, cropFileSettings}
      = this.getAdvancedDownloadOptions();

    const type = this.audioOnly ? 'audio' : 'video';

    const customQualityConfiguration = type === 'audio' ? this.getSelectedAudioFormat() : this.getSelectedVideoFormat();
    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    const selectedSubtitleLanguage = this.audioOnly ? null : this.getSelectedSubtitleLanguage();
    const selectedSubtitleType = this.audioOnly ? null : this.getSelectedSubtitleType();

    this.postsService.generateArgs(this.url, type as FileType, (customQualityConfiguration || this.selectedQuality === '' || typeof this.selectedQuality !== 'string' ? null : this.selectedQuality),
      customQualityConfiguration, customArgs, additionalArgs, customOutput, youtubeUsername, youtubePassword, cropFileSettings, false, selectedAudioLanguage, selectedSubtitleLanguage, selectedSubtitleType).subscribe(res => {
        const simulated_args = res['args'];
        if (simulated_args) {
          // hide password if needed
          const passwordIndex = simulated_args.indexOf('--password');
          if (passwordIndex !== -1 && passwordIndex !== simulated_args.length - 1) {
            simulated_args[passwordIndex + 1] = simulated_args[passwordIndex + 1].replace(/./g, '*');
          }
          const downloader = this.getEffectiveDownloaderForCurrentSelection(selectedAudioLanguage, selectedSubtitleLanguage);
          this.simulatedOutput = `${downloader} ${this.url} ${simulated_args.join(' ')}`;
        }
    });
  }

  errorFormats(url: string): void {
    this.cachedAvailableFormats[url]['formats_loading'] = false;
    this.cachedAvailableFormats[url]['formats_failed'] = true;
    console.error('Could not load formats for url ' + url);
  }

  attachToInput(): void {
    this.searchChangedSubject
      .pipe(
        // Cancel immediately on edits or mode changes, including during the debounce.
        switchMap(query => {
          this.results = [];
          this.searchFailed = false;
          this.results_showing = this.inputMode === 'search' && query.length > 1;
          this.results_loading = this.results_showing;
          if (!this.results_showing) return EMPTY;

          const results$: Observable<Result[]> = this.youtubeSearchEnabled
            ? timer(250).pipe(switchMap(() => this.youtubeSearch.search(query)))
            : this.postsService.searchVideos(query).pipe(map(response => response.results.map(result => new Result(result))));
          return results$.pipe(
            catchError(() => {
              this.searchFailed = true;
              return of([] as Result[]);
            })
          );
        }),
        takeUntil(this.destroy$)
      )
      .subscribe(results => {
        this.results_loading = false;
        this.results = results;
      });
  }

  argsChanged(): void {
    this.argsChangedSubject.next(true);
  }

  private setAudioOnly(next_value: boolean): void {
    this.audioOnly = next_value;
    this.selectedQuality = '';
    this.selectedSubtitleLanguage = '';
    this.selectedSubtitleSource = '';
    localStorage.setItem('audioOnly', next_value.toString());
    this.argsChanged();
  }

  toggleAudioOnlyFromMenu(): void {
    this.setAudioOnly(!this.audioOnly);
  }

  toggleAutoplayFromMenu(): void {
    this.autoplay = !this.autoplay;
    localStorage.setItem('autoplay', this.autoplay.toString());
  }

  onSelectedSubtitleLanguageChanged(new_value: string): void {
    this.selectedSubtitleLanguage = typeof new_value === 'string' ? new_value : '';
    if (this.selectedSubtitleLanguage === '') {
      this.selectedSubtitleSource = '';
      this.argsChanged();
      return;
    }

    const selected_subtitle_option = this.getAvailableSubtitleLanguages()
      .find(option => option.value === this.selectedSubtitleLanguage);
    this.selectedSubtitleSource = selected_subtitle_option?.source || '';
    this.argsChanged();
  }

  autoplayChanged(new_val): void {
    localStorage.setItem('autoplay', new_val.checked.toString());
  }

  customArgsEnabledChanged(new_val): void {
    localStorage.setItem('customArgsEnabled', new_val.checked.toString());
    this.argsChanged();
  }

  replaceArgsChanged(new_val): void {
    localStorage.setItem('replaceArgs', new_val.checked.toString());
    this.argsChanged();
  }

  customOutputEnabledChanged(new_val): void {
    localStorage.setItem('customOutputEnabled', new_val.checked.toString());
    this.argsChanged();
  }

  youtubeAuthEnabledChanged(new_val): void {
    localStorage.setItem('youtubeAuthEnabled', new_val.checked.toString());
    this.argsChanged();
  }

  getAvailableAudioLanguages(): Array<{value: string, label: string}> {
    const cachedFormats = this.getCurrentCachedFormats();
    return cachedFormats?.['audio_languages'] || [];
  }

  getAvailableSubtitleLanguages(): Array<{value: string, label: string, source: string, hasManual: boolean, hasAutomatic: boolean}> {
    const cachedFormats = this.getCurrentCachedFormats();
    return cachedFormats?.['subtitle_languages'] || [];
  }

  get formatsLoading(): boolean {
    return !!this.url && !!this.getCachedFormatsEntry(this.url)?.['formats_loading'];
  }

  /**
   * Best, then what the link was found to offer with the size each would download at. When
   * looking the link up failed, the usual resolutions stand in, so a quality can still be asked for.
   */
  get qualityPickerOptions(): PickerOption[] {
    const options: PickerOption[] = [{ value: '', label: this.bestQualityLabel }];
    const cached_formats = this.url ? this.cachedAvailableFormats?.[this.url] : null;
    const type = this.audioOnly ? 'audio' : 'video';
    if (cached_formats?.formats && !cached_formats.formats_failed) {
      for (const format of cached_formats.formats[type] ?? []) {
        options.push({ value: format, label: format.key, detail: format.expected_filesize ? this.humanFileSize(format.expected_filesize) : null });
      }
    } else if (cached_formats?.formats_failed) {
      for (const quality of this.qualityOptions[type]) {
        options.push({ value: quality.value, label: quality.label });
      }
    }
    return options;
  }

  get audioLanguagePickerOptions(): PickerOption[] {
    return [{ value: '', label: this.defaultAudioLanguageLabel }]
      .concat(this.getAvailableAudioLanguages().map(language => ({ value: language.value, label: language.label })));
  }

  get subtitleLanguagePickerOptions(): PickerOption[] {
    return [{ value: '', label: this.defaultSubtitleLanguageLabel }]
      .concat(this.getAvailableSubtitleLanguages().map(language => ({ value: language.value, label: language.label })));
  }

  canSelectAudioLanguage(): boolean {
    if (!this.url) return false;
    if (this.getCachedFormatsEntry(this.url)?.['formats_loading']) return false;
    return this.getAvailableAudioLanguages().length > 0;
  }

  canSelectSubtitleLanguage(): boolean {
    if (this.audioOnly || !this.url) return false;
    if (this.getCachedFormatsEntry(this.url)?.['formats_loading']) return false;
    return this.getAvailableSubtitleLanguages().length > 0;
  }

  private getSelectedAudioLanguage(): string | null {
    return typeof this.selectedAudioLanguage === 'string' && this.selectedAudioLanguage !== ''
      ? this.selectedAudioLanguage
      : null;
  }

  private getSelectedSubtitleLanguage(): string | null {
    return typeof this.selectedSubtitleLanguage === 'string' && this.selectedSubtitleLanguage !== ''
      ? this.selectedSubtitleLanguage
      : null;
  }

  private getSelectedSubtitleType(): string | null {
    const selectedSubtitleLanguage = this.getSelectedSubtitleLanguage();
    if (!selectedSubtitleLanguage) return null;
    if (this.selectedSubtitleSource === 'manual' || this.selectedSubtitleSource === 'automatic') {
      return this.selectedSubtitleSource;
    }
    const selectedSubtitleOption = this.getAvailableSubtitleLanguages()
      .find(option => option.value === selectedSubtitleLanguage);
    return selectedSubtitleOption?.source || null;
  }

  private getEffectiveDownloaderForCurrentSelection(selectedAudioLanguage: string | null = null, selectedSubtitleLanguage: string | null = null): string {
    return (selectedAudioLanguage || selectedSubtitleLanguage) ? 'yt-dlp' : (this.postsService.config?.Advanced?.default_downloader || 'yt-dlp');
  }

  private getCachedFormatsEntry(url: string): any {
    if (!url) return null;

    if (this.cachedAvailableFormats[url]) {
      return this.cachedAvailableFormats[url];
    }

    const sanitized_url = this.sanitizeSingleVideoProbeUrl(url);
    if (sanitized_url && sanitized_url !== url && this.cachedAvailableFormats[sanitized_url]) {
      return this.cachedAvailableFormats[sanitized_url];
    }

    if (!sanitized_url) return null;

    for (const [cached_url, cached_entry] of Object.entries(this.cachedAvailableFormats)) {
      if (!cached_entry) continue;
      if (this.sanitizeSingleVideoProbeUrl(cached_url) === sanitized_url) {
        return cached_entry;
      }
    }

    return null;
  }

  private getCurrentCachedFormats(): any {
    const cachedFormatsEntry = this.getCachedFormatsEntry(this.url);
    return cachedFormatsEntry && cachedFormatsEntry['formats']
      ? cachedFormatsEntry['formats']
      : null;
  }

  private getPreferredAudioFormatForSelection(selectedQuality: any): any {
    const cachedFormats = this.getCurrentCachedFormats();
    if (!cachedFormats || !selectedQuality) return null;

    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    const selectedKey = selectedQuality['key'];
    const audioFormatsByKey = cachedFormats['audio_formats_by_key'];
    const matchingFormats = selectedKey && audioFormatsByKey ? audioFormatsByKey[selectedKey] : null;

    if (matchingFormats) {
      if (selectedAudioLanguage && matchingFormats['by_language']?.[selectedAudioLanguage]) {
        return matchingFormats['by_language'][selectedAudioLanguage];
      }
      if (selectedAudioLanguage && cachedFormats['best_audio_formats_by_language']?.[selectedAudioLanguage]) {
        return cachedFormats['best_audio_formats_by_language'][selectedAudioLanguage];
      }
      if (selectedAudioLanguage && cachedFormats['best_muxed_formats_by_language']?.[selectedAudioLanguage]) {
        return cachedFormats['best_muxed_formats_by_language'][selectedAudioLanguage];
      }
      if (matchingFormats['default']) {
        return matchingFormats['default'];
      }
    }

    if (selectedAudioLanguage && cachedFormats['best_audio_formats_by_language']?.[selectedAudioLanguage]) {
      return cachedFormats['best_audio_formats_by_language'][selectedAudioLanguage];
    }

    if (selectedAudioLanguage && cachedFormats['best_muxed_formats_by_language']?.[selectedAudioLanguage]) {
      return cachedFormats['best_muxed_formats_by_language'][selectedAudioLanguage];
    }

    return cachedFormats['best_audio_format'] || null;
  }

  private getPreferredVideoFormatForSelection(selectedQuality: any): any {
    const cachedFormats = this.getCurrentCachedFormats();
    if (!cachedFormats || !selectedQuality) return null;

    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    const selectedKey = selectedQuality['key'];
    const videoFormatsByKey = cachedFormats['video_formats_by_key'];
    const matchingFormats = selectedKey && videoFormatsByKey ? videoFormatsByKey[selectedKey] : null;

    if (matchingFormats) {
      if (selectedAudioLanguage && matchingFormats['by_language']?.[selectedAudioLanguage]) {
        return matchingFormats['by_language'][selectedAudioLanguage];
      }
      if (matchingFormats['default']) {
        return matchingFormats['default'];
      }
    }

    return selectedQuality;
  }

  private getPreferredMergeAudioFormatForSelection(): any {
    const cachedFormats = this.getCurrentCachedFormats();
    if (!cachedFormats) return null;

    const selectedAudioLanguage = this.getSelectedAudioLanguage();
    if (selectedAudioLanguage && cachedFormats['best_merge_audio_formats_by_language']?.[selectedAudioLanguage]) {
      return cachedFormats['best_merge_audio_formats_by_language'][selectedAudioLanguage];
    }

    return cachedFormats['best_merge_audio_format'] || null;
  }

  getAudioAndVideoFormats(formats, info = null): void {
    const audio_formats: any = {};
    const audio_formats_by_key: any = {};
    const video_formats: any = {};
    const video_formats_by_key: any = {};
    const language_options: any = {};
    const best_audio_formats_by_language: any = {};
    const best_merge_audio_formats_by_language: any = {};
    const best_muxed_formats_by_language: any = {};
    let best_audio_format = null;
    let best_merge_audio_format = null;

    for (let i = 0; i < formats.length; i++) {
      const format_obj = {type: null};

      const format = formats[i];
      const format_type = (format.vcodec === 'none') ? 'audio' : 'video';
      const language = this.getNormalizedAudioLanguage(format);

      format_obj.type = format_type;
      if (format_obj.type === 'audio' && format.abr) {
        const key = format.abr.toString() + 'K';
        format_obj['key'] = key;
        format_obj['bitrate'] = format.abr;
        format_obj['format_id'] = format.format_id;
        format_obj['ext'] = format.ext;
        format_obj['label'] = key;
        format_obj['language'] = language;
        format_obj['language_preference'] = this.getAudioLanguagePreference(format);
        format_obj['expected_filesize'] = format.filesize ? format.filesize : (format.filesize_approx || null);

        if (language) {
          language_options[language] = {
            value: language,
            label: this.getAudioLanguageLabel(language)
          };
        }

        if (!audio_formats_by_key[key]) {
          audio_formats_by_key[key] = {
            default: null,
            by_language: {}
          };
        }

        if (!audio_formats[key]) {
          audio_formats[key] = {
            key: key,
            bitrate: format.abr,
            label: key
          };
        }

        if (this.shouldReplaceAudioFormat(audio_formats_by_key[key]['default'], format_obj)) {
          audio_formats_by_key[key]['default'] = format_obj;
        }

        if (language && this.shouldReplaceAudioFormat(audio_formats_by_key[key]['by_language'][language], format_obj)) {
          audio_formats_by_key[key]['by_language'][language] = format_obj;
        }

        if (this.shouldReplaceAudioFormat(best_audio_format, format_obj)) {
          best_audio_format = format_obj;
        }

        if (this.shouldReplaceAudioFormat(best_merge_audio_format, format_obj, true)) {
          best_merge_audio_format = format_obj;
        }

        if (language && this.shouldReplaceAudioFormat(best_audio_formats_by_language[language], format_obj)) {
          best_audio_formats_by_language[language] = format_obj;
        }

        if (language && this.shouldReplaceAudioFormat(best_merge_audio_formats_by_language[language], format_obj, true)) {
          best_merge_audio_formats_by_language[language] = format_obj;
        }
      } else if (format_obj.type === 'video') {
        // check if video format is mp4
        const key = `${format.height}p${Math.round(format.fps)}`;
        if (format.ext === 'mp4' || format.ext === 'mkv' || format.ext === 'webm') {
          format_obj['key'] = key;
          format_obj['height'] = format.height;
          format_obj['acodec'] = format.acodec;
          format_obj['format_id'] = format.format_id;
          format_obj['label'] = key;
          format_obj['fps'] = Math.round(format.fps);
          format_obj['expected_filesize'] = format.filesize ? format.filesize : (format.filesize_approx || null);
          format_obj['ext'] = format.ext;
          format_obj['language'] = language;

          if (format.acodec === 'none') {
            format_obj['video_only_format_id'] = format.format_id;
          }

          if (language) {
            language_options[language] = {
              value: language,
              label: this.getAudioLanguageLabel(language)
            };
          }

          if (!video_formats_by_key[key]) {
            video_formats_by_key[key] = {
              default: null,
              by_language: {}
            };
          }

          const existingVideoOnlyFormatId = video_formats[key]?.['video_only_format_id'] || null;
          const existingVideoOnlyFormatIdByKey = video_formats_by_key[key]['default']?.['video_only_format_id'] || null;

          if (this.shouldReplaceVideoFormat(video_formats[key], format_obj)) {
            video_formats[key] = format_obj;
          }

          if (existingVideoOnlyFormatId && !video_formats[key]?.['video_only_format_id']) {
            video_formats[key]['video_only_format_id'] = existingVideoOnlyFormatId;
          }

          if (format.acodec === 'none' && !video_formats[key]?.['video_only_format_id']) {
            video_formats[key]['video_only_format_id'] = format.format_id;
          }

          if (this.shouldReplaceVideoFormat(video_formats_by_key[key]['default'], format_obj)) {
            video_formats_by_key[key]['default'] = format_obj;
          }

          if (existingVideoOnlyFormatIdByKey && !video_formats_by_key[key]['default']?.['video_only_format_id']) {
            video_formats_by_key[key]['default']['video_only_format_id'] = existingVideoOnlyFormatIdByKey;
          }

          if (format.acodec === 'none' && !video_formats_by_key[key]['default']?.['video_only_format_id']) {
            video_formats_by_key[key]['default']['video_only_format_id'] = format.format_id;
          }

          if (language && this.shouldReplaceVideoFormat(video_formats_by_key[key]['by_language'][language], format_obj)) {
            video_formats_by_key[key]['by_language'][language] = format_obj;
            if (existingVideoOnlyFormatIdByKey && !video_formats_by_key[key]['by_language'][language]?.['video_only_format_id']) {
              video_formats_by_key[key]['by_language'][language]['video_only_format_id'] = existingVideoOnlyFormatIdByKey;
            }
          }

          if (language && format.acodec !== 'none' && this.shouldReplaceVideoFormat(best_muxed_formats_by_language[language], format_obj)) {
            best_muxed_formats_by_language[language] = format_obj;
          }
        }
      }
    }

    const parsed_formats: any = {};

    parsed_formats['best_audio_format'] = best_audio_format;
    parsed_formats['best_audio_formats_by_language'] = best_audio_formats_by_language;
    parsed_formats['best_merge_audio_format'] = best_merge_audio_format || best_audio_format;
    parsed_formats['best_merge_audio_formats_by_language'] = best_merge_audio_formats_by_language;
    parsed_formats['best_muxed_formats_by_language'] = best_muxed_formats_by_language;
    parsed_formats['audio_formats_by_key'] = audio_formats_by_key;
    parsed_formats['video_formats_by_key'] = video_formats_by_key;
    parsed_formats['audio_languages'] = Object.values(language_options)
      .sort((a: any, b: any) => a.label.localeCompare(b.label));
    parsed_formats['subtitle_languages'] = this.getSubtitleLanguageOptions(info);

    // add audio file size to the expected video file size -- but only if best_audio_format will be used (i.e. when the video has no acodec already). if acodec is present expected filesize will include it
    for (const video_format of Object.values(video_formats)) {
      if ((!video_format['acodec'] || video_format['acodec'] === 'none')
        && video_format['expected_filesize']
        && parsed_formats['best_merge_audio_format']?.expected_filesize) 
          video_format['expected_filesize'] += parsed_formats['best_merge_audio_format'].expected_filesize;
    }

    parsed_formats['video'] = Object.values(video_formats);
    parsed_formats['audio'] = Object.values(audio_formats);

    parsed_formats['video'] = parsed_formats['video'].sort((a, b) => b.height - a.height || b.fps - a.fps);
    parsed_formats['audio'] = parsed_formats['audio'].sort((a, b) => b.bitrate - a.bitrate);

    return parsed_formats;
  }

  private shouldReplaceAudioFormat(currentFormat: any, candidateFormat: any, preferMp4Compatible = false): boolean {
    if (!candidateFormat) return false;
    if (!currentFormat) return true;

    const currentLanguagePreference = currentFormat['language_preference'] ?? Number.NEGATIVE_INFINITY;
    const candidateLanguagePreference = candidateFormat['language_preference'] ?? Number.NEGATIVE_INFINITY;
    if (candidateLanguagePreference !== currentLanguagePreference) {
      return candidateLanguagePreference > currentLanguagePreference;
    }

    if (preferMp4Compatible && candidateFormat['ext'] !== currentFormat['ext']) {
      if (candidateFormat['ext'] === 'm4a') return true;
      if (currentFormat['ext'] === 'm4a') return false;
    }

    if (candidateFormat['bitrate'] !== currentFormat['bitrate']) {
      return candidateFormat['bitrate'] > currentFormat['bitrate'];
    }

    const currentFilesize = currentFormat['expected_filesize'] || 0;
    const candidateFilesize = candidateFormat['expected_filesize'] || 0;
    if (candidateFilesize !== currentFilesize) {
      return candidateFilesize > currentFilesize;
    }

    if (candidateFormat['ext'] !== currentFormat['ext']) {
      if (candidateFormat['ext'] === 'm4a') return true;
      if (currentFormat['ext'] === 'm4a') return false;
    }

    return false;
  }

  private shouldReplaceVideoFormat(currentFormat: any, candidateFormat: any): boolean {
    if (!candidateFormat) return false;
    if (!currentFormat) return true;

    const currentHasAudio = !!currentFormat['acodec'] && currentFormat['acodec'] !== 'none';
    const candidateHasAudio = !!candidateFormat['acodec'] && candidateFormat['acodec'] !== 'none';
    if (candidateHasAudio !== currentHasAudio) {
      return candidateHasAudio;
    }

    const currentHeight = currentFormat['height'] || 0;
    const candidateHeight = candidateFormat['height'] || 0;
    if (candidateHeight !== currentHeight) {
      return candidateHeight > currentHeight;
    }

    const currentFps = currentFormat['fps'] || 0;
    const candidateFps = candidateFormat['fps'] || 0;
    if (candidateFps !== currentFps) {
      return candidateFps > currentFps;
    }

    const currentFilesize = currentFormat['expected_filesize'] || 0;
    const candidateFilesize = candidateFormat['expected_filesize'] || 0;
    if (candidateFilesize !== currentFilesize) {
      return candidateFilesize > currentFilesize;
    }

    if (candidateFormat['ext'] !== currentFormat['ext']) {
      if (candidateFormat['ext'] === 'mp4') return true;
      if (currentFormat['ext'] === 'mp4') return false;
    }

    return false;
  }

  private getNormalizedAudioLanguage(format: any): string | null {
    if (!format || typeof format['language'] !== 'string') return null;
    const language = format['language'].trim();
    if (language === '' || language.toLowerCase() === 'none') return null;
    return language;
  }

  private getAudioLanguagePreference(format: any): number {
    const languagePreference = Number(format?.['language_preference']);
    return Number.isFinite(languagePreference) ? languagePreference : Number.NEGATIVE_INFINITY;
  }

  private getAudioLanguageLabel(language: string): string {
    return this.getLanguageLabel(language);
  }

  private getSubtitleLanguageOptions(info: any): Array<{value: string, label: string, source: string, hasManual: boolean, hasAutomatic: boolean}> {
    const subtitle_options = Object.create(null);
    const automatic_label_suffix = $localize`:Automatic subtitle label:auto`;
    const addSubtitleOptions = (tracks: any, source: 'manual' | 'automatic') => {
      if (!tracks || typeof tracks !== 'object') return;

      for (const [language, entries] of Object.entries(tracks)) {
        const normalized_language = this.getNormalizedSubtitleLanguage(language, entries, source);
        if (!normalized_language) continue;

        if (!subtitle_options[normalized_language]) {
          subtitle_options[normalized_language] = {
            value: normalized_language,
            hasManual: false,
            hasAutomatic: false
          };
        }

        if (source === 'manual') {
          subtitle_options[normalized_language].hasManual = true;
        } else {
          subtitle_options[normalized_language].hasAutomatic = true;
        }
      }
    };

    addSubtitleOptions(info?.subtitles, 'manual');
    addSubtitleOptions(info?.automatic_captions, 'automatic');

    return Object.values(subtitle_options)
      .map((option: any) => ({
        ...option,
        source: option.hasManual ? 'manual' : 'automatic',
        label: option.hasManual
          ? this.getLanguageLabel(option.value)
          : `${this.getLanguageLabel(option.value)} (${automatic_label_suffix})`
      }))
      .sort((a: any, b: any) => a.label.localeCompare(b.label));
  }

  private getNormalizedSubtitleLanguage(language: string, entries: any, source: 'manual' | 'automatic' = 'manual'): string | null {
    if (typeof language !== 'string') return null;
    if (!Array.isArray(entries) || entries.length === 0) return null;

    const resolved_language = source === 'automatic'
      ? this.getAutomaticSubtitleSourceLanguage(entries, language)
      : language;
    const normalized_language = typeof resolved_language === 'string' ? resolved_language.trim() : '';
    if (normalized_language === '' || normalized_language.toLowerCase() === 'live_chat') return null;

    return normalized_language;
  }

  private getAutomaticSubtitleSourceLanguage(entries: any[], fallbackLanguage: string): string | null {
    let saw_translated_entry = false;

    for (const entry of entries) {
      const parsed_url = this.safeParseURL(entry?.url);
      if (!parsed_url) continue;

      const translated_language = parsed_url.searchParams.get('tlang');
      if (translated_language) {
        saw_translated_entry = true;
        continue;
      }

      const source_language = parsed_url.searchParams.get('lang');
      if (source_language && source_language.trim() !== '') {
        return source_language;
      }
    }

    return saw_translated_entry ? null : fallbackLanguage;
  }

  private getLanguageLabel(language: string): string {
    try {
      const locale = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en';
      const languageName = new Intl.DisplayNames([locale], {type: 'language'}).of(language);
      return languageName || language;
    } catch {
      return language;
    }
  }

  // modify custom args
  openArgsModifierDialog(): void {
    const dialogRef = this.dialog.open(ArgModifierDialogComponent, {
      data: {
       initial_args: this.customArgs
      }
    });
    dialogRef.afterClosed().subscribe(new_args => {
      if (new_args !== null && new_args !== undefined) {
        this.customArgs = new_args;
      }
    });
  }

  getCurrentDownload(): void {
    if (!this.current_download) {
      return;
    }
    this.postsService.getCurrentDownload(this.current_download['uid']).subscribe(res => {
      if (res['download']) {
        this.current_download = res['download'];

        if (this.current_download['finished'] && !this.current_download['error']) {
          const completed_download = this.current_download;
          const container = completed_download['container'];
          const file_uids = Array.isArray(completed_download['file_uids']) ? completed_download['file_uids'] : [];
          const is_playlist = file_uids.length > 1;
          const type = completed_download['type'];
          const completed_uid = completed_download.uid;
          const duplicate_skip_only = !!completed_download['duplicate_skip_only'];
          this.finishTrackedDownload(completed_uid);

          if (duplicate_skip_only) {
            this.reloadMediaLibrary(is_playlist);
            if (!is_playlist) {
              this.openDuplicateSkippedDialog(completed_download);
              return;
            }
          }

          if (container && type) {
            this.downloadHelper(container, type, is_playlist, completed_download['title']);
          } else if (!this.current_download) {
            this.reloadMediaLibrary(is_playlist);
          }
        } else if (this.current_download['finished'] && this.current_download['error']) {
          const failed_download_uid = this.current_download.uid;
          this.finishTrackedDownload(failed_download_uid);
          this.postsService.openSnackBar($localize`Download failed!`, 'OK.');
        }
      } else {
        // console.log('failed to get new download');
      }
    });
  }

  private finishTrackedDownload(download_uid: string): void {
    this.downloadingfile = false;
    this.current_download = null;
    this.downloads = this.downloads.filter(download => download && download.uid !== download_uid);
    this.download_uids = this.download_uids.filter(uid => uid !== download_uid);
    this.setNextCurrentDownload();
  }

  private openDuplicateSkippedDialog(download: Download): void {
    const duplicate_title = download && download['title'] ? download['title'] : (download && download.url ? download.url : $localize`This video`);
    openConfirmDialog(this.dialog, {
      dialogTitle: $localize`Duplicate skipped`,
      dialogIcon: 'info_outline',
      dialogText: $localize`${duplicate_title}:download title: was already downloaded. Keep another copy, or overwrite the existing file after the new download succeeds.`,
      submitActions: [
        {text: $localize`Keep both`, value: 'copy'},
        ...(this.postsService.hasPermission('filemanager')
          ? [{text: $localize`Overwrite`, value: 'overwrite', warnSubmitColor: true}]
          : [])
      ],
      cancelText: $localize`Close`
    }).afterClosed().subscribe(action => {
      if (action !== 'copy' && action !== 'overwrite') return;
      this.postsService.retryDuplicateDownload(download.uid, action).subscribe({
        next: res => {
          if (!res.download?.uid) {
            this.postsService.openSnackBar($localize`Could not queue the download. Try again.`);
            return;
          }
          this.downloads.push(res.download);
          this.download_uids.push(res.download.uid);
          this.setNextCurrentDownload();
          this.postsService.openSnackBar($localize`Download queued.`);
        },
        error: () => this.postsService.openSnackBar($localize`Could not queue the download. Try again.`)
      });
    });
  }

  private setNextCurrentDownload(): void {
    if (this.current_download) return;
    if (!Array.isArray(this.download_uids) || this.download_uids.length === 0) return;

    for (const download_uid of this.download_uids) {
      if (!download_uid) continue;
      const queued_download = this.getDownloadByUID(download_uid);
      if (queued_download) {
        this.current_download = queued_download;
        return;
      }
      this.current_download = {uid: download_uid} as Download;
      return;
    }
  }

  reloadMediaLibrary(is_playlist = false): void {
    this.postsService.files_changed.next(true);
    if (is_playlist) this.postsService.playlists_changed.next(true);
  }

    /**
   * Format bytes as human-readable text.
   * From: https://stackoverflow.com/questions/10420352/converting-file-size-in-bytes-to-human-readable-string
   * 
   * @param bytes Number of bytes.
   * @param si True to use metric (SI) units, aka powers of 1000. False to use 
   *           binary (IEC), aka powers of 1024.
   * @param dp Number of decimal places to display.
   * 
   * @return Formatted string.
   */
  humanFileSize(bytes: number, si=true, dp=1) {
    const thresh = si ? 1000 : 1024;

    if (Math.abs(bytes) < thresh) {
      return bytes + ' B';
    }

    const units = si 
      ? ['kB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'] 
      : ['KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB'];
    let u = -1;
    const r = 10**dp;

    do {
      bytes /= thresh;
      ++u;
    } while (Math.round(Math.abs(bytes) * r) / r >= thresh && u < units.length - 1);


    return bytes.toFixed(dp) + ' ' + units[u];
  }
}
