import {Injectable, isDevMode, Inject, DOCUMENT, inject} from '@angular/core';
import { HttpBackend, HttpClient, HttpParams } from '@angular/common/http';
import { THEMES_CONFIG } from '../themes';
import { Router, ActivatedRouteSnapshot } from '@angular/router';
import { isPublicPlayerRoute } from './utils/player-link';
import { Location } from '@angular/common';

import { BehaviorSubject, Observable, Subject, of } from 'rxjs';
import { filter, take, tap } from 'rxjs/operators';
import { MatSnackBar } from '@angular/material/snack-bar';
import {
    BulkDownloadRequest,
    BulkDownloadResponse,
    ChangeRolePermissionsRequest,
    ChangeUserPermissionsRequest,
    ConfigResponse,
    CreatePlaylistRequest,
    CreatePlaylistResponse,
    CropFileSettings,
    DatabaseFile,
    DeleteMp3Mp4Request,
    DeletePlaylistRequest,
    DeletePlaylistResponse,
    DeleteSubscriptionFileRequest,
    DeleteUserRequest,
    DownloadArchiveRequest,
    DownloadFileRequest,
    FileType,
    GetAllDownloadsResponse,
    GetAllFilesResponse,
    GetAccountChannelsResponse,
    GetAllSubscriptionsResponse,
    GetDownloadResponse,
    GetDownloadRequest,
    GetFileRequest,
    GetFileResponse,
    GetMp3sResponse,
    GetMp4sResponse,
    GetPlaylistRequest,
    GetPlaylistResponse,
    GetRolesResponse,
    GetSnipStatusRequest,
    GetSnipStatusResponse,
    GetSubscriptionRequest,
    GetSubscriptionResponse,
    GetUsersResponse,
    LoginRequest,
    LoginResponse,
    DownloadRequest,
    DownloadResponse,
    Playlist,
    RegisterRequest,
    RegisterResponse,
    SetConfigRequest,
    SharingToggle,
    SnipFileRequest,
    SnipFileResponse,
    SubscribeRequest,
    SubscribeResponse,
    SubscriptionRequestData,
    SuccessObject,
    UpdaterStatus,
    UnsubscribeRequest,
    UnsubscribeResponse,
    UpdatePlaylistRequest,
    UpdateServerRequest,
    UpdateUserRequest,
    UserPermission,
    YesNo,
    GenerateArgsResponse,
    GetPlaylistsRequest,
    GetPlaylistsResponse,
    UpdateCategoryRequest,
    UpdateCategoriesRequest,
    DeleteCategoryRequest,
    CreateCategoryRequest,
    CreateCategoryResponse,
    CreateDefaultCategoriesResponse,
    GetAllCategoriesResponse,
    AddFileToPlaylistRequest,
    IncrementViewCountRequest,
    GetLogsRequest,
    GetLogsResponse,
    UpdateConcurrentStreamResponse,
    UpdateConcurrentStreamRequest,
    CheckConcurrentStreamRequest,
    CheckConcurrentStreamResponse,
    DownloadTwitchChatByVODIDRequest,
    DownloadTwitchChatByVODIDResponse,
    GetFullTwitchChatRequest,
    GetFullTwitchChatResponse,
    GetAllDownloadsRequest,
    TestConnectionStringRequest,
    TestConnectionStringResponse,
    TranscribeFileRequest,
    TranscriptionStatusResponse,
    GetCommentsRequest,
    GetCommentsResponse,
    RetrieveCommentsRequest,
    CommentRetrievalStatusResponse,
    TransferDBRequest,
    TransferDBResponse,
    VersionInfoResponse,
    DBInfoResponse,
    GetFileFormatsRequest,
    GetFileFormatsResponse,
    SearchVideosRequest,
    CreateStreamRequest,
    CreateStreamResponse,
    DiscoverOptionsResponse,
    DiscoverRequest,
    DiscoverResponse,
    SearchVideosResponse,
    GetTaskRequest,
    GetTaskResponse,
    UpdateTaskScheduleRequest,
    UpdateTaskDataRequest,
    RestoreDBBackupRequest,
    Schedule,
    ClearDownloadsRequest,
    Category,
    UpdateFileRequest,
    Sort,
    FileTypeFilter,
    GetAllFilesRequest,
    GetAllTasksResponse,
    DeleteNotificationRequest,
    SetNotificationsToReadRequest,
    GetNotificationsResponse,
    UpdateTaskOptionsRequest,
    User,
    DeleteArchiveItemsRequest,
    GetArchivesRequest,
    GetArchivesResponse,
    ImportArchiveRequest,
    Archive,
    Subscription,
    RestartDownloadResponse,
    TaskKey,
    CheckSubscriptionRequest,
    GetSpotifyPlaylistResponse,
    SpotifyPlaylistRequest,
    SyncSpotifyPlaylistRequest,
    SyncSpotifyPlaylistResponse,
    GetYouTubePlaylistResponse,
    YouTubePlaylistRequest,
    SyncYouTubePlaylistRequest,
    SyncYouTubePlaylistResponse,
    GetSharedLibrariesResponse,
    SharedLibrary,
    CreateBurnLinkRequest,
    CreateBurnLinkResponse,
    DeleteSharedLinkRequest,
    EnableSharingRequest,
    EnableSharingResponse,
    GetSharedLinksRequest,
    GetSharedLinksResponse,
    SharedLink
} from '../api-types';
import { isoLangs } from './dialogs/user-profile-dialog/locales_list';
import { Title } from '@angular/platform-browser';
import { MatDrawerMode } from '@angular/material/sidenav';
import { environment } from '../environments/environment';
import { configuredAutoTheater } from './utils/ux-defaults';
import { currentLanguage } from './utils/language';

export interface DuplicateSummaryResponse {
    has_duplicates: boolean;
    duplicate_group_count: number;
}

export interface DuplicateGroup {
    duplicate_key: string;
    source_id?: string | null;
    source_extractor?: string | null;
    isAudio: boolean;
    duplicate_count: number;
    total_count: number;
    kept_file: DatabaseFile;
    duplicate_files: DatabaseFile[];
    newest_registered?: number | null;
}

export interface GetDuplicatesResponse {
    duplicates: DuplicateGroup[];
}

export type DuplicateRemovalMode = 'newest' | 'oldest';

export interface RemoveDuplicatesResponse {
    success: boolean;
    removed_uids: string[];
}

export interface TranscodingStatus {
    mode: string | null;
    label: string | null;
    in_progress: boolean;
    checked: boolean;
    available: boolean | null;
    error: string | null;
    last_checked: number | null;
}

// How the server was started, from /api/config. Signed-in callers only, so null otherwise.
export interface ServerRuntime {
    trust_proxy: string | null;
    // Set while an environment variable holds the log level, and the saved one has no effect.
    log_level: { level: string, variable: string } | null;
    uid: number | null;
    gid: number | null;
    umask: number | null;
}

export type AdminAPIKeyStatus = {source: 'unset' | 'environment'} | {source: 'generated', id: string};

// What /api/auth/oidc/status answers: the settings say what was asked for, this says what
// the backend could make of it.
export interface OIDCStatus {
    enabled: boolean;
    initialized: boolean;
    auto_register: boolean;
}

// What /api/auth/header/status answers: the settings header sign-in started with, and what the
// server made of the request asking, which is the only way to see the headers it received.
export interface HeaderAuthStatus {
    enabled: boolean;
    user_header?: string;
    groups_header?: string;
    trusted_proxies?: string[];
    auto_register?: boolean;
    admin_group?: string;
    allowed_groups?: string[];
    request?: { peer: string | null, trusted: boolean, values: string[], group_values: string[] };
}

// Pages that only ever show your own things, never a library someone shared with you.
export const OWN_LIBRARY_PAGES = ['watch-later', 'subscriptions', 'subscription', 'live', 'downloads', 'duplicates'];

// Where a tab keeps the handoff value of the OIDC sign-in it started (see beginOIDCHandoff).
const OIDC_HANDOFF_STORAGE_KEY = 'oidc_handoff';
const AUTO_THEATER_STORAGE_KEY = 'player_auto_theater_enabled';

