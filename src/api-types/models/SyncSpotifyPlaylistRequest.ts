/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { FileType } from './FileType';

export type SyncSpotifyPlaylistRequest = {
    /**
     * A link to the playlist on open.spotify.com, or its Spotify URI.
     */
    url: string;
    type: FileType;
};
