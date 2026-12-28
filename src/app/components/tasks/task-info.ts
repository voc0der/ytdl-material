import { SpotifySync, Task, TaskKey, TaskType, YouTubeSync } from 'api-types';

const SPOTIFY_TASK_PREFIX = 'spotify_playlist_';
const YOUTUBE_TASK_PREFIX = 'youtube_playlist_';

/** A synced Spotify playlist's task, one of which there is for each playlist synced. */
export function isSpotifyTask(task: Task | null | undefined): boolean {
  return isSpotifyTaskKey(task?.key);
}

export function isSpotifyTaskKey(key: TaskKey | null | undefined): boolean {
  return typeof key === 'string' && key.startsWith(SPOTIFY_TASK_PREFIX);
}

/** A synced YouTube playlist's task, one for each playlist synced. */
export function isYouTubeSyncTask(task: Task | null | undefined): boolean {
  return isYouTubeSyncTaskKey(task?.key);
}

export function isYouTubeSyncTaskKey(key: TaskKey | null | undefined): boolean {
  return typeof key === 'string' && key.startsWith(YOUTUBE_TASK_PREFIX);
}

/** The task of a synced playlist, Spotify's or YouTube's. */
export function isSyncTask(task: Task | null | undefined): boolean {
  return isSpotifyTask(task) || isYouTubeSyncTask(task);
}

/** The sync a synced playlist's task runs, as the server describes it with the task. */
export function syncOf(task: Task | null | undefined): SpotifySync | YouTubeSync | null {
  return task?.spotify ?? task?.youtube ?? null;
}

/**
 * What each task is for, which the page needs because a key like "missing_db_records" says
 * nothing to the person deciding whether to run it. Titles come from the backend; the icon
 * and the sentence under it are ours.
 */
export const TASK_ICONS: { [key in TaskType]?: string } = {
  [TaskType.BACKUP_LOCAL_DB]: 'backup',
  [TaskType.MISSING_FILES_CHECK]: 'search_off',
  [TaskType.MISSING_DB_RECORDS]: 'playlist_add',
  [TaskType.GENERATE_MISSING_THUMBNAILS]: 'image',
  [TaskType.DUPLICATE_FILES_CHECK]: 'content_copy',
  [TaskType.YOUTUBEDL_UPDATE_CHECK]: 'system_update_alt',
  [TaskType.DELETE_OLD_FILES]: 'auto_delete',
  [TaskType.IMPORT_LEGACY_ARCHIVES]: 'unarchive',
  [TaskType.REBUILD_DATABASE]: 'construction',
  [TaskType.APPLY_CATEGORIES]: 'label',
  [TaskType.SUBSCRIPTIONS_CHECK]: 'subscriptions',
  [TaskType.DELETE_OLD_TRANSCODES]: 'cleaning_services',
  [TaskType.AUTO_TRANSCRIBE]: 'transcribe',
  [TaskType.CODEC_DISCOVERY]: 'video_settings',
  [TaskType.RESYNC_CUT_AUDIO]: 'graphic_eq',
  [TaskType.RETRIEVE_COMMENTS]: 'forum',
  [TaskType.DELETE_EXPIRED_LINKS]: 'link_off',
  [TaskType.GENERATE_TRICKPLAY]: 'burst_mode'
};