// A stream URL for one video that carries no login, for a player that fetches the file itself.
export interface PlaybackLink {
    uid: string;
    // Relative to the server, and its playback_token is a credential.
    stream_path: string;
    expires_at: number;
    transcode?: boolean;
    // Only with transcode: false while the H.264 copy is still being made.
    ready?: boolean;
}

@Injectable()
export class PostsService {
    path = '';
    private readonly configRootKey = 'YtdlMaterial';
    private readonly legacyConfigRootKey = ['Youtube', 'DLMaterial'].join('');

    // local settings
    THEMES_CONFIG = THEMES_CONFIG;
    theme;
    card_size = 'medium';
    sidepanel_mode: MatDrawerMode = 'over';
    // Whether the player goes into theater mode by itself once the mouse is left alone. Kept in
    // this browser, like the player's other modes. Until the switch is used here, it follows
    // the server's default once the config has loaded.
    auto_theater = new BehaviorSubject<boolean>(localStorage.getItem(AUTO_THEATER_STORAGE_KEY) === 'true');

    // auth
    httpOptions: {
        params: HttpParams
    };
    http_params: string = null;
    unauthorized = false;

    debugMode = false;

    // must be reset after logout
    isLoggedIn = false;
    token = null;
    user: User = null;
    stoppingShadow = false;
    permissions = null;

    available_permissions = null;

    // behavior subjects
    reload_config = new BehaviorSubject<boolean>(false);
    config_reloaded = new BehaviorSubject<boolean>(false);
    service_initialized = new BehaviorSubject<boolean>(false);
    settings_changed = new BehaviorSubject<boolean>(false);
    open_create_default_admin_dialog = new BehaviorSubject<boolean>(false);

    files_changed = new Subject<boolean>();
    playlists_changed = new Subject<boolean>();
    categories_changed = new Subject<boolean>();
    notifications_changed = new Subject<void>();
    // Something that starts or stops a subscription check was asked for, so what the toolbar says
    // about them may be old.
    subscription_checks_changed = new Subject<void>();
    // A link taken off the Shared list, which the player may still show its file as having.
    shared_link_deleted = new Subject<SharedLink>();

    // Someone else's library the home page is showing, read only. Null while it shows your own.
    // It lasts until you switch back, log out or log in again, and is never stored: a reload
    // shows your own library.
    viewed_library: SharedLibrary = null;
    library_changed = new Subject<SharedLibrary | null>();

    // app status
    initialized = false;

    // global vars
    config = null;
    ytdlpImpersonationAvailable = false;
    transcodingStatus: TranscodingStatus = null;
    serverRuntime: ServerRuntime = null;
    subscriptions: Subscription[] = null;
    categories: Category[] = null;
    sidenav = null;
    locale = isoLangs['en'];
    version_info = null;

    // Skips the 401 interceptor, which turns a failure into its message, so the caller cannot
    // tell a refused link from a busy server, and which logs out on any 401, although a playback
    // link being refused says nothing about the session.
    private readonly http_without_interceptors = new HttpClient(inject(HttpBackend));
    private readonly location = inject(Location);

    constructor(private http: HttpClient, private router: Router, @Inject(DOCUMENT) private document: Document,
                public snackBar: MatSnackBar, private titleService: Title) {
        console.log('PostsService Initialized...');
        this.path = this.document.location.origin + '/api/';

        if (isDevMode()) {
            this.debugMode = true;
            this.path = !environment.codespaces ? 'http://localhost:17442/api/' : `${window.location.origin.replace('4200', '17442')}/api/`;
        }

        this.http_params = ''

        this.httpOptions = {
            params: new HttpParams({
              fromString: this.http_params
            })
        };

        const initial_route = this.location.path() || '/';
        const redirect_not_required = isPublicPlayerRoute(initial_route) || initial_route.startsWith('/login');

        // get config
        this.getConfig().subscribe(res => {
            const result = !this.debugMode ? res['config_file'] : res;
            if (result) {
                this.ytdlpImpersonationAvailable = !this.debugMode && !!res['ytdlp_impersonation_available'];
                this.transcodingStatus = !this.debugMode ? (res['transcoding_status'] || null) : null;
                this.serverRuntime = !this.debugMode ? (res['server_runtime'] || null) : null;
                this.config = this.extractConfigRoot(result);
                this.applyDefaultAutoTheater();
                this.setPageTitle();
                if (this.config['Advanced']['multi_user_mode']) {
                    const storedToken = this.getStoredJwtToken();
                    if (!storedToken && !this.isOIDCEnabled() && !this.isHeaderAuthEnabled()) {
                        this.checkAdminCreationStatus();
                    }
                    // login stuff
                    if (storedToken) {
                        this.token = storedToken;
                        this.httpOptions.params = this.httpOptions.params.set('jwt', this.token);
                        this.jwtAuth();
                    } else if (this.isHeaderAuthEnabled() && !window.location.href.includes('/login')) {
                        // The login page signs in through the proxy itself, and says why when it cannot.
                        this.headerLogin();
                    } else if (redirect_not_required) {
                        this.setInitialized();
                    } else {
                        this.sendToLogin();
                    }
                } else {
                    this.setInitialized();
                }
            }
        });

        this.reload_config.subscribe(yes_reload => {
            if (yes_reload) { this.reloadConfig(); }
        });

        if (localStorage.getItem('sidepanel_mode') as MatDrawerMode) {
            this.sidepanel_mode = localStorage.getItem('sidepanel_mode') as MatDrawerMode;
        }

        if (localStorage.getItem('card_size')) {
            this.card_size = localStorage.getItem('card_size');
        }

        // localization
        const locale = currentLanguage();
        if (isoLangs[locale]) {
            this.locale = isoLangs[locale];
        }

    }
    canActivate(route: ActivatedRouteSnapshot, state): Promise<boolean> {
        if (this.initialized) {
            return this._canActivate(route);
        }

        return new Promise((resolve, reject) => {
            this.service_initialized
                .pipe(filter(Boolean), take(1))
                .subscribe(() => {
                    this._canActivate(route)
                        .then(resolve)
                        .catch(reject);
                });
        });
    }

    _canActivate(route: ActivatedRouteSnapshot): Promise<boolean> {
        const PATH_TO_REQUIRED_PERM = {
            settings: 'settings',
            subscriptions: 'subscriptions',
            downloads: 'downloads_manager',
            tasks: 'tasks_manager',
            duplicates: 'filemanager'
        }
        const path = route.routeConfig.path;
        // These pages only ever show your own things, so opening one while browsing someone
        // else's library, from a bookmark or the address bar, goes back to your own first.
        if (OWN_LIBRARY_PAGES.includes(path)) this.viewLibrary(null);
        const required_perm = PATH_TO_REQUIRED_PERM[path];
        return Promise.resolve(required_perm ? this.hasPermission(required_perm) : true);
    }

    setTheme(theme) {
        this.theme = this.THEMES_CONFIG[theme];
    }

    setAutoTheater(enabled: boolean): void {
        localStorage.setItem(AUTO_THEATER_STORAGE_KEY, `${enabled}`);
        this.auto_theater.next(enabled);
    }

    // A browser that has never used the switch follows the server's default, including a
    // default changed later.
    private applyDefaultAutoTheater(): void {
        if (localStorage.getItem(AUTO_THEATER_STORAGE_KEY) !== null) return;
        const enabled = configuredAutoTheater(this.config);
        if (this.auto_theater.value !== enabled) this.auto_theater.next(enabled);
    }

    getSubscriptionByID(sub_id: string): Subscription {
        for (let i = 0; i < this.subscriptions.length; i++) {
            if (this.subscriptions[i]['id'] === sub_id) {
                return this.subscriptions[i];
            }
        }
        return null;
    }

    reloadConfig(onSettled: () => void = null) {
        this.getConfig().subscribe(res => {
            const result = !this.debugMode ? res['config_file'] : res;
            if (result) {
                this.ytdlpImpersonationAvailable = !this.debugMode && !!res['ytdlp_impersonation_available'];
                this.transcodingStatus = !this.debugMode ? (res['transcoding_status'] || null) : null;
                this.serverRuntime = !this.debugMode ? (res['server_runtime'] || null) : null;
                this.config = this.extractConfigRoot(result);
                this.applyDefaultAutoTheater();
                this.setPageTitle();
                this.config_reloaded.next(true);
            }
            if (onSettled) { onSettled(); }
        }, () => {
            // Still settle on failure, or nothing that waits on the service ever starts.
            if (onSettled) { onSettled(); }
        });
    }

