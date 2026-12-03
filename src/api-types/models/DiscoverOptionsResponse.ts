/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type DiscoverOptionsResponse = {
    /**
     * The server has a cookies file, so Recommended can be read.
     */
    recommended: boolean;
    popular_source: DiscoverOptionsResponse.popular_source;
};
export namespace DiscoverOptionsResponse {
    export enum popular_source {
        YOUTUBE_API = 'youtube_api',
        CHART = 'chart',
    }
}