const TASK_DESCRIPTIONS: { [key in TaskType]?: string } = {
  [TaskType.AUTO_TRANSCRIBE]: $localize`Has your AI model write up library audio and video in the style set in its options, with what is on screen when Vision is on. Saves it beside the media, and skips files already done the same way.`,
  [TaskType.BACKUP_LOCAL_DB]: $localize`Writes a copy of the database to appdata/db_backup, which is what Restore reads back.`,
  [TaskType.MISSING_FILES_CHECK]: $localize`Finds files the database still lists that are no longer on disk.`,
  [TaskType.MISSING_DB_RECORDS]: $localize`Finds media on disk that the database has no record of, and imports it.`,
  [TaskType.GENERATE_MISSING_THUMBNAILS]: $localize`Gives files with no cover art one, from the source where it can and from the video itself otherwise. A playlist shows the art of the file it plays first, so this fills in its cover too.`,
  [TaskType.DUPLICATE_FILES_CHECK]: $localize`Finds more than one database record pointing at the same file. With Rename clips on, also finds clips that kept the name of the video they came from.`,
  [TaskType.YOUTUBEDL_UPDATE_CHECK]: $localize`Checks whether a newer release of the downloader is available.`,
  [TaskType.DELETE_OLD_FILES]: $localize`Deletes downloads older than the age set in its options.`,
  [TaskType.IMPORT_LEGACY_ARCHIVES]: $localize`Imports archive files written before 4.3 into the database.`,
  [TaskType.REBUILD_DATABASE]: $localize`Reimports every user, subscription and file it can find. Backs the database up first.`,
  [TaskType.APPLY_CATEGORIES]: $localize`Sorts files that were downloaded before your category rules existed.`,
  [TaskType.SUBSCRIPTIONS_CHECK]: $localize`Checks every subscription for new uploads and queues whatever it finds.`,
  [TaskType.DELETE_OLD_TRANSCODES]: $localize`Deletes playback copies made for players that cannot decode the original, once they are over six hours old and no link still uses them.`,
  [TaskType.CODEC_DISCOVERY]: $localize`Records the codec of every file that has none. With a preferred codec set, also converts other videos to it: downloaded again when the source has it, transcoded when not.`,
  [TaskType.RESYNC_CUT_AUDIO]: $localize`Puts the audio back in sync in videos where it runs late after a SponsorBlock cut. New downloads are fixed as they finish; this fixes older ones. Nothing is re-encoded.`,
  [TaskType.RETRIEVE_COMMENTS]: $localize`Saves the top comments of each video and audio file beside it. Sources without comments are skipped.`,
  [TaskType.DELETE_EXPIRED_LINKS]: $localize`Deletes shared links whose date has passed. They stop working on that date by themselves; this clears them away.`,
  [TaskType.GENERATE_TRICKPLAY]: $localize`Makes the small pictures of each video that the player shows over its progress bar. Videos that have theirs are skipped.`
};

/** A heading on the Tasks page and the tasks under it. */
export interface TaskGroup {
  id: string;
  title: string;
  tasks: Task[];
}

// What each task is about, which is what the page is laid out by. The headings are in the order
// of how often anyone comes for what is under them. A task named under none goes under the last.
const TASK_GROUPS: { id: string, title: string, keys: TaskType[] }[] = [
  { id: 'subscriptions', title: $localize`Subscriptions and playlists`, keys: [TaskType.SUBSCRIPTIONS_CHECK] },
  {
    id: 'library', title: $localize`Library`, keys: [
      TaskType.MISSING_DB_RECORDS, TaskType.GENERATE_MISSING_THUMBNAILS, TaskType.APPLY_CATEGORIES, TaskType.RETRIEVE_COMMENTS,
      TaskType.AUTO_TRANSCRIBE, TaskType.CODEC_DISCOVERY, TaskType.RESYNC_CUT_AUDIO, TaskType.GENERATE_TRICKPLAY
    ]
  },
  {
    id: 'cleanup', title: $localize`Clean up`, keys: [
      TaskType.MISSING_FILES_CHECK, TaskType.DUPLICATE_FILES_CHECK, TaskType.DELETE_OLD_FILES, TaskType.DELETE_OLD_TRANSCODES,
      TaskType.DELETE_EXPIRED_LINKS
    ]
  },
  {
    id: 'maintenance', title: $localize`:Settings maintenance section:Maintenance`, keys: [
      TaskType.BACKUP_LOCAL_DB, TaskType.REBUILD_DATABASE, TaskType.IMPORT_LEGACY_ARCHIVES, TaskType.YOUTUBEDL_UPDATE_CHECK
    ]
  }
];

/**
 * The tasks under their headings, alphabetical under each. Neither depends on what a task is
 * doing or in what order the server listed them, so a card is always where it was last time.
 */
export function groupTasks(tasks: Task[]): TaskGroup[] {
  const groups = TASK_GROUPS.map(({ id, title }) => ({ id, title, tasks: [] as Task[] }));
  for (const task of tasks) {
    const index = isSyncTask(task) ? 0 : TASK_GROUPS.findIndex(group => group.keys.includes(task.key as TaskType));
    groups.at(index).tasks.push(task);
  }
  for (const group of groups) {
    group.tasks.sort((a, b) => (a.title ?? '').localeCompare(b.title ?? '', undefined, { sensitivity: 'base', numeric: true }) || a.key.localeCompare(b.key));
  }
  return groups.filter(group => group.tasks.length > 0);
}

