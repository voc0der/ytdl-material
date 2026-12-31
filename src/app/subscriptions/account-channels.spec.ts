import { AccountChannel, Subscription } from 'api-types';

import { channelsMatching, channelsToAdd } from './account-channels';

describe('account channels', () => {
  const channel = (number: number, title: string, handle: string | null = `@channel${number}`): AccountChannel => {
    const id = `UC${String(number).padStart(22, '0')}`;
    return { id, title, handle, url: `https://www.youtube.com/channel/${id}`, thumbnail: null };
  };
  const sub = (fields: Partial<Subscription>) => ({ isPlaylist: false, url: 'https://example.com/channel', ...fields }) as Subscription;
  const [zinc, alpine, quiet] = [channel(1, 'Zinc'), channel(2, 'alpine'), channel(3, 'Quiet', null)];
  const missing = (...subscriptions: Subscription[]) => channelsToAdd([zinc, alpine, quiet], subscriptions).map(({ title }) => title);

  it('lists channels by name, and leaves the list it was given as it was', () => {
    const channels = [zinc, alpine, quiet];

    expect(channelsToAdd(channels, [])).toEqual([alpine, quiet, zinc]);
    expect(channels).toEqual([zinc, alpine, quiet]);
  });

  it('leaves out a channel that has a subscription, by its id or by its link', () => {
    expect(missing(sub({ channel_id: zinc.id }))).toEqual(['alpine', 'Quiet']);
    expect(missing(sub({ url: `${zinc.url}/videos` }))).toEqual(['alpine', 'Quiet']);
    expect(missing(sub({ url: 'https://www.youtube.com/@Channel2?si=x' }))).toEqual(['Quiet', 'Zinc']);
    expect(missing(sub({ url: undefined, channel_id: null }))).toEqual(['alpine', 'Quiet', 'Zinc']);
  });

  it('keeps the channel of a playlist that has a subscription', () => {
    expect(missing(sub({ isPlaylist: true, channel_id: zinc.id }))).toEqual(['alpine', 'Quiet', 'Zinc']);
  });

  it('finds a channel by a part of its name or handle', () => {
    const found = (text: string) => channelsMatching([zinc, alpine, quiet], text).map(({ title }) => title);

    expect(found('')).toEqual(['Zinc', 'alpine', 'Quiet']);
    expect(found(' ALP ')).toEqual(['alpine']);
    expect(found('@channel1')).toEqual(['Zinc']);
    expect(found('nobody')).toEqual([]);
  });
});
