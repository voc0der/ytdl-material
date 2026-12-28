import { ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, Inject, NgZone, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { MAT_DIALOG_DATA, MatDialog, MatDialogClose, MatDialogRef, MatDialogTitle } from '@angular/material/dialog';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { MatTooltip } from '@angular/material/tooltip';
import { Subscription } from 'rxjs';
import { FileType, RemoteStream } from 'api-types';
import { PostsService } from 'app/posts.services';
import { StreamDownloadsService } from 'app/stream-downloads.service';
import { AutoTheaterWatch, TheaterFade, autoTheaterMayEnter, autoTheaterSupported } from 'app/player/auto-theater';
import { MediaControlsComponent, MediaTimeline } from 'app/player/media-controls/media-controls.component';

export interface StreamPlayerData {
  url: string;
  // Shown while the link is looked up, until the stream says what it is.
  title?: string | null;
  uploader?: string | null;
  thumbnail?: string | null;
  type?: FileType;
  // The tallest video to stream; the server's default when left out.
  maxHeight?: number | null;
}

type StreamState = 'loading' | 'playing' | 'failed';

// On the panel around the dialog, and on the dialog itself, while the stream fills the window.
const THEATER_CLASS = 'theater-mode-active';

/**
 * Plays a link without downloading it, over whatever page opened it, which stays as it was
 * underneath. Download queues the link and leaves the player playing.
 */
export function openStreamPlayer(dialog: MatDialog, data: StreamPlayerData): MatDialogRef<StreamPlayerDialogComponent> {
  return dialog.open(StreamPlayerDialogComponent, {
    data,
    panelClass: ['kit-dialog-panel', 'stream-player-panel'],
    width: '960px',
    maxWidth: 'calc(100vw - 32px)',
    maxHeight: 'calc(100dvh - 32px)',
    autoFocus: 'dialog'
  });
}

@Component({
  selector: 'app-stream-player-dialog',
  templateUrl: './stream-player-dialog.component.html',
  styleUrl: './stream-player-dialog.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'kit-dialog', '[class.theater-mode-active]': 'theater' },
  imports: [MatDialogTitle, MatDialogClose, MatIcon, MatProgressSpinner, MatTooltip, MediaControlsComponent]
})
export class StreamPlayerDialogComponent implements OnInit, OnDestroy {
  state: StreamState = 'loading';
  error: string | null = null;
  stream: RemoteStream | null = null;
  src: string | null = null;
  timeline: MediaTimeline | null = null;
  // The stream fills the window, as it does in the player's theater mode.
  theater = false;

  readonly closeLabel = $localize`Close`;
  readonly openSourceLabel = $localize`:Open the page a stream comes from:Open the original page`;
  private readonly lookupFailedLabel = $localize`:A link could not be streamed:Couldn't stream this link.`;
  private readonly stoppedLabel = $localize`:A stream stopped while it played:The stream stopped. Try again to pick it up.`;

  @ViewChild('video') video?: ElementRef<HTMLVideoElement>;
  @ViewChild(MediaControlsComponent) controls?: MediaControlsComponent;
  private lookup: Subscription | null = null;
  // Theater mode came on by itself, so moving the mouse turns it off again.
  private theater_auto = false;
  private readonly theater_fade = new TheaterFade();
  private readonly auto_theater: AutoTheaterWatch;
  private readonly subscriptions = new Subscription();

  constructor(@Inject(MAT_DIALOG_DATA) public data: StreamPlayerData, private postsService: PostsService,
              public downloads: StreamDownloadsService, private cdr: ChangeDetectorRef, private zone: NgZone,
              private host: ElementRef<HTMLElement>, private dialogRef: MatDialogRef<StreamPlayerDialogComponent>) {
    this.auto_theater = new AutoTheaterWatch(zone, {
      idle: () => this.onAutoTheaterIdle(),
      moved: () => this.onAutoTheaterMoved()
    });
  }

  get title(): string {
    return this.stream?.title || this.data.title || this.data.url;
  }

  get uploader(): string | null {
    return this.stream?.uploader || this.data.uploader || null;
  }

  get poster(): string | null {
    return this.stream?.thumbnail || this.data.thumbnail || null;
  }

  get type(): FileType {
    return this.data.type === FileType.AUDIO ? FileType.AUDIO : FileType.VIDEO;
  }

  // What Download queues: the page the stream came from, which is the link that was given
  // unless yt-dlp followed it somewhere.
  get sourceURL(): string {
    return this.stream?.webpage_url || this.data.url;
  }

  get downloadState() {
    return this.downloads.state(this.sourceURL, this.type);
  }

  get downloadIcon(): string {
    switch (this.downloadState) {
      case 'queuing': return 'hourglass_top';
      case 'queued': return 'check';
      case 'failed': return 'refresh';
      default: return 'download';
    }
  }

  get downloadLabel(): string {
    switch (this.downloadState) {
      case 'queuing': return $localize`:Download button while a stream's download is being queued:Queuing…`;
      case 'queued': return $localize`:Download button once a stream's download is queued:Queued`;
      case 'failed': return $localize`:Download button after queuing a stream's download failed:Try download again`;
      default: return $localize`:Main download button:Download`;
    }
  }

  // There is no picture to make larger in a stream of audio.
  get theaterAvailable(): boolean {
    return this.state === 'playing' && this.stream?.type !== FileType.AUDIO;
  }

  ngOnInit(): void {
    this.subscriptions.add(this.postsService.auto_theater.subscribe(enabled => {
      if (enabled && autoTheaterSupported()) this.auto_theater.start();
      else this.auto_theater.stop();
    }));
    // The dialog leaves Escape alone in theater mode, where it only goes back to the dialog.
    this.subscriptions.add(this.dialogRef.keydownEvents().subscribe(event => {
      if (event.key !== 'Escape' || !this.theater) return;
      event.preventDefault();
      this.setTheater(false);
    }));
    this.start();
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    this.auto_theater.stop();
    this.theater_fade.skip();
    this.lookup?.unsubscribe();
    this.release();
  }

  start(): void {
    this.lookup?.unsubscribe();
    this.release();
    this.state = 'loading';
    this.error = null;
    this.stream = null;
    this.timeline = null;
    this.lookup = this.postsService.createStream(this.data.url, this.type, this.data.maxHeight ?? null).subscribe({
      next: res => {
        this.stream = res.stream;
        // A remuxed stream is made as it is sent, so the player asks for it again to seek.
        this.timeline = res.stream.mode === 'remux'
          ? {offset: 0, duration: res.stream.duration ?? 0, seek: time => this.load(time)}
          : null;
        this.state = 'playing';
        this.load(0);
      },
      error: (err: HttpErrorResponse) => {
        this.state = 'failed';
        this.error = typeof err?.error?.error === 'string' ? err.error.error : this.lookupFailedLabel;
        this.cdr.markForCheck();
      }
    });
  }

  download(): void {
    this.downloads.download(this.sourceURL, this.type, this.title);
  }

  toggleTheater(): void {
    this.setTheater(!this.theater);
  }

  // Theater mode coming on by itself waits as long after playback starts as after a move.
  onPlay(): void {
    this.auto_theater.reset();
  }

  onMediaError(): void {
    // Firing with no source is the element being emptied, not the stream failing.
    if (this.state !== 'playing' || !this.src) return;
    this.state = 'failed';
    this.error = this.stoppedLabel;
    this.release();
    this.cdr.markForCheck();
  }

  private setTheater(enabled: boolean): void {
    // Turning it off cuts short a fade that was bringing it on.
    if (!enabled) this.theater_fade.skip();
    this.theater = enabled;
    this.theater_auto = false;
    this.dialogRef.disableClose = enabled;
    if (enabled) {
      this.dialogRef.addPanelClass(THEATER_CLASS);
      // Focus left on a button would keep the controls over the picture, so the dialog has it, as it
      // does when it opens.
      this.host.nativeElement.closest<HTMLElement>('mat-dialog-container')?.focus();
    } else {
      this.dialogRef.removePanelClass(THEATER_CLASS);
    }
    this.cdr.markForCheck();
  }

  // The dialog's own backdrop is the one that may be there.
  private canEnterAutoTheater(): boolean {
    return !this.theater && this.theaterAvailable
      && autoTheaterMayEnter(this.video?.nativeElement, this.controls?.inUse, 1);
  }

  // False while something is in the way, to be asked again shortly.
  private onAutoTheaterIdle(): boolean {
    if (this.theater) return true;
    if (!this.canEnterAutoTheater()) return false;
    this.theater_fade.run(() => this.zone.run(() => {
      if (!this.auto_theater.idle || !this.canEnterAutoTheater()) return;
      this.setTheater(true);
      this.theater_auto = true;
      this.controls?.letGoOfPointer();
      this.cdr.detectChanges();
    }));
    return true;
  }

  private onAutoTheaterMoved(): void {
    if (this.theater_auto) this.zone.run(() => this.setTheater(false));
  }

  private load(start: number): void {
    if (!this.stream) return;
    if (this.timeline) this.timeline.offset = start;
    this.src = this.postsService.streamRemoteURL(this.stream.id, start);
    this.cdr.markForCheck();
  }

  // Drops the connection now rather than whenever the element is collected, which for a remuxed
  // stream is what stops ffmpeg on the server.
  private release(): void {
    this.src = null;
    const media = this.video?.nativeElement;
    if (!media) return;
    media.pause();
    media.removeAttribute('src');
    media.load();
  }
}
