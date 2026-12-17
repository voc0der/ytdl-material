/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type DiscoverRequest = {
    feed: DiscoverRequest.feed;
    /**
     * What to search for, for the search feed. At most 200 characters.
     */
    query?: string;
    /**
     * A youtube.com channel address, for the channel feed.
     */
    channel?: string;
    /**
     * next_cursor from the page before. Leave out for the first page.
     */
    cursor?: string | null;
};
export namespace DiscoverRequest {
    export enum feed {
        POPULAR = 'popular',
        RECOMMENDED = 'recommended',
        SEARCH = 'search',
        CHANNEL = 'channel',
        LIVE = 'live',
    }
}

