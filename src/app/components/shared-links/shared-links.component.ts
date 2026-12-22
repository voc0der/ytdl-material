import { ChangeDetectionStrategy, Component, OnInit } from '@angular/core';
import { Clipboard } from '@angular/cdk/clipboard';
import { MatDialog, MatDialogActions, MatDialogClose, MatDialogContent, MatDialogTitle } from '@angular/material/dialog';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { MatTooltip } from '@angular/material/tooltip';
import { SharedLink, SharedLinkType } from 'api-types';
import { openConfirmDialog } from 'app/dialogs/confirm-dialog/confirm-dialog.component';
import { AppDatePipe } from 'app/pipes/app-date.pipe';
import { PostsService } from 'app/posts.services';
import { serverLink } from 'app/utils/share-link';

const PAGE_SIZE = 25;

/**
 * Every link that opens something: files and playlists with sharing on, and links that work
 * once and have not been opened. An administrator can also see, and delete, everybody else's.
 */
@Component({
    selector: 'app-shared-links',
    templateUrl: './shared-links.component.html',
    styleUrls: ['./shared-links.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    host: { class: 'kit-dialog' },
    imports: [MatDialogTitle, MatDialogContent, MatDialogActions, MatDialogClose, MatIcon, MatTooltip, MatProgressSpinner, AppDatePipe]
})
export class SharedLinksComponent implements OnInit {
  // Null until they have come, and when they could not be had.
  links: SharedLink[] | null = null;
  failed = false;
  // Everybody's rather than your own.
  all = false;
  page_index = 0;
  readonly page_size = PAGE_SIZE;

  readonly untitledLabel = $localize`Untitled`;
  readonly burnLabel = $localize`Burn after view`;
  readonly regularLabel = $localize`Regular link`;
  readonly previousPageLabel = $localize`Previous page`;
  readonly nextPageLabel = $localize`Next page`;

  constructor(public postsService: PostsService, private dialog: MatDialog, private clipboard: Clipboard) { }

  ngOnInit(): void {
    this.load();
  }

  /** Whether there is anybody else's to see. */
  get can_see_all(): boolean {
    return !!this.postsService.config?.['Advanced']?.['multi_user_mode'] && this.postsService.user?.role === 'admin';
  }

  get page_links(): SharedLink[] {
    const start = this.page_index * this.page_size;
    return (this.links ?? []).slice(start, start + this.page_size);
  }

  get page_count(): number {
    return Math.max(1, Math.ceil((this.links?.length ?? 0) / this.page_size));
  }

  get range_start(): number {
    return this.page_index * this.page_size + 1;
  }

  get range_end(): number {
    return Math.min(this.links?.length ?? 0, (this.page_index + 1) * this.page_size);
  }

  typeLabel(link: SharedLink): string {
    if (link.type === SharedLinkType.PLAYLIST) return $localize`Playlist`;
    return link.is_audio ? $localize`Audio` : $localize`Video`;
  }

  showAll(all: boolean): void {
    if (all === this.all) return;
    this.all = all;
    this.page_index = 0;
    this.load();
  }

  goToPage(page_index: number): void {
    this.page_index = Math.min(Math.max(0, page_index), this.page_count - 1);
  }

  copy(link: SharedLink): void {
    const copied = this.clipboard.copy(serverLink(this.postsService.path, link.link_path));
    this.postsService.openSnackBar(copied ? $localize`Copied to clipboard!` : $localize`Couldn't copy`);
  }

  confirmDelete(link: SharedLink): void {
    const title = link.title || this.untitledLabel;
    openConfirmDialog(this.dialog, {
      dialogTitle: $localize`Delete shared link`,
      dialogText: link.burn
        ? $localize`This link to ${title}:shared file or playlist title: stops working, and cannot be brought back.`
        : $localize`Sharing is turned off for ${title}:shared file or playlist title:, so its link stops working.`,
      submitText: $localize`Delete`,
      warnSubmitColor: true
    }).afterClosed().subscribe(confirmed => {
      if (confirmed) this.delete(link);
    });
  }

  private delete(link: SharedLink): void {
    this.postsService.deleteSharedLink(link).subscribe({
      next: res => {
        this.postsService.openSnackBar(res.success ? $localize`Link deleted.` : $localize`Couldn't delete that link.`);
        if (!res.success) return;
        this.links = (this.links ?? []).filter(other => other !== link);
        this.goToPage(this.page_index);
      },
      // It may be gone already, opened by somebody or past its date.
      error: () => {
        this.postsService.openSnackBar($localize`Couldn't delete that link.`);
        this.load();
      }
    });
  }

  private load(): void {
    const all = this.all;
    this.links = null;
    this.failed = false;
    this.postsService.getSharedLinks(all).subscribe({
      next: res => {
        // The other list has been asked for since.
        if (all !== this.all) return;
        this.links = res.links;
        this.goToPage(this.page_index);
      },
      error: () => {
        if (all === this.all) this.failed = true;
      }
    });
  }
}
