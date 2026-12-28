import { Component, OnInit, OnChanges, OnDestroy, SimpleChanges, Input, Output, EventEmitter, ViewChild, ElementRef, ChangeDetectionStrategy, HostBinding, HostListener } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { VideoInfoDialogComponent } from 'app/dialogs/video-info-dialog/video-info-dialog.component';
import { MatMenuTrigger, MatMenu, MatMenuItem } from '@angular/material/menu';
import { registerLocaleData, NgClass } from '@angular/common';
import localeGB from '@angular/common/locales/en-GB';
import localeFR from '@angular/common/locales/fr';
import localeES from '@angular/common/locales/es';
import localeDE from '@angular/common/locales/de';
import localeZH from '@angular/common/locales/zh';
import localeNB from '@angular/common/locales/nb';
import { DatabaseFile, Playlist } from 'api-types';
import { MatIcon } from '@angular/material/icon';
import { ContentLoaderModule } from '@ngneat/content-loader';
import { MatIconButton } from '@angular/material/button';
import { MatDivider } from '@angular/material/list';
import { MatCard } from '@angular/material/card';
import { MatRipple } from '@angular/material/core';
import { MatTooltip } from '@angular/material/tooltip';
import { formatRelativeDate } from 'app/utils/relative-time';
import { AppDatePipe } from 'app/pipes/app-date.pipe';
import { HoverPreviewService } from 'app/hover-preview.service';
import type { StreamDownloadState } from 'app/stream-downloads.service';

registerLocaleData(localeGB);
registerLocaleData(localeFR);
registerLocaleData(localeES);
registerLocaleData(localeDE);
registerLocaleData(localeZH);
registerLocaleData(localeNB);

export type FileCardLayout = 'grid' | 'list';

/**
 * In the list layout the thumbnail takes this share of the row and the details share the
 * rest. The thumbnail alone sets the row's height, so a list card's height follows from its
 * width, which is what lets the library size its virtualized rows before they render.
 */
export const LIST_CARD_THUMBNAIL_SHARE = 0.6;
export const LIST_CARD_THUMBNAIL_ASPECT_RATIO = 16 / 9;

export function getListCardHeight(card_width: number): number {
  return Math.ceil(Math.max(0, card_width) * LIST_CARD_THUMBNAIL_SHARE / LIST_CARD_THUMBNAIL_ASPECT_RATIO);
}

