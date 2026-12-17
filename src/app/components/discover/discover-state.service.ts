import { Injectable } from '@angular/core';
import { DiscoverChannel, DiscoverItem, DiscoverOptionsResponse } from 'api-types';

export type DiscoverSource =
  | {feed: 'popular'}
  | {feed: 'recommended'}
  | {feed: 'live'}
  | {feed: 'search', query: string}
  | {feed: 'channel', channel: string, title: string};

// What a Discover card is given: the shape of a library file, as far as a card reads one.
export interface DiscoverCard {
  uid: string;
  title: string;
  uploader: string | null;
  thumbnailURL: string | null;
  duration: number | string;
  upload_date: string | null;
  view_count: number | null;
  viewer_count: number | null;
  isAudio: false;
  url: string;
}

/**
 * Discover as it was left, for as long as the page is open: switching to Videos and back finds
 * the same feed, pills and results rather than starting again.
 */
@Injectable({ providedIn: 'root' })
export class DiscoverStateService {
  source: DiscoverSource = {feed: 'popular'};
  // The pills a search and a browsed channel add. Each stays after another feed is picked, so it
  // can be gone back to, until it is closed or replaced.
  searchQuery: string | null = null;
  channel: {url: string, title: string} | null = null;
  notInLibrary = true;
  options: DiscoverOptionsResponse | null = null;

  items: DiscoverItem[] = [];
  cards = new Map<string, DiscoverCard>();
  nextCursor: string | null = null;
  channelInfo: DiscoverChannel | null = null;
  // Which source the items are from; null when nothing has been loaded for the current one.
  loadedFor: string | null = null;

  sourceKey(source: DiscoverSource = this.source): string {
    switch (source.feed) {
      case 'search': return `search:${source.query}`;
      case 'channel': return `channel:${source.channel}`;
      default: return source.feed;
    }
  }

  clearResults(): void {
    this.items = [];
    this.cards = new Map();
    this.nextCursor = null;
    this.channelInfo = null;
    this.loadedFor = null;
  }
}
