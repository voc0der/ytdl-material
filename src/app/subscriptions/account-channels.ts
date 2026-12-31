import { AccountChannel, Subscription } from 'api-types';

const CHANNEL_LINK = /youtube\.com\/(?:channel\/([\w-]+)|(@[^/?#]+))/i;

// The channels no subscription is for, by name. A playlist's channel is only its owner, so a
// subscription to a playlist does not count as one to the channel.
export function channelsToAdd(channels: AccountChannel[], subscriptions: Subscription[]): AccountChannel[] {
  const known = new Set<string>();
  for (const sub of subscriptions) {
    if (sub.isPlaylist) continue;
    // One whose source has not answered yet has only its link to go by.
    const [, id, handle] = CHANNEL_LINK.exec(sub.url ?? '') ?? [];
    for (const name of [sub.channel_id, id, handle?.toLowerCase()]) {
      if (name) known.add(name);
    }
  }
  return channels
    .filter(channel => !known.has(channel.id) && !known.has(channel.handle?.toLowerCase() ?? ''))
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
}

export function channelsMatching(channels: AccountChannel[], text: string): AccountChannel[] {
  const wanted = text.trim().toLowerCase();
  return channels.filter(channel => `${channel.title}\n${channel.handle ?? ''}`.toLowerCase().includes(wanted));
}