    private extractConfigRoot(configFile) {
        return configFile?.[this.configRootKey] || configFile?.[this.legacyConfigRootKey];
    }

    getBaseTitle(): string {
        if (this.config?.['Extra']?.['title_top']) return this.config['Extra']['title_top'];
        return 'ytdl-material';
    }

    setPageTitle(mediaTitle: string = null): void {
        const baseTitle = this.getBaseTitle();
        if (!mediaTitle || mediaTitle.trim() === '') {
            this.titleService.setTitle(baseTitle);
            return;
        }

        this.titleService.setTitle(`${mediaTitle.trim()} - ${baseTitle}`);
    }

    // tslint:disable-next-line: max-line-length
    downloadFile(url: string, type: FileType, selectedQuality: string, customQualityConfiguration: string, customArgs: string = null, additionalArgs: string = null, customOutput: string = null, youtubeUsername: string = null, youtubePassword: string = null, cropFileSettings: CropFileSettings = null, disableSponsorBlock: boolean = false, channelSearchPlaylist: boolean = false, selectedAudioLanguage: string = null, selectedSubtitleLanguage: string = null, selectedSubtitleType: string = null, skipDuplicates: boolean = false) {
        const body: DownloadRequest = {url: url,
            maxHeight: selectedQuality,
            customQualityConfiguration: customQualityConfiguration,
            customArgs: customArgs,
            additionalArgs: additionalArgs,
            customOutput: customOutput,
            youtubeUsername: youtubeUsername,
            youtubePassword: youtubePassword,
            type: type,
            cropFileSettings: cropFileSettings,
            disableSponsorBlock: disableSponsorBlock,
            channelSearchPlaylist: channelSearchPlaylist,
            selectedAudioLanguage: selectedAudioLanguage,
            selectedSubtitleLanguage: selectedSubtitleLanguage,
            selectedSubtitleType: selectedSubtitleType,
            skipDuplicates: skipDuplicates}
        return this.http.post<DownloadResponse>(this.path + 'downloadFile', body, this.httpOptions);
    }

    // A pasted list of links, queued at the default settings with duplicates left out.
    downloadFiles(urls: string[], type: FileType) {
        const body: BulkDownloadRequest = {urls: urls, type: type};
        return this.http.post<BulkDownloadResponse>(this.path + 'downloadFiles', body, this.httpOptions);
    }

    // A Spotify playlist pasted where a link goes, read for the dialog that asks how to sync it.
    getSpotifyPlaylist(url: string) {
        const body: SpotifyPlaylistRequest = {url: url};
        return this.http.post<GetSpotifyPlaylistResponse>(this.path + 'getSpotifyPlaylist', body, this.httpOptions);
    }

    syncSpotifyPlaylist(url: string, type: FileType) {
        const body: SyncSpotifyPlaylistRequest = {url: url, type: type};
        return this.http.post<SyncSpotifyPlaylistResponse>(this.path + 'syncSpotifyPlaylist', body, this.httpOptions);
    }

    removeSpotifySync(task_key: TaskKey) {
        const body: GetTaskRequest = {task_key: task_key};
        return this.http.post<SuccessObject>(this.path + 'removeSpotifySync', body, this.httpOptions);
    }

    // A YouTube playlist downloaded from the home page, read for the dialog that asks how to sync it.
    getYouTubePlaylist(url: string) {
        const body: YouTubePlaylistRequest = {url: url};
        return this.http.post<GetYouTubePlaylistResponse>(this.path + 'getYouTubePlaylist', body, this.httpOptions);
    }

    syncYouTubePlaylist(url: string, type: FileType) {
        const body: SyncYouTubePlaylistRequest = {url: url, type: type};
        return this.http.post<SyncYouTubePlaylistResponse>(this.path + 'syncYouTubePlaylist', body, this.httpOptions);
    }

    removeYouTubeSync(task_key: TaskKey) {
        const body: GetTaskRequest = {task_key: task_key};
        return this.http.post<SuccessObject>(this.path + 'removeYouTubeSync', body, this.httpOptions);
    }

    generateArgs(url: string, type: FileType, selectedQuality: string, customQualityConfiguration: string, customArgs: string = null, additionalArgs: string = null, customOutput: string = null, youtubeUsername: string = null, youtubePassword: string = null, cropFileSettings = null, disableSponsorBlock: boolean = false, selectedAudioLanguage: string = null, selectedSubtitleLanguage: string = null, selectedSubtitleType: string = null) {
        const body: DownloadRequest = {url: url,
            maxHeight: selectedQuality,
            customQualityConfiguration: customQualityConfiguration,
            customArgs: customArgs,
            additionalArgs: additionalArgs,
            customOutput: customOutput,
            youtubeUsername: youtubeUsername,
            youtubePassword: youtubePassword,
            type: type,
            cropFileSettings: cropFileSettings,
            disableSponsorBlock: disableSponsorBlock,
            selectedAudioLanguage: selectedAudioLanguage,
            selectedSubtitleLanguage: selectedSubtitleLanguage,
            selectedSubtitleType: selectedSubtitleType}
        return this.http.post<GenerateArgsResponse>(this.path + 'generateArgs', body, this.httpOptions);
    }

    getDBInfo() {
        return this.http.get<DBInfoResponse>(this.path + 'getDBInfo', this.httpOptions);
    }

    transferDB(local_to_remote) {
        const body: TransferDBRequest = {local_to_remote: local_to_remote};
        return this.http.post<TransferDBResponse>(this.path + 'transferDB', body, this.httpOptions);
    }

    testConnectionString(connection_string: string) {
        const body: TestConnectionStringRequest = {connection_string: connection_string};
        return this.http.post<TestConnectionStringResponse>(this.path + 'testConnectionString', body, this.httpOptions);
    }

    killAllDownloads() {
        return this.http.post<SuccessObject>(this.path + 'killAllDownloads', {}, this.httpOptions);
    }

    deleteOrphanFiles() {
        return this.http.post<{deleted_count: number, failed_count: number}>(this.path + 'deleteOrphanFiles', {}, this.httpOptions);
    }

    restartServer() {
        return this.http.post<SuccessObject>(this.path + 'restartServer', {}, this.httpOptions);
    }

    getConfig() {
        if (isDevMode()) {
            return this.http.get('./assets/default.json');
        } else {
            return this.http.get<ConfigResponse>(this.path + 'config', this.httpOptions);
        }
    }

    loadAsset(name) {
        return this.http.get(`./assets/${name}`);
    }

    getSupportedLocales() {
        return this.http.get('./assets/i18n/supported_locales.json');
    }

    setConfig(config) {
        const body: SetConfigRequest = {new_config_file: config};
        return this.http.post<SuccessObject>(this.path + 'setConfig', body, this.httpOptions);
    }

    deleteFile(uid: string, blacklistMode = false) {
        const body: DeleteMp3Mp4Request = {uid: uid, blacklistMode: blacklistMode}
        return this.http.post(this.path + 'deleteFile', body, this.httpOptions);
    }

    getMp3s() {
        return this.http.get<GetMp3sResponse>(this.path + 'getMp3s', this.httpOptions);
    }

    getMp4s() {
        return this.http.get<GetMp4sResponse>(this.path + 'getMp4s', this.httpOptions);
    }

    getFile(uid: string, uuid: string = null, library: string = null) {
        const body: GetFileRequest = {uid: uid, uuid: uuid};
        return this.http.post<GetFileResponse>(this.path + 'getFile', body, this.libraryOptions(library));
    }

    getAllFiles(sort: Sort = null, range: number[] = null, text_search: string = null, file_type_filter: FileTypeFilter = FileTypeFilter.BOTH, favorite_filter = false, sub_id: string = null, include_chapters = false, category_filter_uids: string[] = null, library: string = null, watch_later_filter = false) {
        const body: GetAllFilesRequest = {
            sort: sort,
            range: range,
            text_search: text_search,
            file_type_filter: file_type_filter,
            favorite_filter: favorite_filter,
            watch_later_filter: watch_later_filter,
            sub_id: sub_id,
            include_chapters: include_chapters,
            category_filter_uids: category_filter_uids
        };
        return this.http.post<GetAllFilesResponse>(this.path + 'getAllFiles', body, this.libraryOptions(library));
    }

