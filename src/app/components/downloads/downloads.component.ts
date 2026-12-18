import { Component, OnInit, OnDestroy, EventEmitter, ChangeDetectionStrategy } from '@angular/core';
import { PostsService } from 'app/posts.services';
import { Router, RouterLink } from '@angular/router';
import { MatDialog, MatDialogRef } from '@angular/material/dialog';
import { openConfirmDialog } from 'app/dialogs/confirm-dialog/confirm-dialog.component';
import { Clipboard } from '@angular/cdk/clipboard';
import { Download, GetAllDownloadsResponse, RestartDownloadResponse, SuccessObject } from 'api-types';
import { forkJoin, of, Subscription } from 'rxjs';
import { catchError, filter, take } from 'rxjs/operators';
import { PlaylistDownloadProgressDialogComponent } from 'app/dialogs/playlist-download-progress-dialog/playlist-download-progress-dialog.component';
import { PLAYER_NAVIGATOR_STORAGE_KEY } from 'app/media-library-navigation-state.service';
import { playerLink } from 'app/utils/player-link';
import { MatTooltip } from '@angular/material/tooltip';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { MatIcon } from '@angular/material/icon';
import { MatMenuTrigger, MatMenu, MatMenuItem } from '@angular/material/menu';
import { PickerComponent, type PickerOption } from 'app/components/picker/picker.component';
import { formatRelativeTime } from 'app/utils/relative-time';
import { isWaitingToRetry } from 'app/utils/download-retry';
import { AppDatePipe } from 'app/pipes/app-date.pipe';

/** Where a download has got to, which is what its row is coloured and worded by. */
export type DownloadState = 'failed' | 'cancelled' | 'finished' | 'paused' | 'running' | 'queued';

