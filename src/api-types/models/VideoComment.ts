/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type VideoComment = {
    id: string;
    /**
     * The id of the comment this replies to, or null
     */
    parent?: string | null;
    text: string;
    author?: string;
    author_is_uploader?: boolean;
    author_is_verified?: boolean;
    is_pinned?: boolean;
    /**
     * Marked by the uploader, such as with a heart on YouTube
     */
    is_favorited?: boolean;
    like_count?: number | null;
    /**
     * Seconds since the epoch, estimated from wording such as "2 years ago"
     */
    timestamp?: number | null;
    edited?: boolean;
};