    getDuplicateSummary() {
        return this.http.post<DuplicateSummaryResponse>(this.path + 'getDuplicateSummary', {}, this.httpOptions);
    }

    getDuplicates() {
        return this.http.post<GetDuplicatesResponse>(this.path + 'getDuplicates', {}, this.httpOptions);
    }

    removeDuplicates(duplicate_key: string, removal_mode: DuplicateRemovalMode) {
        return this.http.post<RemoveDuplicatesResponse>(this.path + 'removeDuplicates', {duplicate_key: duplicate_key, removal_mode: removal_mode}, this.httpOptions);
    }

    removeNewestDuplicates(duplicate_key: string) {
        return this.removeDuplicates(duplicate_key, 'newest');
    }

    updateFile(uid: string, change_obj: object) {
        const body: UpdateFileRequest = {uid: uid, change_obj: change_obj};
        return this.http.post<SuccessObject>(this.path + 'updateFile', body, this.httpOptions);
    }

    generateThumbnail(uid: string, timestamp_seconds: number) {
        return this.http.post<SuccessObject>(this.path + 'generateThumbnail', {uid: uid, timestamp_seconds: timestamp_seconds}, this.httpOptions);
    }

    transcribeFile(uid: string) {
        const body: TranscribeFileRequest = {uid: uid};
        return this.http.post<SuccessObject>(this.path + 'transcribeFile', body, this.httpOptions);
    }

    getTranscriptionStatus(uid: string) {
        const body: TranscribeFileRequest = {uid: uid};
        return this.http.post<TranscriptionStatusResponse>(this.path + 'getTranscriptionStatus', body, this.httpOptions);
    }

    // A share link names the file's owner, and the playlist it is watched through, as the
    // other reads of a shared file do.
    getComments(uid: string, uuid: string = null, playlist_id: string = null, library: string = null) {
        const body: GetCommentsRequest = {uid: uid};
        if (uuid) {
            body.uuid = uuid;
            if (playlist_id) body.playlist_id = playlist_id;
        }
        return this.http.post<GetCommentsResponse>(this.path + 'getComments', body, this.libraryOptions(library));
    }

    retrieveComments(uid: string, page = 1) {
        const body: RetrieveCommentsRequest = {uid: uid, page: page};
        return this.http.post<SuccessObject>(this.path + 'retrieveComments', body, this.httpOptions);
    }

    getCommentRetrievalStatus(uid: string, page = 1) {
        const body: RetrieveCommentsRequest = {uid: uid, page: page};
        return this.http.post<CommentRetrievalStatusResponse>(this.path + 'getCommentRetrievalStatus', body, this.httpOptions);
    }

    snipFile(uid: string, start: number, end: number) {
        const body: SnipFileRequest = {uid: uid, start: start, end: end};
        return this.http.post<SnipFileResponse>(this.path + 'snipFile', body, this.httpOptions);
    }

    getSnipStatus(job_uid: string) {
        const body: GetSnipStatusRequest = {job_uid: job_uid};
        return this.http.post<GetSnipStatusResponse>(this.path + 'getSnipStatus', body, this.httpOptions);
    }

    downloadFileFromServer(uid: string, uuid: string = null) {
        const body: DownloadFileRequest = {
            uid: uid,
            uuid: uuid
        };
        return this.http.post(this.path + 'downloadFileFromServer', body, {responseType: 'blob', params: this.httpOptions.params});
    }

    getFullTwitchChat(id, type, uuid = null, sub = null) {
        const body: GetFullTwitchChatRequest = {id: id, type: type, uuid: uuid, sub: sub};
        return this.http.post<GetFullTwitchChatResponse>(this.path + 'getFullTwitchChat', body, this.httpOptions);
    }

    downloadTwitchChat(id, type, vodId, uuid = null, sub = null) {
        const body: DownloadTwitchChatByVODIDRequest = {id: id, type: type, vodId: vodId, uuid: uuid, sub: sub};
        return this.http.post<DownloadTwitchChatByVODIDResponse>(this.path + 'downloadTwitchChatByVODID', body, this.httpOptions);
    }

    downloadPlaylistFromServer(playlist_id, uuid = null) {
        const body: DownloadFileRequest = {uuid: uuid, playlist_id: playlist_id};
        return this.http.post(this.path + 'downloadFileFromServer', body, {responseType: 'blob', params: this.httpOptions.params});
    }

    downloadSubFromServer(sub_id, uuid = null) {
        const body: DownloadFileRequest = {uuid: uuid, sub_id: sub_id};
        return this.http.post(this.path + 'downloadFileFromServer', body, {responseType: 'blob', params: this.httpOptions.params});

    }

    createPlaybackLink(uid: string, transcode = false) {
        return this.http_without_interceptors.post<PlaybackLink>(this.path + 'createPlaybackLink', {uid: uid, transcode: transcode}, this.httpOptions);
    }

    // A transcoding link answers 503 until its copy is made. No login goes with it: the stream
    // refuses a playback token that comes with one.
    checkPlaybackLink(url: string) {
        return this.http_without_interceptors.head(url, {observe: 'response'});
    }

    checkConcurrentStream(uid) {
        const body: CheckConcurrentStreamRequest = {uid: uid};
        return this.http.post<CheckConcurrentStreamResponse>(this.path + 'checkConcurrentStream', body, this.httpOptions);
    }

    updateConcurrentStream(uid, playback_timestamp, unix_timestamp, playing) {
        const body: UpdateConcurrentStreamRequest = {uid: uid,
            playback_timestamp: playback_timestamp,
            unix_timestamp: unix_timestamp,
            playing: playing};
        return this.http.post<UpdateConcurrentStreamResponse>(this.path + 'updateConcurrentStream', body, this.httpOptions);
    }

    uploadCookiesFile(cookiesFile: File, cookiesFilePath: string) {
        const formData = new FormData()
        formData.append('cookies', cookiesFile, cookiesFilePath);
        // const body: UploadCookiesRequest = formData;
        return this.http.post<SuccessObject>(this.path + 'uploadCookies', formData, this.httpOptions);
    }

    setAIServer(base_url: string, api_key: string) {
        return this.http.post<SuccessObject>(this.path + 'setAIServer', {base_url, api_key}, this.httpOptions);
    }

    getAIModels() {
        return this.http.post<{models: string[]}>(this.path + 'getAIModels', {}, this.httpOptions);
    }

    getWhisperInfo() {
        return this.http.post<{name: string}>(this.path + 'getWhisperInfo', {}, this.httpOptions);
    }

    testCookies(url: string) {
        return this.http.post(this.path + 'testCookies', {url: url}, this.httpOptions);
    }

    downloadArchive(type: FileType, sub_id: string) {
        const body: DownloadArchiveRequest = {type: type, sub_id: sub_id};
        return this.http.post(this.path + 'downloadArchive', body, {responseType: 'blob', params: this.httpOptions.params});
    }

    getArchives(type: FileType = null, sub_id: string = null) {
        const body: GetArchivesRequest = {type: type, sub_id: sub_id};
        return this.http.post<GetArchivesResponse>(this.path + 'getArchives', body, this.httpOptions);
    }

    importArchive(archive_base64: string, type: FileType, sub_id: string = null) {
        const body: ImportArchiveRequest = {archive: archive_base64, type: type, sub_id: sub_id}
        return this.http.post<SuccessObject>(this.path + 'importArchive', body, this.httpOptions);
    }

    deleteArchiveItems(archives: Archive[]) {
        const body: DeleteArchiveItemsRequest = {archives: archives};
        return this.http.post<SuccessObject>(this.path + 'deleteArchiveItems', body, this.httpOptions);
    }

    getFileFormats(url: string) {
        const body: GetFileFormatsRequest = {url: url};
        return this.http.post<GetFileFormatsResponse>(this.path + 'getFileFormats', body, this.httpOptions);
    }

    searchVideos(query: string) {
        const body: SearchVideosRequest = {query: query};
        return this.http.post<SearchVideosResponse>(this.path + 'searchVideos', body, this.httpOptions);
    }

