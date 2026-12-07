/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type SpotifyPlaylist = {
    id: string;
    url: string;
    name: string;
    owner?: string | null;
    cover_url?: string | null;
    /**
     * Tracks Spotify listed.
     */
    track_count: number;
    /**
     * Tracks the playlist has, as its page says, or null when it does not say.
     */
    total?: number | null;
    /**
     * Whether Spotify listed every track. It lists the first 100 at most.
     */
    complete: boolean;
};
