import { ChangeDetectionStrategy, Component, Inject, OnInit } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialog, MatDialogActions, MatDialogClose, MatDialogContent, MatDialogRef, MatDialogTitle } from '@angular/material/dialog';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { FileType, SpotifyPlaylist, SpotifySync, SyncSpotifyPlaylistResponse } from 'api-types';
import { PostsService } from 'app/posts.services';

export interface SpotifySyncDialogData {
  url: string;
  // The type to suggest when the playlist is not synced yet: the page's Only Audio setting.
  preferredType: FileType;
}

/**
 * Asks how to sync a Spotify playlist pasted where a link goes. yt-dlp cannot read one, so the
 * server reads it and looks each track up on YouTube, and the only thing to settle first is
 * whether the tracks come as audio or as video. Closes with the server's answer once the sync
 * has started.
 */
export function openSpotifySyncDialog(dialog: MatDialog, data: SpotifySyncDialogData): MatDialogRef<SpotifySyncDialogComponent, SyncSpotifyPlaylistResponse> {
  return dialog.open(SpotifySyncDialogComponent, {
    data,
    panelClass: 'kit-dialog-panel',
    width: '480px',
    maxWidth: 'calc(100vw - 32px)',
    maxHeight: 'calc(100dvh - 32px)',
    autoFocus: 'dialog'
  });
}

@Component({
  selector: 'app-spotify-sync-dialog',
  templateUrl: './spotify-sync-dialog.component.html',
  styleUrls: ['./spotify-sync-dialog.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  host: { class: 'kit-dialog' },
  imports: [MatDialogTitle, MatDialogContent, MatDialogActions, MatDialogClose, MatIcon, MatProgressSpinner]
})
export class SpotifySyncDialogComponent implements OnInit {
  readonly FileType = FileType;
  readonly cancelText = $localize`Cancel`;
  readonly audioText = $localize`Audio`;
  readonly videoText = $localize`Video`;
  readonly headingText = $localize`:Heading of the dialog for a pasted Spotify playlist, before it has been read:Spotify playlist`;

  playlist: SpotifyPlaylist = null;
  sync: SpotifySync = null;
  loading = true;
  error: string = null;
  // The type being synced, while the request is out.
  syncing: FileType = null;

  constructor(@Inject(MAT_DIALOG_DATA) public data: SpotifySyncDialogData,
              private dialogRef: MatDialogRef<SpotifySyncDialogComponent, SyncSpotifyPlaylistResponse>,
              private postsService: PostsService) { }

  ngOnInit(): void {
    this.postsService.getSpotifyPlaylist(this.data.url).subscribe({
      next: res => {
        this.loading = false;
        if (!res?.success || !res.playlist) {
          this.error = res?.error || this.readFailedText;
          return;
        }
        this.playlist = res.playlist;
        this.sync = res.sync ?? null;
      },
      error: err => {
        this.loading = false;
        this.error = err?.error?.error || this.readFailedText;
      }
    });
  }

  // What the dialog suggests: what the playlist is synced as already, or else the page's choice.
  get suggestedType(): FileType {
    return this.sync?.type ?? this.data.preferredType ?? FileType.AUDIO;
  }

  get trackCountText(): string {
    const count = this.playlist?.total ?? this.playlist?.track_count ?? 0;
    const tracks = count === 1 ? $localize`1 track` : $localize`${count}:count: tracks`;
    return this.playlist?.owner ? `${tracks} · ${this.playlist.owner}` : tracks;
  }

  syncAs(type: FileType): void {
    if (!this.playlist || this.syncing) return;
    this.syncing = type;
    this.error = null;
    this.postsService.syncSpotifyPlaylist(this.data.url, type).subscribe({
      next: res => {
        if (!res?.success) {
          this.syncing = null;
          this.error = res?.error || this.syncFailedText;
          return;
        }
        this.dialogRef.close(res);
      },
      error: err => {
        this.syncing = null;
        this.error = err?.error?.error || this.syncFailedText;
      }
    });
  }

  private get readFailedText(): string {
    return $localize`Couldn't read the playlist.`;
  }

  private get syncFailedText(): string {
    return $localize`Couldn't start syncing the playlist.`;
  }
}
