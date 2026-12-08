import {
  AfterViewChecked, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener, Input, NgZone,
  OnChanges, OnDestroy, Output, SimpleChanges, ViewChild
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatIcon } from '@angular/material/icon';
import { MatTooltip } from '@angular/material/tooltip';
import type { IMedia } from '../player.component';
import { durationSeconds, formatDuration } from '../../utils/file-display';

/** A playlist the pane beside the tracks offers, ready to show and to link to. */
export interface MusicShelfItem {
  id: string;
  name: string;
  cover: string | null;
  count: number;
  commands: unknown[];
  queryParams: Record<string, string>;
}

// Previous starts the track again, rather than going to the one before, once it is this far in.
const RESTART_AFTER_S = 3;
const MEDIA_EVENTS = ['play', 'pause', 'playing', 'timeupdate', 'durationchange', 'loadedmetadata', 'volumechange', 'emptied', 'ended'];
const MEDIA_SESSION_ACTIONS: MediaSessionAction[] = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto'];

/*************************************************
 * A playlist of audio, shown as music: its tracks
 * in the middle, the other playlists of audio in a
 * pane beside them, and what plays in a bar along
 * the bottom of the screen.
 *
 * The player keeps the media element and decides
 * what plays: this only shows it, and asks for
 * another track.
 ************************************************/
