/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { SuccessObject } from './SuccessObject';
import type { TaskKey } from './TaskKey';
import type { YouTubePlaylist } from './YouTubePlaylist';
import type { YouTubeSync } from './YouTubeSync';
export type SyncYouTubePlaylistResponse = (SuccessObject & {
    /**
     * False when the caller was already syncing this playlist.
     */
    created?: boolean;
    /**
     * True when it was running already, so no new run started.
     */
    already_running?: boolean;
    task_key?: TaskKey;
    playlist?: YouTubePlaylist;
    sync?: YouTubeSync;
});
