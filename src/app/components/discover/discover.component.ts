import { ChangeDetectionStrategy, Component, Input, OnDestroy, OnInit, TemplateRef } from '@angular/core';
import { NgClass, NgTemplateOutlet } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { MatDialog } from '@angular/material/dialog';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { Subscription } from 'rxjs';
import { DiscoverItem, DiscoverRequest, FileType } from 'api-types';
import { PostsService } from 'app/posts.services';
import { StreamDownloadsService } from 'app/stream-downloads.service';
import { openStreamPlayer } from 'app/dialogs/stream-player-dialog/stream-player-dialog.component';
import { FileCardLayout, UnifiedFileCardComponent } from '../unified-file-card/unified-file-card.component';
import { DiscoverCard, DiscoverSource, DiscoverStateService } from './discover-state.service';

// With Not in Library on, a page can come back mostly hidden. Below this many cards showing,
// the next page is fetched as well, up to AUTO_FILL_PAGES times for each source.
const AUTO_FILL_MIN = 12;
const AUTO_FILL_PAGES = 2;
const LOADING_CARDS = 8;

/**
 * Discover: YouTube videos to stream or download, beside the library's Videos and Playlists.
 *
 * The pills pick where the videos come from (Popular, Recommended, or the last search or channel)
 * and Not in Library hides what the library already has. Searching replaces the feed with a pill
 * of its own. Every video plays as a stream over the page; its card's button, where the library's
 * menu would be, downloads it, as the player's Download button does.
 */
@Component({
  selector: 'app-discover',
  templateUrl: './discover.component.html',
  styleUrl: './discover.component.scss',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [NgClass, NgTemplateOutlet, FormsModule, MatIcon, MatProgressSpinner, UnifiedFileCardComponent]
})
export class DiscoverComponent implements OnInit, OnDestroy {
  // The library's Videos | Playlists | Discover switch, shown where it is on the other tabs.
  @Input() switcher: TemplateRef<unknown> | null = null;
  @Input() narrowScreen = false;
  @Input() cardSize = 'medium';
  @Input() cardLayout: FileCardLayout = 'grid';
  @Input() cardColumnClass = '';

  query = '';
  loading = false;
  loadingMore = false;
  error: string | null = null;
  readonly loadingCards = Array(LOADING_CARDS).fill(0);

  readonly searchLabel = $localize`:Discover search field:Search YouTube`;
  readonly clearSearchLabel = $localize`:Clear search:Clear search`;
  readonly removeLabel = $localize`:Remove a pill from Discover's feeds:Remove`;
  readonly liveLabel = $localize`:Duration badge for a live stream:LIVE`;
  private readonly failedLabel = $localize`:Discover could not load:Couldn't load Discover.`;

  private request: Subscription | null = null;
  private optionsRequest: Subscription | null = null;
  private autoFills = 0;

  constructor(public state: DiscoverStateService, public postsService: PostsService,
              public downloads: StreamDownloadsService, private dialog: MatDialog) {}

  ngOnInit(): void {
    this.query = this.state.source.feed === 'search' ? this.state.source.query : '';
    if (!this.state.options) {
      this.optionsRequest = this.postsService.getDiscoverOptions().subscribe({
        next: options => {
          this.state.options = options;
          // A cookies file removed since Recommended was picked.
          if (this.state.source.feed === 'recommended' && !options.recommended) {
            this.select({feed: 'popular'});
            return;
          }
          this.loadIfNeeded();
        },
        error: (err: HttpErrorResponse) => this.fail(err)
      });
    } else {
      this.loadIfNeeded();
    }
  }

  ngOnDestroy(): void {
    this.request?.unsubscribe();
    this.optionsRequest?.unsubscribe();
  }

  get source(): DiscoverSource {
    return this.state.source;
  }

  get recommendedAvailable(): boolean {
    return !!this.state.options?.recommended;
  }

  get popularFromChart(): boolean {
    return this.source.feed === 'popular' && this.state.options?.popular_source === 'chart';
  }

  get visibleItems(): DiscoverItem[] {
    return this.state.notInLibrary
      ? this.state.items.filter(item => item.kind === 'channel' || !item.in_library)
      : this.state.items;
  }

  // Videos the filter hides, so an empty page can say why it is empty.
  get hiddenCount(): number {
    return this.state.notInLibrary ? this.state.items.filter(item => item.kind === 'video' && item.in_library).length : 0;
  }

  get hiddenLabel(): string {
    const count = this.hiddenCount;
    return count === 1
      ? $localize`:Discover note when one result is hidden because it is already downloaded:1 video you already have is hidden.`
      : $localize`:Discover note when results are hidden because they are already downloaded:${count}:count: videos you already have are hidden.`;
  }

  isFeed(feed: DiscoverSource['feed']): boolean {
    return this.source.feed === feed;
  }

  select(source: DiscoverSource): void {
    if (this.state.sourceKey(source) === this.state.sourceKey() && this.state.loadedFor) return;
    this.state.source = source;
    this.query = source.feed === 'search' ? source.query : this.query;
    this.state.clearResults();
    this.autoFills = 0;
    this.load();
  }