@Component({
  selector: 'app-music-player',
  templateUrl: './music-player.component.html',
  styleUrls: ['./music-player.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIcon, MatTooltip, RouterLink]
})
export class MusicPlayerComponent implements OnChanges, AfterViewChecked, OnDestroy {
  @Input() media: HTMLVideoElement | null = null;
  @Input() items: IMedia[] = [];
  @Input() currentIndex = 0;
  @Input() title = '';
  @Input() playlists: MusicShelfItem[] = [];
  @Input() repeat = false;
  @Output() selectItem = new EventEmitter<number>();
  @Output() toggleRepeat = new EventEmitter<void>();

  playing = false;
  time = 0;
  duration = 0;
  volume = 1;
  muted = false;
  // Art that failed to load, such as a site's that is gone. An icon shows instead.
  readonly failed_images = new Set<string>();

  readonly playLabel = $localize`Play`;
  readonly pauseLabel = $localize`Pause`;
  readonly muteLabel = $localize`Mute`;
  readonly unmuteLabel = $localize`Unmute`;
  readonly previousLabel = $localize`:Music player button that goes back a track:Previous track`;
  readonly nextLabel = $localize`:Music player button that goes on to the next track:Next track`;
  readonly loopLabel = $localize`:Loop toggle label:Loop`;
  readonly playlistLabel = $localize`Playlist`;

  @ViewChild('tracks') tracksList?: ElementRef<HTMLElement>;

  private listening: HTMLVideoElement | null = null;
  private reveal_current = false;
  private readonly onMediaEvent = () => {
    this.readMedia();
    this.cdr.markForCheck();
  };

  constructor(private cdr: ChangeDetectorRef, private zone: NgZone) {}

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['media']) this.listen(this.media);
    if (changes['currentIndex'] && !changes['currentIndex'].firstChange) this.reveal_current = true;
    if (changes['items'] || changes['currentIndex'] || changes['title']) this.updateMediaSession();
  }

  ngAfterViewChecked(): void {
    if (!this.reveal_current) return;
    this.reveal_current = false;
    // Into view when it moves on by itself, short of the bar it would otherwise sit under.
    const row = this.tracksList?.nativeElement.querySelector<HTMLElement>('.music-track.current');
    if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({block: 'nearest'});
  }

  ngOnDestroy(): void {
    this.listen(null);
    const session = mediaSession();
    if (!session) return;
    for (const action of MEDIA_SESSION_ACTIONS) setActionHandler(session, action, null);
    session.metadata = null;
  }

  get current(): IMedia | null {
    return this.items[this.currentIndex] ?? null;
  }

  get hasNext(): boolean {
    return this.currentIndex + 1 < this.items.length;
  }

  // The playlist's art: the first track's, as on its card in the library.
  get cover(): string | null {
    return this.image(this.items[0]?.thumbnail);
  }

  get totalDuration(): string {
    return formatDuration(this.items.reduce((total, item) => total + durationSeconds(item.duration), 0));
  }

  get progress(): number {
    return this.duration > 0 ? Math.min(100, (this.time / this.duration) * 100) : 0;
  }

  get shownVolume(): number {
    return this.muted ? 0 : this.volume;
  }

  image(src: string | null | undefined): string | null {
    return src && src !== 'local' && !this.failed_images.has(src) ? src : null;
  }

  imageFailed(src: string): void {
    this.failed_images.add(src);
    this.cdr.markForCheck();
  }

  formatTime(seconds: number): string {
    return formatDuration(seconds) || '0:00';
  }

  togglePlay(): void {
    const media = this.media;
    if (!media) return;
    if (media.paused) media.play()?.catch(() => undefined);
    else media.pause();
  }

  // The current track plays or pauses; any other is asked for.
  selectTrack(index: number): void {
    if (index === this.currentIndex) this.togglePlay();
    else this.selectItem.emit(index);
  }

  previous(): void {
    const media = this.media;
    if (media && (this.currentIndex === 0 || media.currentTime > RESTART_AFTER_S)) {
      media.currentTime = 0;
      return;
    }
    if (this.currentIndex > 0) this.selectItem.emit(this.currentIndex - 1);
  }

  next(): void {
    if (this.hasNext) this.selectItem.emit(this.currentIndex + 1);
  }

  seek(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (!this.media || !Number.isFinite(value)) return;
    this.media.currentTime = value;
    this.time = value;
  }

  setVolume(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (!this.media || !Number.isFinite(value)) return;
    this.media.volume = Math.min(1, Math.max(0, value));
    this.media.muted = value === 0;
  }

  toggleMute(): void {
    if (!this.media) return;
    // Back to a volume that can be heard, for one dragged all the way down.
    if (this.media.muted && this.media.volume === 0) this.media.volume = 1;
    this.media.muted = !this.media.muted;
  }

  // Space plays and pauses, unless it is typing or pressing a control that has focus.
  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (event.code !== 'Space' && event.key !== ' ') return;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('input, textarea, select, button, a, [contenteditable="true"], [role="slider"]')) return;
    event.preventDefault();
    this.togglePlay();
  }

  private listen(media: HTMLVideoElement | null): void {
    if (this.listening === media) return;
    for (const event of MEDIA_EVENTS) this.listening?.removeEventListener(event, this.onMediaEvent);
    this.listening = media;
    for (const event of MEDIA_EVENTS) media?.addEventListener(event, this.onMediaEvent);
    this.readMedia();
    this.updateMediaSession();
  }

  private readMedia(): void {
    const media = this.media;
    this.playing = !!media && !media.paused && !media.ended;
    this.time = media && Number.isFinite(media.currentTime) ? media.currentTime : 0;
    this.duration = media && Number.isFinite(media.duration) ? media.duration : 0;
    this.volume = media ? media.volume : 1;
    this.muted = !!media?.muted;
    const session = mediaSession();
    if (session) session.playbackState = media ? (this.playing ? 'playing' : 'paused') : 'none';
  }

  // The track on the lock screen and the system's media controls, and its keys working there.
  private updateMediaSession(): void {
    const session = mediaSession();
    if (!session) return;
    const current = this.current;
    if (current && typeof MediaMetadata === 'function') {
      const art = this.image(current.thumbnail);
      session.metadata = new MediaMetadata({
        title: current.label || current.title || '',
        artist: current.uploader || '',
        album: this.title || '',
        artwork: art ? [{src: new URL(art, document.baseURI).href}] : []
      });
    }
    // Called from outside Angular, so brought back into it.
    const handle = (action: () => void) => () => this.zone.run(action);
    setActionHandler(session, 'play', handle(() => this.media?.play()?.catch(() => undefined)));
    setActionHandler(session, 'pause', handle(() => this.media?.pause()));
    setActionHandler(session, 'previoustrack', handle(() => this.previous()));
    setActionHandler(session, 'nexttrack', this.hasNext ? handle(() => this.next()) : null);
    setActionHandler(session, 'seekto', details => this.zone.run(() => {
      if (this.media && Number.isFinite(details.seekTime)) this.media.currentTime = details.seekTime;
    }));
  }
}

function mediaSession(): MediaSession | null {
  return typeof navigator !== 'undefined' && 'mediaSession' in navigator ? navigator.mediaSession : null;
}

// A browser that does not know an action throws rather than ignoring it.
function setActionHandler(session: MediaSession, action: MediaSessionAction, handler: MediaSessionActionHandler | null): void {
  try {
    session.setActionHandler(action, handler);
  } catch { /* Not supported here. */ }
}
