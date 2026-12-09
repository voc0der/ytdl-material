/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type YouTubePlaylist = {
    id: string;
    url: string;
    name: string;
    /**
     * The channel that made the playlist.
     */
    owner?: string | null;
    cover_url?: string | null;
    /**
     * Videos YouTube listed, those made private or deleted included.
     */
    track_count: number;
    /**
     * Videos the playlist has, as YouTube says, or null when it does not say.
     */
    total?: number | null;
    /**
     * Whether YouTube listed as many videos as the playlist has.
     */
    complete: boolean;
};
