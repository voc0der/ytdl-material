/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type EnableSharingRequest = {
    uid: string;
    is_playlist?: boolean;
    /**
     * When sharing ends, in milliseconds since the epoch. Left out, it lasts as long as the settings allow.
     */
    expires?: number | null;
};