    // Looks a link up to play it without downloading it. See streamRemoteURL for its media.
    createStream(url: string, type: FileType = FileType.VIDEO, maxHeight: number | null = null) {
        const body: CreateStreamRequest = {url: url, type: type, maxHeight: maxHeight};
        return this.http.post<CreateStreamResponse>(this.path + 'createStream', body, this.httpOptions);
    }

    getDiscoverOptions() {
        return this.http.post<DiscoverOptionsResponse>(this.path + 'getDiscoverOptions', {}, this.httpOptions);
    }

    // A page of a Discover feed: popular, recommended, live, a search or a channel.
    discover(request: DiscoverRequest) {
        return this.http.post<DiscoverResponse>(this.path + 'discover', request, this.httpOptions);
    }

    /**
     * Where a stream's media is fetched from, for a <video> element, which cannot send headers:
     * the session's token rides in the query, as it does for files in the library. start is
     * where a remuxed stream begins, in seconds; a direct one ignores it and seeks by range.
     */
    streamRemoteURL(id: string, start = 0): string {
        const params = new URLSearchParams();
        if (this.isLoggedIn && this.token) params.set('jwt', this.token);
        if (start > 0) params.set('start', String(Math.round(start * 1000) / 1000));
        const query = params.toString();
        return `${this.path}streamRemote/${encodeURIComponent(id)}${query ? `?${query}` : ''}`;
    }

    getLogs(lines = 50) {
        const body: GetLogsRequest = {lines: lines};
        return this.http.post<GetLogsResponse>(this.path + 'logs', body, this.httpOptions);
    }

    clearAllLogs() {
        return this.http.post<SuccessObject>(this.path + 'clearAllLogs', {}, this.httpOptions);
    }

    getAdminAPIKeyStatus() {
        return this.http.get<AdminAPIKeyStatus>(this.path + 'adminAPIKey', this.httpOptions);
    }

    generateAdminAPIKey() {
        return this.http.post<{id: string, token: string}>(this.path + 'adminAPIKey', {}, this.httpOptions);
    }

    revokeAdminAPIKey(id: string) {
        return this.http.delete<void>(this.path + 'adminAPIKey/' + encodeURIComponent(id), this.httpOptions);
    }

    // Per-user API tokens. All three act on the calling account; none of them takes a uid.
    listAPITokens() {
        return this.http.post<{success: boolean, tokens: {id: string, label: string, type: 'api' | 'rss', created: number, last_used: number | null}[]}>(this.path + 'listAPITokens', {}, this.httpOptions);
    }

    generateAPIToken(label: string, type: 'api' | 'rss' = 'api') {
        return this.http.post<{success: boolean, token?: string, id?: string, label?: string, type?: 'api' | 'rss', created?: number, error?: string}>(this.path + 'generateAPIToken', {label: label, type: type}, this.httpOptions);
    }

    revokeAPIToken(token_id: string) {
        return this.http.post<{success: boolean}>(this.path + 'revokeAPIToken', {token_id: token_id}, this.httpOptions);
    }

    // library sharing

    getSharedLibraries() {
        return this.http.post<GetSharedLibrariesResponse>(this.path + 'getSharedLibraries', {}, this.httpOptions);
    }

    setLibrarySharing(enabled: boolean) {
        return this.http.post<SuccessObject>(this.path + 'setLibrarySharing', {enabled: enabled}, this.httpOptions);
    }

    get viewedLibraryUid(): string | null {
        return this.viewed_library?.uid ?? null;
    }

    // Shows someone else's library on the home page, or your own again with null.
    viewLibrary(library: SharedLibrary | null): void {
        const next = library && library.uid !== this.user?.uid ? {uid: library.uid, name: library.name} : null;
        if ((next?.uid ?? null) === this.viewedLibraryUid) return;
        this.viewed_library = next;
        this.library_changed.next(next);
    }

    // For the handful of reads that can answer from someone else's library. Nothing else is
    // sent the parameter, so a write can only ever reach your own.
    private libraryOptions(library: string | null) {
        return library ? {params: this.httpOptions.params.set('library', library)} : this.httpOptions;
    }


    // Sent again, it changes when sharing ends: a time in ms, or null for as long as Settings allows.
    enableSharing(uid: string, is_playlist: boolean, expires: number | null = null) {
        const body: EnableSharingRequest = {uid: uid, is_playlist: is_playlist, expires: expires};
        return this.http.post<EnableSharingResponse>(this.path + 'enableSharing', body, this.httpOptions);
    }

    disableSharing(uid: string, is_playlist: boolean) {
        const body: SharingToggle = {uid: uid, is_playlist: is_playlist};
        return this.http.post<SuccessObject>(this.path + 'disableSharing', body, this.httpOptions);
    }

    createBurnLink(request: CreateBurnLinkRequest) {
        return this.http.post<CreateBurnLinkResponse>(this.path + 'createBurnLink', request, this.httpOptions);
    }

    getSharedLinks(all = false) {
        const body: GetSharedLinksRequest = {all: all};
        return this.http.post<GetSharedLinksResponse>(this.path + 'getSharedLinks', body, this.httpOptions);
    }

    deleteSharedLink(link: SharedLink) {
        const body: DeleteSharedLinkRequest = {type: link.type, id: link.id, burn: link.burn};
        return this.http.post<SuccessObject>(this.path + 'deleteSharedLink', body, this.httpOptions).pipe(tap(res => {
            if (res.success) this.shared_link_deleted.next(link);
        }));
    }

    // Whether this person can make links that work once: the setting is on, and they may share.
    get canCreateBurnLinks(): boolean {
        return !!this.config?.['Extra']?.['allow_burn_links'] && !this.isShadowReadOnly && this.hasPermission('sharing');
    }

    createPlaylist(playlistName: string, uids: string[], thumbnailURL: string) {
        const body: CreatePlaylistRequest = {playlistName: playlistName,
            uids: uids,
            thumbnailURL: thumbnailURL};
        return this.http.post<CreatePlaylistResponse>(this.path + 'createPlaylist', body, this.httpOptions);
    }

    resolvePlayerLink(share_id: string, library: string = null) {
        return this.http.get<{uid?: string; playlist_id?: string}>(
            this.path + 'resolvePlayerLink/' + encodeURIComponent(share_id), this.libraryOptions(library));
    }

    getPlaylist(playlist_id: string, uuid: string = null, include_file_metadata: boolean = false, library: string = null) {
        const body: GetPlaylistRequest = {playlist_id: playlist_id,
            include_file_metadata: include_file_metadata, uuid: uuid};
        return this.http.post<GetPlaylistResponse>(this.path + 'getPlaylist', body, this.libraryOptions(library));
    }

    getPlaylists(include_categories = false, library: string = null, audio_only = false) {
        const body: GetPlaylistsRequest = audio_only ? {include_categories, audio_only} : {include_categories};
        return this.http.post<GetPlaylistsResponse>(this.path + 'getPlaylists', body, this.libraryOptions(library));
    }

    incrementViewCount(file_uid, sub_id, uuid, playlist_id = null) {
        if (this.isShadowReadOnly) return of({success: true});
        const body: IncrementViewCountRequest = {file_uid: file_uid, sub_id: sub_id, uuid: uuid, playlist_id: playlist_id};
        return this.http.post<SuccessObject>(this.path + 'incrementViewCount', body, this.httpOptions).pipe(
            tap(res => {
                if (res.success) this.notifications_changed.next();
            })
        );
    }

    updatePlaylist(playlist: Playlist) {
        const body: UpdatePlaylistRequest = {playlist: playlist};
        return this.http.post<SuccessObject>(this.path + 'updatePlaylist', body, this.httpOptions);
    }

    removePlaylist(playlist_id: string, delete_files = false) {
        const body: DeletePlaylistRequest = {playlist_id: playlist_id, delete_files: delete_files};
        return this.http.post<DeletePlaylistResponse>(this.path + 'deletePlaylist', body, this.httpOptions);
    }

