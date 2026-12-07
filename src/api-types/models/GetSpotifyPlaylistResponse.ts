/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { SpotifyPlaylist } from './SpotifyPlaylist';
import type { SpotifySync } from './SpotifySync';
import type { SuccessObject } from './SuccessObject';

export type GetSpotifyPlaylistResponse = (SuccessObject & {
    playlist?: SpotifyPlaylist;
    /**
     * The caller's sync of this playlist, or null.
     */
    sync?: SpotifySync | null;
});
