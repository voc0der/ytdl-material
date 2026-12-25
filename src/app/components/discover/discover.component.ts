import { ChangeDetectionStrategy, Component, ElementRef, Input, OnDestroy, OnInit, TemplateRef, ViewChild } from '@angular/core';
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
// On Auto, the next page is asked for once the end of the results is within half a screen.
const AUTO_LOAD_MARGIN = '0px 0px 50% 0px';

/**
 * Discover: YouTube videos to stream or download, beside the library's Videos and Playlists.
 *
 * The pills pick where the videos come from (Popular, Recommended, or the last search or channel)
 * and Not in Library hides what the library already has. Searching replaces the feed with a pill
 * of its own. Every video plays as a stream over the page; its card's button, where the library's
 * menu would be, downloads it, as the player's Download button does.
 *
 * The Live page is this on its live feed, with no pills or search: the feed is the page.
 *
 * With the library's Videos paged on Auto, Discover loads its next page as the end of the
 * results scrolls near, as the library does, in place of the Load more button.
 */
@Component({
  selector: 'app-discover',
  templateUrl: './discover.component.html',
  styleUrl: './discover.component.scss',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [NgClass, NgTemplateOutlet, FormsModule, MatIcon, MatProgressSpinner, UnifiedFileCardComponent]
})
export class DiscoverComponent implements OnInit, OnDestroy {
  // The library's Videos | Playlists | Discover switch, shown where it is on the other tabs. The
  // Live page's title goes there instead.
  @Input() switcher: TemplateRef<unknown> | null = null;
  @Input() narrowScreen = false;
  @Input() cardSize = 'medium';
  @Input() cardLayout: FileCardLayout = 'grid';
  @Input() cardColumnClass = '';
  // The library's Videos are paged on Auto.
  @Input() autoLoad = false;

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
  private autoLoadObserver: IntersectionObserver | null = null;

  // Shown in place of Load more on Auto, and made again after each page, so a page that leaves
  // it in view still asks for the next.
  @ViewChild('autoLoadAnchor') set autoLoadAnchor(anchor: ElementRef<HTMLElement> | undefined) {
    this.autoLoadObserver?.disconnect();
    this.autoLoadObserver = null;
    if (!anchor || typeof IntersectionObserver !== 'function') return;
    const element = anchor.nativeElement;
    this.autoLoadObserver = new IntersectionObserver(entries => {
      if (entries[entries.length - 1].isIntersecting) this.loadMore();
    }, {root: scrollParent(element), rootMargin: AUTO_LOAD_MARGIN});
    this.autoLoadObserver.observe(element);
  }

  constructor(public state: DiscoverStateService, public postsService: PostsService,
              public downloads: StreamDownloadsService, private dialog: MatDialog) {}

  ngOnInit(): void {
    this.query = this.state.source.feed === 'search' ? this.state.source.query : '';
    // The options are about the pills, and are refused while only Live is turned on.
    if (!this.state.options && !this.live) {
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
    this.autoLoadObserver?.disconnect();
    this.autoLoadObserver = null;
  }

  get source(): DiscoverSource {
    return this.state.source;
  }

  get live(): boolean {
    return this.source.feed === 'live';
  }

  get recommendedAvailable(): boolean {
    return !!this.state.options?.recommended;
  }

  get popularFromChart(): boolean {
    return this.source.feed === 'popular' && this.state.options?.popular_source === 'chart';
  }

  // On Auto the library lays its Videos out in fixed-width columns 16px apart, as many as fit.
  // Bootstrap's columns are 240px with their gutters and often fit one fewer, so on Auto the
  // grid here is the library's. Paged by a number, both use Bootstrap's columns.
  get autoGrid(): boolean {
    return this.autoLoad && this.cardLayout === 'grid';
  }

  get cellClass(): string {
    return this.autoGrid ? '' : this.cardColumnClass;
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

  // Said above the results, by the filter that hides them. Under the results it sat where the
  // next page loads, and was the last thing on screen once a feed ran out, so it read as what
  // had stopped the scrolling.
  get showHiddenNote(): boolean {
    return this.hiddenCount > 0 && this.visibleItems.length > 0;
  }

  // The feed has no more pages. Said where the next page would load, so the end of a feed is not
  // taken for a page that never came.
  get feedEnded(): boolean {
    return !!this.state.loadedFor && !this.state.nextCursor && !this.loading && !this.error && this.visibleItems.length > 0;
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
    if (!this.state.options && !this.live) {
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
        viewer_count: item.viewer_count,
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
    const request: DiscoverRequest = {feed: source.feed as DiscoverRequest['feed'], cursor: more ? this.state.nextCursor : null};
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

/**
 * The element the page scrolls in, or null for the window. A margin widens only an observer's
 * root, not the scrolling element between it and the target, which would clip the target to
 * what is on screen and leave the margin doing nothing.
 */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}
