import { Component, OnInit, Inject, ChangeDetectionStrategy } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogTitle, MatDialogContent, MatDialogActions, MatDialogClose } from '@angular/material/dialog';
import { PostsService } from 'app/posts.services';
import { Clipboard, CdkCopyToClipboard } from '@angular/cdk/clipboard';
import { CdkScrollable } from '@angular/cdk/scrolling';
import { FormsModule } from '@angular/forms';
import { MatIcon } from '@angular/material/icon';
import { MatSlideToggle, MatSlideToggleChange } from '@angular/material/slide-toggle';
import { MatTooltip } from '@angular/material/tooltip';
import type { CreateBurnLinkRequest } from 'api-types';
import { AppDatePipe } from 'app/pipes/app-date.pipe';
import { endOfDateInput, toDateInput } from 'app/utils/date-input';
import { formatMediaTime } from 'app/player/media-controls/media-controls.component';
import { serverLink, shareLink, shareLinkAt, shareLinkBetween } from 'app/utils/share-link';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ShareMediaDialogData {
  // A file's uid, or a playlist's id.
  uid: string;
  // The account sharing it, or whose share is being watched.
  uuid?: string | null;
  share_id?: string | null;
  sharing_enabled?: boolean;
  share_expires?: number | null;
  is_playlist?: boolean;
  // Where the player is, in milliseconds.
  current_timestamp?: number;
  // Whether the link opens there to begin with.
  use_timestamp?: boolean;
  // The part of the file the link plays, in seconds.
  part?: { start: number, end: number } | null;
}

/**
 * Gives a link to a file or playlist. The usual one is the same link each time, and works while
 * sharing is on. With "Burn after view" on in Settings it also makes links that work once, each
 * of them new.
 */
