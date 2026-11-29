/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { VideoComment } from './VideoComment';

export type GetCommentsResponse = {
    success: boolean;
    comments?: Array<VideoComment>;
    fetched_at?: string | null;
    /**
     * Whether comments can be retrieved from the file's source
     */
    supported?: boolean;
    retrieving?: boolean;
    can_retrieve?: boolean;
    error?: string;
};
