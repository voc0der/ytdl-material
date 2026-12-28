import { Component, OnInit, HostListener, OnDestroy, AfterViewInit, AfterViewChecked, ViewChild, ChangeDetectorRef, ElementRef, ChangeDetectionStrategy, NgZone } from '@angular/core';
import { PlaybackLink, PostsService } from 'app/posts.services';
import { ActivatedRoute, Router } from '@angular/router';
import { MatDialog } from '@angular/material/dialog';
import { CdkDragDrop, moveItemInArray, CdkDropList, CdkDrag } from '@angular/cdk/drag-drop';
import { ShareMediaDialogComponent, type ShareMediaDialogData } from '../dialogs/share-media-dialog/share-media-dialog.component';
import { DatabaseFile, FileType, FileTypeFilter, Playlist, SharedLink, SharedLinkType, Sort } from '../../api-types';
import { TwitchChatComponent } from 'app/components/twitch-chat/twitch-chat.component';
import { VideoInfoDialogComponent } from 'app/dialogs/video-info-dialog/video-info-dialog.component';
import { openConfirmDialog } from 'app/dialogs/confirm-dialog/confirm-dialog.component';
import { saveBlob } from '../utils/save-blob';
import { fileThumbnailURL, formatDuration } from '../utils/file-display';
import { shareLink } from '../utils/share-link';
import { playerLink, takePlayerTabQueue, PLAYER_QUEUE_PARAMS, PLAYER_QUEUE_STATE } from '../utils/player-link';
import { filesize } from 'filesize';
import { Subscription, firstValueFrom } from 'rxjs';
import { filter, take } from 'rxjs/operators';
import { NgClass } from '@angular/common';
import { MatDrawerContainer, MatDrawer } from '@angular/material/sidenav';
import { MatIcon } from '@angular/material/icon';
import { MatSlider, MatSliderRangeThumb } from '@angular/material/slider';
import { MatProgressBar } from '@angular/material/progress-bar';
import { MatButton, MatIconButton } from '@angular/material/button';
import { MatTooltip } from '@angular/material/tooltip';
import { SeeMoreComponent } from '../components/see-more/see-more.component';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { ConcurrentStreamComponent } from '../components/concurrent-stream/concurrent-stream.component';
import { CastRequest, CastSource, LinkRequest, MediaControlsComponent, TimeRange, attempt } from './media-controls/media-controls.component';
import { AutoTheaterWatch, autoTheaterSupported } from './auto-theater';
import { TwitchChatComponent as TwitchChatComponent_1 } from '../components/twitch-chat/twitch-chat.component';
import { VideoCommentsComponent } from '../components/video-comments/video-comments.component';
import { PlayerComments } from './player-comments';
import { MusicPlayerComponent, MusicShelfItem } from './music-player/music-player.component';


export interface IMedia {
  title: string;
  src: string;
  type: string;
  label: string;
  url: string;
  uid?: string;
  chapters?: IChapter[];
  subtitles?: ISubtitleTrack[];
  // What the list under the player shows beside the title.
  thumbnail?: string | null;
  duration?: string;
  uploader?: string;
  vcodec?: string | null;
}

// A transcoding playback link answers 503 with Retry-After: 10 until its copy is made.
const CAST_TRANSCODE_POLL_MS = 10000;
// How long the player waits for the browser to find a cast device for a prepared source before
// saying it has not. The browser goes on looking, and lists Cast once it does.
const CAST_DEVICE_WAIT_MS = 5000;

export interface ISubtitleTrack {
  label: string;
  language: string;
  kind?: string;
  default?: boolean;
  src?: string;
}

export interface IChapter {
  title: string;
  start_time: number;
  end_time: number;
}

// The part of a file a link asks to play: from ;timestamp=, or the start, to ;end=. None for
// an end that is missing, unreadable, or not after the start.
export function linkedClip(timestamp: string | null, end: string | null): TimeRange | null {
  const start = Math.max(Number(timestamp) || 0, 0);
  const stop = Number(end);
  return end && Number.isFinite(stop) && stop > start ? {start, end: stop} : null;
}

const AUTOPLAY_STORAGE_KEY = 'player_autoplay_enabled';
const REPEAT_STORAGE_KEY = 'player_repeat_enabled';

// Mirrors files_api.MIN_SNIP_DURATION_SECONDS. A shorter selection is almost always a
// mis-drag, and ffmpeg can emit a zero-frame file for a sub-frame range.
const MIN_SNIP_DURATION_SECONDS = 1;
const SNIP_STATUS_POLL_INTERVAL_MS = 1000;
const SNIP_SEEK_DEBOUNCE_MS = 80;
// Only this near the end of a part a link asks for does a timer wait to stop the video. Further
// off, the browser's reports of where playback is are enough, and an end weeks away would be a
// delay setTimeout cannot hold, which it runs at once.
const CLIP_TIMER_WINDOW_S = 1;
const THEATER_TOOLBAR_HIDE_DELAY_MS = 2000;
// A row of the list under the player is dragged at once with a mouse, but only after a press
// and hold on a touch screen. Otherwise every swipe that starts on a row drags it, and the
// list cannot be scrolled.
const QUEUE_TOUCH_DRAG_DELAY_MS = 400;

