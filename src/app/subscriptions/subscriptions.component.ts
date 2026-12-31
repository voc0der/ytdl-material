import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatAutocomplete, MatAutocompleteOrigin, MatAutocompleteTrigger, MatOptgroup, MatOption } from '@angular/material/autocomplete';
import { MatIcon } from '@angular/material/icon';
import { MatMenu, MatMenuContent, MatMenuItem, MatMenuTrigger } from '@angular/material/menu';
import { MatDivider } from '@angular/material/divider';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { Router, RouterLink } from '@angular/router';
import { AccountChannel, Subscription } from 'api-types';
import { firstValueFrom, Subscription as RxSubscription } from 'rxjs';
import { filter, take } from 'rxjs/operators';
import { PostsService } from 'app/posts.services';
import { SubscriptionSettingsComponent } from 'app/components/subscription-settings/subscription-settings.component';
import {
  SubscriptionSettings, SubscriptionState, defaultSubscriptionSettings, formatRelativeTime, isSubscriptionBusy, isSubscriptionChecking,
  lastCheckedAt, subscriptionState
} from 'app/components/subscription-settings/subscription-settings';
import { channelsMatching, channelsToAdd } from './account-channels';
import { SubscriptionActionsService } from './subscription-actions.service';

type SubscriptionFilter = 'all' | 'channels' | 'playlists';

// While something is being checked or downloaded its card is kept current. Nothing else
// changes on this page by itself, so an idle list is not polled at all -- and each poll asks
// the backend to count files and downloads for every subscription.
const BUSY_POLL_INTERVAL_MS = 5000;

// Without cookies the server answers at once that there are no channels to offer, and the field
// should not look for a moment as if there were.
const READING_NOTICE_DELAY_MS = 300;

@Component({
  selector: 'app-subscriptions',
  templateUrl: './subscriptions.component.html',
  styleUrls: ['./subscriptions.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [FormsModule, MatAutocomplete, MatAutocompleteOrigin, MatAutocompleteTrigger, MatOptgroup, MatOption, MatIcon, MatMenu, MatMenuContent, MatMenuItem, MatMenuTrigger, MatDivider, MatProgressSpinner, RouterLink,
    SubscriptionSettingsComponent]
})
export class SubscriptionsComponent implements OnInit, OnDestroy {
  subscriptions: Subscription[] | null = null;
  loadFailed = false;
  filter: SubscriptionFilter = 'all';

  // the subscribe form
  url = '';
  name = '';
  settings: SubscriptionSettings = defaultSubscriptionSettings();
  optionsOpen = false;
  subscribing = false;
  subscribeError: string | null = null;

  // What the link field offers: the channels that the account behind the server's cookies is
  // subscribed to and this list is missing, and of those the ones that match what is typed.
  missingChannels: AccountChannel[] = [];
  channelOptions: AccountChannel[] = [];
  readingChannels = false;
  isFieldFocused = false;

  @ViewChild(MatAutocompleteTrigger) channelsTrigger: MatAutocompleteTrigger;

