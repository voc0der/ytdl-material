/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export enum TaskType {
    BACKUP_LOCAL_DB = 'backup_local_db',
    MISSING_FILES_CHECK = 'missing_files_check',
    MISSING_DB_RECORDS = 'missing_db_records',
    GENERATE_MISSING_THUMBNAILS = 'generate_missing_thumbnails',
    DUPLICATE_FILES_CHECK = 'duplicate_files_check',
    YOUTUBEDL_UPDATE_CHECK = 'youtubedl_update_check',
    DELETE_OLD_FILES = 'delete_old_files',
    IMPORT_LEGACY_ARCHIVES = 'import_legacy_archives',
    REBUILD_DATABASE = 'rebuild_database',
    APPLY_CATEGORIES = 'apply_categories',
    SUBSCRIPTIONS_CHECK = 'subscriptions_check',
    DELETE_OLD_TRANSCODES = 'delete_old_transcodes',
    CODEC_DISCOVERY = 'codec_discovery',
    AUTO_TRANSCRIBE = 'auto_transcribe',
    RESYNC_CUT_AUDIO = 'resync_cut_audio',
    RETRIEVE_COMMENTS = 'retrieve_comments',
    DELETE_EXPIRED_LINKS = 'delete_expired_links',
}
