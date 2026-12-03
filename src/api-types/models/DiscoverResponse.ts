/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { DiscoverChannel } from './DiscoverChannel';
import type { DiscoverItem } from './DiscoverItem';
export type DiscoverResponse = {
    feed: string;
    source: DiscoverResponse.source;
    items: Array<DiscoverItem>;
    /**
     * Pass back as cursor for the next page. Null on the last one.
     */
    next_cursor: string | null;
    channel?: DiscoverChannel;
};
export namespace DiscoverResponse {
    export enum source {
        YOUTUBE_API = 'youtube_api',
        CHART = 'chart',
        YT_DLP = 'yt-dlp',
    }
}