@Component({
    selector: 'app-player',
    templateUrl: './player.component.html',
    styleUrls: ['./player.component.css'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [NgClass, MatDrawerContainer, MediaControlsComponent, MatIcon, MatSlider, MatSliderRangeThumb, MatProgressBar, MatButton, MatTooltip, SeeMoreComponent, MatIconButton, MatProgressSpinner, CdkDropList, CdkDrag, ConcurrentStreamComponent, MatDrawer, TwitchChatComponent_1, VideoCommentsComponent, MusicPlayerComponent]
})
export class PlayerComponent implements OnInit, AfterViewInit, AfterViewChecked, OnDestroy {

  playlist: Array<IMedia> = [];
  playlist_updating = false;

  show_player = false;

  currentIndex = 0;
  currentItem: IMedia = null;
  // Whether the <video> below has been set up: its saved volume, and what follows it.
  media_ready = false;
  private ready_media: HTMLVideoElement | null = null;
  private counted_view_uid: string | null = null;
  // Android's browser controls expose the native cast picker. Keep the video uncovered so
  // those controls receive taps, including in browsers whose script API cannot open it.
  readonly native_video_controls = /Android/i.test(navigator.userAgent)
    || (navigator as Navigator & {userAgentData?: {platform: string}}).userAgentData?.platform === 'Android';

  // Casting. A device such as a Chromecast under Chrome on Android fetches the file itself, so
  // it gets a playback link rather than the item's own URL, which carries the viewer's login.
  // The <video> plays cast_src in its place once the cast button has asked for one.
  cast_src: string | null = null;
  castSource: CastSource = 'ready';
  // Moves on with the item, so a link or copy asked for an earlier one is dropped.
  private cast_token = 0;

  // params
  uids: string[];
  type: FileType;
  playlist_id = null; // used for playlists (not subscription)
  file_objs: DatabaseFile[] = []; // used for playlists
  uid = null; // used for non-subscription files (audio, video, playlist)
  private share_id: string | null = null;
  private queue_params: Record<string, string> = {};
  subscription = null;
  sub_id = null;
  subPlaylist = null;
  uuid = null; // used for sharing in multi-user mode, uuid is the user that downloaded the video
  // The owner of a shared library this is played from, which is only ever watched, never changed.
  library: string = null;
  timestamp = null;
  // The part of the file a link asks to play. The video stops at its end, or with Loop on
  // plays it again, until the viewer seeks out of it or moves on to another file.
  clip: TimeRange | null = null;
  private clip_timer: ReturnType<typeof setTimeout> | null = null;
  auto = null;
  queue_sort_by = 'registered';
  queue_sort_order = -1;
  queue_file_type_filter: FileTypeFilter = null;
  queue_favorite_filter = false;
  queue_watch_later_filter = false;
  queue_category_filter_uids: string[] = [];
  queue_search = null;
  queue_sub_id = null;

  db_playlist: Playlist = null;
  db_file: DatabaseFile = null;
  currentFile: DatabaseFile = null;
  // A synced Spotify playlist of audio, while Retrieve comments leaves those out, plays as music:
  // its tracks in the middle of the page, the other playlists of audio beside them, and what
  // plays in a bar along the bottom. It plays through, and shows no comments.
  music_layout = false;
  music_shelf: MusicShelfItem[] = [];

  baseStreamPath = null;
  audioFolderPath = null;
  videoFolderPath = null;
  subscriptionFolderPath = null;

  // url-mode params
  url = null;
  name = null;

  downloading = false;
  playlistDownloadSubscription: Subscription | null = null;

  save_volume_timer = null;
  original_volume = null;

  autoplay_enabled = false;
  repeat_enabled = false;
  theater_mode_enabled = false;
  // Theater mode came on by itself, so moving the mouse turns it off again.
  theater_mode_auto = false;
  theater_toolbar_visible = false;
  theater_toolbar_hide_timer: ReturnType<typeof setTimeout> | null = null;
  private readonly auto_theater = new AutoTheaterWatch(this.zone, {
    idle: () => this.onAutoTheaterIdle(),
    moved: () => this.onAutoTheaterMoved()
  });
  private auto_theater_setting: Subscription | null = null;
  private deleted_shares: Subscription | null = null;
  // The fade bringing theater mode on by itself, while it lasts.
  private theater_fade: ViewTransition | null = null;
  // How far the page was scrolled when theater mode came on. Theater mode collapses the page
  // under the video, which loses that, so it is put back once the page is there again.
  private theater_scroll_top: number | null = null;
  autoplay_queue_loading = false;
  autoplay_queue_initialized = false;
  pending_autoplay_advance = false;
  autoplay_queue_file_objs: DatabaseFile[] = [];
  playbackTime = 0;

  readonly dragStartDelay = {touch: QUEUE_TOUCH_DRAG_DELAY_MS, mouse: 0};
  // Thumbnails that failed to load, such as a shared playlist's for somebody not logged in.
  // Their rows show an icon instead of a broken image.
  failed_thumbnails = new Set<string>();
  private revealed_queue_row: string | null = null;

  // snip mode
  snip_mode = false;
  snip_start = 0;
  snip_end = 0;
  snip_in_progress = false;
  snip_percent = 0;
  snip_poll_timer: ReturnType<typeof setTimeout> | null = null;
  snip_seek_timer: ReturnType<typeof setTimeout> | null = null;

  currentChapters: IChapter[] = [];
  chapterDropdownOpen = false;
  currentChapterLabel = $localize`Chapters`;
  activeChapterIndex = -1;
  chapterCacheByUID = new Map<string, IChapter[]>();
  subtitleCacheByUID = new Map<string, ISubtitleTrack[]>();
  chapterLoadInFlight = new Set<string>();
  currentSubtitleTracks: ISubtitleTrack[] = [];
  subtitleTrackActivationTimer: ReturnType<typeof setTimeout> | null = null;
  subtitleTrackList?: TextTrackList & EventTarget;
  subtitleTrackAddListener?: EventListener;
  subtitleTrackRefreshToken = 0;
  loadedSubtitleTrackSignature = '';
  subtitleToggleStateKey: string | null = null;
  subtitlesEnabled = false;
  private destroyed = false;

  readonly comments = new PlayerComments(this.postsService, message => this.postsService.openSnackBar(message));
  readonly getCommentsLabel = $localize`Get comments`;

  @ViewChild('twitchchat') twitchChat: TwitchChatComponent;
  mediaElement?: ElementRef<HTMLVideoElement>;
  @ViewChild('media', {read: ElementRef}) set mediaRef(ref: ElementRef<HTMLVideoElement> | undefined) {
    this.mediaElement = ref;
    // Not during the change detection that rendered it.
    if (ref) queueMicrotask(() => this.onPlayerReady(ref.nativeElement));
  }

  get media(): HTMLVideoElement | null {
    return this.mediaElement?.nativeElement ?? null;
  }
  @ViewChild('queueList') queueList?: ElementRef<HTMLElement>;
  @ViewChild(MediaControlsComponent) mediaControls?: MediaControlsComponent;
  @ViewChild(MatDrawerContainer) drawerContainer?: MatDrawerContainer;

  ngOnInit(): void {
    this.initPlaybackModeToggles();
    this.auto_theater_setting = this.postsService.auto_theater.subscribe(enabled => this.watchForAutoTheater(enabled));
    this.deleted_shares = this.postsService.shared_link_deleted.subscribe(link => this.forgetShare(link));
    this.playlist_id = this.linkParam('playlist_id');
    this.uid = this.linkParam('uid');
    this.share_id = this.linkParam('v') ?? this.linkParam('list');
    this.sub_id = this.linkParam('sub_id');
    this.url = this.linkParam('url');
    this.name = this.linkParam('name');
    this.uuid = this.linkParam('uuid');
    this.library = this.linkParam('library');
    this.timestamp = this.linkParam('timestamp');
    this.clip = linkedClip(this.timestamp, this.linkParam('end'));
    this.auto = this.linkParam('auto');
    const tab_queue = takePlayerTabQueue();
    const saved_queue = this.router.currentNavigation()?.extras.state?.[PLAYER_QUEUE_STATE]
      ?? window.history.state?.[PLAYER_QUEUE_STATE] ?? tab_queue;
    this.queue_params = {};
    for (const key of PLAYER_QUEUE_PARAMS) {
      const value = saved_queue?.[key];
      if (typeof value === 'string') this.queue_params[key] = value;
    }
    this.queue_sort_by = this.queue_params.queue_sort_by ?? 'registered';
    this.queue_sort_order = this.parseSortOrder(this.queue_params.queue_sort_order);
    this.queue_file_type_filter = this.parseFileTypeFilter(this.queue_params.queue_file_type_filter);
    this.queue_favorite_filter = this.queue_params.queue_favorite_filter === 'true';
    this.queue_watch_later_filter = this.queue_params.queue_watch_later_filter === 'true';
    this.queue_category_filter_uids = this.parseCategoryFilterUids(this.queue_params.queue_category_filter_uids);
    this.queue_search = this.queue_params.queue_search ?? null;
    this.queue_sub_id = this.queue_params.queue_sub_id ?? null;
    if (tab_queue) {
      window.history.replaceState({...window.history.state, [PLAYER_QUEUE_STATE]: this.queue_params}, '');
    }

    // loading config
    if (this.postsService.initialized) {
      this.processConfig();
    } else {
      this.postsService.service_initialized
        .pipe(filter(Boolean), take(1))
        .subscribe(() => this.processConfig());
    }
  }

  private linkParam(key: string): string | null {
    return this.route.snapshot.queryParamMap.get(key);
  }

  ngAfterViewInit(): void {
    this.cdr.detectChanges();
    // On hard refresh, AppComponent may not have assigned the shared sidenav yet.
    setTimeout(() => this.postsService.sidenav?.close());
  }

  ngAfterViewChecked(): void {
    if (this.theater_scroll_top !== null && !this.theater_mode_enabled) {
      const scroller = this.pageScroller();
      if (scroller) scroller.scrollTop = this.theater_scroll_top;
      this.theater_scroll_top = null;
    }
    const row = this.currentItem ? `${this.currentIndex}/${this.playlist.length}/${this.theater_mode_enabled}` : null;
    if (row === this.revealed_queue_row) return;
    this.revealed_queue_row = row;
    this.revealCurrentQueueRow();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.cast_token += 1;
    this.auto_theater_setting?.unsubscribe();
    this.deleted_shares?.unsubscribe();
    this.auto_theater.stop();
    this.setTheaterMode(false);
    this.playlistDownloadSubscription?.unsubscribe();
    this.playlistDownloadSubscription = null;
    this.subtitleTrackRefreshToken += 1;
    // prevents volume save feature from running in the background
    clearInterval(this.save_volume_timer);
    this.clearTheaterToolbarHideTimer();
    this.clearSnipPoll();
    this.clearClipTimer();
    this.comments.reset();
    if (this.subtitleTrackActivationTimer) {
      clearTimeout(this.subtitleTrackActivationTimer);
      this.subtitleTrackActivationTimer = null;
    }
    if (this.subtitleTrackList && this.subtitleTrackAddListener && typeof this.subtitleTrackList.removeEventListener === 'function') {
      this.subtitleTrackList.removeEventListener('addtrack', this.subtitleTrackAddListener);
      this.subtitleTrackAddListener = null;
      this.subtitleTrackList = null;
    }
    this.unloadMediaElement();
    this.postsService.setPageTitle();
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    this.chapterDropdownOpen = false;
  }

  @HostListener('document:keydown.escape')
  exitTheaterMode(): void {
    if (this.theater_mode_enabled) this.setTheaterMode(false);
  }

  constructor(public postsService: PostsService, private route: ActivatedRoute, private dialog: MatDialog, private router: Router,
              private cdr: ChangeDetectorRef, private zone: NgZone) {

  }

  processConfig(): void {
    this.baseStreamPath = this.postsService.path;
    this.audioFolderPath = this.postsService.config['Downloader']['path-audio'];
    this.videoFolderPath = this.postsService.config['Downloader']['path-video'];
    this.subscriptionFolderPath = this.postsService.config['Subscriptions']['subscriptions_base_path'];
    this.postsService.setPageTitle();

    if (this.share_id) {
      this.postsService.resolvePlayerLink(this.share_id, this.library).subscribe({
        next: link => {
          if (this.destroyed) return;
          this.uid = link.uid ?? null;
          this.playlist_id = link.playlist_id ?? null;
          if (this.uid) this.getFile();
          else if (this.playlist_id) this.getPlaylistFiles();
        },
        error: () => this.postsService.openSnackBar($localize`Failed to get file information from the server.`, 'Dismiss')
      });
    } else if (this.sub_id) {
      this.getSubscription();
    } else if (this.playlist_id) {
      this.getPlaylistFiles();
    } else if (this.uid) {
      this.getFile();
    } 

    if (this.url) {
      // if a url is given, just stream the URL
      this.playlist = [];
      const imedia: IMedia = {
        title: this.name,
        label: this.name,
        src: this.url,
        type: 'video/mp4',
        url: this.url,
        uid: this.uid
      }
      this.playlist.push(imedia);
      this.updateCurrentItem(this.playlist[0], 0);
      this.show_player = true;
    }
  }

  getFile(): void {
    this.postsService.getFile(this.uid, this.uuid, this.library).subscribe(res => {
      if (this.destroyed) return;
      this.db_file = res['file'];
      if (!this.db_file) {
        this.postsService.openSnackBar($localize`Failed to get file information from the server.`, 'Dismiss');
        return;
      }
      if (this.useShortPlayerLink(this.db_file)) return;
      // regular video/audio file (not playlist)
      this.uids = [this.db_file['uid']];
      this.type = this.db_file['isAudio'] ? 'audio' as FileType : 'video' as FileType;
      this.parseFileNames();
    }, err => {
      console.error(err);
      this.postsService.openSnackBar($localize`Failed to get file information from the server.`, 'Dismiss');
    });
  }

  getSubscription(): void {
    this.postsService.getSubscription(this.sub_id).subscribe(res => {
      const subscription = res['subscription'];
      this.subscription = subscription;
      this.type = this.subscription.type;
      this.uids = this.subscription.videos.map(video => video['uid']);
      this.parseFileNames();
    }, () => {
      // TODO: Make translatable
      this.postsService.openSnackBar(`Failed to find subscription ${this.sub_id}`, 'Dismiss');
    });
  }

  getPlaylistFiles(): void {
    this.postsService.getPlaylist(this.playlist_id, this.uuid, true, this.library).subscribe(res => {
      if (this.destroyed) return;
      if (res['playlist']) {
        this.db_playlist = res['playlist'];
        if (this.useShortPlayerLink(this.db_playlist, true)) return;
        this.file_objs = res['file_objs'];
        this.uids = this.db_playlist.uids;
        this.type = res['type'];
        const files = (this.file_objs ?? []).filter(Boolean);
        this.music_layout = res['comments_excluded'] === true && files.length > 0 && files.every(file_obj => file_obj.isAudio);
        this.parseFileNames();
        if (this.music_layout) this.loadMusicShelf();
      } else {
        this.postsService.openSnackBar($localize`Failed to load playlist!`);
      }
    }, () => {
      this.postsService.openSnackBar($localize`Failed to load playlist!`);
    });
  }

  private useShortPlayerLink(record: DatabaseFile | Playlist, playlist = false): boolean {
    // Public shares keep their existing owner-scoped route and authorization. Raw stream
    // URLs and subscription queues also retain their own identities.
    if (this.share_id || this.uuid || this.sub_id || this.url || !record.share_id) return false;
    const params: Record<string, string> = {};
    for (const key of ['library', 'timestamp', 'end', 'auto']) {
      const value = this.linkParam(key);
      if (value !== null) params[key] = value;
    }
    const link = playerLink(record, playlist, params);
    void this.router.navigate(link.commands, {
      queryParams: link.queryParams,
      replaceUrl: true,
      state: {[PLAYER_QUEUE_STATE]: this.queue_params}
    });
    return true;
  }

  parseFileNames(): void {
    this.playlist = [];
    this.autoplay_queue_initialized = false;
    if (!this.queue_file_type_filter && this.db_file) {
      this.queue_file_type_filter = this.db_file.isAudio ? FileTypeFilter.AUDIO_ONLY : FileTypeFilter.VIDEO_ONLY;
    }
    for (let i = 0; i < this.uids.length; i++) {
      const file_obj = this.playlist_id ? this.file_objs[i]
                     : this.sub_id ? this.subscription['videos'][i]
                     : this.db_file;
      if (!file_obj) {
        continue;
      }

      const mediaObject: IMedia = this.createMediaObject(file_obj);
      this.playlist.push(mediaObject);
    }
    if (this.playlist.length === 0) {
      this.currentItem = null;
      this.currentFile = null;
      this.show_player = false;
      this.postsService.openSnackBar($localize`Failed to load playable items for this playlist.`);
      return;
    }
    if (this.db_playlist && this.db_playlist['randomize_order']) {
      this.shuffleArray(this.playlist);
    }
    const currentUID = this.currentItem?.uid;
    const currentIndex = currentUID ? this.playlist.findIndex(file_obj => file_obj.uid === currentUID) : this.currentIndex;
    this.currentIndex = currentIndex >= 0 && currentIndex < this.playlist.length ? currentIndex : 0;
    this.updateCurrentItem(this.playlist[this.currentIndex], this.currentIndex);
    this.show_player = true;

    if (this.autoplay_enabled) {
      this.ensureAutoplayQueueReady();
    }
  }

  onPlayerReady(media: HTMLVideoElement): void {
      if (this.destroyed || media === this.ready_media) return;
      this.ready_media = media;
      this.media_ready = true;
      this.cdr.detectChanges();
      this.attachSubtitleTrackListener();
      // Subtitles can be resolved before the live media element exists.
      // Reset the loaded signature so the real player can attach/reload tracks.
      this.loadedSubtitleTrackSignature = '';
      this.syncCurrentSubtitles();

      // checks if volume has been previously set. if so, use that as default
      const saved_volume = parseFloat(localStorage.getItem('player_volume'));
      if (saved_volume >= 0 && saved_volume <= 1) {
        media.volume = saved_volume;
      }

      clearInterval(this.save_volume_timer);
      this.save_volume_timer = setInterval(() => this.saveVolume(media), 2000)

      media.addEventListener('loadedmetadata', () => {
        this.lookForCastDevices(media);
        this.showDefaultSubtitleTrack();
        this.playVideo();
      });
      media.addEventListener('ended', () => this.nextVideo());
      // Theater mode coming on by itself waits as long after playback starts as after a move.
      media.addEventListener('play', () => this.auto_theater.reset());
      media.addEventListener('playing', () => this.onPlaybackStarted());
      media.addEventListener('timeupdate', () => this.onPlaybackTimeUpdate());
      media.addEventListener('seeking', () => this.onSeeking());
      media.addEventListener('error', () => this.onMediaError());

      if (this.timestamp) {
        media.currentTime = +this.timestamp;
      }
  }

  onPlaybackStarted(): void {
    const uid = this.currentItem?.uid;
    if (this.destroyed || this.library || this.url || !uid || this.counted_view_uid === uid) return;
    this.counted_view_uid = uid;
    // Count actual playback once per item and dismiss its download alert. Playlist
    // membership also authorizes counting a file played through a shared playlist.
    this.postsService.incrementViewCount(uid, this.sub_id, this.uuid, this.playlist_id).subscribe({
      error: err => {
        if (this.counted_view_uid === uid) this.counted_view_uid = null;
        console.error('Failed to increment view count', err);
      }
    });
  }

  saveVolume(media: HTMLVideoElement): void {
    if (this.original_volume !== media.volume) {
      localStorage.setItem('player_volume', String(media.volume))
      this.original_volume = media.volume;
    }
  }

  // A part of the file

  // On each report of where playback is. At the end of the part it stops the video, or with
  // Loop on plays the part again.
  private watchClipEnd(): void {
    this.clearClipTimer();
    const media = this.media;
    const clip = this.clip;
    // A seek under way is the viewer's to decide.
    if (!media || !clip || media.paused || media.seeking) return;
    // In seconds as they pass, at whatever speed it plays.
    const left = (clip.end - media.currentTime) / (media.playbackRate || 1);
    if (left > 0) {
      // The browser says where playback is only every quarter of a second or so, so over the
      // last second a timer stops the video on time. It looks again when it fires, in case
      // playback stalled in the meantime.
      if (left <= CLIP_TIMER_WINDOW_S) this.clip_timer = setTimeout(() => this.watchClipEnd(), left * 1000);
    } else if (this.repeat_enabled) {
      media.currentTime = clip.start;
    } else {
      // It has played, and pressing play again goes on into the rest of the file.
      this.releaseClip();
      media.pause();
    }
  }

  // A seek out of the part, back or ahead, leaves the viewer the whole file.
  private onSeeking(): void {
    const time = this.media?.currentTime ?? 0;
    if (this.clip && (time < this.clip.start || time >= this.clip.end)) this.releaseClip();
  }

  private releaseClip(): void {
    this.clip = null;
    this.clearClipTimer();
  }

  private clearClipTimer(): void {
    if (this.clip_timer) clearTimeout(this.clip_timer);
    this.clip_timer = null;
  }

  nextVideo(): void {
      if (this.repeat_enabled) {
        this.repeatCurrentVideo();
        return;
      }

      // Music plays on through the playlist, whatever Autoplay is set to for videos.
      if (!this.autoplay_enabled && !this.music_layout) {
        return;
      }

      if (this.advanceToNextVideo()) {
        return;
      }

      if (this.shouldAutoloadWholeLibraryQueue()) {
        this.pending_autoplay_advance = true;
        this.ensureAutoplayQueueReady();
      }
  }

  updateCurrentItem(newCurrentItem: IMedia, newCurrentIndex: number) {
    const current_subtitle_toggle_key = this.getSubtitleToggleStateKey(this.currentItem, this.currentIndex);
    const next_subtitle_toggle_key = this.getSubtitleToggleStateKey(newCurrentItem, newCurrentIndex);
    if (current_subtitle_toggle_key !== next_subtitle_toggle_key) {
      this.subtitleToggleStateKey = null;
      this.subtitlesEnabled = false;
    }
    const file_changed = this.currentItem?.uid !== newCurrentItem?.uid;
    if (file_changed) {
      this.counted_view_uid = null;
      this.subtitleTrackRefreshToken += 1;
      this.loadedSubtitleTrackSignature = '';
    }
    // A link's part is of the file the page opened with. The next one plays whole.
    if (file_changed && this.currentItem) this.releaseClip();
    const was_casting = this.isCasting();
    const previous_src = this.cast_src ?? this.currentItem?.src ?? null;
    this.currentItem  = newCurrentItem;
    this.currentIndex = newCurrentIndex;
    this.playbackTime = 0;
    // A rebuilt queue hands back the file already playing, whose cast source still holds.
    if (file_changed) this.resetCastSource(was_casting, previous_src);
    this.syncCurrentSingleFileMetadata();
    this.syncCurrentFileMetadata();
    this.syncCurrentChapters();
    this.syncCurrentSubtitles();
    this.updatePageTitleForCurrentItem();
    this.syncCurrentComments();
  }

  // Comments of the file playing, while they are turned on. A URL streamed as it is has none.
  private syncCurrentComments(): void {
    const uid = this.currentItem?.uid;
    if (!uid || this.url || this.music_layout || this.postsService.config?.['Extra']?.['enable_comments'] !== true) {
      this.comments.show(null);
      return;
    }
    this.comments.show({uid, uuid: this.uuid, playlist_id: this.playlist_id, library: this.library});
  }

  // The other playlists of audio, for the pane beside the tracks. Only from a library the
  // viewer may browse: someone else's playlist reached by a share link has none.
  private loadMusicShelf(): void {
    if (this.postsService.config?.['Advanced']?.['multi_user_mode']) {
      const owner = this.library ?? this.postsService.user?.uid;
      if (!this.postsService.isLoggedIn || !owner || this.db_playlist?.user_uid !== owner) return;
    }
    const playlist_id = this.db_playlist?.id;
    const jwt = this.postsService.isLoggedIn ? this.postsService.token : null;
    this.postsService.getPlaylists(false, this.library, true).subscribe({
      next: res => {
        if (this.destroyed) return;
        this.music_shelf = (res?.playlists ?? []).filter(playlist => playlist.id !== playlist_id).map(playlist => {
          const link = playerLink(playlist, true, this.library ? {library: this.library} : {});
          // The art of the file it plays first, as on its card in the library.
          const cover = fileThumbnailURL({uid: playlist.thumbnailFileUid, thumbnailPath: playlist.thumbnailPath,
            thumbnailURL: playlist.thumbnailURL, thumbnail_updated_at: playlist.thumbnail_updated_at}, this.baseStreamPath, jwt, this.library);
          return {id: playlist.id, name: playlist.name, cover, count: playlist.uids?.length ?? 0,
            commands: link.commands, queryParams: link.queryParams};
        });
      },
      // The tracks are there to play without it.
      error: () => { this.music_shelf = []; }
    });
  }

  // Without comments the page is laid out as it always was.
  get hasComments(): boolean {
    return this.comments.comments.length > 0;
  }

  // Whether the list under the player is more than the one file, and so takes a column of its
  // own beside the comments.
  get hasQueue(): boolean {
    return !!this.db_playlist || !!this.sub_id || this.playlist.length > 1;
  }

  // Casting

  // On Android the browser's own controls cast, from their ⋮ menu. The glyph beside Download
  // gets the file ready for them first when it needs a playback link or a copy, then says
  // whether the browser has found a device.
  get nativeCastAvailable(): boolean {
    return this.native_video_controls && this.currentItem?.type !== 'audio/mp3' && this.castSource !== 'unavailable';
  }

  get nativeCastLabel(): string {
    return this.castSource === 'preparing' ? $localize`Getting the file ready to cast` : $localize`Cast`;
  }

  castNatively(): void {
    // The codec Chrome on Android will not cast.
    const needs_copy = this.currentItem?.vcodec === 'av1' && !this.cast_src;
    if (this.castSource === 'needs-link' || needs_copy) {
      this.prepareCast({transcode: needs_copy});
    } else if (this.media) {
      this.announceNativeCast(this.media, this.cast_token);
    }
  }

  prepareCast(request: CastRequest): void {
    const item = this.currentItem;
    if (!item || this.castSource === 'preparing' || this.castSource === 'unavailable') return;
    this.castSource = 'preparing';
    void this.requestCastSource(item, request.transcode, this.cast_token, true);
  }

  private castSourceFor(item: IMedia | null): CastSource {
    if (!item || item.type === 'audio/mp3') return 'unavailable';
    // Without a login in it, as in single-user mode or on a share link, the URL can go as it is.
    if (!this.postsService.isLoggedIn) return 'ready';
    // A playback link only covers the viewer's own files, and takes the sharing permission.
    if (this.library || !this.postsService.hasPermission('sharing')) return 'unavailable';
    return 'needs-link';
  }

  private isCasting(): boolean {
    const state = this.media?.remote?.state;
    return state === 'connecting' || state === 'connected';
  }

  // A new file starts from its own URL. A cast in progress only goes on to it on a source its
  // device can fetch and play, so a URL with the login in it is never handed over, and the
  // <video> stays on the last file's source until the new one's link is in.
  private resetCastSource(was_casting: boolean, previous_src: string | null): void {
    const item = this.currentItem;
    const token = ++this.cast_token;
    const source = this.castSourceFor(item);
    // The codec Chrome on Android will not cast, and the one yt-dlp prefers when it is offered.
    const transcode = item?.vcodec === 'av1';
    if (!was_casting || (source === 'ready' && !transcode)) {
      this.cast_src = null;
      this.castSource = source;
      return;
    }
    if (source === 'unavailable') {
      this.stopCasting();
      this.castSource = source;
      return;
    }
    this.cast_src = previous_src;
    this.castSource = 'preparing';
    void this.requestCastSource(item, transcode, token, false);
  }

  private async requestCastSource(item: IMedia, transcode: boolean, token: number, same_file: boolean): Promise<void> {
    const current = () => token === this.cast_token && !this.destroyed;
    let link: PlaybackLink;
    try {
      link = await firstValueFrom(this.postsService.createPlaybackLink(item.uid, transcode));
    } catch (error) {
      if (current()) this.castSourceFailed(item, error?.status, same_file);
      return;
    }
    if (!current()) return;
    // Absolute, since it is the device that fetches it.
    const url = new URL(link.stream_path, new URL(this.baseStreamPath, document.baseURI)).href;
    if (link.transcode && !link.ready) {
      if (!same_file) {
        // A cast going on to the next file cannot wait out a transcode.
        this.stopCasting();
        this.castSource = this.castSourceFor(item);
        this.postsService.openSnackBar($localize`Casting stopped: a copy of this file that your cast device can play is being made. Cast it again in a while.`);
        return;
      }
      this.postsService.openSnackBar($localize`Making a copy of this file that your cast device can play. This can take a while.`);
      const ready = await this.waitForTranscode(url, current);
      if (!current()) return;
      if (!ready) {
        this.castSource = this.castSourceFor(item);
        this.postsService.openSnackBar($localize`Couldn't make a copy of this file that your cast device can play.`);
        return;
      }
    }
    this.swapCastSource(url, token, same_file);
  }

  private castSourceFailed(item: IMedia, status: number | undefined, same_file: boolean): void {
    if (!same_file) this.stopCasting();
    // Refused for this file, rather than the server being busy or out of reach.
    const refused = status === 401 || status === 403 || status === 404;
    this.castSource = refused ? 'unavailable' : this.castSourceFor(item);
    this.postsService.openSnackBar(status === 503
      ? $localize`Too many playback links are active. Try again later.`
      : refused ? $localize`This file can't be cast.` : $localize`Couldn't get this file ready to cast.`);
  }

  // Asks the link, as an external player would, until its copy is made.
  private async waitForTranscode(url: string, current: () => boolean): Promise<boolean> {
    while (current()) {
      try {
        await firstValueFrom(this.postsService.checkPlaybackLink(url));
        return true;
      } catch (error) {
        if (error?.status !== 503) return false;
      }
      await new Promise(resolve => setTimeout(resolve, CAST_TRANSCODE_POLL_MS));
    }
    return false;
  }

  // For the same file it carries on from where it had got to, and stays paused if it was,
  // since the player plays every file it loads.
  private swapCastSource(url: string, token: number, same_file: boolean): void {
    const media = this.media;
    const resume_time = same_file && Number.isFinite(media?.currentTime) ? media.currentTime : 0;
    const was_paused = same_file && !!media?.paused;
    media?.addEventListener('loadedmetadata', () => {
      if (token !== this.cast_token) return;
      if (resume_time > 0) media.currentTime = Math.min(resume_time, media.duration || resume_time);
      if (was_paused) media.pause();
      // Only now, loaded, does the browser know whether the source can be cast.
      this.castSource = 'ready';
      if (same_file && this.native_video_controls) this.announceNativeCast(media, token);
    }, {once: true});
    this.cast_src = url;
    if (!media) this.castSource = 'ready';
  }

  // The browser's controls list Cast, in their ⋮ menu, only once it has found a device that can
  // play the source, and for a new source that comes some time after it has loaded. Saying the
  // file was ready before then sent people looking for an item that was not there yet.
  private announceNativeCast(media: HTMLVideoElement, token: number): void {
    const remote = media.remote;
    const ready = $localize`Ready to cast. Select Cast in the video's ⋮ menu.`;
    const unconfirmed = $localize`Select Cast in the video's ⋮ menu, if your browser has it.`;
    if (typeof remote?.watchAvailability !== 'function') {
      this.postsService.openSnackBar(unconfirmed);
      return;
    }
    let watch: number | null = null;
    let settled = false;
    const settle = (message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (watch !== null) attempt(() => remote.cancelWatchAvailability(watch)).catch(() => undefined);
      if (token === this.cast_token && !this.destroyed) this.zone.run(() => this.postsService.openSnackBar(message));
    };
    const timer = setTimeout(() => settle(
      $localize`No cast device found yet. Cast appears in the video's ⋮ menu once your browser finds one.`), CAST_DEVICE_WAIT_MS);
    attempt(() => remote.watchAvailability(available => {
      if (available) settle(ready);
    })).then(id => {
      watch = id;
      if (settled) attempt(() => remote.cancelWatchAvailability(id)).catch(() => undefined);
    }, (error: DOMException) => {
      // A phone that does not look for devices in the background lists Cast for every source,
      // and looks once its picker is open.
      settle(error?.name === 'NotSupportedError' ? ready : unconfirmed);
    });
  }

  // Chromium hands a source's codecs to Remote Playback before it knows the duration, and only
  // builds the URL it looks for devices with once it hears them again with the duration: when
  // the element first plays unmuted. A source loaded into an element that already has, such as
  // a playback link swapped in or the next file in the queue, never lists Cast, and prompt() is
  // turned down. Switching disableremoteplayback on and off makes Chromium hear them again.
  // Only the attribute, since the property also drops every availability watch.
  private lookForCastDevices(media: HTMLVideoElement): void {
    if (this.currentItem?.type === 'audio/mp3' || media.hasAttribute('disableremoteplayback')) return;
    // A cast is left alone, since switching remote playback off can end it.
    if (media.remote && media.remote.state !== 'disconnected') return;
    media.setAttribute('disableremoteplayback', '');
    media.removeAttribute('disableremoteplayback');
  }

  // The Remote Playback API has no call that ends a session, but switching it off does.
  private stopCasting(): void {
    const media = this.media;
    if (media?.remote && media.remote.state !== 'disconnected') {
      media.disableRemotePlayback = true;
      media.disableRemotePlayback = false;
    }
    this.cast_src = null;
  }

  // A playback link dies with a server restart, and after six hours, while its file is still
  // there. The file's own URL takes over from where it stopped, with any cast ended first,
  // since that URL has the login in it.
  private onMediaError(): void {
    if (!this.cast_src) return;
    const token = ++this.cast_token;
    const media = this.media;
    const resume_time = Number.isFinite(media?.currentTime) ? media.currentTime : 0;
    this.stopCasting();
    this.castSource = this.castSourceFor(this.currentItem);
    if (media && resume_time > 0) {
      media.addEventListener('loadedmetadata', () => {
        if (token === this.cast_token) media.currentTime = Math.min(resume_time, media.duration || resume_time);
      }, {once: true});
    }
  }

  updatePageTitleForCurrentItem(): void {
    const media_title = this.currentItem?.title ? this.currentItem.title : null;
    this.postsService.setPageTitle(media_title);
  }

  // A play the browser refuses, such as one it will not start without a click, is not an error.
  playVideo(): void {
      this.media?.play()?.catch(() => undefined);
  }

  onClickPlaylistItem(item: IMedia, index: number): void {
    if (item === this.currentItem) return;
    this.updateCurrentItem(item, index);
  }

  // The list under the player: the playlist or subscription being played, the library once
  // Autoplay has queued it, or the one file.
  queueTitle(): string {
    if (this.db_playlist?.name) return this.db_playlist.name;
    if (this.subscription?.name) return this.subscription.name;
    if (this.isSingleFileMode() && this.autoplay_queue_initialized) return $localize`:Player queue title for the library:Library`;
    return $localize`:Player queue title for a single file:Now playing`;
  }

  queueMeta(): string {
    if (this.autoplay_queue_loading) return $localize`Loading your library…`;
    if (this.playlist.length > 1) return $localize`:Player queue position:${this.currentIndex + 1}:position: of ${this.playlist.length}:count:`;
    if (this.isSingleFileMode() && !this.autoplay_enabled) return $localize`Turn on Autoplay to keep playing from your library.`;
    return '';
  }

  // Scrolls the list, and only the list, until the playing row is in it. The page stays where
  // it is, because the video is what is being watched when the next one starts.
  revealCurrentQueueRow(): void {
    const list = this.queueList?.nativeElement;
    const row = list?.querySelector<HTMLElement>('.playlist-row.current');
    if (!list || !row || list.scrollHeight <= list.clientHeight) return;
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = Math.max(0, top - 8);
    }
  }

  toggleAutoplayFromPlaylistRow(event: MouseEvent): void {
    event.stopPropagation();
    this.toggleAutoplay();
  }

  toggleAutoplay(): void {
    this.autoplay_enabled = !this.autoplay_enabled;
    if (this.autoplay_enabled) {
      this.repeat_enabled = false;
      this.saveRepeatMode();
      this.ensureAutoplayQueueReady();
    } else {
      this.pending_autoplay_advance = false;
      this.autoplay_queue_loading = false;
      this.collapseAutoplayQueueToCurrentItem();
    }
    this.saveAutoplayMode();
  }

  toggleRepeat(): void {
    this.repeat_enabled = !this.repeat_enabled;
    if (this.repeat_enabled) {
      this.autoplay_enabled = false;
      this.saveAutoplayMode();
      this.pending_autoplay_advance = false;
      this.autoplay_queue_loading = false;
      this.collapseAutoplayQueueToCurrentItem();
    }
    this.saveRepeatMode();
  }

  canToggleTheaterMode(): boolean {
    return this.currentItem?.type !== 'audio/mp3';
  }

  toggleTheaterMode(): void {
    if (!this.canToggleTheaterMode()) return;
    this.setTheaterMode(!this.theater_mode_enabled);
  }

  private setTheaterMode(enabled: boolean): void {
    // Turning it off cuts short a fade that was bringing it on.
    if (!enabled) this.theater_fade?.skipTransition();
    if (enabled && !this.theater_mode_enabled) this.theater_scroll_top = this.pageScroller()?.scrollTop ?? null;
    this.theater_mode_enabled = enabled;
    this.theater_mode_auto = false;
    this.theater_toolbar_visible = false;
    this.clearTheaterToolbarHideTimer();
    if (enabled && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    document.body.classList.toggle('player-theater-mode-active', enabled);
  }

  private pageScroller(): HTMLElement | null {
    return this.drawerContainer?.scrollable?.getElementRef().nativeElement ?? null;
  }

  onTheaterToolbarMouseEnter(): void {
    if (!this.theater_mode_enabled) return;
    this.theater_toolbar_visible = true;
    this.clearTheaterToolbarHideTimer();
  }

  onTheaterToolbarMouseLeave(): void {
    this.scheduleTheaterToolbarHide();
  }

  private revealTheaterToolbar(): void {
    if (!this.theater_mode_enabled) return;
    this.theater_toolbar_visible = true;
    this.scheduleTheaterToolbarHide();
  }

  private scheduleTheaterToolbarHide(): void {
    if (!this.theater_mode_enabled) return;
    this.clearTheaterToolbarHideTimer();
    this.theater_toolbar_hide_timer = setTimeout(() => {
      this.theater_toolbar_visible = false;
      this.theater_toolbar_hide_timer = null;
    }, THEATER_TOOLBAR_HIDE_DELAY_MS);
  }

  private clearTheaterToolbarHideTimer(): void {
    if (!this.theater_toolbar_hide_timer) return;
    clearTimeout(this.theater_toolbar_hide_timer);
    this.theater_toolbar_hide_timer = null;
  }

  // Auto theater: once the mouse has been left alone a while, theater mode comes on by itself,
  // and moving the mouse turns it off again. Android keeps the browser's own controls, which have
  // no theater mode.
  private watchForAutoTheater(enabled: boolean): void {
    if (enabled && autoTheaterSupported() && !this.native_video_controls) {
      this.auto_theater.start();
    } else {
      this.auto_theater.stop();
    }
  }

  // Whether theater mode may come on by itself just now: not while the video is stopped, or its
  // controls are still up, held there by the mouse resting on them, a menu or the keyboard. Nor
  // while a dialog or the snip panel waits on the viewer, or the video is full screen or in a
  // window of its own.
  private canEnterAutoTheater(): boolean {
    const media = this.media;
    return !this.destroyed && this.show_player && !!this.currentItem && this.canToggleTheaterMode()
      && !this.theater_mode_enabled && !!media && !media.paused && !media.ended
      && !this.mediaControls?.controlsVisible && !this.snip_mode && !this.chapterDropdownOpen
      && !document.fullscreenElement && !document.pictureInPictureElement
      // The menus and dialogs that wait on the viewer are the overlays with a backdrop.
      && !document.querySelector('.cdk-overlay-backdrop');
  }

  // False while something is in the way, to be asked again shortly.
  private onAutoTheaterIdle(): boolean {
    if (this.theater_mode_enabled) return true;
    if (!this.canEnterAutoTheater()) return false;
    this.enterAutoTheater();
    return true;
  }

  private onAutoTheaterMoved(): void {
    if (!this.theater_mode_auto) return;
    this.zone.run(() => this.setTheaterMode(false));
  }

  // Nobody asked for it just then, so it fades in over the page rather than snapping into place,
  // where the browser can and the viewer has not asked for less motion.
  private enterAutoTheater(): void {
    const enter = () => this.zone.run(() => {
      // Asked again, since a fade starts only once the page has been captured.
      if (!this.auto_theater.idle || !this.canEnterAutoTheater()) return;
      this.setTheaterMode(true);
      this.theater_mode_auto = true;
      this.cdr.detectChanges();
    });
    if (typeof document.startViewTransition !== 'function' || document.hidden
        || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      enter();
      return;
    }
    const root = document.documentElement;
    root.classList.add('auto-theater-fade');
    const fade = document.startViewTransition(enter);
    this.theater_fade = fade;
    const done = () => {
      if (this.theater_fade !== fade) return;
      this.theater_fade = null;
      root.classList.remove('auto-theater-fade');
    };
    fade.finished.then(done, done);
  }

  downloadContent(): void {
    if (this.downloading) return;

    const file_count = this.db_playlist?.uids?.length ?? this.file_objs.length;
    const total_size = this.file_objs.reduce((size, file) => size + (Number(file?.size) || 0), 0);
    const playlist_summary = total_size > 0
      ? $localize`${file_count}:playlist file count: files, ${filesize(total_size)}:playlist size:`
      : $localize`${file_count}:playlist file count: files`;
    const dialogRef = openConfirmDialog(this.dialog, {
      dialogTitle: $localize`Download playlist?`,
      dialogText: $localize`Download the entire playlist as a zip (${playlist_summary})? Creating the archive can take a while and use significant disk space.`,
      submitText: $localize`Download`
    });

    dialogRef.afterClosed().pipe(take(1)).subscribe(confirmed => {
      if (confirmed) this.startPlaylistDownload();
    });
  }

  startPlaylistDownload(): void {
    const zipName = this.db_playlist.name;
    this.downloading = true;
    this.playlistDownloadSubscription = this.postsService.downloadPlaylistFromServer(this.playlist_id, this.uuid).subscribe(res => {
      this.downloading = false;
      this.playlistDownloadSubscription = null;
      const blob: Blob = res;
      saveBlob(blob, zipName + '.zip');
    }, err => {
      console.error(err);
      this.downloading = false;
      this.playlistDownloadSubscription = null;
    });
  }

  cancelPlaylistDownload(): void {
    if (!this.downloading) return;

    this.playlistDownloadSubscription?.unsubscribe();
    this.playlistDownloadSubscription = null;
    this.downloading = false;
    this.postsService.openSnackBar($localize`Playlist download cancelled.`);
  }

  downloadFile(): void {
    const filename = this.currentItem?.title ?? this.playlist[0]?.title;
    const ext = (this.currentItem?.type === 'audio/mp3') ? '.mp3' : '.mp4';
    const uid = this.currentItem?.uid ?? this.uid;
    this.downloading = true;
    this.postsService.downloadFileFromServer(uid, this.uuid).subscribe(res => {
      this.downloading = false;
      const blob: Blob = res;
      saveBlob(blob, filename + ext);
    }, err => {
      console.error(err);
      this.downloading = false;
    });
  }

  playlistPostCreationHandler(playlistID: string): void {
    this.router.navigate(['/'], {queryParams: {playlist_id: playlistID}});
  }

  drop(event: CdkDragDrop<string[]>): void {
    moveItemInArray(this.playlist, event.previousIndex, event.currentIndex);
    this.currentIndex = this.playlist.indexOf(this.currentItem);
  }

  // The short link to the file playing, which the player's right-click menu copies. Someone
  // else's library is only watched: nothing is shared from it.
  get currentShareLink(): string | null {
    const share_id = this.currentFile?.share_id;
    return share_id && !this.library ? shareLink(this.postsService.path, share_id) : null;
  }

  openShareDialog(): void {
    // The file playing, which Autoplay may have moved on from the one the page opened with.
    this.openShareDialogFor(this.playlist_id ? this.db_playlist : this.db_file, {
      is_playlist: !!this.playlist_id,
      current_timestamp: (this.media?.currentTime ?? 0) * 1000
    });
  }

  // From the player's right-click menu, which is about the file playing even in a playlist.
  openLinkDialog({start, end}: LinkRequest): void {
    // The dialog is on the page, which a player that fills the screen covers.
    if (document.fullscreenElement) document.exitFullscreen?.()?.catch(() => undefined);
    this.openShareDialogFor(this.currentFile, {
      is_playlist: false,
      current_timestamp: (start ?? this.media?.currentTime ?? 0) * 1000,
      use_timestamp: start !== null,
      part: end !== null ? {start, end} : null
    });
  }

  private openShareDialogFor(shared: DatabaseFile | Playlist, options: Partial<ShareMediaDialogData>): void {
    const dialogRef = this.dialog.open(ShareMediaDialogComponent, {
      data: {
        uid: options.is_playlist ? this.playlist_id : (shared as DatabaseFile).uid,
        share_id: shared.share_id,
        sharing_enabled: shared.sharingEnabled,
        share_expires: shared.share_expires,
        uuid: this.postsService.isLoggedIn ? this.postsService.user.uid : this.uuid,
        ...options
      },
      panelClass: 'kit-dialog-panel',
      width: '520px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });

    // Sharing is all the dialog changes. Fetching the file again rebuilt the queue around the
    // one the page opened with, and so went back to it once Autoplay had moved on.
    dialogRef.afterClosed().subscribe(() => {
      shared.sharingEnabled = dialogRef.componentInstance.sharing_enabled;
      shared.share_expires = dialogRef.componentInstance.share_expires;
    });
  }

  // The Shared window, which opens over any page, has turned sharing off for something. If it is
  // open here, the share dialog would go on saying it is shared.
  private forgetShare(link: SharedLink): void {
    if (link.burn) return;
    const records = link.type === SharedLinkType.PLAYLIST
      ? [this.db_playlist].filter(playlist => playlist?.id === link.id)
      : [this.db_file, this.currentFile, ...(this.file_objs ?? [])].filter(file => file?.uid === link.id);
    for (const record of records) {
      record.sharingEnabled = false;
      record.share_expires = null;
    }
  }

  openFileInfoDialog(): void {
    let file_obj = this.db_file;
    const original_uid = this.currentItem.uid;
    if (this.db_playlist) {
      const idx = this.getPlaylistFileIndexUID(original_uid);
      file_obj = this.file_objs[idx];
    }
    const dialogRef = this.dialog.open(VideoInfoDialogComponent, {
      data: {
        file: file_obj,
        allow_snip: this.canSnipCurrentFile(),
        library: this.library
      },
      panelClass: 'kit-dialog-panel',
      width: '720px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });

    dialogRef.afterClosed().subscribe(() => {
      if (this.db_file) this.db_file = dialogRef.componentInstance.file;
      else if (this.db_playlist) {
        const idx = this.getPlaylistFileIndexUID(original_uid);
        this.file_objs[idx] = dialogRef.componentInstance.file;
      }
      if (this.db_file) {
        this.patchAutoplayQueueFile(dialogRef.componentInstance.file);
      }
      this.syncCurrentFileMetadata();
      if (dialogRef.componentInstance.snip_requested) this.enterSnipMode();
    });
  }

  canSnipCurrentFile(): boolean {
    // A snip needs a real registered file to trim and a duration to lay the track out over.
    return !!this.currentFile?.uid && this.getSnipDuration() > MIN_SNIP_DURATION_SECONDS
      && this.postsService.hasPermission('filemanager') && !this.library;
  }

  getSnipDuration(): number {
    const media_duration = Number(this.mediaElement?.nativeElement?.duration);
    if (Number.isFinite(media_duration) && media_duration > 0) return media_duration;
    const file_duration = Number(this.currentFile?.duration ?? this.db_file?.duration ?? 0);
    return Number.isFinite(file_duration) && file_duration > 0 ? file_duration : 0;
  }

  enterSnipMode(): void {
    if (!this.canSnipCurrentFile()) return;
    const duration = this.getSnipDuration();
    // Seed the selection around where they were watching rather than the whole file, since
    // the point of snipping is usually the moment they just saw.
    const current_time = Math.min(Math.max(this.playbackTime, 0), Math.max(duration - MIN_SNIP_DURATION_SECONDS, 0));
    this.snip_start = current_time;
    this.snip_end = Math.min(duration, Math.max(current_time + 30, current_time + MIN_SNIP_DURATION_SECONDS));
    this.snip_mode = true;
    this.snip_percent = 0;
    this.media?.pause();
    this.cdr.detectChanges();
  }

  exitSnipMode(): void {
    this.snip_mode = false;
    this.snip_in_progress = false;
    this.snip_percent = 0;
    this.clearSnipPoll();
    this.cdr.detectChanges();
  }

  clearSnipPoll(): void {
    if (this.snip_poll_timer) {
      clearTimeout(this.snip_poll_timer);
      this.snip_poll_timer = null;
    }
    if (this.snip_seek_timer) {
      clearTimeout(this.snip_seek_timer);
      this.snip_seek_timer = null;
    }
  }

  /**
   * Keep the knobs from crossing. The slider enforces this while dragging, but the
   * handlers below also run for programmatic changes, so clamp here as the single source
   * of truth.
   */
  onSnipStartChange(value: number): void {
    const duration = this.getSnipDuration();
    const clamped = Math.min(Math.max(Number(value) || 0, 0), Math.max(duration - MIN_SNIP_DURATION_SECONDS, 0));
    this.snip_start = clamped;
    if (this.snip_end - this.snip_start < MIN_SNIP_DURATION_SECONDS) {
      this.snip_end = Math.min(duration, this.snip_start + MIN_SNIP_DURATION_SECONDS);
    }
    this.seekWithinSnip(this.snip_start);
  }

  onSnipEndChange(value: number): void {
    const duration = this.getSnipDuration();
    const clamped = Math.min(Math.max(Number(value) || 0, MIN_SNIP_DURATION_SECONDS), duration);
    this.snip_end = clamped;
    if (this.snip_end - this.snip_start < MIN_SNIP_DURATION_SECONDS) {
      this.snip_start = Math.max(0, this.snip_end - MIN_SNIP_DURATION_SECONDS);
    }
    this.seekWithinSnip(this.snip_end);
  }

  seekWithinSnip(time: number): void {
    // Scrubbing a knob should preview that edge, which is the whole reason to pick the
    // range against the video rather than in a number field. valueChange fires on every
    // pixel of a drag, so coalesce them: seeking a large file on each event makes
    // scrubbing stutter.
    if (!this.media || this.snip_in_progress) return;
    this.playbackTime = time;
    if (this.snip_seek_timer) clearTimeout(this.snip_seek_timer);
    this.snip_seek_timer = setTimeout(() => {
      this.snip_seek_timer = null;
      if (this.destroyed || !this.media) return;
      this.media.currentTime = time;
    }, SNIP_SEEK_DEBOUNCE_MS);
  }

  getSnipSelectionLength(): number {
    return Math.max(0, this.snip_end - this.snip_start);
  }

  snipSelectionValid(): boolean {
    return this.getSnipSelectionLength() >= MIN_SNIP_DURATION_SECONDS;
  }

  // An arrow property rather than a method: mat-slider's displayWith calls this detached
  // from the component, so a prototype method would lose `this`.
  formatSnipTimestamp = (seconds: number): string => this.formatChapterTimestamp(seconds);

  previewSnip(): void {
    if (!this.media || !this.snipSelectionValid()) return;
    this.media.currentTime = this.snip_start;
    this.playVideo();
  }

  confirmSnip(): void {
    if (!this.snipSelectionValid() || this.snip_in_progress) return;
    const file_uid = this.currentFile?.uid;
    if (!file_uid) return;

    this.snip_in_progress = true;
    this.snip_percent = 0;
    this.media?.pause();

    this.postsService.snipFile(file_uid, this.snip_start, this.snip_end).subscribe(res => {
      if (!res?.success || !res.job_uid) {
        this.failSnip(res?.error);
        return;
      }
      this.pollSnipStatus(res.job_uid);
    }, err => {
      console.error(err);
      this.failSnip();
    });
  }

  pollSnipStatus(job_uid: string): void {
    this.clearSnipPoll();
    this.postsService.getSnipStatus(job_uid).subscribe(res => {
      if (this.destroyed) return;
      if (!res?.success) {
        this.failSnip(res?.error);
        return;
      }

      this.snip_percent = Math.round(Number(res.percent) || 0);

      if (res.status === 'complete') {
        this.snip_in_progress = false;
        this.snip_mode = false;
        this.clearSnipPoll();
        this.postsService.openSnackBar($localize`Snip created successfully.`);
        this.cdr.detectChanges();
        return;
      }
      if (res.status === 'failed') {
        this.failSnip(res.error);
        return;
      }

      this.cdr.detectChanges();
      this.snip_poll_timer = setTimeout(() => this.pollSnipStatus(job_uid), SNIP_STATUS_POLL_INTERVAL_MS);
    }, err => {
      console.error(err);
      this.failSnip();
    });
  }

  failSnip(error: string = null): void {
    this.snip_in_progress = false;
    this.snip_percent = 0;
    this.clearSnipPoll();
    this.postsService.openSnackBar(error || $localize`Failed to snip video.`);
    this.cdr.detectChanges();
  }

  getPlaylistFileIndexUID(uid: string): number {
    return this.file_objs.findIndex(file_obj => file_obj['uid'] === uid);
  }

  setPlaybackTimestamp(time: number): void {
    if (this.media) this.media.currentTime = time;
    this.playbackTime = time;
    this.refreshCurrentChapterState(time);
  }

  togglePlayback(to_play: boolean): void {
    if (to_play) {
      this.playVideo();
    } else {
      this.media?.pause();
    }
  }

  setPlaybackRate(speed: number): void {
    if (this.media) this.media.playbackRate = speed;
  }

  initPlaybackModeToggles(): void {
    this.autoplay_enabled = localStorage.getItem(AUTOPLAY_STORAGE_KEY) === 'true';
    this.repeat_enabled = localStorage.getItem(REPEAT_STORAGE_KEY) === 'true';
    if (this.autoplay_enabled && this.repeat_enabled) {
      this.repeat_enabled = false;
      this.saveRepeatMode();
    }
  }

  saveAutoplayMode(): void {
    localStorage.setItem(AUTOPLAY_STORAGE_KEY, `${this.autoplay_enabled}`);
  }

  saveRepeatMode(): void {
    localStorage.setItem(REPEAT_STORAGE_KEY, `${this.repeat_enabled}`);
  }

  parseSortOrder(sortOrder: string): number {
    return sortOrder === '1' ? 1 : -1;
  }

  parseFileTypeFilter(fileTypeFilter: string): FileTypeFilter {
    if (fileTypeFilter === FileTypeFilter.AUDIO_ONLY || fileTypeFilter === FileTypeFilter.VIDEO_ONLY || fileTypeFilter === FileTypeFilter.BOTH) {
      return fileTypeFilter;
    }
    return null;
  }

  createMediaObject(file_obj: DatabaseFile): IMedia {
    const mime_type = file_obj.isAudio ? 'audio/mp3' : 'video/mp4';
    const hasChapterPayload = Array.isArray(file_obj.chapters);
    const normalizedChapters = hasChapterPayload ? this.normalizeChapters(file_obj.chapters) : undefined;
    const hasSubtitlePayload = Array.isArray(file_obj.subtitles);
    const normalizedSubtitles = hasSubtitlePayload ? this.normalizeSubtitles(file_obj.subtitles, file_obj.uid) : undefined;
    if (hasChapterPayload && file_obj.uid) {
      this.chapterCacheByUID.set(file_obj.uid, normalizedChapters);
    }
    if (hasSubtitlePayload && file_obj.uid) {
      this.subtitleCacheByUID.set(file_obj.uid, normalizedSubtitles);
    }
    const mediaObject: IMedia = {
      title: file_obj.title,
      src: this.createStreamURL(file_obj),
      type: mime_type,
      label: file_obj.title,
      url: file_obj.url,
      uid: file_obj.uid,
      chapters: normalizedChapters,
      subtitles: normalizedSubtitles,
      thumbnail: fileThumbnailURL(file_obj, this.baseStreamPath, this.postsService.isLoggedIn ? this.postsService.token : null, this.library),
      duration: formatDuration(file_obj.duration),
      uploader: file_obj.uploader || '',
      vcodec: file_obj.vcodec ?? null
    };
    return mediaObject;
  }

  createStreamURL(file_obj: DatabaseFile): string {
    const normalizedBaseStreamPath = this.baseStreamPath.endsWith('/')
      ? this.baseStreamPath.slice(0, -1)
      : this.baseStreamPath;
    let fullLocation = `${normalizedBaseStreamPath}/stream?uid=${encodeURIComponent(file_obj.uid)}`;

    fullLocation += `&type=${file_obj.isAudio ? 'audio' : 'video'}`;

    if (this.postsService.isLoggedIn) {
      fullLocation += `&jwt=${this.postsService.token}`;
    }

    if (this.uuid) {
      fullLocation += `&uuid=${this.uuid}`;
    }

    if (this.library) {
      fullLocation += `&library=${encodeURIComponent(this.library)}`;
    }

    if (this.sub_id) {
      fullLocation += `&sub_id=${this.sub_id}`;
    } else if (this.playlist_id) {
      fullLocation += `&playlist_id=${this.playlist_id}`;
    }

    return fullLocation;
  }

  createSubtitleTrackURL(uid: string, index = 0): string {
    const normalizedBaseStreamPath = this.baseStreamPath.endsWith('/')
      ? this.baseStreamPath.slice(0, -1)
      : this.baseStreamPath;
    let fullLocation = `${normalizedBaseStreamPath}/streamSubtitle?uid=${encodeURIComponent(uid)}&index=${index}`;

    if (this.postsService.isLoggedIn) {
      fullLocation += `&jwt=${this.postsService.token}`;
    }

    if (this.uuid) {
      fullLocation += `&uuid=${this.uuid}`;
    }

    if (this.library) {
      fullLocation += `&library=${encodeURIComponent(this.library)}`;
    }

    if (this.sub_id) {
      fullLocation += `&sub_id=${this.sub_id}`;
    } else if (this.playlist_id) {
      // Carried for the same reason the stream URL carries it: a shared playlist is what
      // authorizes this request, and the server checks the file is one of its members.
      fullLocation += `&playlist_id=${this.playlist_id}`;
    }

    return fullLocation;
  }

  shouldAutoloadWholeLibraryQueue(): boolean {
    return this.isSingleFileMode() && this.playlist.length <= 1;
  }

  isSingleFileMode(): boolean {
    return !!this.uid && !this.playlist_id && !this.sub_id;
  }

  collapseAutoplayQueueToCurrentItem(): void {
    if (!this.isSingleFileMode() || !this.autoplay_queue_initialized || !this.currentItem) {
      return;
    }
    this.playlist = [this.currentItem];
    this.currentIndex = 0;
    this.autoplay_queue_initialized = false;
  }

  ensureAutoplayQueueReady(): void {
    if (!this.shouldAutoloadWholeLibraryQueue() || this.autoplay_queue_loading || this.autoplay_queue_initialized) {
      return;
    }

    this.autoplay_queue_loading = true;
    const sort: Sort = {
      by: this.queue_sort_by,
      order: this.queue_sort_order
    };
    const fileTypeFilter = this.resolveQueueFileTypeFilter();
    const textSearch = this.queue_search?.trim() ? this.queue_search.trim() : null;
    const queueSubID = this.queue_sub_id || null;

    this.postsService.getAllFiles(sort, null, textSearch, fileTypeFilter, this.queue_favorite_filter, queueSubID, false, this.queue_category_filter_uids, this.library, this.queue_watch_later_filter).subscribe(res => {
      if (!this.autoplay_enabled) {
        this.autoplay_queue_loading = false;
        this.pending_autoplay_advance = false;
        return;
      }

      this.autoplay_queue_loading = false;
      const files = res['files'] ?? [];
      if (files.length === 0) return;

      const current_uid = this.currentItem?.uid || this.uid;
      this.autoplay_queue_file_objs = files;
      const newPlaylist = files.map(file_obj => this.createMediaObject(file_obj));
      const currentIndex = newPlaylist.findIndex(file_obj => file_obj.uid === current_uid);
      if (currentIndex === -1) return;

      this.playlist = newPlaylist;
      this.updateCurrentItem(this.playlist[currentIndex], currentIndex);
      this.autoplay_queue_initialized = true;

      if (this.pending_autoplay_advance) {
        this.pending_autoplay_advance = false;
        this.advanceToNextVideo();
      }
    }, err => {
      console.error('Failed to load autoplay queue');
      console.error(err);
      this.autoplay_queue_loading = false;
      this.pending_autoplay_advance = false;
    });
  }

  syncCurrentSingleFileMetadata(): void {
    if (!this.isSingleFileMode() || !this.currentItem?.uid) {
      return;
    }

    const current_file = this.autoplay_queue_file_objs.find(file_obj => file_obj.uid === this.currentItem.uid);
    if (current_file) {
      this.db_file = current_file;
    }
  }

  syncCurrentFileMetadata(): void {
    const current_uid = this.currentItem?.uid;
    if (!current_uid) {
      this.currentFile = null;
      return;
    }

    if (this.playlist_id) {
      this.currentFile = this.file_objs.find(file_obj => file_obj.uid === current_uid) ?? null;
      return;
    }

    if (this.sub_id) {
      this.currentFile = this.subscription?.videos?.find(file_obj => file_obj.uid === current_uid) ?? null;
      return;
    }

    if (this.db_file?.uid === current_uid) {
      this.currentFile = this.db_file;
      return;
    }

    this.currentFile = this.autoplay_queue_file_objs.find(file_obj => file_obj.uid === current_uid) ?? null;
  }

  syncCurrentChapters(): void {
    const current_uid = this.currentItem?.uid;
    if (Array.isArray(this.currentItem?.chapters)) {
      this.currentChapters = this.currentItem.chapters;
      if (current_uid) {
        this.chapterCacheByUID.set(current_uid, this.currentChapters);
      }
    } else if (current_uid && this.chapterCacheByUID.has(current_uid)) {
      this.currentChapters = this.chapterCacheByUID.get(current_uid) ?? [];
      this.currentItem.chapters = this.currentChapters;
    } else {
      this.currentChapters = [];
    }

    this.refreshCurrentChapterState();
    this.ensureCurrentItemPlaybackMetadataLoaded();
    this.chapterDropdownOpen = false;
  }

  syncCurrentSubtitles(): void {
    const current_uid = this.currentItem?.uid;
    if (Array.isArray(this.currentItem?.subtitles)) {
      this.currentSubtitleTracks = this.currentItem.subtitles;
      if (current_uid) {
        this.subtitleCacheByUID.set(current_uid, this.currentSubtitleTracks);
      }
    } else if (current_uid && this.subtitleCacheByUID.has(current_uid)) {
      this.currentSubtitleTracks = this.subtitleCacheByUID.get(current_uid) ?? [];
      this.currentItem.subtitles = this.currentSubtitleTracks;
    } else {
      this.currentSubtitleTracks = [];
    }
    this.syncSubtitleToggleState();
    this.refreshMediaSubtitleTracks();
  }

  normalizeChapters(chapters: DatabaseFile['chapters']): IChapter[] {
    if (!Array.isArray(chapters)) return [];

    return chapters
      .map(chapter => {
        const start_time = Number(chapter.start_time);
        const end_time = Number(chapter.end_time);
        const title = typeof chapter.title === 'string' ? chapter.title.trim() : '';
        if (!Number.isFinite(start_time) || start_time < 0) return null;
        if (!Number.isFinite(end_time) || end_time <= start_time) return null;
        if (!title) return null;
        return {title, start_time, end_time};
      })
      .filter((chapter): chapter is IChapter => !!chapter);
  }

  normalizeSubtitles(subtitles: DatabaseFile['subtitles'], uid: string = null): ISubtitleTrack[] {
    if (!Array.isArray(subtitles)) return [];

    return subtitles
      .map((subtitle, index) => {
        const label = typeof subtitle.label === 'string' ? subtitle.label.trim() : '';
        const language = typeof subtitle.language === 'string' ? subtitle.language.trim().toLowerCase() : '';
        if (!label || !language || !uid) return null;

        return {
          label,
          language,
          kind: typeof subtitle.kind === 'string' && subtitle.kind.trim() !== '' ? subtitle.kind.trim() : 'subtitles',
          default: subtitle.default === true || index === 0,
          src: this.createSubtitleTrackURL(uid, index)
        };
      })
      .filter(Boolean) as ISubtitleTrack[];
  }

  getSubtitleTrackSignature(subtitles: ISubtitleTrack[] = []): string {
    if (!Array.isArray(subtitles) || subtitles.length === 0) return '';
    return subtitles
      .map(subtitle => `${subtitle.language ?? ''}:${subtitle.label ?? ''}:${subtitle.src ?? ''}:${subtitle.default === true}`)
      .join('|');
  }

  getSubtitleToggleStateKey(item: IMedia = this.currentItem, item_index = this.currentIndex): string | null {
    if (!item) return null;
    return item.uid || item.url || `${item_index}:${item.title ?? ''}`;
  }

  getAvailableMediaTextTrackCount(): number {
    const media_element = this.mediaElement?.nativeElement;
    return media_element?.textTracks?.length ?? 0;
  }

  canToggleSubtitles(): boolean {
    return this.currentItem?.type !== 'audio/mp3'
      && (this.currentSubtitleTracks.length > 0 || this.getAvailableMediaTextTrackCount() > 0);
  }

  syncSubtitleToggleState(): void {
    if (!this.canToggleSubtitles()) {
      this.subtitlesEnabled = false;
      return;
    }

    const subtitle_toggle_key = this.getSubtitleToggleStateKey();
    if (subtitle_toggle_key && this.subtitleToggleStateKey !== subtitle_toggle_key) {
      this.subtitleToggleStateKey = subtitle_toggle_key;
      this.subtitlesEnabled = true;
    }
  }

  disableSubtitleTracks(): void {
    const media_element = this.mediaElement?.nativeElement;
    if (!media_element?.textTracks) return;

    for (let i = 0; i < media_element.textTracks.length; i++) {
      media_element.textTracks[i].mode = 'disabled';
    }
  }

  toggleSubtitles(): void {
    if (!this.canToggleSubtitles()) return;
    this.subtitlesEnabled = !this.subtitlesEnabled;
    this.showDefaultSubtitleTrack();
  }

  refreshMediaSubtitleTracks(): void {
    const media_element = this.mediaElement?.nativeElement;
    const subtitle_signature = this.getSubtitleTrackSignature(this.currentSubtitleTracks);

    if (!media_element || this.currentItem?.type === 'audio/mp3') {
      this.loadedSubtitleTrackSignature = subtitle_signature;
      queueMicrotask(() => this.showDefaultSubtitleTrack());
      return;
    }

    this.cdr.detectChanges();
    queueMicrotask(() => {
      if (this.destroyed) {
        return;
      }
      this.attachSubtitleTrackListener();
      const should_reload_media = media_element.readyState > 0
        && subtitle_signature !== this.loadedSubtitleTrackSignature
        && typeof media_element.load === 'function';

      this.loadedSubtitleTrackSignature = subtitle_signature;
      if (!should_reload_media) {
        this.showDefaultSubtitleTrack();
        return;
      }

      const refresh_token = ++this.subtitleTrackRefreshToken;
      const current_uid = this.currentItem?.uid ?? null;
      const resume_playback = !media_element.paused && !media_element.ended;
      const resume_time = Number.isFinite(media_element.currentTime) ? media_element.currentTime : 0;
      const restore_media_state = () => {
        if (refresh_token !== this.subtitleTrackRefreshToken || current_uid !== (this.currentItem?.uid ?? null)) {
          return;
        }

        if (resume_time > 0) {
          try {
            const duration = Number.isFinite(media_element.duration) && media_element.duration > 0
              ? media_element.duration
              : resume_time;
            media_element.currentTime = Math.min(resume_time, duration);
          } catch (e) {
            // Non-fatal.
          }
        }

        this.showDefaultSubtitleTrack();
        if (resume_playback) {
          try {
            const play_result = media_element.play();
            if (play_result && typeof play_result.catch === 'function') {
              play_result.catch(() => undefined);
            }
          } catch (e) {
            // Non-fatal.
          }
        }
      };

      media_element.addEventListener('loadedmetadata', restore_media_state, { once: true });
      media_element.load();
    });
  }

  private unloadMediaElement(): void {
    const media_element = this.mediaElement?.nativeElement;
    if (!media_element) {
      return;
    }

    try {
      media_element.pause?.();
    } catch (e) {
      // Non-fatal cleanup.
    }

    // Removing the source before reloading aborts any in-flight fetch so route changes
    // do not trigger a fallback load against the current document.
    if (typeof media_element.removeAttribute === 'function') {
      media_element.removeAttribute('src');
    }

    try {
      media_element.load?.();
    } catch (e) {
      // Non-fatal cleanup.
    }
  }

  showDefaultSubtitleTrack(): void {
    const media_element = this.mediaElement?.nativeElement;
    if (!media_element || !media_element.textTracks) return;

    if (!this.subtitlesEnabled) {
      this.disableSubtitleTracks();
      return;
    }

    if (media_element.textTracks.length === 0) {
      this.scheduleDefaultSubtitleTrackActivation();
      return;
    }

    const default_track_index = this.currentSubtitleTracks.length > 0
      ? Math.max(0, this.currentSubtitleTracks.findIndex(track => track.default))
      : 0;
    for (let i = 0; i < media_element.textTracks.length; i++) {
      media_element.textTracks[i].mode = i === default_track_index ? 'showing' : 'disabled';
    }
  }

  attachSubtitleTrackListener(): void {
    const media_element = this.mediaElement?.nativeElement;
    const text_tracks = media_element?.textTracks as (TextTrackList & EventTarget) | undefined;
    if (!text_tracks || typeof text_tracks.addEventListener !== 'function') return;

    if (this.subtitleTrackList && this.subtitleTrackAddListener && typeof this.subtitleTrackList.removeEventListener === 'function') {
      this.subtitleTrackList.removeEventListener('addtrack', this.subtitleTrackAddListener);
    }

    this.subtitleTrackList = text_tracks;
    this.subtitleTrackAddListener = () => {
      queueMicrotask(() => {
        this.syncSubtitleToggleState();
        this.cdr.detectChanges();
        this.showDefaultSubtitleTrack();
      });
    };
    text_tracks.addEventListener('addtrack', this.subtitleTrackAddListener);
  }

  scheduleDefaultSubtitleTrackActivation(): void {
    if (this.subtitleTrackActivationTimer) {
      clearTimeout(this.subtitleTrackActivationTimer);
    }
    this.subtitleTrackActivationTimer = setTimeout(() => {
      this.subtitleTrackActivationTimer = null;
      this.showDefaultSubtitleTrack();
    }, 150);
  }

  jumpToChapter(chapter: IChapter): void {
    if (!this.media) return;
    const target_time = Math.floor(chapter.start_time);
    this.setPlaybackTimestamp(target_time);
    this.refreshCurrentChapterState(target_time);
  }

  toggleChapterDropdown(event: MouseEvent): void {
    event.stopPropagation();
    this.chapterDropdownOpen = !this.chapterDropdownOpen;
  }

  onPlayerMouseMove(): void {
    this.revealTheaterToolbar();
  }

  selectChapterFromDropdown(chapter: IChapter, event: MouseEvent): void {
    event.stopPropagation();
    this.jumpToChapter(chapter);
    this.chapterDropdownOpen = false;
  }

  getCurrentChapter(): IChapter | null {
    if (this.currentChapters.length === 0) return null;
    const current_time = this.media?.currentTime ?? 0;
    const active_chapter = this.currentChapters.find(chapter => current_time >= chapter.start_time && current_time < chapter.end_time);
    return active_chapter ?? this.currentChapters[0];
  }

  formatChapterTimestamp(total_seconds: number): string {
    const safe_seconds = Math.max(0, Math.floor(total_seconds || 0));
    const hours = Math.floor(safe_seconds / 3600);
    const minutes = Math.floor((safe_seconds % 3600) / 60);
    const seconds = safe_seconds % 60;

    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  patchAutoplayQueueFile(updated_file: DatabaseFile): void {
    const idx = this.autoplay_queue_file_objs.findIndex(file_obj => file_obj.uid === updated_file.uid);
    if (idx >= 0) {
      this.autoplay_queue_file_objs[idx] = updated_file;
    }
  }

  onPlaybackTimeUpdate(): void {
    this.playbackTime = this.media?.currentTime ?? 0;
    this.refreshCurrentChapterState(this.playbackTime);
    this.watchClipEnd();
  }

  refreshCurrentChapterState(current_time = this.media?.currentTime ?? this.playbackTime): void {
    this.playbackTime = current_time;
    if (this.currentChapters.length === 0) {
      this.activeChapterIndex = -1;
      this.currentChapterLabel = $localize`Chapters`;
      return;
    }

    const next_active_index = this.currentChapters.findIndex(chapter => current_time >= chapter.start_time && current_time < chapter.end_time);
    this.activeChapterIndex = next_active_index >= 0 ? next_active_index : 0;
    this.currentChapterLabel = this.currentChapters[this.activeChapterIndex]?.title ?? $localize`Chapters`;
  }

  ensureCurrentItemPlaybackMetadataLoaded(): void {
    const current_uid = this.currentItem?.uid;
    if (!current_uid || this.chapterLoadInFlight.has(current_uid)) {
      return;
    }

    if (this.chapterCacheByUID.has(current_uid) && this.subtitleCacheByUID.has(current_uid)) {
      this.applyChaptersToMedia(current_uid, this.chapterCacheByUID.get(current_uid) ?? []);
      this.applySubtitlesToMedia(current_uid, this.subtitleCacheByUID.get(current_uid) ?? []);
      return;
    }

    this.chapterLoadInFlight.add(current_uid);
    this.postsService.getFile(current_uid, this.uuid, this.library).subscribe(res => {
      this.chapterLoadInFlight.delete(current_uid);
      const normalized_chapters = this.normalizeChapters(res?.file?.chapters);
      const normalized_subtitles = this.normalizeSubtitles(res?.file?.subtitles, current_uid);
      this.chapterCacheByUID.set(current_uid, normalized_chapters);
      this.subtitleCacheByUID.set(current_uid, normalized_subtitles);
      this.applyChaptersToMedia(current_uid, normalized_chapters);
      this.applySubtitlesToMedia(current_uid, normalized_subtitles);
    }, () => {
      this.chapterLoadInFlight.delete(current_uid);
    });
  }

  applyChaptersToMedia(uid: string, chapters: IChapter[]): void {
    const playlist_item = this.playlist.find(media => media.uid === uid);
    if (playlist_item) {
      playlist_item.chapters = chapters;
    }

    const current_queue_file = this.autoplay_queue_file_objs.find(file_obj => file_obj.uid === uid);
    if (current_queue_file) {
      current_queue_file.chapters = chapters;
    }

    if (this.db_file?.uid === uid) {
      this.db_file.chapters = chapters;
    }

    if (this.currentFile?.uid === uid) {
      this.currentFile.chapters = chapters;
    }

    if (this.currentItem?.uid === uid) {
      this.currentItem.chapters = chapters;
      this.currentChapters = chapters;
      this.refreshCurrentChapterState();
    }
  }

  applySubtitlesToMedia(uid: string, subtitles: ISubtitleTrack[]): void {
    const playlist_item = this.playlist.find(media => media.uid === uid);
    if (playlist_item) {
      playlist_item.subtitles = subtitles;
    }

    const current_queue_file = this.autoplay_queue_file_objs.find(file_obj => file_obj.uid === uid);
    if (current_queue_file) {
      current_queue_file.subtitles = subtitles.map(({label, language, kind, default: is_default}) => ({
        label,
        language,
        kind,
        default: is_default
      }));
    }

    if (this.db_file?.uid === uid) {
      this.db_file.subtitles = subtitles.map(({label, language, kind, default: is_default}) => ({
        label,
        language,
        kind,
        default: is_default
      }));
    }

    if (this.currentFile?.uid === uid) {
      this.currentFile.subtitles = subtitles.map(({label, language, kind, default: is_default}) => ({
        label,
        language,
        kind,
        default: is_default
      }));
    }

    if (this.currentItem?.uid === uid) {
      this.currentItem.subtitles = subtitles;
      this.currentSubtitleTracks = subtitles;
      this.syncSubtitleToggleState();
      this.refreshMediaSubtitleTracks();
    }
  }

  resolveQueueFileTypeFilter(): FileTypeFilter {
    if (this.queue_file_type_filter) {
      return this.queue_file_type_filter;
    }
    if (this.db_file) {
      return this.db_file.isAudio ? FileTypeFilter.AUDIO_ONLY : FileTypeFilter.VIDEO_ONLY;
    }
    return FileTypeFilter.BOTH;
  }

  parseCategoryFilterUids(raw_value: string | null): string[] {
    if (!raw_value) {
      return [];
    }

    return raw_value.split(',')
      .map(category_uid => category_uid.trim())
      .filter(category_uid => !!category_uid);
  }

  repeatCurrentVideo(): void {
    if (!this.media) return;
    // A part that runs to the end of the file plays again from its own start.
    this.media.currentTime = this.clip?.start ?? 0;
    this.playVideo();
  }

  advanceToNextVideo(): boolean {
    const nextIndex = this.currentIndex + 1;
    if (nextIndex >= this.playlist.length) {
      return false;
    }
    this.updateCurrentItem(this.playlist[nextIndex], nextIndex);
    return true;
  }

  shuffleArray(array: unknown[]): void {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
  }
}