export function taskIcon(task: Task): string {
  if (isSpotifyTask(task)) return 'queue_music';
  if (isYouTubeSyncTask(task)) return 'playlist_play';
  return TASK_ICONS[task?.key as TaskType] ?? 'settings_suggest';
}

export function taskDescription(task: Task): string {
  if (isSpotifyTask(task)) return spotifyTaskDescription(task);
  if (isYouTubeSyncTask(task)) return youtubeSyncTaskDescription(task);
  return TASK_DESCRIPTIONS[task?.key as TaskType] ?? '';
}

function withUserName(description: string, user_name: string | null | undefined): string {
  return user_name ? `${description} ${$localize`For ${user_name}:user name:.`}` : description;
}

function spotifyTaskDescription(task: Task): string {
  const description = (task.spotify?.type ?? task.options?.['type']) === 'video'
    ? $localize`Keeps a library playlist in step with this Spotify playlist, with music videos from YouTube. A track it downloaded is deleted when it leaves the playlist.`
    : $localize`Keeps a library playlist in step with this Spotify playlist, with songs from YouTube Music. A track it downloaded is deleted when it leaves the playlist.`;
  return withUserName(description, task.spotify?.user_name);
}

function youtubeSyncTaskDescription(task: Task): string {
  const description = (task.youtube?.type ?? task.options?.['type']) === 'video'
    ? $localize`Keeps a library playlist in step with this YouTube playlist, with its videos. A video it downloaded is deleted when it leaves the playlist.`
    : $localize`Keeps a library playlist in step with this YouTube playlist, with the audio of its videos. A video it downloaded is deleted when it leaves the playlist.`;
  return withUserName(description, task.youtube?.user_name);
}

export type TaskState = 'running' | 'failed' | 'pending' | 'scheduled' | 'idle';

export function taskState(task: Task): TaskState {
  if (!task) return 'idle';
  if (task.running || task.confirming) return 'running';
  if (task.error) return 'failed';
  if (hasPendingWork(task)) return 'pending';
  if (task.schedule) return 'scheduled';
  return 'idle';
}

/** How many things the last run turned up, or null when the result is not a count. */
export function pendingCount(task: Task): number | null {
  const data = task?.data;
  if (!data) return null;
  if (Array.isArray(data['uids'])) return data['uids'].length + clipCount(task);
  if (Array.isArray(data['files_to_remove'])) return data['files_to_remove'].length;
  return null;
}

/** The clips a duplicate check with Rename clips on found to rename. */
function clipCount(task: Task): number {
  const clips = task?.data?.['clips'];
  return Array.isArray(clips) ? clips.length : 0;
}

/** A run that found nothing leaves an empty result behind; there is nothing to confirm then. */
export function hasPendingWork(task: Task): boolean {
  if (!task?.data) return false;
  const count = pendingCount(task);
  return count === null || count > 0;
}

/** What the button that acts on the last run's findings says. */
export function confirmLabel(task: Task): string {
  const count = pendingCount(task);
  switch (task?.key) {
    case TaskType.MISSING_FILES_CHECK:
      return $localize`Remove ${count}:count: from the database`;
    case TaskType.DUPLICATE_FILES_CHECK: {
      const clips = clipCount(task);
      const duplicates = count - clips;
      if (clips > 0 && duplicates > 0) return $localize`Remove ${duplicates}:duplicates:, rename ${clips}:clips:`;
      if (clips > 0) return clips === 1 ? $localize`Rename 1 clip` : $localize`Rename ${clips}:count: clips`;
      return count === 1 ? $localize`Remove 1 duplicate` : $localize`Remove ${count}:count: duplicates`;
    }
    case TaskType.DELETE_OLD_FILES:
      return count === 1 ? $localize`Delete 1 file` : $localize`Delete ${count}:count: files`;
    case TaskType.YOUTUBEDL_UPDATE_CHECK:
      return $localize`Update to ${task.data}:version:`;
    default:
      return count === null ? $localize`Apply` : $localize`Apply to ${count}:count:`;
  }
}