@Component({
    selector: 'app-share-media-dialog',
    templateUrl: './share-media-dialog.component.html',
    styleUrls: ['./share-media-dialog.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    host: { class: 'kit-dialog' },
    imports: [MatDialogTitle, CdkScrollable, MatDialogContent, MatIcon, MatSlideToggle, MatTooltip, FormsModule, CdkCopyToClipboard, MatDialogActions, MatDialogClose, AppDatePipe]
})
export class ShareMediaDialogComponent implements OnInit {

  uid: string = null;
  uuid: string | null = null;
  share_id: string | null = null;
  is_playlist = false;
  default_share_url: string = null;

  sharing_enabled = false;
  share_expires: number | null = null;

  // Which kind of link the dialog is on.
  burn = false;
  burn_link: string | null = null;
  creating = false;

  // What the link plays.
  current_timestamp = 0;
  timestamp_enabled = false;
  part: { start: number, end: number } | null = null;
  part_enabled = true;

  // The last day each kind works, as their date fields hold it.
  share_date = '';
  burn_date = '';

  readonly formatTime = formatMediaTime;
  readonly secondsLabel = $localize`Seconds`;
  readonly linkLabel = $localize`Share link`;
  readonly expiresLabel = $localize`Last day it works`;

  constructor(@Inject(MAT_DIALOG_DATA) public data: ShareMediaDialogData, public postsService: PostsService,
              private clipboard: Clipboard) { }

  ngOnInit(): void {
    if (!this.data) return;
    this.uid = this.data.uid;
    this.uuid = this.data.uuid ?? null;
    this.share_id = this.data.share_id ?? null;
    this.is_playlist = !!this.data.is_playlist;
    this.current_timestamp = Math.floor((this.data.current_timestamp ?? 0) / 1000);
    this.timestamp_enabled = !!this.data.use_timestamp;
    this.part = this.data.part ?? null;

    // Past its date a share opens nothing, whether or not the server has cleared it away yet.
    const expired = !!this.data.share_expires && this.data.share_expires <= Date.now();
    this.sharing_enabled = !!this.data.sharing_enabled && !expired;
    this.share_expires = this.sharing_enabled ? this.data.share_expires ?? null : null;
    // With a limit in Settings, the date a link gets when it is given none.
    this.share_date = this.dateOf(this.share_expires) || this.latest_date;
    this.burn_date = this.latest_date;

    if (this.share_id) {
      this.default_share_url = shareLink(this.postsService.path, this.share_id);
    } else {
      // An automatic playlist has no short link.
      const arg = (this.is_playlist ? ';playlist_id=' : ';uid=');
      this.default_share_url = window.location.href.split(';')[0] + arg + this.uid;
      if (this.uuid) {
        this.default_share_url += ';uuid=' + this.uuid;
      }
    }
  }

  /** Whether there is a choice of links. An automatic playlist is not one the server can look up. */
  get can_burn(): boolean {
    return this.postsService.canCreateBurnLinks && (!this.is_playlist || !!this.share_id);
  }

  /** Whether sharing is somebody else's to turn on, as it is for whoever watches a share. */
  get locked(): boolean {
    return !!this.uuid && (!this.postsService.isLoggedIn || this.postsService.user?.uid !== this.uuid);
  }

  /** The last day Settings lets a link made today work, or nothing without a limit. */
  get latest_date(): string {
    const days = Number(this.postsService.config?.['Extra']?.['share_expiry_days']);
    return days > 0 ? this.dateOf(Date.now() + days * DAY_MS) : '';
  }

  get today(): string {
    return toDateInput(new Date());
  }

  get playing_part(): boolean {
    return !!this.part && this.part_enabled;
  }

  /** Where the link starts, in whole seconds. */
  get start(): number {
    if (this.playing_part) return Math.floor(this.part.start);
    return this.timestamp_enabled ? Math.max(0, Math.floor(Number(this.current_timestamp) || 0)) : 0;
  }

  get share_url(): string {
    if (!this.share_id) return this.default_share_url + (this.start > 0 ? ';timestamp=' + this.start : '');
    return this.playing_part
      ? shareLinkBetween(this.default_share_url, this.start, this.part.end)
      : shareLinkAt(this.default_share_url, this.start);
  }

  get link(): string {
    return this.burn ? this.burn_link : this.share_url;
  }

  /** What the date field of the current kind of link holds. */
  get expires_date(): string {
    return this.burn ? this.burn_date : this.share_date;
  }

  /** Whether that is a day that is over, as it is part way through typing a year. */
  get date_invalid(): boolean {
    return this.expires_date !== '' && !(endOfDateInput(this.expires_date) > Date.now());
  }

  chooseKind(burn: boolean): void {
    this.burn = burn;
  }

  /** The link that was made does not have what was changed, so it is not shown as if it did. */
  optionsChanged(): void {
    this.burn_link = null;
  }

  expiryChanged(value: string): void {
    if (this.burn) {
      this.burn_date = value ?? '';
      this.optionsChanged();
      return;
    }
    this.share_date = value ?? '';
    if (this.sharing_enabled && !this.date_invalid) this.share($localize`Expiry date saved.`);
  }

  /** A date that was left unfinished goes back to the one the link has. */
  expiryLeft(): void {
    if (!this.date_invalid) return;
    if (this.burn) this.burn_date = this.latest_date;
    else this.share_date = this.dateOf(this.share_expires) || this.latest_date;
  }

  createBurnLink(): void {
    const request: CreateBurnLinkRequest = {uid: this.uid, is_playlist: this.is_playlist, expires: endOfDateInput(this.burn_date)};
    if (!this.is_playlist && this.start > 0) request.start = this.start;
    if (!this.is_playlist && this.playing_part) request.end = Math.floor(this.part.end);

    this.creating = true;
    this.postsService.createBurnLink(request).subscribe({
      next: res => {
        this.creating = false;
        this.burn_link = serverLink(this.postsService.path, res.link_path);
        this.burn_date = this.dateOf(res.expires);
        // A browser may refuse this so long after the click. The link has its own button for it.
        if (this.clipboard.copy(this.burn_link)) this.copiedToClipboard();
      },
      error: () => {
        this.creating = false;
        this.postsService.openSnackBar($localize`Couldn't create the link.`);
      }
    });
  }

  copiedToClipboard() {
    this.postsService.openSnackBar($localize`Copied to clipboard!`);
  }

  sharingChanged(event: Pick<MatSlideToggleChange, 'checked'>) {
    if (event.checked) {
      this.share($localize`Sharing enabled.`);
    } else {
      this.postsService.disableSharing(this.uid, this.is_playlist).subscribe(res => {
        if (res['success']) {
          this.postsService.openSnackBar($localize`Sharing disabled.`);
          this.sharing_enabled = false;
          this.share_expires = null;
        } else {
          this.postsService.openSnackBar($localize`Failed to disable sharing.`);
        }
      }, () => {
        this.postsService.openSnackBar($localize`Failed to disable sharing - server error.`);
      });
    }
  }

  /** Turns sharing on, or gives it another date when it is on already. */
  private share(done: string): void {
    const expires = this.date_invalid ? null : endOfDateInput(this.share_date);
    this.postsService.enableSharing(this.uid, this.is_playlist, expires).subscribe(res => {
      if (res['success']) {
        this.postsService.openSnackBar(done);
        this.sharing_enabled = true;
        this.share_expires = res.expires ?? null;
        this.share_date = this.dateOf(this.share_expires);
      } else {
        this.postsService.openSnackBar($localize`Failed to enable sharing.`);
      }
    }, () => {
      this.postsService.openSnackBar($localize`Failed to enable sharing - server error.`);
    });
  }

  private dateOf(time: number | null): string {
    return time ? toDateInput(new Date(time)) : '';
  }

}
