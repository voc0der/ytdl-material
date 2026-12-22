/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type EnableSharingResponse = {
    success: boolean;
    /**
     * When sharing ends, which the settings may have brought forward. Null when it does not.
     */
    expires?: number | null;
};