  readonly channelsLabel = $localize`From your YouTube account`;
  readonly urlLabel = $localize`Channel or playlist link`;
  readonly optionsLabel = $localize`More subscription options`;
  readonly moreActionsLabel = $localize`More actions`;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private initSubscription: RxSubscription | null = null;
  private destroyed = false;
  private accountChannels: AccountChannel[] = [];
  private channelsRequest: RxSubscription | null = null;
  private readingTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    public postsService: PostsService,
    private actions: SubscriptionActionsService,
    private router: Router
  ) { }

  ngOnInit(): void {
    this.initSubscription = this.postsService.service_initialized
      .pipe(filter(Boolean), take(1))
      .subscribe(() => this.loadSubscriptions());
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.initSubscription?.unsubscribe();
    this.channelsRequest?.unsubscribe();
    clearTimeout(this.readingTimer);
    this.clearPoll();
  }

  get channelCount(): number {
    return (this.subscriptions ?? []).filter(sub => !sub.isPlaylist).length;
  }

  get playlistCount(): number {
    return (this.subscriptions ?? []).filter(sub => sub.isPlaylist).length;
  }

  // Read the way the backend reads it when subscribing.
  get urlIsPlaylist(): boolean {
    return this.url.includes('playlist');
  }

  get urlIsLink(): boolean {
    return this.url.includes('/');
  }

  get offersChannels(): boolean {
    return this.readingChannels || this.missingChannels.length > 0;
  }

  // Whether what is typed looks for one of the channels, and is no link to subscribe to.
  get isChannelSearch(): boolean {
    return this.missingChannels.length > 0 && !!this.url.trim() && !this.urlIsLink;
  }

  get visibleSubscriptions(): Subscription[] {
    const subscriptions = this.subscriptions ?? [];
    if (this.filter === 'channels') return subscriptions.filter(sub => !sub.isPlaylist);
    if (this.filter === 'playlists') return subscriptions.filter(sub => sub.isPlaylist);
    return subscriptions;
  }

  // Options that differ from a plain subscription, so the Options chip can show they are set.
  get hasCustomOptions(): boolean {
    const defaults = defaultSubscriptionSettings();
    return !!this.name.trim()
      || this.settings.use_subfolder !== defaults.use_subfolder
      || this.settings.auto_create_playlist !== defaults.auto_create_playlist
      || (this.settings.retrieve_channel_playlists !== defaults.retrieve_channel_playlists && !this.urlIsPlaylist)
      || !!this.settings.title_include.trim()
      || !!this.settings.title_exclude.trim()
      || !!this.settings.custom_args.trim()
      || !!this.settings.custom_output.trim();
  }

  async loadSubscriptions(): Promise<void> {
    this.clearPoll();
    try {
      const res = await firstValueFrom(this.postsService.getAllSubscriptions());
      if (this.destroyed) return;
      this.subscriptions = this.sortSubscriptions(res?.subscriptions ?? []);
      this.loadFailed = false;
    } catch (err) {
      if (this.destroyed) return;
      console.error(err);
      this.loadFailed = true;
      this.subscriptions = this.subscriptions ?? [];
    }
    this.updateMissingChannels();

    // Loads can overlap, as when an action finishes during a poll; only the last one waits.
    this.clearPoll();
    if (this.subscriptions.some(sub => isSubscriptionBusy(sub))) {
      this.pollTimer = setTimeout(() => this.loadSubscriptions(), BUSY_POLL_INTERVAL_MS);
    }
  }

  async subscribe(event?: Event): Promise<void> {
    event?.preventDefault();
    const url = this.url.trim();
    if (!url || this.subscribing || this.isChannelSearch) return;

    this.subscribing = true;
    this.subscribeError = null;
    try {
      const res = await firstValueFrom(this.postsService.createSubscription(
        url,
        this.name.trim() || null,
        this.settings.timerange,
        this.settings.maxQuality,
        this.settings.audioOnly,
        this.settings.custom_args.trim(),
        this.settings.custom_output.trim(),
        this.settings.use_subfolder,
        this.settings.auto_create_playlist,
        this.settings.retrieve_channel_playlists && !this.urlIsPlaylist,
        this.settings.title_include.trim(),
        this.settings.title_exclude.trim()
      ));
      if (res?.new_sub) {
        this.postsService.openSnackBar($localize`Subscribed to ${res.new_sub.name || url}:subscription name:. Its uploads are on the way.`);
        this.resetForm();
      } else {
        this.subscribeError = res?.['error'] || $localize`Couldn't read that link. Check that it points to a channel or a playlist.`;
      }
    } catch (err) {
      console.error(err);
      this.subscribeError = err?.error?.error || $localize`Couldn't subscribe. Try again in a moment.`;
    } finally {
      this.subscribing = false;
    }

    // A link that could not be read is still saved, without a name, so it can be removed.
    this.postsService.reloadSubscriptions();
    await this.loadSubscriptions();
  }

  cancelSubscribe(): void {
    this.resetForm();
  }

  urlChanged(): void {
    this.subscribeError = null;
    this.updateChannelOptions();
  }

  // The channels are asked for when the field is first used, as reading them takes a few seconds
  // and most visits to this page are not for subscribing to something.
  fieldFocused(): void {
    this.isFieldFocused = true;
    const isForAdmin = !!this.postsService.config?.Advanced?.multi_user_mode;
    if (this.channelsRequest || (isForAdmin && this.postsService.user?.role !== 'admin')) return;

    this.readingTimer = setTimeout(() => {
      this.readingChannels = true;
      this.openChannels();
    }, READING_NOTICE_DELAY_MS);
    this.channelsRequest = this.postsService.getAccountChannels().subscribe({
      next: res => this.channelsRead(res.channels),
      // The field takes a link either way, and the server's log says what went wrong.
      error: err => {
        console.error(err);
        this.channelsRead([]);
      }
    });
  }

  // The field shows the name of a channel that was picked, and holds its link.
  linkText = (url: string): string => {
    return this.accountChannels.find(channel => channel.url === url)?.title ?? url;
  }

  openSettings(sub: Subscription): void {
    this.router.navigate(['/subscription', { id: sub.id, settings: true }]);
  }

  watch(sub: Subscription): void {
    this.router.navigate(['/'], {queryParams: {sub_id: sub.id}});
  }

  async check(sub: Subscription): Promise<void> {
    if (await this.actions.check(sub)) await this.loadSubscriptions();
  }

  async cancelCheck(sub: Subscription): Promise<void> {
    if (await this.actions.cancelCheck(sub)) await this.loadSubscriptions();
  }

  async setPaused(sub: Subscription, paused: boolean): Promise<void> {
    if (await this.actions.setPaused(sub, paused)) await this.loadSubscriptions();
  }

  async redownload(sub: Subscription): Promise<void> {
    if (await this.actions.redownload(sub)) await this.loadSubscriptions();
  }

  async unsubscribe(sub: Subscription): Promise<void> {
    if (await this.actions.unsubscribe(sub)) await this.loadSubscriptions();
  }

  // A card previews what was downloaded, so the newest thumbnail comes first, and the channel's
  // or playlist's own image stands in until there is one.
  coverURL(sub: Subscription): string | null {
    return this.actions.coverURL(sub) || this.actions.artworkURL(sub);
  }

  coverIsAvatar(sub: Subscription): boolean {
    return !sub.isPlaylist && !this.actions.coverURL(sub) && !!this.actions.artworkURL(sub);
  }

  initial(sub: Subscription): string {
    return (sub.name || '?').trim().charAt(0).toUpperCase();
  }

  state(sub: Subscription): SubscriptionState {
    return subscriptionState(sub);
  }

  isBusy(sub: Subscription): boolean {
    return isSubscriptionBusy(sub);
  }

  isChecking(sub: Subscription): boolean {
    return isSubscriptionChecking(sub);
  }

  // What the card says about where the subscription is.
  statusText(sub: Subscription): string {
    switch (subscriptionState(sub)) {
    case 'unavailable':
      return $localize`Couldn't read this link`;
    case 'paused':
      return $localize`Paused`;
    case 'waiting':
      return $localize`Waiting to check`;
    case 'checking':
      return $localize`Checking for new uploads`;
    case 'downloading': {
      const waiting = (sub.refresh_status?.pending_download_count ?? 0);
      return $localize`Downloading ${waiting}:download count: new`;
    }
    case 'failed':
      return $localize`Last check didn't finish`;
    default: {
      const checked_at = lastCheckedAt(sub);
      return checked_at
        ? $localize`Checked ${formatRelativeTime(checked_at)}:relative time:`
        : $localize`Not checked yet`;
    }
    }
  }

  private channelsRead(channels: AccountChannel[]): void {
    clearTimeout(this.readingTimer);
    const wasShown = this.readingChannels;
    this.readingChannels = false;
    this.accountChannels = channels;
    this.updateMissingChannels();
    // The list takes the place of the notice, unless that was closed.
    if (!wasShown && this.offersChannels) this.openChannels();
  }

  private openChannels(): void {
    if (this.isFieldFocused) this.channelsTrigger?.openPanel();
  }

  private updateMissingChannels(): void {
    this.missingChannels = channelsToAdd(this.accountChannels, this.subscriptions ?? []);
    this.updateChannelOptions();
  }

  private updateChannelOptions(): void {
    this.channelOptions = this.urlIsLink ? [] : channelsMatching(this.missingChannels, this.url);
  }

  private resetForm(): void {
    this.url = '';
    this.updateChannelOptions();
    this.name = '';
    this.settings = defaultSubscriptionSettings();
    this.optionsOpen = false;
    this.subscribeError = null;
  }

  // Alphabetical, the order a person looks one up in.
  private sortSubscriptions(subscriptions: Subscription[]): Subscription[] {
    return [...subscriptions].sort((a, b) => (a.name || a.url || '').localeCompare(b.name || b.url || '', undefined, { sensitivity: 'base' }));
  }

  private clearPoll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
