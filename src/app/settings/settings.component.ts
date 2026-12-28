import { Component, OnInit, EventEmitter, ChangeDetectionStrategy } from '@angular/core';
import { HeaderAuthStatus, OIDCStatus, PostsService } from 'app/posts.services';
import { MatSnackBar } from '@angular/material/snack-bar';
import {DomSanitizer} from '@angular/platform-browser';
import { MatDialog } from '@angular/material/dialog';
import { ArgModifierDialogComponent } from 'app/dialogs/arg-modifier-dialog/arg-modifier-dialog.component';
import { CURRENT_VERSION } from 'app/consts';
import { CookiesUploaderDialogComponent } from 'app/dialogs/cookies-uploader-dialog/cookies-uploader-dialog.component';
import { openConfirmDialog } from 'app/dialogs/confirm-dialog/confirm-dialog.component';
import { moveItemInArray, CdkDragDrop, CdkDropList, CdkDrag, CdkDragHandle, CdkDragPlaceholder } from '@angular/cdk/drag-drop';
import { InputDialogComponent } from 'app/input-dialog/input-dialog.component';
import { EditCategoryDialogComponent } from 'app/dialogs/edit-category-dialog/edit-category-dialog.component';
import { ActivatedRoute, Router } from '@angular/router';
import { Category, DBInfoResponse } from 'api-types';
import { GenerateRssUrlComponent } from 'app/dialogs/generate-rss-url/generate-rss-url.component';
import { filter, take } from 'rxjs/operators';
import { WebhookTemplateDialogComponent, WebhookTemplateDialogResult } from 'app/dialogs/webhook-template-dialog/webhook-template-dialog.component';
import { FormsModule } from '@angular/forms';
import { MatSlideToggle } from '@angular/material/slide-toggle';
import { MatTooltip } from '@angular/material/tooltip';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { PickerComponent, PickerOption } from 'app/components/picker/picker.component';
import { UpdaterComponent } from '../updater/updater.component';
import { ModifyUsersComponent } from '../components/modify-users/modify-users.component';
import { LogsViewerComponent } from '../components/logs-viewer/logs-viewer.component';
import { AdminAPIKeyComponent } from './admin-api-key.component';
import { KeyValuePipe } from '@angular/common';
import { isoLangs } from '../dialogs/user-profile-dialog/locales_list';
import { configuredLibraryPageSize, LIBRARY_PAGE_SIZES, type LibraryPageSize } from '../utils/ux-defaults';

type CookiesTestResponse = {
  success: boolean;
  logs: string[];
};

type DownloaderVersionInfo = {
  downloader: string;
  version: string | null;
  binary_exists: boolean;
  loaded: boolean;
};

type VersionInfoWithDownloader = {
  downloader_info?: Record<string, DownloaderVersionInfo>;
};

// Keep in sync with YTDLP_UPDATE_CHANNELS in backend/youtube-dl.js.
const YTDLP_UPDATE_CHANNELS = ['stable', 'nightly', 'master'];

