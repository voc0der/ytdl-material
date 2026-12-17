/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type DiscoverItem = {
    kind: DiscoverItem.kind;
    id: string;
    url: string;
    title: string;
    uploader: string | null;
    channel_url: string | null;
    thumbnail: string | null;
    /**
     * Subscribers, for a channel.
     */
    follower_count: number | null;
    duration: number | null;
    view_count: number | null;
    /**
     * How many are watching, for a live stream, when the source says.
     */
    viewer_count: number | null;
    /**
     * YYYY-MM-DD, when the source says.
     */
    upload_date: string | null;
    live: boolean;
    /**
     * The caller's library already has this video.
     */
    in_library: boolean;
};
export namespace DiscoverItem {
    export enum kind {
        VIDEO = 'video',
        CHANNEL = 'channel',
    }
}

