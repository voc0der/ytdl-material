/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type Download = {
    uid: string;
    ui_uid?: string;
    running: boolean;
    finished: boolean;
    paused: boolean;
    cancelled?: boolean;
    finished_step: boolean;
    url: string;
    type: string;
    title: string;
    step_index: number;
    percent_complete: number;
    timestamp_start: number;
    /**
     * Bounded error summary, set if the download fails. Legacy entries may return a generic placeholder.
     */
    error?: string | null;
    /**
     * Bounded persisted diagnostic for newly recorded failures.
     */
    error_summary?: string | null;
    /**
     * Whether heavyweight legacy error output was omitted from the response.
     */
    error_details_omitted?: boolean;
    /**
     * Error type, may or may not be set in case of an error
     */
    error_type?: string | null;
    /**
     * When the next try starts, for a download set to be tried again after a failure that passes, such as the downloader's JavaScript runtime being killed.
     */
    retry_at?: number | null;
    /**
     * How many times the download has been set to be tried again.
     */
    retry_count?: number;
    /**
     * What the downloader said of the failure the download is to be tried again after.
     */
    retry_reason?: string | null;
    user_uid?: string;
    sub_id?: string;
    sub_name?: string;
    prefetched_info?: any;
    playlist_item_progress?: Array<any> | null;
    file_uids?: Array<string>;
    container?: any;
    duplicate_skip_only?: boolean;
    duplicate_skip_count?: number;
};
