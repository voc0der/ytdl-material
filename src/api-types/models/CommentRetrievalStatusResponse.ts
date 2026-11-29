/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { VideoComment } from './VideoComment';

export type CommentRetrievalStatusResponse = {
    success: boolean;
    /**
     * Null when that page is not being retrieved and was not lately
     */
    status?: 'running' | 'complete' | 'failed' | null;
    error?: string | null;
    /**
     * False when comments are turned off at the source
     */
    available?: boolean;
    comments?: Array<VideoComment>;
    fetched_at?: string | null;
    has_more?: boolean;
};
