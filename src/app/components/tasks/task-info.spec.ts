import { Task, TaskType } from 'api-types';

import { confirmLabel, groupTasks, hasPendingWork, isSpotifyTask, isSyncTask, isYouTubeSyncTask, pendingCount, syncOf, taskDescription, taskIcon,
  taskState } from './task-info';

describe('task info', () => {
  const task = (overrides: Partial<Task> = {}): Task => ({
    key: TaskType.BACKUP_LOCAL_DB,
    title: 'Backup DB',
    last_ran: 0,
    last_confirmed: 0,
    running: false,
    confirming: false,
    data: null,
    error: null,
    schedule: null,
    ...overrides
  });

  it('describes every task the backend has', () => {
    for (const key of Object.values(TaskType)) {
      expect(taskDescription(task({ key })), key).not.toBe('');
      expect(taskIcon(task({ key })), key).not.toBe('settings_suggest');
    }
  });

  it('falls back rather than showing nothing for a task it has not heard of', () => {
    const unknown = task({ key: 'something_new' as TaskType });

    expect(taskIcon(unknown)).toBe('settings_suggest');
    expect(taskDescription(unknown)).toBe('');
  });

  describe('grouping', () => {
    const every_task = Object.values(TaskType).map(key => task({ key, title: `Title of ${key}` }));
    const layout = (tasks: Task[]) => groupTasks(tasks).map(group => [group.title, group.tasks.map(entry => entry.key)]);

    it('puts every task the backend has under one heading, alphabetically', () => {
      const groups = groupTasks(every_task);

      expect(groups.map(group => group.title)).toEqual(['Subscriptions and playlists', 'Library', 'Clean up', 'Maintenance']);
      expect(groups.flatMap(group => group.tasks)).toHaveLength(every_task.length);
      for (const group of groups) {
        const titles = group.tasks.map(entry => entry.title);
        expect(titles, group.title).toEqual([...titles].sort((a, b) => a.localeCompare(b)));
      }
      // Only what nobody has placed yet falls under the last heading by default.
      expect(groups.at(-1).tasks.map(entry => entry.key).sort()).toEqual([TaskType.BACKUP_LOCAL_DB, TaskType.IMPORT_LEGACY_ARCHIVES,
        TaskType.REBUILD_DATABASE, TaskType.YOUTUBEDL_UPDATE_CHECK].sort());
    });

    it('keeps each where it was, whatever order the server lists them in and whatever they are doing', () => {
      const busy = [...every_task].reverse().map((entry, index) => ({
        ...entry, running: index % 3 === 0, error: index % 3 === 1 ? 'Failed' : null, data: index % 3 === 2 ? { uids: ['a'] } : null, last_ran: index
      }));
      expect(layout(busy)).toEqual(layout(every_task));
    });

    it('puts synced playlists beside the subscriptions, and one it has not heard of last', () => {
      expect(layout([
        task({ key: 'something_new' as TaskType, title: 'Something new' }),
        task({ key: 'youtube_playlist_1' as any, title: 'YouTube: Favorites' }),
        task({ key: 'spotify_playlist_1' as any, title: 'Spotify: Mix 10' }),
        task({ key: 'spotify_playlist_2' as any, title: 'Spotify: Mix 9' }),
        task({ key: TaskType.SUBSCRIPTIONS_CHECK, title: 'Check subscriptions' })
      ])).toEqual([
        ['Subscriptions and playlists', ['subscriptions_check', 'spotify_playlist_2', 'spotify_playlist_1', 'youtube_playlist_1']],
        ['Maintenance', ['something_new']]
      ]);
    });
  });

  it('counts findings whether they are files or records', () => {
    expect(pendingCount(task({ data: { uids: ['a'] } }))).toBe(1);
    expect(pendingCount(task({ data: { files_to_remove: [{}, {}] } }))).toBe(2);
    expect(pendingCount(task({ data: '2026.09.01' }))).toBeNull();
    expect(pendingCount(task())).toBeNull();
  });

  it('counts the clips a duplicate check would rename with its duplicates', () => {
    expect(pendingCount(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: ['a'], clips: ['b', 'c'] } }))).toBe(3);
    expect(hasPendingWork(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: [], clips: ['b'] } }))).toBe(true);
    expect(hasPendingWork(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: [], clips: [] } }))).toBe(false);
  });

  it('has nothing to confirm when a run found nothing', () => {
    expect(hasPendingWork(task({ data: { uids: [] } }))).toBe(false);
    expect(hasPendingWork(task({ data: { files_to_remove: [] } }))).toBe(false);
    expect(hasPendingWork(task({ data: { uids: ['a'] } }))).toBe(true);
    expect(hasPendingWork(task({ data: '2026.09.01' }))).toBe(true);
  });

  it('names what the button will do', () => {
    expect(confirmLabel(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: ['a', 'b', 'c'] } }))).toBe('Remove 3 duplicates');
    expect(confirmLabel(task({ key: TaskType.DELETE_OLD_FILES, data: { files_to_remove: [{}] } }))).toBe('Delete 1 file');
    expect(confirmLabel(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: ['a'] } }))).toBe('Remove 1 duplicate');
    expect(confirmLabel(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: [], clips: ['b'] } }))).toBe('Rename 1 clip');
    expect(confirmLabel(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: [], clips: ['b', 'c'] } }))).toBe('Rename 2 clips');
    expect(confirmLabel(task({ key: TaskType.DUPLICATE_FILES_CHECK, data: { uids: ['a', 'b'], clips: ['c'] } }))).toBe('Remove 2, rename 1');
    expect(confirmLabel(task({ key: TaskType.YOUTUBEDL_UPDATE_CHECK, data: '2026.09.01' }))).toBe('Update to 2026.09.01');
    expect(confirmLabel(task({ key: TaskType.APPLY_CATEGORIES, data: true }))).toBe('Apply');
  });

  it('puts a run ahead of a failure, and a failure ahead of findings', () => {
    expect(taskState(task({ running: true, error: 'boom', data: { uids: ['a'] } }))).toBe('running');
    expect(taskState(task({ error: 'boom', data: { uids: ['a'] } }))).toBe('failed');
    expect(taskState(task({ data: { uids: ['a'] } }))).toBe('pending');
    expect(taskState(task({ schedule: { type: 'recurring', data: {} } as any }))).toBe('scheduled');
    expect(taskState(task())).toBe('idle');
  });

  it('describes a synced Spotify playlist by what it downloads, and for whom', () => {
    const spotify = (type: 'audio' | 'video', user_name: string = null) => task({
      key: 'spotify_playlist_1', title: 'Spotify: Mix', options: {type},
      spotify: {uid: '1', url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', name: 'Mix', type: type as any, user_name}
    });

    expect(isSpotifyTask(spotify('audio'))).toBe(true);
    expect(isSpotifyTask(task())).toBe(false);
    expect(taskIcon(spotify('audio'))).toBe('queue_music');
    expect(taskDescription(spotify('audio'))).toContain('songs from YouTube Music');
    expect(taskDescription(spotify('video'))).toContain('music videos from YouTube');
    expect(taskDescription(spotify('audio', 'alice'))).toMatch(/For alice\.$/);
  });

  it('describes a synced YouTube playlist by what it downloads, and for whom', () => {
    const youtube = (type: 'audio' | 'video', user_name: string = null) => task({
      key: 'youtube_playlist_1', title: 'YouTube: Favorites', options: {type},
      youtube: {uid: '1', url: 'https://www.youtube.com/playlist?list=PLabc', name: 'Favorites', type: type as any, user_name}
    });

    expect(isYouTubeSyncTask(youtube('audio'))).toBe(true);
    expect(isSpotifyTask(youtube('audio'))).toBe(false);
    expect(isSyncTask(youtube('audio'))).toBe(true);
    expect(isSyncTask(task())).toBe(false);
    expect(syncOf(youtube('video')).name).toBe('Favorites');
    expect(syncOf(task())).toBeNull();
    expect(taskIcon(youtube('audio'))).toBe('playlist_play');
    expect(taskDescription(youtube('audio'))).toContain('with the audio of its videos');
    expect(taskDescription(youtube('video'))).toContain('with its videos.');
    expect(taskDescription(youtube('video'))).not.toContain('YouTube Music');
    expect(taskDescription(youtube('audio', 'alice'))).toMatch(/For alice\.$/);
  });
});