    createSubscription(url, name, timerange = null, maxQuality = 'best', audioOnly = false, customArgs: string = null, customFileOutput: string = null, useSubfolder = true, autoCreatePlaylist = false, retrieveChannelPlaylists = false, titleInclude = '', titleExclude = '') {
        const body: SubscribeRequest = {url: url, name: name, timerange: timerange, maxQuality: maxQuality,
            audioOnly: audioOnly, customArgs: customArgs, customFileOutput: customFileOutput, useSubfolder: useSubfolder,
            autoCreatePlaylist: autoCreatePlaylist, retrieveChannelPlaylists: retrieveChannelPlaylists,
            titleInclude: titleInclude, titleExclude: titleExclude};
        return this.http.post<SubscribeResponse>(this.path + 'subscribe', body, this.httpOptions)
            .pipe(tap(() => this.subscription_checks_changed.next()));
    }
    
    addFileToPlaylist(playlist_id, file_uid) {
        const body: AddFileToPlaylistRequest = {playlist_id: playlist_id, file_uid: file_uid}
        return this.http.post<SuccessObject>(this.path + 'addFileToPlaylist', body, this.httpOptions);
    }

    // categories

    getAllCategories() {
        return this.http.post<GetAllCategoriesResponse>(this.path + 'getAllCategories', {}, this.httpOptions);
    }

    createCategory(name) {
        const body: CreateCategoryRequest = {name: name};
        return this.http.post<CreateCategoryResponse>(this.path + 'createCategory', body, this.httpOptions);
    }

    createDefaultCategories() {
        return this.http.post<CreateDefaultCategoriesResponse>(this.path + 'createDefaultCategories', {}, this.httpOptions);
    }

    deleteCategory(category_uid) {
        const body: DeleteCategoryRequest = {category_uid: category_uid};
        return this.http.post<SuccessObject>(this.path + 'deleteCategory', body, this.httpOptions);
    }

    updateCategory(category) {
        const body: UpdateCategoryRequest = {category: category};
        return this.http.post<SuccessObject>(this.path + 'updateCategory', body, this.httpOptions);
    }

    updateCategories(categories) {
        const body: UpdateCategoriesRequest = {categories: categories};
        return this.http.post<SuccessObject>(this.path + 'updateCategories', body, this.httpOptions);
    }

    reloadCategories() {
        this.getAllCategories().subscribe(res => {
            this.categories = res['categories'];
            this.categories_changed.next(true);
        });
    }

    updateSubscription(subscription) {
        delete subscription['videos'];
        return this.http.post<SuccessObject>(this.path + 'updateSubscription', {subscription: subscription}, this.httpOptions);
    }

    checkSubscription(sub_id: string) {
        const body: CheckSubscriptionRequest = {sub_id: sub_id};
        return this.http.post<SuccessObject>(this.path + 'checkSubscription', body, this.httpOptions)
            .pipe(tap(() => this.subscription_checks_changed.next()));
    }

    redownloadSubscription(sub_id: string) {
        const body: CheckSubscriptionRequest = {sub_id: sub_id};
        return this.http.post<SuccessObject>(this.path + 'redownloadSubscription', body, this.httpOptions)
            .pipe(tap(() => this.subscription_checks_changed.next()));
    }

    cancelCheckSubscription(sub_id: string) {
        const body: CheckSubscriptionRequest = {sub_id: sub_id};
        return this.http.post<SuccessObject>(this.path + 'cancelCheckSubscription', body, this.httpOptions)
            .pipe(tap(() => this.subscription_checks_changed.next()));
    }

    unsubscribe(sub_id: string, deleteMode = false) {
        const body: UnsubscribeRequest = {sub_id: sub_id, deleteMode: deleteMode};
        return this.http.post<UnsubscribeResponse>(this.path + 'unsubscribe', body, this.httpOptions)
    }

    deleteSubscriptionFile(file_uid: string, deleteForever: boolean) {
        const body: DeleteSubscriptionFileRequest = {file_uid: file_uid, deleteForever: deleteForever};
        return this.http.post<SuccessObject>(this.path + 'deleteSubscriptionFile', body, this.httpOptions)
    }

    getSubscription(id: string, name: string = null, include_videos = true) {
        const body: GetSubscriptionRequest = {id: id, name: name, include_videos: include_videos};
        return this.http.post<GetSubscriptionResponse>(this.path + 'getSubscription', body, this.httpOptions);
    }

    getAllSubscriptions() {
        return this.http.post<GetAllSubscriptionsResponse>(this.path + 'getSubscriptions', {}, this.httpOptions);
    }

    // The channels that the account behind the server's cookies is subscribed to. Only for an
    // administrator, and empty without cookies.
    getAccountChannels() {
        return this.http.post<GetAccountChannelsResponse>(this.path + 'getAccountChannels', {}, this.httpOptions);
    }

    // The subscriptions being checked, then those waiting their turn, each with only what lists it.
    getSubscriptionChecks() {
        return this.http.post<GetAllSubscriptionsResponse>(this.path + 'getSubscriptionChecks', {}, this.httpOptions);
    }

    getCurrentDownloads(uids: Array<string> = null, only_unfinished = false, page?: number, page_size?: number) {
        const body: GetAllDownloadsRequest = {uids: uids, only_unfinished: only_unfinished};
        if (page !== undefined && page !== null) body.page = page;
        if (page_size !== undefined && page_size !== null) body.page_size = page_size;
        return this.http.post<GetAllDownloadsResponse>(this.path + 'downloads', body, this.httpOptions);
    }

    getCurrentDownload(download_uid: string) {
        const body: GetDownloadRequest = {download_uid: download_uid};
        return this.http.post<GetDownloadResponse>(this.path + 'download', body, this.httpOptions);
    }

    pauseDownload(download_uid: string) {
        const body: GetDownloadRequest = {download_uid: download_uid};
        return this.http.post<SuccessObject>(this.path + 'pauseDownload', body, this.httpOptions);
    }

    pauseAllDownloads() {
        return this.http.post<SuccessObject>(this.path + 'pauseAllDownloads', {}, this.httpOptions);
    }

    resumeDownload(download_uid: string) {
        const body: GetDownloadRequest = {download_uid: download_uid};
        return this.http.post<SuccessObject>(this.path + 'resumeDownload', body, this.httpOptions);
    }

    resumeAllDownloads() {
        return this.http.post<SuccessObject>(this.path + 'resumeAllDownloads', {}, this.httpOptions);
    }

    retryDuplicateDownload(download_uid: string, action: 'copy' | 'overwrite') {
        return this.http.post<DownloadResponse>(this.path + 'retryDuplicateDownload', {download_uid, action}, this.httpOptions);
    }

    restartDownload(download_uid: string) {
        const body: GetDownloadRequest = {download_uid: download_uid};
        return this.http.post<RestartDownloadResponse>(this.path + 'restartDownload', body, this.httpOptions);
    }

    cancelDownload(download_uid: string) {
        const body: GetDownloadRequest = {download_uid: download_uid};
        return this.http.post<SuccessObject>(this.path + 'cancelDownload', body, this.httpOptions);
    }

    clearDownload(download_uid: string) {
        const body: GetDownloadRequest = {download_uid: download_uid};
        return this.http.post<SuccessObject>(this.path + 'clearDownload', body, this.httpOptions);
    }

    clearDownloads(clear_finished: boolean, clear_paused: boolean, clear_errors: boolean) {
        const body: ClearDownloadsRequest = {clear_finished: clear_finished, clear_paused: clear_paused, clear_errors: clear_errors};
        return this.http.post<SuccessObject>(this.path + 'clearDownloads', body, this.httpOptions);
    }

    getTasks() {
        return this.http.post<GetAllTasksResponse>(this.path + 'getTasks', {}, this.httpOptions);
    }

    resetTasks() {
        return this.http.post<SuccessObject>(this.path + 'resetTasks', {}, this.httpOptions);
    }

    getTask(task_key: TaskKey) {
        const body: GetTaskRequest = {task_key: task_key};
        return this.http.post<GetTaskResponse>(this.path + 'getTask', body, this.httpOptions);
    }

    runTask(task_key: TaskKey) {
        const body: GetTaskRequest = {task_key: task_key};
        return this.http.post<SuccessObject>(this.path + 'runTask', body, this.httpOptions)
            .pipe(tap(() => this.subscription_checks_changed.next()));
    }

    confirmTask(task_key: TaskKey) {
        const body: GetTaskRequest = {task_key: task_key};
        return this.http.post<SuccessObject>(this.path + 'confirmTask', body, this.httpOptions);
    }