@Component({
    selector: 'app-unified-file-card',
    templateUrl: './unified-file-card.component.html',
    styleUrls: ['./unified-file-card.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [MatIcon, ContentLoaderModule, MatMenuTrigger, MatIconButton, MatMenu, MatMenuItem, MatDivider, MatCard, MatRipple, MatTooltip, NgClass, AppDatePipe]
})
export class UnifiedFileCardComponent implements OnInit, OnChanges, OnDestroy {

  // required info
  file_title = '';
  file_length = '';
  file_thumbnail = '';
  type = null;
  elevated = false;

  // optional vars
  thumbnailBlobURL = null;

  streamURL = null;
  showPreview = false;
  previewHoverTimeout: ReturnType<typeof setTimeout> = null;
  private readonly stopPreview = () => this.onMouseOut();
  @ViewChild('previewVideo') previewVideo: ElementRef<HTMLVideoElement>;

  // input/output
  @Input() loading = true;
  @Input() theme = null;
  @Input() file_obj = null;
  @Input() card_size = 'medium';
  @Input() layout: FileCardLayout = 'grid';
  @Input() use_youtubedl_archive = false;
  @Input() is_playlist = false;
  @Input() index: number;
  @Input() locale = null;
  @Input() displayDateProperty = 'registered';
  @Input() baseStreamPath = null;
  @Input() jwtString = null;
  // The owner of the library the card is shown from, when it is not the viewer's own. The card
  // is read only then, and its media is asked for from that library.
  @Input() library: string = null;
  @Input() readOnly = false;
  @Input() availablePlaylists = null;
  @Output() goToFile = new EventEmitter<any>();
  @Output() toggleFavorite = new EventEmitter<DatabaseFile>();
  @Output() toggleWatchLater = new EventEmitter<DatabaseFile>();
  @Output() goToSubscription = new EventEmitter<any>();
  @Output() deleteFile = new EventEmitter<any>();
  @Output() addFileToPlaylist = new EventEmitter<any>();
  @Output() editPlaylist = new EventEmitter<any>();
  // Discover's cards: a video found on YouTube rather than a file in the library. They have no
  // preview and none of the library's actions, and in place of the menu is a button that
  // downloads the video, so one card after another can be queued without opening anything.
  @Input() discover = false;
  // A Discover card with no download button, for the Live page. Downloading a live stream records
  // it until it ends, which for many is never, so it is left to the player to offer.
  @Input() streamOnly = false;
  @Input() downloadState: StreamDownloadState | null = null;
  @Input() inLibrary = false;
  @Output() download = new EventEmitter<any>();


  @ViewChild(MatMenuTrigger) contextMenu: MatMenuTrigger;
  contextMenuPosition = { x: '0px', y: '0px' };

  readonly listThumbnailWidthPercent = LIST_CARD_THUMBNAIL_SHARE * 100;
  readonly listThumbnailAspectRatio = LIST_CARD_THUMBNAIL_ASPECT_RATIO;

  @HostBinding('class.list-layout')
  get isListLayout(): boolean {
    return this.layout === 'list';
  }

  /*
    Planned sizes:
    small: 150x175
    medium: 200x200
    big: 250x200
  */

  constructor(private dialog: MatDialog, private hoverPreview: HoverPreviewService) { }

  private get normalizedBaseStreamPath(): string {
    return this.baseStreamPath?.endsWith('/')
      ? this.baseStreamPath.slice(0, -1)
      : this.baseStreamPath;
  }

  get isAudioFile(): boolean {
    return !this.is_playlist && (this.file_obj?.type === 'audio' || !!this.file_obj?.isAudio);
  }

  /**
   * How long ago the video went up, which only reads right while the library is sorted by it.
   * Under any other sort the card shows the download date as a date: "2 weeks ago" beside a
   * sort by name or size would read as the upload age.
   */
  get relativeUploadDate(): string | null {
    return this.displayDateProperty === 'upload_date' && this.hasDisplayableUploadDate()
      ? formatRelativeDate(Date.parse(this.file_obj.upload_date), Date.now(), this.displayedDateLocale)
      : null;
  }

  get displayedDateValue(): string | number | Date | null {
    if (!this.file_obj) {
      return null;
    }

    if (this.displayDateProperty === 'upload_date' && this.hasDisplayableUploadDate()) {
      return this.file_obj.upload_date;
    }

    return this.file_obj.registered ?? null;
  }

  get displayedDateTimezone(): string | undefined {
    return this.displayDateProperty === 'upload_date' && this.hasDisplayableUploadDate()
      ? 'UTC'
      : undefined;
  }

  get displayedDateLocale(): string | undefined {
    return this.locale?.ngID;
  }

  /**
   * A normal playlist carries the uids it holds, so it is counted here. An automatic one
   * has no uids array -- the server counts it and sends the total as file_count.
   */
  get playlistItemCount(): number | null {
    if (!this.is_playlist || !this.file_obj) {
      return null;
    }

    if (Array.isArray(this.file_obj.uids)) {
      return this.file_obj.uids.length;
    }

    return Number.isFinite(this.file_obj.file_count) ? this.file_obj.file_count : null;
  }

  get playlistItemCountLabel(): string | null {
    const item_count = this.playlistItemCount;
    if (item_count === null) {
      return null;
    }

    // A playlist holds audio as readily as video, and carries nothing that says which,
    // so the count stays neutral about what it is counting.
    return item_count === 1
      ? $localize`:Playlist card single item count:1 item`
      : $localize`:Playlist card item count:${item_count}:count: items`;
  }

  /**
   * Every playlist can hold every file. The menu used to offer only playlists whose type
   * matched the file's, but a playlist's type is never written -- so the comparison came
   * down to "the file is strictly video", and the menu opened empty for audio and for any
   * older record with no isAudio at all. Nothing else in the app draws that distinction:
   * the create and edit dialog picks from every file regardless of type, and the player
   * types each item as it plays it.
   */
  get playlistsToAddTo(): Playlist[] {
    return Array.isArray(this.availablePlaylists) ? this.availablePlaylists : [];
  }

  playlistContainsFile(playlist: Playlist): boolean {
    return Array.isArray(playlist?.uids) && playlist.uids.includes(this.file_obj?.uid);
  }

  private hasDisplayableUploadDate(): boolean {
    const value = this.file_obj?.upload_date;
    return typeof value === 'string'
      && /^\d{4}-\d{2}-\d{2}$/.test(value)
      && Number.isFinite(Date.parse(value))
      && new Date(value).toISOString().slice(0, 10) === value;
  }

  ngOnInit(): void {
    if (!this.loading) {
      this.file_length = fancyTimeFormat(this.file_obj.duration);
    }
    this.updateThumbnailURL();
  }

  ngOnChanges(changes: SimpleChanges): void {
    const fileChange = changes['file_obj'];
    const previewFileChanged = fileChange && (
      ['uid', 'isAudio', 'type'].some(key => fileChange.previousValue?.[key] !== fileChange.currentValue?.[key])
      || !!fileChange.previousValue?.thumbnailURL !== !!fileChange.currentValue?.thumbnailURL
    );
    if (previewFileChanged || changes['jwtString'] || changes['library'] || changes['baseStreamPath']
        || changes['layout'] || changes['loading'] || changes['is_playlist']) {
      this.onMouseOut();
    }
    // The library keeps a card for the same file or playlist across a refresh, so new art, or
    // a playlist's new first file, arrives here rather than as a new card.
    if (changes['file_obj'] || changes['jwtString'] || changes['library'] || changes['baseStreamPath']) {
      this.updateThumbnailURL();
    }
  }

  ngOnDestroy(): void {
    this.onMouseOut();
  }

  private updateThumbnailURL(): void {
    // The endpoint takes the uid of the file the thumbnail belongs to, never its path:
    // a path says nothing about who owns it, and the media folders are shared.
    // A playlist borrows a thumbnail from one of its files and names that file instead.
    const thumbnailFileUid = this.file_obj?.thumbnailFileUid ?? (this.is_playlist ? null : this.file_obj?.uid);
    if (!this.file_obj?.thumbnailPath || !thumbnailFileUid) {
      this.thumbnailBlobURL = null;
      return;
    }
    const query = [
      this.jwtString ? `jwt=${this.jwtString}` : null,
      this.library ? `library=${encodeURIComponent(this.library)}` : null,
      // A browser shows an image it has already loaded from the same address, so art made
      // again needs a new one.
      this.file_obj.thumbnail_updated_at ? `v=${this.file_obj.thumbnail_updated_at}` : null
    ].filter(Boolean).join('&');
    this.thumbnailBlobURL = `${this.normalizedBaseStreamPath}/thumbnail/${encodeURIComponent(thumbnailFileUid)}${query ? '?' + query : ''}`;
  }

  emitDeleteFile(blacklistMode = false) {
    this.deleteFile.emit({
      file: this.file_obj,
      index: this.index,
      blacklistMode: blacklistMode
    });
  }

  emitAddFileToPlaylist(playlist_id) {
    this.addFileToPlaylist.emit({
      file: this.file_obj,
      playlist_id: playlist_id
    });
  }

  navigateToFile(event) {
    this.goToFile.emit({file: this.file_obj, event: event});
  }

  navigateToSubscription() {
    this.goToSubscription.emit(this.file_obj);
  }

  openFileInfoDialog() {
    const dialogRef = this.dialog.open(VideoInfoDialogComponent, {
      data: {
        file: this.file_obj,
        library: this.library
      },
      panelClass: 'kit-dialog-panel',
      width: '720px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });

    dialogRef.afterClosed().subscribe(() => {
      this.file_obj = dialogRef.componentInstance.file;
    });
  }

  emitEditPlaylist() {
    this.editPlaylist.emit({
      playlist: this.file_obj,
      index: this.index
    });
  }

  onRightClick(event) {
    // A Discover card has none of the menu's choices; the browser's own menu is left alone.
    if (this.discover) return;
    event.preventDefault();
    this.contextMenuPosition.x = event.clientX + 'px';
    this.contextMenuPosition.y = event.clientY + 'px';
    this.contextMenu.menuData = { 'item': {id: 1, name: 'hi'} };
    this.contextMenu.menu.focusFirstItem('mouse');
    this.contextMenu.openMenu();
  }

  generateStreamURL() {
    let fullLocation = `${this.normalizedBaseStreamPath}/stream?uid=${encodeURIComponent(this.file_obj['uid'])}`;

    fullLocation += `&type=${this.file_obj.isAudio ? 'audio' : 'video'}`;

    if (this.jwtString) {
      fullLocation += `&jwt=${this.jwtString}`;
    }

    if (this.library) {
      fullLocation += `&library=${encodeURIComponent(this.library)}`;
    }

    fullLocation += '&t=,10';

    return fullLocation;
  }

  onMouseOver() {
    // Claim the preview before the delay, so moving between cards also cancels a pending start.
    this.hoverPreview.activate(this.stopPreview);
    this.elevated = true;
    if (this.previewHoverTimeout !== null) {
      clearTimeout(this.previewHoverTimeout);
      this.previewHoverTimeout = null;
    }
    if (this.loading || !this.file_obj || this.is_playlist || this.isAudioFile || this.discover) return;
    this.previewHoverTimeout = setTimeout(() => {
      this.previewHoverTimeout = null;
      if (this.elevated) {
        this.streamURL = this.generateStreamURL();
        this.showPreview = true;
      }
    }, 500);
  }

  @HostListener('window:blur')
  onMouseOut() {
    if (this.previewHoverTimeout !== null) {
      clearTimeout(this.previewHoverTimeout);
      this.previewHoverTimeout = null;
    }
    const video = this.previewVideo?.nativeElement;
    if (video?.hasAttribute('src')) {
      // Removing or pausing a video alone can leave its download running. Reset its source
      // before Angular removes the element, and before another card starts its preview.
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    this.elevated = false;
    this.showPreview = false;
    this.streamURL = null;
    this.hoverPreview.release(this.stopPreview);
  }

  emitToggleFavorite() {
    this.toggleFavorite.emit(this.file_obj);
  }

  emitToggleWatchLater() {
    this.toggleWatchLater.emit(this.file_obj);
  }

  emitDownload(event: Event) {
    event.stopPropagation();
    this.download.emit(this.file_obj);
  }

  get discoverDownloadIcon(): string {
    switch (this.downloadState) {
      case 'queuing': return 'hourglass_top';
      case 'queued': return 'check';
      case 'failed': return 'refresh';
      default: return this.inLibrary ? 'download_done' : 'download';
    }
  }

  get discoverDownloadLabel(): string {
    switch (this.downloadState) {
      case 'queuing': return $localize`:Download button while a stream's download is being queued:Queuing…`;
      case 'queued': return $localize`:Download button once a stream's download is queued:Queued`;
      case 'failed': return $localize`:Download button after queuing a stream's download failed:Try download again`;
      default: return this.inLibrary
        ? $localize`:Discover card download button for a video the library already has:In your library. Download again`
        : $localize`:Main download button:Download`;
    }
  }

  // Under a Discover card's title: the channel, then how many are watching a live stream, or the
  // views and how long ago, as far as the source said.
  get discoverDetail(): string {
    const viewers = this.file_obj?.viewer_count;
    const views = Number(this.file_obj?.view_count);
    const parts = [
      Number.isFinite(viewers)
        ? $localize`:People watching a live stream found by Discover:${formatCompactNumber(viewers, this.displayedDateLocale)}:count: watching` : null,
      Number.isFinite(views) && this.file_obj?.view_count !== null
        ? $localize`:Views of a video found by Discover:${formatCompactNumber(views, this.displayedDateLocale)}:count: views` : null,
      this.relativeUploadDate
    ];
    return parts.filter(Boolean).join(' · ');
  }

}

function formatCompactNumber(value: number, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale || undefined, {notation: 'compact', maximumFractionDigits: 1}).format(value);
  } catch {
    return String(value);
  }
}

function fancyTimeFormat(time) {
  if (typeof time === 'string') {
    return time;
  }
  // Hours, minutes and seconds
  const hrs = ~~(time / 3600);
  const mins = ~~((time % 3600) / 60);
  const secs = ~~time % 60;

  // Output like "1:01" or "4:03:59" or "123:03:59"
  let ret = '';

  if (hrs > 0) {
      ret += '' + hrs + ':' + (mins < 10 ? '0' : '');
  }

  ret += '' + mins + ':' + (secs < 10 ? '0' : '');
  ret += '' + secs;
  return ret;
}
