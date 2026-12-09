/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { SuccessObject } from './SuccessObject';
import type { YouTubePlaylist } from './YouTubePlaylist';
import type { YouTubeSync } from './YouTubeSync';
export type GetYouTubePlaylistResponse = (SuccessObject & {
    playlist?: YouTubePlaylist;
    /**
     * The caller's sync of this playlist, or null.
     */
    sync?: YouTubeSync | null;
});