  submitSearch(event?: Event): void {
    event?.preventDefault();
    const query = this.query.trim().replace(/\s+/g, ' ');
    if (!query) return;
    this.query = query;
    this.state.searchQuery = query;
    this.select({feed: 'search', query});
  }

  clearSearchField(): void {
    this.query = '';
  }

  removeSearch(): void {
    const was_selected = this.source.feed === 'search';
    this.state.searchQuery = null;
    this.query = '';
    if (was_selected) this.select({feed: 'popular'});
  }

  browseChannel(item: DiscoverItem): void {
    const url = item.kind === 'channel' ? item.url : item.channel_url;
    if (!url) return;
    const title = item.kind === 'channel' ? item.title : (item.uploader || item.title);
    this.state.channel = {url, title};
    this.select({feed: 'channel', channel: url, title});
  }

  selectChannel(): void {
    if (this.state.channel) this.select({feed: 'channel', channel: this.state.channel.url, title: this.state.channel.title});
  }

  removeChannel(): void {
    const was_selected = this.source.feed === 'channel';
    this.state.channel = null;
    if (was_selected) this.select({feed: 'popular'});
  }

  toggleNotInLibrary(): void {
    this.state.notInLibrary = !this.state.notInLibrary;
    this.fillIfSparse();
  }

  retry(): void {
    this.error = null;
    if (!this.state.options) {
      this.ngOnInit();
      return;
    }
    this.state.clearResults();
    this.load();
  }

  loadMore(): void {
    if (!this.state.nextCursor || this.loading || this.loadingMore) return;
    this.load(true);
  }

  play(item: DiscoverItem): void {
    openStreamPlayer(this.dialog, {url: item.url, title: item.title, uploader: item.uploader, thumbnail: item.thumbnail});
  }

  download(item: DiscoverItem): void {
    this.downloads.download(item.url, FileType.VIDEO, item.title);
  }

  downloadState(item: DiscoverItem) {
    return this.downloads.state(item.url, FileType.VIDEO);
  }

  card(item: DiscoverItem): DiscoverCard {
    const key = `${item.kind}:${item.id}`;
    let card = this.state.cards.get(key);
    if (!card) {
      card = {
        uid: item.id,
        title: item.title,
        uploader: item.uploader,
        thumbnailURL: item.thumbnail,
        // A string is shown as it is, and an empty one hides the badge.
        duration: item.live ? this.liveLabel : (item.duration ?? ''),
        upload_date: item.upload_date,
        view_count: item.view_count,
        isAudio: false,
        url: item.url
      };
      this.state.cards.set(key, card);
    }
    return card;
  }

  followersLabel(count: number | null): string | null {
    if (count === null || count === undefined || !Number.isFinite(count)) return null;
    let formatted: string;
    try {
      formatted = new Intl.NumberFormat(undefined, {notation: 'compact', maximumFractionDigits: 1}).format(count);
    } catch {
      formatted = String(count);
    }
    return $localize`:Subscriber count of a channel found by Discover:${formatted}:count: subscribers`;
  }

  trackItem(item: DiscoverItem): string {
    return `${item.kind}:${item.id}`;
  }

  private loadIfNeeded(): void {
    if (this.state.loadedFor === this.state.sourceKey() && !this.error) return;
    this.state.clearResults();
    this.load();
  }

  private load(more = false): void {
    const source = this.source;
    const key = this.state.sourceKey(source);
    const request: DiscoverRequest = {feed: source.feed as DiscoverRequest.feed, cursor: more ? this.state.nextCursor : null};
    if (source.feed === 'search') request.query = source.query;
    if (source.feed === 'channel') request.channel = source.channel;

    this.request?.unsubscribe();
    this.error = null;
    if (more) this.loadingMore = true;
    else this.loading = true;
    this.request = this.postsService.discover(request).subscribe({
      next: page => {
        if (this.state.sourceKey() !== key) return;
        this.loading = false;
        this.loadingMore = false;
        const seen = new Set(this.state.items.map(item => this.trackItem(item)));
        this.state.items = [...this.state.items, ...page.items.filter(item => !seen.has(this.trackItem(item)))];
        this.state.nextCursor = page.next_cursor ?? null;
        if (page.channel) this.state.channelInfo = page.channel;
        this.state.loadedFor = key;
        this.fillIfSparse();
      },
      error: (err: HttpErrorResponse) => {
        if (this.state.sourceKey() !== key) return;
        this.fail(err);
      }
    });
  }

  private fillIfSparse(): void {
    if (this.loading || this.loadingMore || !this.state.nextCursor) return;
    if (this.visibleItems.length >= AUTO_FILL_MIN || this.autoFills >= AUTO_FILL_PAGES) return;
    this.autoFills++;
    this.load(true);
  }

  private fail(err: HttpErrorResponse): void {
    this.loading = false;
    this.loadingMore = false;
    this.error = typeof err?.error?.error === 'string' ? err.error.error : this.failedLabel;
  }
}
