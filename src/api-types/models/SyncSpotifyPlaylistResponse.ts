/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { SpotifyPlaylist } from './SpotifyPlaylist';
import type { SpotifySync } from './SpotifySync';
import type { SuccessObject } from './SuccessObject';
import type { TaskKey } from './TaskKey';

export type SyncSpotifyPlaylistResponse = (SuccessObject & {
    /**
     * False when the caller was already syncing this playlist.
     */
    created?: boolean;
    /**
     * True when it was running already, so no new run started.
     */
    already_running?: boolean;
    task_key?: TaskKey;
    playlist?: SpotifyPlaylist;
    sync?: SpotifySync;
});