    dismissTaskError(task_key: TaskKey) {
        const body: GetTaskRequest = {task_key: task_key};
        return this.http.post<SuccessObject>(this.path + 'dismissTaskError', body, this.httpOptions);
    }

    updateTaskSchedule(task_key: TaskKey, schedule: Schedule) {
        const body: UpdateTaskScheduleRequest = {task_key: task_key, new_schedule: schedule};
        return this.http.post<SuccessObject>(this.path + 'updateTaskSchedule', body, this.httpOptions);
    }

    updateTaskData(task_key: TaskKey, data: any) {
        const body: UpdateTaskDataRequest = {task_key: task_key, new_data: data};
        return this.http.post<SuccessObject>(this.path + 'updateTaskData', body, this.httpOptions);
    }

    updateTaskOptions(task_key: TaskKey, options: any) {
        const body: UpdateTaskOptionsRequest = {task_key: task_key, new_options: options};
        return this.http.post<SuccessObject>(this.path + 'updateTaskOptions', body, this.httpOptions);
    }

    getDBBackups() {
        return this.http.post<SuccessObject>(this.path + 'getDBBackups', {}, this.httpOptions);
    }

    restoreDBBackup(file_name: string) {
        const body: RestoreDBBackupRequest = {file_name: file_name};
        return this.http.post<SuccessObject>(this.path + 'restoreDBBackup', body, this.httpOptions);
    }

    getVersionInfo() {
        return this.http.get<VersionInfoResponse>(this.path + 'versionInfo', this.httpOptions);
    }

    updateServer(tag: string) {
        const body: UpdateServerRequest = {tag: tag};
        return this.http.post<SuccessObject>(this.path + 'updateServer', body, this.httpOptions);
    }

    getUpdaterStatus() {
        return this.http.get<UpdaterStatus>(this.path + 'updaterStatus', this.httpOptions);
    }

    // gets tag of the latest version of ytdl-material
    getLatestGithubRelease() {
        return this.http.get('https://api.github.com/repos/voc0der/ytdl-material/releases/latest');
    }

    getAvailableRelease() {
        return this.http.get('https://api.github.com/repos/voc0der/ytdl-material/releases');
    }

    afterLogin(user, token, permissions, available_permissions, redirect_path = '/') {
        this.isLoggedIn = true;
        this.user = user;
        this.viewLibrary(null);
        this.permissions = permissions;
        this.available_permissions = available_permissions;
        this.token = token;

        localStorage.setItem('jwt_token', this.token);
        this.httpOptions.params = this.httpOptions.params.set('jwt', this.token);

        // Refetch *before* declaring the service ready, rather than alongside it. The
        // config loaded during bootstrap was fetched anonymously, so in multi-user mode
        // it is the cut-down copy the server hands out before login. Anything gated on
        // service_initialized -- the settings page above all, which copies the config and
        // submits the whole document back -- would otherwise race the replacement and
        // could win.
        this.reloadConfig(() => {
            this.setInitialized();

            if (this.router.url.startsWith('/login')) {
                this.router.navigateByUrl(redirect_path || '/');
            }
        });
    }

    // user methods
    login(username: string, password: string) {
        const body: LoginRequest = {username: username, password: password};
        return this.http.post<LoginResponse>(this.path + 'auth/login', body, this.httpOptions);
    }

    get isShadowReadOnly(): boolean {
        return this.user?.shadow_session?.access === 'read_only' || !!this.user?.shadow_session?.unavailable;
    }

    stopShadow(): void {
        if (this.stoppingShadow) return;
        this.stoppingShadow = true;
        this.http.post<LoginResponse>(this.path + 'stopShadow', {}, this.httpOptions).subscribe({
            next: res => {
                localStorage.setItem('jwt_token', res.token);
                // Clear every page's cached target data and any requests still in flight.
                this.reloadAccount();
            },
            error: () => {
                this.stoppingShadow = false;
                this.openSnackBar($localize`Could not return to your account. Please try again.`);
            }
        });
    }

    reloadAccount(): void {
        window.location.assign(this.location.prepareExternalUrl('/'));
    }

    completeOIDCLogin(token: string, redirect_path = '/') {
        this.token = token;
        this.httpOptions.params = this.httpOptions.params.set('jwt', this.token);
        const call = this.http.post<LoginResponse>(this.path + 'auth/jwtAuth', {}, this.httpOptions);
        call.subscribe(res => {
            if (res['token']) {
                this.afterLogin(res['user'], res['token'], res['permissions'], res['available_permissions'], redirect_path);
            }
        }, () => {
            this.sendToLogin();
            this.token = null;
            this.resetHttpParams();
        });
        return call;
    }

    /**
     * Whether what belongs to a user can be asked for yet: always without accounts, and in
     * multi-user mode once somebody has logged in. The app shell asks before fetching any of it,
     * or every visit to the login page logged a 401 for each thing it tried.
     */
    hasSession(): boolean {
        return !this.config?.['Advanced']?.['multi_user_mode'] || this.isLoggedIn;
    }

    isOIDCEnabled(): boolean {
        return !!(this.config && this.config['Users'] && this.config['Users']['oidc'] && this.config['Users']['oidc']['enabled']);
    }

    getOIDCLoginURL(return_to = '/', handoff: string | null = null): string {
        const handoff_param = handoff ? `&handoff=${encodeURIComponent(handoff)}` : '';
        return `${this.path}auth/oidc/login?returnTo=${encodeURIComponent(return_to)}${handoff_param}`;
    }

    /**
     * A random value for the OIDC sign-in this tab is about to start, kept in the tab. The server
     * sends it back beside the session token, and the login page takes only a token that brings
     * back its own tab's value. Otherwise a link carrying somebody's token, or the callback of a
     * sign-in somebody else started, would sign this browser in as them.
     */
    beginOIDCHandoff(): string | null {
        const bytes = new Uint8Array(24);
        crypto.getRandomValues(bytes);
        const handoff = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        try {
            sessionStorage.setItem(OIDC_HANDOFF_STORAGE_KEY, handoff);
        } catch {
            // Storage is off, and there will be nothing to compare the answer with.
            return null;
        }
        return handoff;
    }

    /** Whether handoff is the value this tab kept for its sign-in. Each one is good for one answer. */
    takeOIDCHandoff(handoff: string | null): boolean {
        let kept: string | null;
        try {
            kept = sessionStorage.getItem(OIDC_HANDOFF_STORAGE_KEY);
            sessionStorage.removeItem(OIDC_HANDOFF_STORAGE_KEY);
        } catch {
            return false;
        }
        return !!kept && !!handoff && kept === handoff;
    }

    /**
     * Carries on with a token the server issued for this session in place of the one it had,
     * as it does when you change your own password: that ends every other session.
     */
    replaceSessionToken(token: string): void {
        this.token = token;
        localStorage.setItem('jwt_token', token);
        this.httpOptions.params = this.httpOptions.params.set('jwt', token);
    }

    // What the backend made of the OIDC settings: whether discovery against the issuer
    // actually succeeded, which is the one thing the config file cannot tell anybody.
    getOIDCStatus() {
        return this.http.get<OIDCStatus>(this.path + 'auth/oidc/status', this.httpOptions);
    }

    isHeaderAuthEnabled(): boolean {
        return !!this.config?.['Users']?.['header_auth']?.['enabled'];
    }

    /**
     * Signs in through the reverse proxy in front of the server, which says who this is with a
     * header. Without onFailure, a refusal sends the page to the login page, which tries again
     * and shows why it failed -- except for a shared video, which is meant to play for anybody.
     */
    headerLogin(redirect_path = '/', onFailure: (error: string) => void = null) {
        this.http.post<LoginResponse>(this.path + 'auth/header/login', {}, this.httpOptions).subscribe(res => {
            if (res['token']) {
                this.afterLogin(res['user'], res['token'], res['permissions'], res['available_permissions'], redirect_path);
            }
        }, err => {
            if (onFailure) {
                onFailure(this.getErrorMessage(err));
            } else if (isPublicPlayerRoute(this.location.path() || '/')) {
                this.setInitialized();
            } else {
                this.sendToLogin(false);
            }
        });
    }