@Component({
    selector: 'app-settings',
    templateUrl: './settings.component.html',
    styleUrls: ['./settings.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [FormsModule, MatSlideToggle, MatTooltip, MatIcon, MatProgressSpinner, PickerComponent, CdkDropList, CdkDrag, CdkDragHandle, CdkDragPlaceholder, UpdaterComponent, ModifyUsersComponent, LogsViewerComponent, AdminAPIKeyComponent, KeyValuePipe]
})
export class SettingsComponent implements OnInit {
  initial_config = null;
  new_config = null
  loading_config = false;
  generated_bookmarklet_code = null;
  bookmarkletAudioOnly = false;

  db_info: DBInfoResponse = null;
  db_transferring = false;
  testing_connection_string = false;
  aiModels: string[] = [];
  aiModelsState: 'idle' | 'loading' | 'loaded' | 'failed' = 'idle';
  aiModelsError = '';
  private aiModelsRequest = 0;
  readonly aiModelLabel = $localize`Model`;
  whisperState: 'idle' | 'loading' | 'loaded' | 'failed' = 'idle';
  whisperName = '';
  whisperError = '';
  private whisperRequest = 0;
  testingCookies = false;
  cookiesTestComplete = false;
  cookiesTestSuccess: boolean = null;
  cookiesTestUrl = '';
  cookiesTestLogs: string[] = [];

  _settingsSame = true;

  latestGithubRelease = null;
  CURRENT_VERSION = CURRENT_VERSION
  downloaderInfo: Record<string, DownloaderVersionInfo> = {};
  addingDefaultCategories = false;

  // The key is what the route carries (/settings;tab=downloader), so it cannot change.
  readonly tabs: { key: string, label: string, icon: string }[] = [
    { key: 'main',          label: $localize`Main`,          icon: 'tune' },
    { key: 'downloader',    label: $localize`Downloader`,    icon: 'download' },
    { key: 'extra',         label: $localize`Extra`,         icon: 'extension' },
    { key: 'database',      label: $localize`Database`,      icon: 'storage' },
    { key: 'notifications', label: $localize`Notifications`, icon: 'notifications' },
    { key: 'advanced',      label: $localize`Advanced`,      icon: 'build' },
    { key: 'users',         label: $localize`Users`,         icon: 'group' },
    { key: 'logs',          label: $localize`Logs`,          icon: 'receipt_long' }
  ];
  tab = 'main';

  usersTabDisabledTooltip = $localize`You must enable multi-user mode to access this tab.`;

  // What the backend answered about OIDC, which is the only way to tell whether the settings
  // it was given actually work.
  oidcStatus: OIDCStatus = null;
  // What the backend answered about header sign-in, including the header this page's own request
  // carried. Stays null for anybody but an administrator, who is all the backend will answer.
  headerAuthStatus: HeaderAuthStatus = null;
  headerAuthStatusUnavailable = false;

  readonly themeOptions: PickerOption[] = [
    { value: 'default', label: $localize`Default` },
    { value: 'dark', label: $localize`Dark` }
  ];

  readonly transcodingOptions: PickerOption[] = [
    { value: false, label: $localize`None` },
    { value: 'amf', label: 'AMD AMF' },
    { value: 'nvenc', label: 'Nvidia NVENC' },
    { value: 'qsv', label: 'Intel Quicksync (QSV)' },
    { value: 'vaapi', label: 'Video Acceleration API (VAAPI)' }
  ];

  // Values are what the backend's codecs.js calls each codec.
  readonly preferredCodecOptions: PickerOption[] = [
    { value: '', label: $localize`No preference` },
    { value: 'h264', label: 'H.264' },
    { value: 'hevc', label: 'HEVC (H.265)' },
    { value: 'av1', label: 'AV1' },
    { value: 'vp9', label: 'VP9' }
  ];

  // Labels show a real date rather than the pattern: "09/20/2026" is unambiguous where
  // "mm/dd/yyyy" still has to be decoded by the person reading it.
  readonly dateFormatOptions: PickerOption[] = [
    { value: '', label: $localize`Match my language` },
    { value: 'mm/dd/yyyy', label: '09/20/2026' },
    { value: 'dd/mm/yyyy', label: '20/09/2026' },
    { value: 'yyyy-mm-dd', label: '2026-09-20' }
  ];

  readonly libraryPageSizeOptions: PickerOption<LibraryPageSize>[] = LIBRARY_PAGE_SIZES.map(page_size => ({
    value: page_size, label: page_size === 'auto' ? $localize`Auto` : `${page_size}`
  }));

  languageOptions: PickerOption[] = this.toLanguageOptions([]);

  readonly remoteDbTypeOptions: PickerOption[] = [
    { value: '', label: $localize`Automatic` },
    { value: 'postgres', label: 'PostgreSQL' },
    { value: 'mongo', label: 'MongoDB' }
  ];

  readonly dbMigrateOptions: PickerOption[] = [
    { value: '', label: $localize`Disabled` },
    { value: 'postgres', label: $localize`MongoDB to PostgreSQL on startup` },
    { value: 'mongo', label: $localize`PostgreSQL to MongoDB on startup` }
  ];

  readonly downloadingAgentOptions: PickerOption[] = ['aria2c', 'avconv', 'axel', 'curl', 'ffmpeg', 'httpie', 'wget']
    .map(agent => ({ value: agent, label: agent }));

  readonly loggerLevelOptions: PickerOption[] = [
    { value: 'debug', label: 'Debug' },
    { value: 'verbose', label: 'Verbose' },
    { value: 'info', label: 'Info' },
    { value: 'warn', label: 'Warn' },
    { value: 'error', label: 'Error' }
  ];

  readonly jwtExpirationOptions: PickerOption[] = [
    { value: 3600, label: $localize`1 Hour` },
    { value: 86400, label: $localize`1 Day` },
    { value: 604800, label: $localize`1 Week` },
    { value: 2592000, label: $localize`1 Month` },
    { value: 31536000, label: $localize`1 Year` }
  ];

  readonly authMethodOptions: PickerOption[] = [
    { value: 'internal', label: $localize`Internal` },
    { value: 'ldap', label: $localize`LDAP` }
  ];

  readonly oidcAuthMethodOptions: PickerOption[] = [
    { value: 'oidc', label: $localize`OIDC / SSO` }
  ];

  readonly headerAuthMethodOptions: PickerOption[] = [
    { value: 'header', label: $localize`Reverse proxy header` }
  ];

  // The three kinds a notification can be, as chips rather than a multiple select.
  readonly notificationTypes: { key: string, label: string }[] = [
    { key: 'download_complete', label: $localize`Download complete` },
    { key: 'download_error', label: $localize`Download error` },
    { key: 'task_finished', label: $localize`Task finished` }
  ];

  readonly themeLabel = $localize`Theme`;
  readonly transcodingLabel = $localize`Hardware acceleration`;
  readonly preferredCodecLabel = $localize`Preferred codec`;
  readonly dateFormatLabel = $localize`Date format`;
  readonly libraryPageSizeLabel = $localize`Library page size`;
  readonly remoteDbTypeLabel = $localize`Remote database`;
  readonly dbMigrateLabel = $localize`Migration`;
  readonly downloaderLabel = $localize`Downloader`;
  readonly downloadingAgentLabel = $localize`Download agent`;
  readonly loggerLevelLabel = $localize`Log level`;
  readonly jwtExpirationLabel = $localize`Login expires`;
  readonly authMethodLabel = $localize`Auth method`;

  // Names for the controls whose label is the row they sit in rather than their own element.
  readonly argsLabel = $localize`Global custom args`;
  readonly notificationTypesLabel = $localize`Allowed notification types`;
  readonly webhookLabel = $localize`Webhook URL`;
  readonly discordLabel = $localize`Discord Webhook URL`;
  readonly slackLabel = $localize`Slack Webhook URL`;
  readonly postgresLabel = $localize`PostgreSQL Connection String`;
  readonly mongoLabel = $localize`MongoDB Connection String`;
  readonly redisLabel = $localize`Redis Connection String`;
  readonly cookiesTestUrlLabel = $localize`Test URL`;

  // English is in the code rather than a catalog, so the list of catalogs leaves it out.
  private toLanguageOptions(catalogs: string[]): PickerOption[] {
    return ['en', 'en-GB', ...catalogs].map(language => ({
      value: language, label: isoLangs[language]?.nativeName || language
    }));
  }

  // An environment variable saves the size as text, which the picker would match to nothing.
  get libraryPageSize(): LibraryPageSize {
    return configuredLibraryPageSize(this.new_config);
  }

  get settingsAreTheSame(): boolean {
    this._settingsSame = this.settingsSame()
    return this._settingsSame;
  }

  set settingsAreTheSame(val: boolean) {
    this._settingsSame = val;
  }

  get transcodingWarning(): string {
    const status = this.postsService.transcodingStatus;
    if (!status || !status.mode || !status.checked || status.available !== false) return null;
    const warning = $localize`The hardware acceleration flight test failed for ${status.label}:mode:. Video processing will fall back to software encoding.`;
    return status.error ? `${warning} (${status.error})` : warning;
  }

  get transcodingTestPending(): boolean {
    const status = this.postsService.transcodingStatus;
    return !!(status && status.mode && !status.checked);
  }

  /*************************************************
   * Single sign-on, shown but never edited here: it
   * is set with the ytdl_oidc_* environment
   * variables, and the settings page saves the whole
   * config document, so an editable copy of it would
   * be one more thing that can overwrite what the
   * environment put there.
   *
   * Read from the saved config rather than the
   * pending one for the same reason: this describes
   * the server as it is running, not an edit.
   ************************************************/
  get oidcSettings(): Record<string, unknown> {
    const oidc = this.postsService.config?.['Users']?.['oidc'];
    return oidc && oidc['enabled'] ? oidc : null;
  }

  // The three the backend treats as secrets. An admin is handed them in full -- they are
  // still credentials, so the page says whether each one is there and nothing more.
  get oidcSecrets(): { label: string, configured: boolean }[] {
    const oidc = this.oidcSettings;
    if (!oidc) return [];
    return [
      { label: $localize`Issuer URL`, configured: !!this.oidcText(oidc['issuer_url']) },
      { label: $localize`Client ID`, configured: !!this.oidcText(oidc['client_id']) },
      { label: $localize`Client secret`, configured: !!this.oidcText(oidc['client_secret']) }
    ];
  }

  // Everything else, carrying the same fallback the backend applies to a blank value, so the
  // page says what is in force rather than what happens to be written down.
  get oidcDetails(): { label: string, value: string, hint?: string }[] {
    const oidc = this.oidcSettings;
    if (!oidc) return [];
    const unset = $localize`Not set`;
    return [
      { label: $localize`Redirect URI`, value: this.oidcText(oidc['redirect_uri']) || unset },
      { label: $localize`Scope`, value: this.oidcText(oidc['scope']) || 'openid profile email' },
      { label: $localize`Register users on first sign-in`, value: oidc['auto_register'] === false ? $localize`No` : $localize`Yes`,
        hint: $localize`Creates app accounts for accepted SSO identities. Existing matching accounts can still sign in when this is off.` },
      { label: $localize`Username claim`, value: this.oidcText(oidc['username_claim']) || 'preferred_username' },
      { label: $localize`Display name claim`, value: this.oidcText(oidc['display_name_claim']) || 'preferred_username' },
      { label: $localize`Admin claim`, value: `${this.oidcText(oidc['admin_claim']) || 'groups'} = ${this.oidcText(oidc['admin_value']) || 'admin'}` },
      { label: $localize`Group claim`, value: this.oidcText(oidc['group_claim']) || 'groups' },
      { label: $localize`Allowed groups`, value: this.oidcText(oidc['allowed_groups']) || $localize`Any group` }
    ];
  }

  private oidcText(value: unknown): string {
    return String(value ?? '').trim();
  }

  /*************************************************
   * Header sign-in, shown the way single sign-on is
   * and for the same reasons: it is set in the
   * environment, and only described here.
   *
   * Apart from whether it is on, everything comes
   * from the backend's status answer rather than the
   * config, because only the backend can say which
   * header arrived with this page's own request.
   ************************************************/
  get headerAuthEnabled(): boolean {
    return !!this.postsService.config?.['Users']?.['header_auth']?.['enabled'];
  }

  get headerAuthRequestState(): 'received' | 'untrusted' | 'missing' | 'repeated' | null {
    const request = this.headerAuthStatus?.request;
    if (!request) return null;
    if (!request.trusted) return 'untrusted';
    if (!request.values.some(value => value !== '')) return 'missing';
    return request.values.length > 1 || (request.group_values ?? []).length > 1 ? 'repeated' : 'received';
  }

  get headerAuthDetails(): { label: string, value: string, hint?: string }[] {
    const status = this.headerAuthStatus;
    if (!status?.enabled) return [];
    const values = status.request?.values ?? [];
    const group_values = status.request?.group_values ?? [];
    return [
      { label: $localize`Header`, value: status.user_header },
      { label: $localize`Value on this request`, value: values.length ? values.join(', ') : $localize`Not sent` },
      { label: $localize`Groups header`, value: status.groups_header || $localize`Not set`,
        hint: status.groups_header ? undefined : $localize`Groups are not read until this names the header your proxy sets, so nobody is an administrator.` },
      ...(status.groups_header ? [{ label: $localize`Groups on this request`,
        value: group_values.filter(value => value !== '').join(', ') || (group_values.length ? $localize`None` : $localize`Not sent`) }] : []),
      { label: $localize`Request came from`, value: status.request?.peer || $localize`Unknown` },
      { label: $localize`Trusted proxies`, value: (status.trusted_proxies ?? []).join(', ') },
      { label: $localize`Register users on first sign-in`, value: status.auto_register === false ? $localize`No` : $localize`Yes`,
        hint: $localize`Creates an account for a name the proxy sends that has none yet. Existing accounts can still sign in when this is off.` },
      { label: $localize`Administrator group`, value: status.admin_group,
        hint: $localize`Applied at every sign-in: members of this group become administrators, and everyone else an ordinary user.` },
      { label: $localize`Allowed groups`, value: (status.allowed_groups ?? []).join(', ') || $localize`Anyone`,
        hint: $localize`Only members of one of these groups can sign in. With none listed, anyone the proxy signs in can.` }
    ];
  }

  get headerAuthNote(): string | null {
    const status = this.headerAuthStatus;
    switch (this.headerAuthRequestState) {
      case 'untrusted':
        return $localize`This page reached the server from ${status.request.peer || 'an unknown address'}:address:, which is not a trusted proxy, so the header is ignored.`;
      case 'missing':
        return $localize`The proxy did not send ${status.user_header}:header:, so it signed nobody in.`;
      case 'repeated': {
        const header = status.request.values.length > 1 ? status.user_header : status.groups_header;
        return $localize`${header}:header: arrived more than once. The proxy has to replace it, not add to one the browser sent.`;
      }
      default:
        return null;
    }
  }

  getHeaderAuthStatus(): void {
    if (!this.headerAuthEnabled) return;
    this.postsService.getHeaderAuthStatus().subscribe(res => {
      this.headerAuthStatus = res;
      this.headerAuthStatusUnavailable = false;
    }, () => {
      this.headerAuthStatus = null;
      this.headerAuthStatusUnavailable = true;
    });
  }

  /*************************************************
   * Server settings that come from the environment
   * rather than this page, shown so they can be
   * checked. Each one only appears once it is set.
   ************************************************/
  get serverEnvironment(): { label: string, variable: string, value: string }[] {
    const host = this.postsService.config?.['Host'] ?? {};
    return [
      { label: $localize`Trusted proxies`, variable: 'ytdl_trust_proxy', value: this.oidcText(this.postsService.serverRuntime?.trust_proxy) },
      { label: $localize`Reverse proxy whitelist`, variable: 'ytdl_reverse_proxy_whitelist', value: this.oidcText(host['reverse_proxy_whitelist']) },
      { label: $localize`SSL certificate`, variable: 'ytdl_ssl_cert_path', value: this.oidcText(host['ssl_cert_path']) },
      { label: $localize`SSL key`, variable: 'ytdl_ssl_key_path', value: this.oidcText(host['ssl_key_path']) }
    ].filter(row => row.value !== '');
  }

  // The log level an environment variable holds the server at. The saved one has no effect while
  // it is set, so the picker shows this instead, without changing what is saved.
  get logLevelOverride(): { level: string, variable: string } | null {
    return this.postsService.serverRuntime?.log_level ?? null;
  }

  /** Who the server runs as, and so who owns what it writes. Always shown, default or not. */
  get runtimePermissions(): { label: string, variable: string, value: string }[] {
    const runtime = this.postsService.serverRuntime;
    const unknown = $localize`Unknown`;
    const id = (value: number | null | undefined) => {
      if (typeof value !== 'number') return unknown;
      return value === 0 ? $localize`0 (root)` : String(value);
    };
    return [
      { label: $localize`User ID`, variable: 'ytdl_uid', value: id(runtime?.uid) },
      { label: $localize`Group ID`, variable: 'ytdl_gid', value: id(runtime?.gid) },
      // Octal and four digits, the way the umask command prints it.
      { label: $localize`File creation mask`, variable: 'ytdl_umask',
        value: typeof runtime?.umask === 'number' ? runtime.umask.toString(8).padStart(4, '0') : unknown }
    ];
  }

  getOIDCStatus(): void {
    if (!this.oidcSettings) return;
    this.postsService.getOIDCStatus().subscribe(res => {
      this.oidcStatus = res;
    }, () => {
      this.oidcStatus = null;
    });
  }

  constructor(public postsService: PostsService, private snackBar: MatSnackBar, private sanitizer: DomSanitizer,
    private dialog: MatDialog, private router: Router, private route: ActivatedRoute) { }

  ngOnInit(): void {
    if (this.postsService.initialized) {
      this.getConfig();
      this.getDBInfo();
      this.getDownloaderInfo();
      this.getOIDCStatus();
      this.getHeaderAuthStatus();
    } else {
      this.postsService.service_initialized
        .pipe(filter(Boolean), take(1))
        .subscribe(() => {
          this.getConfig();
          this.getDBInfo();
          this.getDownloaderInfo();
          this.getOIDCStatus();
          this.getHeaderAuthStatus();
        });
    }

    this.generated_bookmarklet_code = this.sanitizer.bypassSecurityTrustUrl(this.generateBookmarkletCode());

    this.getLatestGithubRelease();

    this.postsService.getSupportedLocales().subscribe({
      next: res => this.languageOptions = this.toLanguageOptions(res?.['supported_locales'] ?? []),
      error: err => console.error('Failed to retrieve the list of languages.', err)
    });

    // Followed rather than read once, so a link to a tab works while the page is already open,
    // and so do the back and forward buttons.
    this.route.paramMap.subscribe(params => {
      const tab = params.get('tab');
      this.tab = this.tabs.some(candidate => candidate.key === tab) ? tab : 'main';
    });
  }

  getConfig(): void {
    this.initial_config = JSON.parse(JSON.stringify(this.postsService.config));
    const ai = this.initial_config.Advanced.ai ??= {};
    ai.enabled ??= false;
    ai.base_url ??= '';
    ai.model ??= '';
    ai.api_key ??= '';
    ai.vision ??= false;
    ai.audio ??= false;
    ai.whisper_url ??= '';
    // A config written before Discover existed has no section for it until it is next saved.
    const discover = this.initial_config.Discover ??= {};
    discover.enabled ??= false;
    discover.region ??= '';
    discover.live ??= false;
    this.new_config = JSON.parse(JSON.stringify(this.initial_config));
    this.findAIModels();
    this.checkWhisper();
  }

  getDownloaderInfo(): void {
    this.postsService.getVersionInfo().subscribe(res => {
      const versionInfo = res as VersionInfoWithDownloader;
      this.downloaderInfo = versionInfo.downloader_info || {};
    });
  }

  // yt-dlp's update channel is folded into the downloader select rather than living in its
  // own control, so the option encodes both as 'yt-dlp@<channel>' ('yt-dlp' means stable).
  get selectedDownloader(): string {
    const fork = this.new_config?.['Advanced']?.['default_downloader'] ?? 'yt-dlp';
    if (fork !== 'yt-dlp') return fork;

    const stored_channel = this.new_config?.['Advanced']?.['ytdlp_update_channel'];
    const channel = this.normalizeYtdlpChannel(stored_channel);
    // An unrecognized channel matches no option, so the select renders empty rather than
    // claiming stable -- the backend skips updating entirely in that state, it does not
    // fall back. Picking any option repairs the stored value.
    if (channel === null) return `yt-dlp@${String(stored_channel).trim()}`;
    return channel === 'stable' ? 'yt-dlp' : `yt-dlp@${channel}`;
  }

  set selectedDownloader(value: string) {
    const [fork, channel] = (value ?? '').split('@');
    this.new_config['Advanced']['default_downloader'] = fork;
    // Leave the stored channel alone for the other forks; it only applies to yt-dlp.
    if (fork === 'yt-dlp') this.new_config['Advanced']['ytdlp_update_channel'] = channel || 'stable';
  }

  // Mirrors getYtDlpUpdateChannel in backend/youtube-dl.js: blank means stable, values are
  // trimmed and lowercased (env vars such as 'NIGHTLY' are valid), anything else is null.
  private normalizeYtdlpChannel(channel: string): string | null {
    const normalized = (channel ?? '').trim().toLowerCase();
    if (!normalized) return 'stable';
    return YTDLP_UPDATE_CHANNELS.includes(normalized) ? normalized : null;
  }

  getDownloaderLabel(downloader: string, channel?: string): string {
    const details = this.downloaderInfo[downloader];
    const version = details?.loaded && details.version ? details.version : null;
    if (!channel) return version ? `${downloader} (${version})` : downloader;

    // The reported version describes whichever binary is currently installed, so only
    // annotate the channel that is actually in use. Compare against the saved config,
    // not the pending one, or the version appears to follow an unsaved selection.
    const installed_channel = this.normalizeYtdlpChannel(this.initial_config?.['Advanced']?.['ytdlp_update_channel']);
    return version && installed_channel === channel
      ? `${downloader} ${channel} (${version})`
      : `${downloader} ${channel}`;
  }

  // Built each time it is read, because the version each label carries arrives separately.
  get downloaderOptions(): PickerOption[] {
    return [
      { value: 'youtube-dl', label: this.getDownloaderLabel('youtube-dl') },
      { value: 'yt-dlp', label: this.getDownloaderLabel('yt-dlp', 'stable') },
      { value: 'yt-dlp@nightly', label: this.getDownloaderLabel('yt-dlp', 'nightly') },
      { value: 'yt-dlp@master', label: this.getDownloaderLabel('yt-dlp', 'master') }
    ];
  }

  notificationTypeEnabled(type: string): boolean {
    const allowed = this.new_config?.['Extra']?.['allowed_notification_types'];
    return Array.isArray(allowed) && allowed.includes(type);
  }

  toggleNotificationType(type: string): void {
    const allowed = this.new_config['Extra']['allowed_notification_types'];
    const current: string[] = Array.isArray(allowed) ? allowed : [];
    this.new_config['Extra']['allowed_notification_types'] = this.notificationTypeEnabled(type)
      ? current.filter(entry => entry !== type)
      : [...current, type];
  }

  /** Whether the kinds of notification to send can still be chosen. */
  get notificationTypesLocked(): boolean {
    return !this.new_config?.['Extra']?.['enable_notifications'] || !!this.new_config?.['Extra']?.['enable_all_notifications'];
  }

  // Leaves in the field what the server will read there: 1 to 10, or 7 for a field left empty.
  tidyTrickplayQuality(): void {
    const extra = this.new_config['Extra'];
    const typed = extra['trickplay_quality'];
    extra['trickplay_quality'] = typeof typed === 'number' ? Math.min(Math.max(Math.round(typed), 1), 10) : 7;
  }

  settingsSame(): boolean {
    return JSON.stringify(this.new_config) === JSON.stringify(this.initial_config);
  }

  get aiModelOptions(): PickerOption[] {
    const models = [...this.aiModels];
    // The saved model stays selectable while the server cannot be asked, so it is not lost.
    const chosen = this.new_config?.Advanced?.ai?.model;
    if (chosen && !models.includes(chosen)) models.unshift(chosen);
    // A model router's IDs can share a long prefix, such as my-llamacpp/bartowski/, which
    // would cut off the part that tells them apart. Each is labeled by its last segment,
    // unless another model's ends the same way.
    const name = (model: string) => model.slice(model.lastIndexOf('/') + 1) || model;
    const named = new Map<string, number>();
    for (const model of models) named.set(name(model), (named.get(name(model)) ?? 0) + 1);
    return models.map(model => ({value: model, label: named.get(name(model)) === 1 ? name(model) : model}));
  }

  get aiModelMissing(): boolean {
    const chosen = this.new_config?.Advanced?.ai?.model;
    return this.aiModelsState === 'loaded' && !!chosen && !this.aiModels.includes(chosen);
  }

  // The URL or key in the form is not the saved one. The server is only ever asked about what
  // is saved, so it has to be connected to first.
  get aiServerChanged(): boolean {
    const ai = this.new_config?.Advanced?.ai;
    const saved = this.initial_config?.Advanced?.ai;
    return !!ai && ((ai.base_url ?? '') !== (saved?.base_url ?? '') || (ai.api_key ?? '') !== (saved?.api_key ?? ''));
  }

  // Models listed for another URL or key would be the wrong ones to choose from. Typed back to
  // what is saved, the saved server's are listed again.
  aiServerEdited(): void {
    if (!this.aiServerChanged) return this.findAIModels();
    this.aiModelsRequest++;
    this.aiModels = [];
    this.aiModelsState = 'idle';
  }

  // Asks the saved server which models it runs.
  findAIModels(): void {
    const ai = this.new_config?.Advanced?.ai;
    const request = ++this.aiModelsRequest;
    if (!ai?.enabled || !ai.base_url?.trim() || this.aiServerChanged) {
      this.aiModels = [];
      this.aiModelsState = 'idle';
      return;
    }
    this.aiModelsState = 'loading';
    this.postsService.getAIModels().subscribe({
      next: res => {
        if (request !== this.aiModelsRequest) return;
        this.aiModels = res?.models ?? [];
        this.aiModelsState = 'loaded';
        if (!ai.model && this.aiModels.length === 1) ai.model = this.aiModels[0];
      },
      // The HTTP interceptor hands on the server's error message as a string.
      error: (message: unknown) => this.aiModelsFailed(request, message)
    });
  }

  // Saves the URL and key in the form, and only those, then lists that server's models.
  connectAIServer(): void {
    const ai = this.new_config?.Advanced?.ai;
    if (!ai?.base_url?.trim() || !this.aiServerChanged || this.aiModelsState === 'loading') return;
    const request = ++this.aiModelsRequest;
    const server = {base_url: ai.base_url.trim(), api_key: ai.api_key ?? ''};
    this.aiModelsState = 'loading';
    this.postsService.setAIServer(server.base_url, server.api_key).subscribe({
      next: () => {
        if (request !== this.aiModelsRequest) return;
        // Saved now, so neither the save bar nor Cancel should treat them as unsaved.
        ai.base_url = server.base_url;
        Object.assign(this.initial_config.Advanced.ai, server);
        if (this.postsService.config?.Advanced?.ai) Object.assign(this.postsService.config.Advanced.ai, server);
        this.findAIModels();
      },
      error: (message: unknown) => this.aiModelsFailed(request, message)
    });
  }

  // The Whisper address in the form is not the saved one, which is the only one ever asked.
  get whisperChanged(): boolean {
    return (this.new_config?.Advanced?.ai?.whisper_url ?? '').trim() !== (this.initial_config?.Advanced?.ai?.whisper_url ?? '').trim();
  }

  // Asks the saved Whisper server what it runs, which shows it is reachable and the right one.
  checkWhisper(): void {
    const request = ++this.whisperRequest;
    if (!this.new_config?.Advanced?.ai?.enabled || !this.initial_config?.Advanced?.ai?.whisper_url?.trim()) {
      this.whisperState = 'idle';
      return;
    }
    this.whisperState = 'loading';
    this.postsService.getWhisperInfo().subscribe({
      next: res => {
        if (request !== this.whisperRequest) return;
        this.whisperName = res?.name ?? '';
        this.whisperState = 'loaded';
      },
      // The HTTP interceptor hands on the server's error message as a string.
      error: (message: unknown) => {
        if (request !== this.whisperRequest) return;
        this.whisperState = 'failed';
        this.whisperError = typeof message === 'string' && message ? message : $localize`Could not reach the AI server.`;
      }
    });
  }

  private aiModelsFailed(request: number, message: unknown): void {
    if (request !== this.aiModelsRequest) return;
    this.aiModels = [];
    this.aiModelsState = 'failed';
    this.aiModelsError = typeof message === 'string' && message ? message : $localize`Could not reach the AI server.`;
  }

  saveSettings(): void {
    const settingsToSave = {'YtdlMaterial': this.new_config};
    this.postsService.setConfig(settingsToSave).subscribe(res => {
      if (res['success']) {
        if (!this.initial_config['Advanced']['multi_user_mode'] && this.new_config['Advanced']['multi_user_mode']) {
          // multi user mode was enabled, let's check if default admin account exists
          this.postsService.checkAdminCreationStatus(true);
        }
        const whisper = (config: any) => [config?.Advanced?.ai?.enabled, config?.Advanced?.ai?.whisper_url];
        const whisperSaved = JSON.stringify(whisper(this.initial_config)) !== JSON.stringify(whisper(this.new_config));
        // sets new config as old config
        this.initial_config = JSON.parse(JSON.stringify(this.new_config));
        if (whisperSaved) this.checkWhisper();
        this.postsService.reload_config.next(true);
      }
    }, (message: unknown) => {
      // The HTTP interceptor hands on the server's error message as a string.
      this.postsService.openSnackBar(typeof message === 'string' && message ? message : $localize`Could not save settings.`);
      console.error('Failed to save config!');
    })
  }

  cancelSettings(): void {
    this.new_config = JSON.parse(JSON.stringify(this.initial_config));
  }

  selectTab(tab: string): void {
    if (tab === this.tab || this.tabDisabled(tab)) return;
    this.tab = tab;
    this.router.navigate(['/settings', {tab: tab}]);
  }

  /** Users only exist in multi-user mode, so its tab is not worth opening without it. */
  tabDisabled(tab: string): boolean {
    return tab === 'users' && !this.postsService.config?.Advanced?.multi_user_mode;
  }

  dropCategory(event: CdkDragDrop<string[]>): void {
    moveItemInArray(this.postsService.categories, event.previousIndex, event.currentIndex);
    this.postsService.updateCategories(this.postsService.categories).subscribe(res => {

    }, () => {
      this.postsService.openSnackBar($localize`Failed to update categories!`);
    });
  }

  openAddCategoryDialog(): void {
    const done = new EventEmitter<boolean>();
    const dialogRef = this.dialog.open(InputDialogComponent, {
      panelClass: 'kit-dialog-panel',
      width: '400px',
      maxWidth: 'calc(100vw - 32px)',
      autoFocus: 'dialog',
      data: {
        inputTitle: 'Name the category',
        inputPlaceholder: 'Name',
        submitText: 'Add',
        doneEmitter: done
      }
    });

    done.subscribe(name => {

      // Eventually do additional checks on name
      if (name) {
        this.postsService.createCategory(name).subscribe(res => {
          if (res['success']) {
            this.postsService.reloadCategories();
            dialogRef.close();
            const new_category = res['new_category'];
            this.openEditCategoryDialog(new_category);
          }
        });
      }
    });
  }

  addDefaultCategories(): void {
    this.addingDefaultCategories = true;
    this.postsService.createDefaultCategories().subscribe(res => {
      this.addingDefaultCategories = false;
      if (res['success']) {
        this.postsService.categories = res['categories'];
        this.postsService.categories_changed.next(true);
        this.postsService.openSnackBar($localize`Default categories added!`);
      } else {
        this.postsService.openSnackBar(res['error'] || $localize`Failed to add default categories!`);
        this.postsService.reloadCategories();
      }
    }, err => {
      this.addingDefaultCategories = false;
      this.postsService.openSnackBar($localize`Failed to add default categories!`);
      console.error(err);
    });
  }

  deleteCategory(category: Category): void {
    const dialogRef = openConfirmDialog(this.dialog, {
      dialogTitle: $localize`Delete category`,
      dialogText: $localize`Would you like to delete ${category['name']}:category name:?`,
      submitText: $localize`Delete`,
      warnSubmitColor: true
    });
    dialogRef.afterClosed().subscribe(confirmed => {
      if (confirmed) {
        this.postsService.deleteCategory(category['uid']).subscribe(res => {
          if (res['success']) {
            this.postsService.openSnackBar($localize`Successfully deleted ${category['name']}:category name:!`);
            this.postsService.reloadCategories();
          }
        }, () => {
          this.postsService.openSnackBar($localize`Failed to delete ${category['name']}:category name:!`);
        });
      }
    });
  }

  openEditCategoryDialog(category: Category): void {
    this.dialog.open(EditCategoryDialogComponent, {
      panelClass: 'kit-dialog-panel',
      width: '580px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog',
      data: {
        category: category
      }
    });
  }

  generateBookmarklet(): void {
    this.bookmarksite('ytdl-material', this.generated_bookmarklet_code);
  }

  generateBookmarkletCode(): string {
    const homePageWithArgsURL = new URL('./', document.baseURI).href + '?url=';
    const audioOnly = this.bookmarkletAudioOnly;
    // tslint:disable-next-line: max-line-length
    const bookmarkletCode = `javascript:(function()%7Bwindow.open('${homePageWithArgsURL}' + encodeURIComponent(window.location) + '&audioOnly=${audioOnly}')%7D)()`;
    return bookmarkletCode;
  }

  bookmarkletAudioOnlyChanged(audio_only: boolean): void {
    this.bookmarkletAudioOnly = audio_only;
    this.generated_bookmarklet_code = this.sanitizer.bypassSecurityTrustUrl(this.generateBookmarkletCode());
  }

  // not currently functioning on most platforms. hence not in use
  bookmarksite(title: string, url: string): void {
    // Internet Explorer
    if (document.all) {
        window['external']['AddFavorite'](url, title);
    } else if (window['chrome']) {
        // Google Chrome
       this.postsService.openSnackBar($localize`Chrome users must drag the 'Alternate URL' link to your bookmarks.`);
    } else if (window['sidebar']) {
        // Firefox
        window['sidebar'].addPanel(title, url, '');
    } else if (window['opera'] && window.print) {
        // Opera
       const elem = document.createElement('a');
       elem.setAttribute('href', url);
       elem.setAttribute('title', title);
       elem.setAttribute('rel', 'sidebar');
       elem.click();
    }
 }

 openArgsModifierDialog(): void {
   const dialogRef = this.dialog.open(ArgModifierDialogComponent, {
     panelClass: 'kit-dialog-panel',
     width: '640px',
     maxWidth: 'calc(100vw - 32px)',
     maxHeight: 'calc(100dvh - 32px)',
     autoFocus: 'dialog',
     data: {
      initial_args: this.new_config['Downloader']['custom_args']
     }
   });
   dialogRef.afterClosed().subscribe(new_args => {
    if (new_args !== null && new_args !== undefined) {
      this.new_config['Downloader']['custom_args'] = new_args;
    }
   });
 }

 getLatestGithubRelease(): void {
    this.postsService.getLatestGithubRelease().subscribe(res => {
      this.latestGithubRelease = res;
    });
  }

  openCookiesUploaderDialog(): void {
    this.dialog.open(CookiesUploaderDialogComponent, {
      panelClass: 'kit-dialog-panel',
      width: '560px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });
  }

  openWebhookTemplateDialog(): void {
    const dialogRef = this.dialog.open(WebhookTemplateDialogComponent, {
      panelClass: 'kit-dialog-panel',
      width: '600px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog',
      data: {
        customEnabled: !!this.new_config['API']['use_custom_webhook_template'],
        titleTemplate: this.new_config['API']['custom_webhook_title_template'],
        bodyTemplate: this.new_config['API']['custom_webhook_body_template']
      }
    });

    dialogRef.afterClosed().subscribe((res: WebhookTemplateDialogResult | null) => {
      if (!res) return;
      this.new_config['API']['use_custom_webhook_template'] = !!res.customEnabled;
      this.new_config['API']['custom_webhook_title_template'] = typeof res.titleTemplate === 'string' ? res.titleTemplate : '';
      this.new_config['API']['custom_webhook_body_template'] = typeof res.bodyTemplate === 'string' ? res.bodyTemplate : '';
    });
  }

  killAllDownloads(): void {
    const done = new EventEmitter<boolean>();
    const dialogRef = openConfirmDialog(this.dialog, {
      dialogTitle: 'Kill downloads',
      dialogText: 'Are you sure you want to kill all downloads? Any subscription and non-subscription downloads will end immediately, though this operation may take a minute or so to complete.',
      submitText: 'Kill all downloads',
      doneEmitter: done,
      warnSubmitColor: true
    });
    done.subscribe(confirmed => {
      if (confirmed) {
        this.postsService.killAllDownloads().subscribe(res => {
          if (res['success']) {
            dialogRef.close();
            this.postsService.openSnackBar($localize`Successfully killed all downloads!`);
          } else {
            dialogRef.close();
            this.postsService.openSnackBar($localize`Failed to kill all downloads! Check logs for details.`);
          }
        }, () => {
          dialogRef.close();
          this.postsService.openSnackBar($localize`Failed to kill all downloads! Check logs for details.`);
        });
      }
    });
  }

  deleteOrphanFiles(): void {
    const done = new EventEmitter<boolean>();
    const dialogRef = openConfirmDialog(this.dialog, {
      dialogTitle: 'Delete orphan videos',
      dialogText: 'Are you sure you want to delete all orphan videos? These are videos that exist in your download directories but are not tracked in the database. This cannot be undone.',
      submitText: 'Delete orphans',
      doneEmitter: done,
      warnSubmitColor: true
    });
    done.subscribe(confirmed => {
      if (confirmed) {
        this.postsService.deleteOrphanFiles().subscribe(res => {
          dialogRef.close();
          this.postsService.openSnackBar($localize`Deleted ${res.deleted_count} orphan(s)${res.failed_count ? ', ' + res.failed_count + ' failed' : ''}.`);
        }, () => {
          dialogRef.close();
          this.postsService.openSnackBar($localize`Failed to delete orphan videos! Check logs for details.`);
        });
      }
    });
  }

  restartServer(): void {
    this.postsService.restartServer().subscribe(() => {
      this.postsService.openSnackBar($localize`Restarting!`);
    }, () => {
      this.postsService.openSnackBar($localize`Failed to restart the server.`);
    });
  }

  getDBInfo(): void {
    this.postsService.getDBInfo().subscribe(res => {
      this.db_info = res;
    });
  }

  transferDB(): void {
    const dialogRef = openConfirmDialog(this.dialog, {
      dialogTitle: 'Transfer DB',
      dialogText: `Are you sure you want to transfer the DB?`,
      submitText: 'Transfer',
    });
    dialogRef.afterClosed().subscribe(confirmed => {
      if (confirmed) {
        this._transferDB();
      }
    });
  }

  _transferDB(): void {
    this.db_transferring = true;
    this.postsService.transferDB(this.db_info['using_local_db']).subscribe(res => {
      this.db_transferring = false;
      const success = res['success'];
      if (success) {
        this.postsService.openSnackBar($localize`Successfully transfered DB! Reloading info...`);
        this.getDBInfo();
      } else {
        this.postsService.openSnackBar($localize`Failed to transfer DB -- transfer was aborted. Error: ` + res['error']);
      }
    }, err => {
      this.db_transferring = false;
      this.postsService.openSnackBar($localize`Failed to transfer DB -- API call failed. See browser logs for details.`);
      console.error(err);
    });
  }

  testConnectionString(connection_string: string): void {
    this.testing_connection_string = true;
    this.postsService.testConnectionString(connection_string).subscribe(res => {
      this.testing_connection_string = false;
      if (res['success']) {
        this.postsService.openSnackBar($localize`Connection successful!`);
      } else {
        this.postsService.openSnackBar($localize`Connection failed! Error: ` + res['error']);
      }
    }, () => {
      this.testing_connection_string = false;
      this.postsService.openSnackBar($localize`Connection failed! Error: Server error. See logs for more info.`);
    });
  }

  runCookiesTest(): void {
    const testUrl = this.cookiesTestUrl ? this.cookiesTestUrl.trim() : '';
    if (!testUrl) {
      this.postsService.openSnackBar($localize`Please provide a URL to test.`);
      return;
    }

    this.testingCookies = true;
    this.cookiesTestComplete = false;
    this.cookiesTestSuccess = null;
    this.cookiesTestLogs = [$localize`Running cookies test...`];

    this.postsService.testCookies(testUrl).subscribe((res: CookiesTestResponse) => {
      this.testingCookies = false;
      this.cookiesTestComplete = true;
      this.cookiesTestSuccess = !!res['success'];
      this.cookiesTestLogs = Array.isArray(res['logs']) ? res['logs'] : [];

      if (this.cookiesTestSuccess) {
        this.postsService.openSnackBar($localize`Cookies test passed.`);
      } else {
        this.postsService.openSnackBar($localize`Cookies test failed. Review logs below.`);
      }
    }, err => {
      this.testingCookies = false;
      this.cookiesTestComplete = true;
      this.cookiesTestSuccess = false;
      const error = err && err.error ? err.error : null;
      const errorLogs = error && Array.isArray(error['logs']) ? error['logs'] : null;
      this.cookiesTestLogs = errorLogs && errorLogs.length > 0 ? errorLogs : [$localize`Cookies test failed due to a server error.`];
      this.postsService.openSnackBar($localize`Cookies test failed. Review logs below.`);
    });
  }

  openGenerateRSSURLDialog(): void {
    this.dialog.open(GenerateRssUrlComponent, {
      panelClass: 'kit-dialog-panel',
      width: '640px',
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'calc(100dvh - 32px)',
      autoFocus: 'dialog'
    });
  }
}
