/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type GetPlaylistsRequest = {
    include_categories?: boolean;
    /**
     * Only the playlists whose files are all audio, each with audio_only. Categories are left out.
     */
    audio_only?: boolean;
};