@Component({
    selector: 'app-downloads',
    templateUrl: './downloads.component.html',
    styleUrls: ['./downloads.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [RouterLink, MatTooltip, MatProgressSpinner, MatIcon, MatMenuTrigger, MatMenu, MatMenuItem, PickerComponent, AppDatePipe]
})
export class DownloadsComponent implements OnInit, OnDestroy {

  downloads_check_interval = 1000;
  downloads_idle_check_interval = 10000;
  downloads_error_retry_interval = 5000;
  downloads_max_error_retry_interval = 30000;
  raw_downloads: Download[] = [];
  downloads: Download[] = [];
  interval_id: number = null;
  private downloads_request_subscription: Subscription = null;
  private service_initialized_subscription: Subscription = null;
  private downloads_polling_active = false;
  private downloads_poll_error_count = 0;
  private component_destroyed = false;

  paused_download_exists = false;
  running_download_exists = false;
  failed_download_exists = false;
  clearable_download_exists = false;

  readonly pageSizeStorageKey = 'downloads_page_size';
  readonly pageSizeOptions: PickerOption<number>[] = [
    { value: 10, label: '10' },
    { value: 20, label: '20' },
    { value: 50, label: '50' }
  ];
  pageSize = 20;
  pageIndex = 0;
  downloads_total_count = 0;

  STEP_INDEX_TO_LABEL = {
      0: $localize`Creating download`,
      1: $localize`Getting info`,
      2: $localize`Downloading file`,
      3: $localize`Complete`
  }

  readonly perPageLabel = $localize`Per page`;
  readonly moreActionsLabel = $localize`More actions`;
  readonly previousPageLabel = $localize`Previous page`;
  readonly nextPageLabel = $localize`Next page`;

  // One list of actions, shown as buttons where there is room and as a menu where there is not.
  downloadActions: DownloadAction[] = [
    {
      tooltip: $localize`Watch content`,
      action: (download: Download) => this.watchContent(download),
      show: (download: Download) => download.finished && !download.error && !!download['container'],
      icon: 'smart_display'
    },
    {
      tooltip: $localize`Show error`,
      action: (download: Download) => this.showError(download),
      show: (download: Download) => download.finished && !!download.error,
      icon: 'warning'
    },
    {
      tooltip: $localize`Restart`,
      action: (download: Download) => this.restartDownload(download),
      show: (download: Download) => download.finished,
      icon: 'restart_alt'
    },
    {
      tooltip: $localize`Pause`,
      action: (download: Download) => this.pauseDownload(download),
      show: (download: Download) => this.getActionTargetDownloads(download)
        .some(target => !target.finished && !target.paused),
      icon: 'pause'
    },
    {
      tooltip: $localize`Resume`,
      action: (download: Download) => this.resumeDownload(download),
      show: (download: Download) => this.getActionTargetDownloads(download)
        .some(target => !target.finished && target.paused),
      icon: 'play_arrow'
    },
    {
      tooltip: $localize`Cancel`,
      action: (download: Download) => this.cancelDownload(download),
      show: (download: Download) => this.getActionTargetDownloads(download)
        .some(target => !target.finished && !target.paused && !target.cancelled),
      icon: 'cancel'
    },
    {
      tooltip: $localize`Clear`,
      action: (download: Download) => this.clearDownload(download),
      show: (download: Download) => download.finished || download.paused,
      icon: 'delete'
    }
  ]

  downloads_retrieved = false;
  downloads_load_error = false;

  playlist_progress_dialog_ref: MatDialogRef<PlaylistDownloadProgressDialogComponent> = null;
  playlist_progress_dialog_key: string = null;

  sort_downloads = (a: Download, b: Download): number => {
    const result = b.timestamp_start - a.timestamp_start;
    return result;
  }

  constructor(public postsService: PostsService, private router: Router, private dialog: MatDialog, private clipboard: Clipboard) {
    const saved_page_size = Number(localStorage.getItem(this.pageSizeStorageKey));
    if (this.pageSizeOptions.some(option => option.value === saved_page_size)) {
      this.pageSize = saved_page_size;
    }
  }

  ngOnInit(): void {
    if (this.postsService.initialized) {
      this.getCurrentDownloadsRecurring();
    } else {
      this.service_initialized_subscription = this.postsService.service_initialized
        .pipe(filter(Boolean), take(1))
        .subscribe(() => {
          if (!this.component_destroyed) this.getCurrentDownloadsRecurring();
        });
    }
  }

  getCurrentDownloadsRecurring(): void {
    if (this.component_destroyed) return;
    if (!this.postsService.config['Extra']['enable_downloads_manager']) {
      this.router.navigate(['/']);
      return;
    }

    if (this.downloads_polling_active) return;
    this.downloads_polling_active = true;
    this.downloads_poll_error_count = 0;
    this.getCurrentDownloads();
  }

  ngOnDestroy(): void {
    this.component_destroyed = true;
    this.downloads_polling_active = false;
    this.clearDownloadsPollTimer();
    if (this.downloads_request_subscription) {
      this.downloads_request_subscription.unsubscribe();
      this.downloads_request_subscription = null;
    }
    if (this.service_initialized_subscription) {
      this.service_initialized_subscription.unsubscribe();
      this.service_initialized_subscription = null;
    }
    if (this.playlist_progress_dialog_ref) {
      this.playlist_progress_dialog_ref.close();
    }
  }

  getCurrentDownloads(): void {
    if (this.component_destroyed) return;
    this.clearDownloadsPollTimer();

    // A slow downloads response must finish before another one can be requested.
    if (this.downloads_request_subscription && !this.downloads_request_subscription.closed) return;

    const request_subscription = new Subscription();
    this.downloads_request_subscription = request_subscription;
    const current_request = this.postsService.getCurrentDownloads(null, false, this.pageIndex, this.pageSize).subscribe({
      next: res => {
        this.downloads_load_error = false;
        if (res['downloads'] !== null && res['downloads'] !== undefined) {
          this.raw_downloads = this.combineDownloads(this.raw_downloads, res['downloads']);
          this.raw_downloads.sort(this.sort_downloads);
          this.downloads = this.groupDownloadsForDisplay(this.raw_downloads);
          this.downloads.sort(this.sort_downloads);
          this.refreshOpenPlaylistProgressDialog();
          this.paused_download_exists = !!this.raw_downloads.find(download => download['paused'] && !download['error']);
          this.running_download_exists = !!this.raw_downloads.find(download => !download['paused'] && !download['finished']);
          this.failed_download_exists = this.raw_downloads.some(download => this.isFailedDownload(download));
          this.clearable_download_exists = this.raw_downloads.some(download => download['finished'] || download['paused']);
          this.applyDownloadsPaginationResponse(res, res['downloads'].length);
        }
        this.downloads_retrieved = true;
      },
      error: () => {
        // Keep the polling chain alive without surfacing an unhandled RxJS error.
        this.downloads_retrieved = true;
        this.downloads_load_error = true;
        this.finishCurrentDownloadsRequest(request_subscription, false);
      },
      complete: () => {
        this.finishCurrentDownloadsRequest(request_subscription, true);
      }
    });
    request_subscription.add(current_request);
  }

  private finishCurrentDownloadsRequest(request_subscription: Subscription, succeeded: boolean): void {
    if (this.downloads_request_subscription !== request_subscription) return;

    this.downloads_request_subscription = null;
    request_subscription.unsubscribe();
    if (!this.downloads_polling_active || this.component_destroyed) return;

    let next_poll_delay = this.running_download_exists
      ? this.downloads_check_interval
      : this.downloads_idle_check_interval;
    if (succeeded) {
      this.downloads_poll_error_count = 0;
    } else {
      this.downloads_poll_error_count += 1;
      const backoff_multiplier = Math.pow(2, Math.min(this.downloads_poll_error_count - 1, 10));
      next_poll_delay = Math.min(
        this.downloads_error_retry_interval * backoff_multiplier,
        this.downloads_max_error_retry_interval
      );
    }

    this.interval_id = window.setTimeout(() => {
      this.interval_id = null;
      this.getCurrentDownloads();
    }, next_poll_delay);
  }

  private clearDownloadsPollTimer(): void {
    if (this.interval_id === null) return;
    window.clearTimeout(this.interval_id);
    this.interval_id = null;
  }

  private applyDownloadsPaginationResponse(res: GetAllDownloadsResponse, returned_download_count: number): void {
    const total_count = Number(res && res['total_count']);
    this.downloads_total_count = Number.isFinite(total_count) && total_count >= 0
      ? Math.floor(total_count)
      : returned_download_count;

    const returned_page = Number(res && res['page']);
    if (Number.isFinite(returned_page) && returned_page >= 0) {
      this.pageIndex = Math.floor(returned_page);
    }

    const returned_page_size = Number(res && res['page_size']);
    if (Number.isFinite(returned_page_size) && returned_page_size > 0) {
      this.pageSize = Math.floor(returned_page_size);
    }
  }

  private refreshCurrentDownloadsImmediately(): void {
    this.clearDownloadsPollTimer();
    if (this.downloads_request_subscription) {
      const stale_request = this.downloads_request_subscription;
      this.downloads_request_subscription = null;
      stale_request.unsubscribe();
    }
    this.getCurrentDownloads();
  }

  // What the row says about itself.

  state(download: Download): DownloadState {
    if (this.isFailedDownload(download)) return 'failed';
    if (download.cancelled || download['error_type'] === 'cancelled') return 'cancelled';
    if (download.finished) return 'finished';
    if (download.paused) return 'paused';
    // Back in the queue until its next try, at whichever step it got to.
    if (this.waitingToRetry(download)) return 'queued';
    // Not `running`: that flag goes false between steps, so an active download would flicker
    // back to waiting every time it finished one. Step 0 is the one that has not been
    // picked up by the queue yet.
    return Number(download.step_index) > 0 ? 'running' : 'queued';
  }

  waitingToRetry(download: Download): boolean {
    return isWaitingToRetry(download);
  }

  statusText(download: Download): string {
    switch (this.state(download)) {
      case 'failed': return $localize`Failed`;
      case 'cancelled': return $localize`Cancelled`;
      case 'finished': return $localize`Complete`;
      case 'paused': return $localize`Paused`;
      case 'queued': return this.waitingToRetry(download)
        ? $localize`:Status of a download set to be tried again later:Waiting to retry`
        : $localize`Queued`;
      default: return this.STEP_INDEX_TO_LABEL[download.step_index] ?? $localize`Downloading file`;
    }
  }

  // Glyphs without a circle of their own: each one sits inside a round badge already, and a
  // filled check_circle inside that reads as two circles.
  stateIcon(download: Download): string {
    switch (this.state(download)) {
      case 'failed': return 'warning';
      case 'cancelled': return 'close';
      case 'finished': return 'check';
      case 'paused': return 'pause';
      case 'queued': return 'schedule';
      default: return 'download';
    }
  }

  /** "5 minutes ago", beside the full date as a tooltip. */
  startedText(download: Download): string {
    const started_at = Number(download?.timestamp_start);
    if (!Number.isFinite(started_at) || started_at <= 0) return '';
    return formatRelativeTime(started_at);
  }

  /** The first line of a failure, which is the part worth reading in a list. */
  errorSummary(download: Download): string {
    const error = typeof download?.error === 'string' ? download.error.trim() : '';
    if (!error) return $localize`Something went wrong.`;
    return error.split('\n').map(line => line.trim()).find(line => line !== '') ?? error;
  }

  isRunning(download: Download): boolean {
    const state = this.state(download);
    return state === 'running' || state === 'queued';
  }

  /** Only a download that is actually moving gets a bar; a finished one is said in words. */
  showProgressBar(download: Download): boolean {
    if (this.waitingToRetry(download)) return false;
    if (this.state(download) === 'paused') return this.getNormalizedPercent(download) !== null;
    return this.isRunning(download) && this.getNormalizedPercent(download) !== null;
  }

  // Bulk actions.

  clearDownloadsByType(): void {
    const clearEmitter = new EventEmitter<boolean>();
    const dialogRef = openConfirmDialog(this.dialog, {
      dialogType: 'selection_list',
      dialogTitle: $localize`Clear downloads`,
      dialogText: $localize`Select downloads to clear`,
      submitText: $localize`Clear`,
      doneEmitter: clearEmitter,
      warnSubmitColor: true,
      list: [
        {
          title: $localize`Finished downloads`,
          key: 'clear_finished'
        },
        {
          title: $localize`Paused downloads`,
          key: 'clear_paused'
        },
        {
          title: $localize`Errored downloads`,
          key: 'clear_errors'
        }
      ]
    });
    clearEmitter.subscribe((done: boolean) => {
      if (done) {
        const selected_items = dialogRef.componentInstance.selected_items;
        this.postsService.clearDownloads(selected_items.includes('clear_finished'), selected_items.includes('clear_paused'), selected_items.includes('clear_errors')).subscribe(res => {
          if (!res['success']) {
            this.postsService.openSnackBar($localize`Failed to clear finished downloads!`);
          } else {
            this.postsService.openSnackBar($localize`Cleared downloads!`);
            dialogRef.close();
          }
        });
      }
    });
  }

  pauseDownload(download: Download): void {
    const target_downloads = this.getActionTargetDownloads(download)
      .filter(target_download => !target_download.finished && !target_download.paused);
    this.runSuccessActionForDownloads(
      target_downloads,
      (download_uid: string) => this.postsService.pauseDownload(download_uid),
      $localize`Failed to pause download! See server logs for more info.`
    );
  }

  pauseAllDownloads(): void {
    this.postsService.pauseAllDownloads().subscribe(res => {
      if (!res['success']) {
        this.postsService.openSnackBar($localize`Failed to pause all downloads! See server logs for more info.`);
      }
    });
  }

  resumeDownload(download: Download): void {
    const target_downloads = this.getActionTargetDownloads(download)
      .filter(target_download => !target_download.finished && target_download.paused);
    this.runSuccessActionForDownloads(
      target_downloads,
      (download_uid: string) => this.postsService.resumeDownload(download_uid),
      $localize`Failed to resume download! See server logs for more info.`
    );
  }

  resumeAllDownloads(): void {
    this.postsService.resumeAllDownloads().subscribe(res => {
      if (!res['success']) {
        this.postsService.openSnackBar($localize`Failed to resume all downloads! See server logs for more info.`);
      }
    });
  }

  restartDownload(download: Download): void {
    const target_downloads = this.getActionTargetDownloads(download)
      .filter(target_download => target_download.finished);
    this.restartDownloads(target_downloads);
  }

  retryFailedDownloads(): void {
    const target_downloads = this.raw_downloads.filter(download => this.isFailedDownload(download));
    this.restartDownloads(target_downloads);
  }

  private restartDownloads(downloads: Download[]): void {
    const target_downloads = downloads.filter(download => !!download);
    const target_uids = target_downloads.map(target_download => target_download.uid).filter(uid => !!uid);
    if (target_uids.length === 0) return;

    const restart_requests = target_uids.map(download_uid => {
      return this.postsService.restartDownload(download_uid).pipe(
        catchError(() => of({success: false} as RestartDownloadResponse))
      );
    });

    forkJoin(restart_requests).subscribe(results => {
      const all_successful = results.every(result => !!result && !!result['success']);
      if (!all_successful) {
        this.postsService.openSnackBar($localize`Failed to restart download! See server logs for more info.`);
      }
    });
  }

  private isFailedDownload(download: Download): boolean {
    return !!download && !!download.error && !download.cancelled && download.error_type !== 'cancelled';
  }

  // Paging.

  get pageCount(): number {
    if (this.downloads_total_count <= 0 || this.pageSize <= 0) return 1;
    return Math.max(1, Math.ceil(this.downloads_total_count / this.pageSize));
  }

  get rangeStart(): number {
    if (this.downloads_total_count === 0) return 0;
    return this.pageIndex * this.pageSize + 1;
  }

  get rangeEnd(): number {
    return Math.min(this.downloads_total_count, (this.pageIndex + 1) * this.pageSize);
  }

  goToPage(page_index: number): void {
    const target_page = Math.max(0, Math.min(this.pageCount - 1, Math.floor(page_index)));
    if (target_page === this.pageIndex) return;
    this.pageIndex = target_page;
    this.refreshCurrentDownloadsImmediately();
  }

  choosePageSize(page_size: number): void {
    if (page_size === this.pageSize) return;
    // Keep the first download of the current page in view rather than jumping to the top.
    const first_shown = this.pageIndex * this.pageSize;
    this.pageSize = page_size;
    this.pageIndex = Math.floor(first_shown / page_size);
    localStorage.setItem(this.pageSizeStorageKey, `${this.pageSize}`);
    this.refreshCurrentDownloadsImmediately();
  }

  cancelDownload(download: Download): void {
    const target_downloads = this.getActionTargetDownloads(download)
      .filter(target_download => !target_download.finished && !target_download.paused && !target_download.cancelled);
    this.runSuccessActionForDownloads(
      target_downloads,
      (download_uid: string) => this.postsService.cancelDownload(download_uid),
      $localize`Failed to cancel download! See server logs for more info.`
    );
  }

  clearDownload(download: Download): void {
    const target_downloads = this.getActionTargetDownloads(download)
      .filter(target_download => target_download.finished || target_download.paused);
    this.runSuccessActionForDownloads(
      target_downloads,
      (download_uid: string) => this.postsService.clearDownload(download_uid),
      $localize`Failed to clear download! See server logs for more info.`
    );
  }

  watchContent(download: Download): void {
    const container = download && download['container'];
    if (!container) return;
    sessionStorage.setItem(PLAYER_NAVIGATOR_STORAGE_KEY, this.router.url.split(';')[0]);
    const is_playlist = !!container['id'] && !container['uid'];
    const link = playerLink(container, is_playlist);
    this.router.navigate(link.commands, {queryParams: link.queryParams});
  }

  combineDownloads(downloads_old: Download[], downloads_new: Download[]): Download[] {
    const old_by_uid = new Map<string, Download>();
    downloads_old.forEach(download => old_by_uid.set(download.uid, download));

    const combined_downloads: Download[] = [];
    for (let i = 0; i < downloads_new.length; i++) {
      const incoming_download = downloads_new[i];
      const existing_download = old_by_uid.get(incoming_download.uid);

      if (!existing_download) {
        combined_downloads.push({...incoming_download});
        continue;
      }

      const incoming_keys = new Set(Object.keys(incoming_download));
      Object.keys(existing_download).forEach(key => {
        if (!incoming_keys.has(key)) {
          delete existing_download[key];
        }
      });
      Object.assign(existing_download, incoming_download);
      combined_downloads.push(existing_download);
    }

    return combined_downloads;
  }

  showError(download: Download): void {
    const copyToClipboardEmitter = new EventEmitter<boolean>();
    openConfirmDialog(this.dialog, {
      dialogTitle: $localize`Error for ${download['url']}:url:`,
      dialogIcon: 'error_outline',
      dialogText: download['error'],
      submitText: $localize`Copy to clipboard`,
      cancelText: $localize`Close`,
      closeOnSubmit: false,
      doneEmitter: copyToClipboardEmitter
    });
    copyToClipboardEmitter.subscribe(done => {
      if (done) {
        this.postsService.openSnackBar($localize`Copied to clipboard!`);
        this.clipboard.copy(download['error']);
      }
    });
  }

  private parseNumericPercent(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const numeric_value = Number(value);
    if (!Number.isFinite(numeric_value)) return null;
    return numeric_value;
  }

  shouldShowPercentComplete(download: Download): boolean {
    if (!download || download.error) return false;
    if (download.finished) return false;
    const numeric_percent = this.parseNumericPercent(download['percent_complete']);
    return numeric_percent !== null;
  }

  getNormalizedPercent(download: Download): string | null {
    if (!download) return null;
    if (download.finished) return '100.00';

    const numeric_percent = this.parseNumericPercent(download['percent_complete']);
    if (numeric_percent === null) return null;
    return Math.min(100, Math.max(0, numeric_percent)).toFixed(2);
  }

  hasPlaylistItemProgress(download: Download): boolean {
    const playlist_item_progress = (download as DownloadWithPlaylistProgress)['playlist_item_progress'];
    return Array.isArray(playlist_item_progress) && playlist_item_progress.length > 1;
  }

  playlistItemCount(download: Download): number {
    const playlist_item_progress = (download as DownloadWithPlaylistProgress)['playlist_item_progress'];
    return Array.isArray(playlist_item_progress) ? playlist_item_progress.length : 0;
  }

  showPlaylistProgress(download: Download): void {
    if (!this.hasPlaylistItemProgress(download)) return;

    if (this.playlist_progress_dialog_ref && this.dialog.openDialogs.includes(this.playlist_progress_dialog_ref)) {
      this.playlist_progress_dialog_ref.close();
    }

    const dialog_ref = this.dialog.open(PlaylistDownloadProgressDialogComponent, {
      width: '720px',
      maxWidth: '95vw',
      data: {download: download as DownloadWithPlaylistProgress}
    });
    this.playlist_progress_dialog_ref = dialog_ref;
    this.playlist_progress_dialog_key = this.getPlaylistProgressDialogKey(download);

    dialog_ref.afterClosed().pipe(take(1)).subscribe(() => {
      if (this.playlist_progress_dialog_ref === dialog_ref) {
        this.playlist_progress_dialog_ref = null;
        this.playlist_progress_dialog_key = null;
      }
    });
  }

  private refreshOpenPlaylistProgressDialog(): void {
    if (!this.playlist_progress_dialog_ref || !this.playlist_progress_dialog_key) return;
    if (!this.dialog.openDialogs.includes(this.playlist_progress_dialog_ref)) {
      this.playlist_progress_dialog_ref = null;
      this.playlist_progress_dialog_key = null;
      return;
    }

    const matching_download = this.downloads.find(download => this.getPlaylistProgressDialogKey(download) === this.playlist_progress_dialog_key);
    if (!matching_download) return;
    this.playlist_progress_dialog_ref.componentInstance.updateDownload(matching_download as DownloadWithPlaylistProgress);
  }

  private runSuccessActionForDownloads(
    downloads: Download[],
    action: (download_uid: string) => any,
    failure_message: string
  ): void {
    const target_uids = downloads.map(download => download.uid).filter(uid => !!uid);
    if (target_uids.length === 0) return;

    const requests = target_uids.map(download_uid => action(download_uid).pipe(
      catchError(() => of({success: false} as SuccessObject))
    ));

    forkJoin(requests).subscribe(results => {
      const all_successful = results.every(result => !!result && !!result['success']);
      if (!all_successful) this.postsService.openSnackBar(failure_message);
    });
  }

  private getActionTargetDownloads(download: Download): Download[] {
    const aggregate_download = download as BatchAggregateDownload;
    if (!aggregate_download?.is_batch_aggregate || !Array.isArray(aggregate_download.batch_download_uids) || aggregate_download.batch_download_uids.length === 0) {
      return [download];
    }

    const target_uid_set = new Set<string>(aggregate_download.batch_download_uids);
    return this.raw_downloads.filter(raw_download => target_uid_set.has(raw_download.uid));
  }

  private getPlaylistBatchId(download: Download): string | null {
    if (!download || typeof download !== 'object') return null;
    const download_with_batch = download as BatchAggregateDownload;
    if (download_with_batch.playlist_batch_id && typeof download_with_batch.playlist_batch_id === 'string') {
      const normalized_batch_id = download_with_batch.playlist_batch_id.trim();
      if (normalized_batch_id !== '') return normalized_batch_id;
    }

    const options = (download as DownloadWithOptions).options;
    const options_batch_id = options && typeof options.playlistBatchId === 'string' ? options.playlistBatchId.trim() : '';
    return options_batch_id !== '' ? options_batch_id : null;
  }

  private isChunkedPlaylistDownload(download: Download): boolean {
    const batch_id = this.getPlaylistBatchId(download);
    if (!batch_id) return false;
    const options = (download as DownloadWithOptions).options;
    return !!(options && options.playlistChunkRange);
  }

  private groupDownloadsForDisplay(downloads: Download[]): Download[] {
    const grouped_downloads = new Map<string, Download[]>();
    const display_downloads: Download[] = [];

    for (const download of downloads) {
      if (!this.isChunkedPlaylistDownload(download)) {
        display_downloads.push(download);
        continue;
      }
      const batch_id = this.getPlaylistBatchId(download);
      if (!batch_id) {
        display_downloads.push(download);
        continue;
      }
      const existing_batch_downloads = grouped_downloads.get(batch_id) || [];
      existing_batch_downloads.push(download);
      grouped_downloads.set(batch_id, existing_batch_downloads);
    }

    grouped_downloads.forEach((batch_downloads, batch_id) => {
      if (batch_downloads.length <= 1) {
        display_downloads.push(...batch_downloads);
        return;
      }
      display_downloads.push(this.buildBatchAggregateDownload(batch_id, batch_downloads));
    });

    return display_downloads;
  }

  private buildBatchAggregateDownload(batch_id: string, batch_downloads: Download[]): BatchAggregateDownload {
    const sorted_batch_downloads = [...batch_downloads].sort((download1, download2) => download1.timestamp_start - download2.timestamp_start);
    const representative_download = sorted_batch_downloads[0];
    const merged_playlist_progress = this.mergeBatchPlaylistProgress(sorted_batch_downloads as DownloadWithPlaylistProgress[]);
    const unfinished_downloads = sorted_batch_downloads.filter(download => !download.finished);
    const all_finished = unfinished_downloads.length === 0;
    // Completed chunks must not stop a paused batch from being resumed.
    const all_paused = !all_finished && unfinished_downloads.every(download => !!download.paused);
    const any_running = unfinished_downloads.some(download => !!download.running);
    const any_cancelled = sorted_batch_downloads.some(download => !!download.cancelled || download.error_type === 'cancelled');
    const finished_step = sorted_batch_downloads.every(download => !!download.finished_step);
    const normalized_percent_complete = this.getAggregatePercentComplete(sorted_batch_downloads, merged_playlist_progress, representative_download.percent_complete);
    const aggregate_error = this.getAggregateError(sorted_batch_downloads);
    const failed_download = sorted_batch_downloads.find(download => this.isFailedDownload(download));
    // Cancellation is terminal for the batch only after all chunks stop, and must
    // not conceal a real failure from another chunk.
    const batch_cancelled = all_finished && any_cancelled && !aggregate_error;
    const aggregate_step_index = this.getAggregateStepIndex(sorted_batch_downloads);
    const aggregate_options = {...((representative_download as DownloadWithOptions).options || {})};
    delete aggregate_options.playlistChunkRange;
    delete aggregate_options.playlistChunkIndex;
    delete aggregate_options.playlistChunkCount;

    return {
      ...(representative_download as DownloadWithPlaylistProgress),
      uid: `playlist-batch:${batch_id}`,
      title: this.getAggregateTitle(sorted_batch_downloads),
      options: aggregate_options,
      timestamp_start: sorted_batch_downloads.reduce((current_minimum, download) => {
        return Math.min(current_minimum, Number(download.timestamp_start));
      }, Number(representative_download.timestamp_start)),
      running: any_running,
      finished: all_finished,
      paused: all_paused,
      cancelled: batch_cancelled,
      finished_step: finished_step,
      step_index: aggregate_step_index,
      percent_complete: normalized_percent_complete,
      error: aggregate_error,
      error_type: failed_download?.error_type ?? (batch_cancelled ? 'cancelled' : null),
      playlist_item_progress: merged_playlist_progress,
      container: this.getAggregateContainer(sorted_batch_downloads),
      is_batch_aggregate: true,
      playlist_batch_id: batch_id,
      batch_download_uids: sorted_batch_downloads.map(download => download.uid)
    };
  }

  private getAggregateTitle(batch_downloads: Download[]): string {
    for (const download of batch_downloads) {
      const options = (download as DownloadWithOptions).options;
      const title_candidate = options && typeof options.playlistChunkTitle === 'string' ? options.playlistChunkTitle.trim() : '';
      if (title_candidate !== '') return title_candidate;
    }

    const fallback_title = batch_downloads.find(download => typeof download.title === 'string' && download.title.trim() !== '');
    if (!fallback_title) return $localize`Playlist`;

    const normalized_title = fallback_title.title.trim();
    const without_chunk_suffix = normalized_title.replace(/\s*\[Chunk\s+\d+\/\d+:\s*[^\]]+\]\s*$/i, '').trim();
    return without_chunk_suffix !== '' ? without_chunk_suffix : normalized_title;
  }

  private getAggregateContainer(batch_downloads: Download[]): any {
    const playlist_container_download = batch_downloads.find(download => {
      const container = (download as DownloadWithContainer).container;
      return !!(container && container['id']);
    });
    if (playlist_container_download) return (playlist_container_download as DownloadWithContainer).container;

    const file_container_download = batch_downloads.find(download => {
      const container = (download as DownloadWithContainer).container;
      return !!(container && container['uid']);
    });
    return file_container_download ? (file_container_download as DownloadWithContainer).container : null;
  }

  private getAggregateStepIndex(batch_downloads: Download[]): number {
    if (batch_downloads.every(download => !!download.finished)) return 3;
    if (batch_downloads.some(download => !download.finished && download.step_index >= 2)) return 2;
    if (batch_downloads.some(download => !download.finished && download.step_index >= 1)) return 1;
    return 0;
  }

  private getAggregateError(batch_downloads: Download[]): string | null {
    const error_downloads = batch_downloads.filter(download => this.isFailedDownload(download));
    if (error_downloads.length === 0) return null;
    const unique_errors = Array.from(new Set(error_downloads.map(download => download.error).filter(error => !!error)));
    if (unique_errors.length === 1) return unique_errors[0];
    return `${error_downloads.length} chunk(s) failed. ${unique_errors[0]}`;
  }

  private mergeBatchPlaylistProgress(batch_downloads: DownloadWithPlaylistProgress[]): PlaylistDownloadProgressItem[] | null {
    const merged_items: (PlaylistDownloadProgressItem & {
      sort_global_index?: number,
      sort_chunk_start?: number,
      sort_local_index?: number
    })[] = [];
    for (const download of batch_downloads) {
      const chunk_start = this.getChunkRangeStart(download);
      if (!Array.isArray(download.playlist_item_progress)) continue;
      for (const item of download.playlist_item_progress) {
        const local_index = this.getLocalPlaylistItemIndex(item);
        const global_index = chunk_start !== null && local_index !== null
          ? chunk_start + local_index - 1
          : null;
        const normalized_index = Number.isFinite(Number(item.index)) ? Number(item.index) : null;

        merged_items.push({
          ...item,
          index: global_index !== null ? global_index : (normalized_index !== null ? normalized_index : 0),
          sort_global_index: global_index !== null ? global_index : Number.MAX_SAFE_INTEGER,
          sort_chunk_start: chunk_start !== null ? chunk_start : Number.MAX_SAFE_INTEGER,
          sort_local_index: local_index !== null ? local_index : Number.MAX_SAFE_INTEGER
        });
      }
    }

    if (merged_items.length === 0) return null;

    merged_items.sort((item1, item2) => {
      const global_index_1 = Number.isFinite(Number(item1.sort_global_index)) ? Number(item1.sort_global_index) : Number.MAX_SAFE_INTEGER;
      const global_index_2 = Number.isFinite(Number(item2.sort_global_index)) ? Number(item2.sort_global_index) : Number.MAX_SAFE_INTEGER;
      if (global_index_1 !== global_index_2) return global_index_1 - global_index_2;

      const chunk_start_1 = Number.isFinite(Number(item1.sort_chunk_start)) ? Number(item1.sort_chunk_start) : Number.MAX_SAFE_INTEGER;
      const chunk_start_2 = Number.isFinite(Number(item2.sort_chunk_start)) ? Number(item2.sort_chunk_start) : Number.MAX_SAFE_INTEGER;
      if (chunk_start_1 !== chunk_start_2) return chunk_start_1 - chunk_start_2;

      const local_index_1 = Number.isFinite(Number(item1.sort_local_index)) ? Number(item1.sort_local_index) : Number.MAX_SAFE_INTEGER;
      const local_index_2 = Number.isFinite(Number(item2.sort_local_index)) ? Number(item2.sort_local_index) : Number.MAX_SAFE_INTEGER;
      if (local_index_1 !== local_index_2) return local_index_1 - local_index_2;

      return String(item1.title || '').localeCompare(String(item2.title || ''));
    });

    const seen_indices = new Set<number>();
    let has_invalid_or_duplicate_indices = false;
    for (const item of merged_items) {
      const normalized_index = Number.isFinite(Number(item.index)) ? Number(item.index) : 0;
      if (normalized_index <= 0 || seen_indices.has(normalized_index)) {
        has_invalid_or_duplicate_indices = true;
        break;
      }
      seen_indices.add(normalized_index);
    }
    if (has_invalid_or_duplicate_indices) {
      merged_items.forEach((item, index) => {
        item.index = index + 1;
      });
    }

    return merged_items.map(item => {
      const clean_item = {...item};
      delete clean_item.sort_global_index;
      delete clean_item.sort_chunk_start;
      delete clean_item.sort_local_index;
      return clean_item;
    });
  }

  private getChunkRangeStart(download: DownloadWithPlaylistProgress): number | null {
    const options = (download as DownloadWithOptions).options;
    const chunk_range = options && typeof options.playlistChunkRange === 'string'
      ? options.playlistChunkRange.trim()
      : '';
    if (!chunk_range) return null;

    const chunk_match = chunk_range.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!chunk_match || !chunk_match[1]) return null;

    const start_index = Number(chunk_match[1]);
    return Number.isFinite(start_index) && start_index > 0 ? start_index : null;
  }

  private getLocalPlaylistItemIndex(item: PlaylistDownloadProgressItem): number | null {
    const progress_path_index = Number(item && item.progress_path_index);
    if (Number.isFinite(progress_path_index) && progress_path_index >= 0) {
      return progress_path_index + 1;
    }
    const item_index = Number(item && item.index);
    if (Number.isFinite(item_index) && item_index > 0) {
      return item_index;
    }
    return null;
  }

  private getAggregatePercentComplete(batch_downloads: Download[], playlist_progress: PlaylistDownloadProgressItem[] | null, fallback_percent: number): number {
    if (batch_downloads.every(download => !!download.finished)) return 100;

    const playlist_percent = this.getPlaylistProgressPercent(playlist_progress);
    if (playlist_percent !== null) return playlist_percent;

    const chunk_percents = batch_downloads
      .map(download => this.parseNumericPercent(download.percent_complete))
      .filter(percent => percent !== null) as number[];
    if (chunk_percents.length > 0) {
      const average_percent = chunk_percents.reduce((sum, percent) => sum + percent, 0) / chunk_percents.length;
      return Math.max(0, Math.min(100, average_percent));
    }

    const normalized_fallback_percent = this.parseNumericPercent(fallback_percent);
    if (normalized_fallback_percent !== null) return Math.max(0, Math.min(100, normalized_fallback_percent));
    return 0;
  }

  private getPlaylistProgressPercent(playlist_progress: PlaylistDownloadProgressItem[] | null): number | null {
    if (!Array.isArray(playlist_progress) || playlist_progress.length === 0) return null;

    let total_expected_size = 0;
    let total_downloaded_size = 0;
    for (const item of playlist_progress) {
      const expected_size = Number(item.expected_file_size);
      const downloaded_size = Number(item.downloaded_size);
      if (Number.isFinite(expected_size) && expected_size > 0) {
        total_expected_size += expected_size;
        const normalized_downloaded_size = Number.isFinite(downloaded_size) ? downloaded_size : 0;
        total_downloaded_size += Math.max(0, Math.min(expected_size, normalized_downloaded_size));
        continue;
      }

      const item_percent = this.parseNumericPercent(item.percent_complete);
      if (item_percent !== null) {
        total_expected_size += 100;
        total_downloaded_size += Math.max(0, Math.min(100, item_percent));
      }
    }

    if (!Number.isFinite(total_expected_size) || total_expected_size <= 0) return null;
    return Math.max(0, Math.min(100, (total_downloaded_size / total_expected_size) * 100));
  }

  private getPlaylistProgressDialogKey(download: Download): string {
    const playlist_batch_id = this.getPlaylistBatchId(download);
    if (playlist_batch_id) return `playlist-batch:${playlist_batch_id}`;
    return download.uid;
  }
}

interface DownloadAction {
  tooltip: string,
  action: (download: Download) => void,
  show: (download: Download) => boolean,
  icon: string,
  loading?: (download: Download) => boolean
}

interface PlaylistDownloadProgressItem {
  index: number,
  id?: string | null,
  title: string,
  expected_file_size: number,
  downloaded_size: number,
  percent_complete: number,
  status: string,
  progress_path_index?: number
}

interface DownloadWithPlaylistProgress extends Download {
  playlist_item_progress?: PlaylistDownloadProgressItem[] | null
}

interface DownloadWithOptions extends DownloadWithPlaylistProgress {
  options?: {
    playlistBatchId?: string,
    playlistChunkRange?: string,
    playlistChunkIndex?: number,
    playlistChunkCount?: number,
    playlistChunkTitle?: string
  }
}

interface DownloadWithContainer extends DownloadWithOptions {
  container?: {
    id?: string,
    uid?: string,
    uids?: string[]
  } | null
}

interface BatchAggregateDownload extends DownloadWithContainer {
  is_batch_aggregate?: boolean,
  playlist_batch_id?: string,
  batch_download_uids?: string[]
}
