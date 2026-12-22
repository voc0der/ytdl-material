/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type CreateBurnLinkRequest = {
    /**
     * The file's uid, or the playlist's id.
     */
    uid: string;
    is_playlist?: boolean;
    /**
     * Where to start a file, in whole seconds.
     */
    start?: number;
    /**
     * Where to stop it, in whole seconds, after the start.
     */
    end?: number;
    /**
     * When the link stops working if nobody has opened it, in milliseconds since the epoch.
     */
    expires?: number | null;
};