    // Administrators only: the server answers anybody else with 403.
    getHeaderAuthStatus() {
        return this.http.get<HeaderAuthStatus>(this.path + 'auth/header/status', this.httpOptions);
    }

    private getStoredJwtToken(): string | null {
        const storedToken = localStorage.getItem('jwt_token');
        return storedToken && storedToken !== 'null' ? storedToken : null;
    }

    private clearStoredJwtToken() {
        this.token = null;
        localStorage.setItem('jwt_token', null);
        this.resetHttpParams();
    }

    private getErrorMessage(err: any): string {
        if (typeof err === 'string') {
            return err;
        }
        return err?.error?.message || err?.error?.error || err?.statusText || err?.message || 'Request failed';
    }

    private isUnauthorizedError(err: any): boolean {
        return err?.status === 401 || this.getErrorMessage(err) === 'Unauthorized';
    }

    private isTooManyRequestsError(err: any): boolean {
        const message = this.getErrorMessage(err);
        return err?.status === 429
            || message === 'Too Many Requests'
            || message === 'Too many authentication requests. Please wait and try again.';
    }

    private handleBootstrapAuthFailure(err: any): void {
        if (this.isUnauthorizedError(err)) {
            this.clearStoredJwtToken();
            // An expired session behind the proxy is renewed by it, without a stop at the login page.
            if (this.isHeaderAuthEnabled()) {
                this.headerLogin();
                return;
            }
            this.checkAdminCreationStatus();
            this.sendToLogin(false);
            return;
        }

        const errorMessage = this.getErrorMessage(err);
        console.error('Failed to restore session during app startup.', err);

        if (this.isTooManyRequestsError(err)) {
            this.openSnackBar('Too many authentication requests. Please wait and try again.');
        } else {
            this.openSnackBar(errorMessage || 'Failed to restore your session. Please log in again.');
        }

        this.sendToLogin(false);
    }

    // user methods
    jwtAuth() {
        const call = this.http.post(this.path + 'auth/jwtAuth', {}, this.httpOptions);
        call.subscribe(res => {
            if (res['token']) {
                this.afterLogin(res['user'], res['token'], res['permissions'], res['available_permissions']);
            }
        }, err => {
            this.handleBootstrapAuthFailure(err);
        });
        return call;
    }

    logout() {
        this.viewLibrary(null);
        this.user = null;
        this.permissions = null;
        this.isLoggedIn = false;
        this.token = null;
        localStorage.setItem('jwt_token', null);
        if (!this.router.url.startsWith('/login')) {
            this.router.navigate(['/login']);
        }

        this.resetHttpParams();
    }

    hasPermission(permission) {
        // assume not logged in users never have permission
        if (this.config.Advanced.multi_user_mode && !this.isLoggedIn) return false;
        return this.config.Advanced.multi_user_mode ? this.permissions.includes(permission) : true;
    }

    // user methods
    register(username: string, password: string) {
        const body: RegisterRequest = {userid: username,
            username: username,
            password: password}
        const call = this.http.post<RegisterResponse>(this.path + 'auth/register', body, this.httpOptions);
        return call;
    }

    sendToLogin(showNotification = true) {
        if (!this.initialized) {
            this.setInitialized();
        }
        if (this.router.url.startsWith('/login')) {
            return;
        }

        // Config can finish before the first navigation; Location already has the full path
        // and query, including a video id or a settings tab that must survive sign-in.
        // Location strips the root slash before a query; login return URLs must retain it.
        const return_to = this.router.url === '/' ? '/' + this.location.path().replace(/^\//, '') : this.router.url;
        this.router.navigate(['/login'], {queryParams: {returnTo: return_to}});

        if (this.isOIDCEnabled() || this.isHeaderAuthEnabled()) {
            return;
        }

        if (showNotification) {
            this.openSnackBar('You must log in to access this page!');
        }
    }

    resetHttpParams() {
        // resets http params
        this.http_params = ''

        this.httpOptions = {
            params: new HttpParams({
              fromString: this.http_params
            }),
        };
    }

    setInitialized() {
        if (this.initialized) {
            return;
        }
        this.initialized = true;
        this.service_initialized.next(true);
        this.config_reloaded.next(true);
    }

    reloadSubscriptions() {
        this.getAllSubscriptions().subscribe(res => {
            this.subscriptions = res['subscriptions'];
        });
    }

    adminExists() {
        return this.http.post(this.path + 'auth/adminExists', {}, this.httpOptions);
    }

    createAdminAccount(password: string) {
        const body: RegisterRequest = {userid: 'admin',
        username: 'admin',
        password: password};
        return this.http.post<RegisterResponse>(this.path + 'auth/register', body, this.httpOptions);
    }

    checkAdminCreationStatus(force_show = false) {
        if (this.isOIDCEnabled() || this.isHeaderAuthEnabled()) {
            return;
        }
        if (!force_show && !this.config['Advanced']['multi_user_mode']) {
            return;
        }
        this.adminExists().subscribe(res => {
            if (!res['exists']) {
                // must create admin account
                this.open_create_default_admin_dialog.next(true);
            }
        }, err => {
            console.error('Failed to check whether a default admin account exists.', err);
            if (force_show) {
                if (this.isTooManyRequestsError(err)) {
                    this.openSnackBar('Too many authentication requests. Please wait and try again.');
                } else {
                    this.openSnackBar('Failed to check whether a default admin account exists.');
                }
            }
        });
    }

    changeUser(change_obj: UpdateUserRequest['change_object']) {
        const body: UpdateUserRequest = {change_object: change_obj};
        return this.http.post<SuccessObject>(this.path + 'updateUser', body, this.httpOptions);
    }

    deleteUser(uid: string) {
        const body: DeleteUserRequest = {uid: uid};
        return this.http.post<SuccessObject>(this.path + 'deleteUser', body, this.httpOptions);
    }

    // Changing your own takes current_password, and answers with a token for this session.
    changeUserPassword(user_uid, new_password, current_password = null) {
        return this.http.post<{success: boolean, token?: string}>(this.path + 'auth/changePassword',
            {user_uid: user_uid, new_password: new_password, current_password: current_password}, this.httpOptions);
    }

    getUsers(): Observable<GetUsersResponse> {
        return this.http.post<GetUsersResponse>(this.path + 'getUsers', {}, this.httpOptions);
    }

    getRoles() {
        return this.http.post<GetRolesResponse>(this.path + 'getRoles', {}, this.httpOptions);
    }

    setUserPermission(user_uid: string, permission: UserPermission, new_value: YesNo | 'default') {
        // 'default' drops the override so the user's role decides, which is what the backend
        // does with anything that is neither yes nor no. The generated request type knows only
        // those two, because the API spec does not describe the third value yet.
        const body: ChangeUserPermissionsRequest = {user_uid: user_uid, permission: permission, new_value: new_value as YesNo};
        return this.http.post<SuccessObject>(this.path + 'changeUserPermissions', body,
                                                                    this.httpOptions);
    }

    setRolePermission(role_name: string, permission: UserPermission, new_value: YesNo) {
        const body: ChangeRolePermissionsRequest = {role: role_name, permission: permission, new_value: new_value};
        return this.http.post<SuccessObject>(this.path + 'changeRolePermissions', body,
                                                                    this.httpOptions);
    }

    // notifications

    getNotifications(): Observable<GetNotificationsResponse> {
        return this.http.post<GetNotificationsResponse>(this.path + 'getNotifications', {},
                                                                    this.httpOptions);
    }

    setNotificationsToRead(uids: string[]): Observable<SuccessObject> {
        const body: SetNotificationsToReadRequest = {uids: uids};
        return this.http.post<SuccessObject>(this.path + 'setNotificationsToRead', body,
                                                                    this.httpOptions);
    }

    deleteNotification(uid: string): Observable<SuccessObject> {
        const body: DeleteNotificationRequest = {uid: uid};
        return this.http.post<SuccessObject>(this.path + 'deleteNotification', body,
                                                                    this.httpOptions);
    }
    
    deleteAllNotifications(): Observable<SuccessObject> {
        return this.http.post<SuccessObject>(this.path + 'deleteAllNotifications', {},
                                                                    this.httpOptions);
    }

    public openSnackBar(message: string, action = ''): void {
        this.snackBar.open(message, action, {
          duration: 2000,
        });
    }

}
