import { ChangeDetectionStrategy, Component, Inject, OnInit } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialog, MatDialogActions, MatDialogClose, MatDialogContent, MatDialogRef, MatDialogTitle } from '@angular/material/dialog';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { Observable } from 'rxjs';
import { FileType, GetSpotifyPlaylistResponse, GetYouTubePlaylistResponse, SpotifyPlaylist, SpotifySync, SyncSpotifyPlaylistResponse,
  SyncYouTubePlaylistResponse, YouTubePlaylist, YouTubeSync } from 'api-types';
import { PostsService } from 'app/posts.services';

/** Where a synced playlist comes from. */
export type PlaylistSyncSource = 'spotify' | 'youtube';

export interface PlaylistSyncDialogData {
  source: PlaylistSyncSource;
  url: string;
  // The type to suggest when the playlist is not synced yet: the page's Only Audio setting.
  preferredType: FileType;
}

export type PlaylistSyncResponse = SyncSpotifyPlaylistResponse | SyncYouTubePlaylistResponse;

/**
 * Asks how to sync a playlist downloaded from the home page: a Spotify playlist, whose tracks the
 * server looks up on YouTube, or a YouTube playlist, whose videos it downloads as they are. The
 * only thing to settle first is whether they come as audio or as video. Closes with the server's
 * answer once the sync has started.
 */
export function openPlaylistSyncDialog(dialog: MatDialog, data: PlaylistSyncDialogData): MatDialogRef<PlaylistSyncDialogComponent, PlaylistSyncResponse> {
  return dialog.open(PlaylistSyncDialogComponent, {
    data,
    panelClass: 'kit-dialog-panel',
    width: '480px',
    maxWidth: 'calc(100vw - 32px)',
    maxHeight: 'calc(100dvh - 32px)',
    autoFocus: 'dialog'
  });
}

@Component({
  selector: 'app-playlist-sync-dialog',
  templateUrl: './playlist-sync-dialog.component.html',
  styleUrls: ['./playlist-sync-dialog.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  host: { class: 'kit-dialog' },
  imports: [MatDialogTitle, MatDialogContent, MatDialogActions, MatDialogClose, MatIcon, MatProgressSpinner]
})
export class PlaylistSyncDialogComponent implements OnInit {
  readonly FileType = FileType;
  readonly cancelText = $localize`Cancel`;
  readonly audioText = $localize`Audio`;
  readonly videoText = $localize`Video`;

  playlist: SpotifyPlaylist | YouTubePlaylist = null;
  sync: SpotifySync | YouTubeSync = null;
  loading = true;
  error: string = null;
  // The type being synced, while the request is out.
  syncing: FileType = null;

  constructor(@Inject(MAT_DIALOG_DATA) public data: PlaylistSyncDialogData,
              private dialogRef: MatDialogRef<PlaylistSyncDialogComponent, PlaylistSyncResponse>,
              private postsService: PostsService) { }

  get isYouTube(): boolean {
    return this.data.source === 'youtube';
  }

  get headingText(): string {
    return this.isYouTube
      ? $localize`:Heading of the dialog for a YouTube playlist being downloaded, before it has been read:YouTube playlist`
      : $localize`:Heading of the dialog for a pasted Spotify playlist, before it has been read:Spotify playlist`;
  }

  ngOnInit(): void {
    const read: Observable<GetSpotifyPlaylistResponse | GetYouTubePlaylistResponse> = this.isYouTube
      ? this.postsService.getYouTubePlaylist(this.data.url)
      : this.postsService.getSpotifyPlaylist(this.data.url);
    read.subscribe({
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
    let items: string;
    if (this.isYouTube) {
      items = count === 1 ? $localize`1 video` : $localize`${count}:count: videos`;
    } else {
      items = count === 1 ? $localize`1 track` : $localize`${count}:count: tracks`;
    }
    return this.playlist?.owner ? `${items} · ${this.playlist.owner}` : items;
  }

  syncAs(type: FileType): void {
    if (!this.playlist || this.syncing) return;
    this.syncing = type;
    this.error = null;
    const request: Observable<PlaylistSyncResponse> = this.isYouTube
      ? this.postsService.syncYouTubePlaylist(this.data.url, type)
      : this.postsService.syncSpotifyPlaylist(this.data.url, type);
    request.subscribe({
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
