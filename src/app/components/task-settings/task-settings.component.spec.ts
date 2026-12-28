import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { Task, TaskType } from 'api-types';

import { TaskSettingsComponent } from './task-settings.component';
import { PostsService } from 'app/posts.services';
import { configureTestBed } from '../../../testing/test-bed';

describe('TaskSettingsComponent', () => {
  let component: TaskSettingsComponent;
  let fixture: ComponentFixture<TaskSettingsComponent>;
  let postsService: any;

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

  // The panel lives inside an @if, so opening it on a task builds a new one every time.
  const openOn = (value: Task) => {
    fixture = TestBed.createComponent(TaskSettingsComponent);
    component = fixture.componentInstance;
    component.task = value;
    component.ngOnChanges();
    fixture.detectChanges();
  };

  const saveButton = (): HTMLButtonElement => [...fixture.nativeElement.querySelectorAll('button')]
    .find((button: HTMLButtonElement) => button.textContent.trim() === 'Save');

  it('offers the comment options, keeping the limit in range', () => {
    const options = {update_existing: false, max_comments: 100, include_threads: true, delete_all: false};
    openOn(task({key: TaskType.RETRIEVE_COMMENTS, options}));
    const text = fixture.nativeElement.textContent;
    for (const label of ['Update existing comments', 'Max comments per video', 'Include threads', 'Delete all comments']) {
      expect(text).toContain(label);
    }
    expect(text).toContain('Warning: the next run deletes every saved comment');
    expect(fixture.nativeElement.querySelector('#task-auto-confirm-title')).toBeNull();

    for (const max_comments of [0, 1.5, 10001, null]) {
      component.setOption('max_comments', max_comments);
      component.save();
    }
    expect(postsService.updateTaskOptions).not.toHaveBeenCalled();
    component.setOption('max_comments', 250);
    component.save();
    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.RETRIEVE_COMMENTS, {...options, max_comments: 250});
  });

  it('leaves Spotify playlists in until told to leave them out', () => {
    // As a task saved before the option existed has them.
    const options = {update_existing: false, max_comments: 100, include_threads: true, delete_all: false};
    openOn(task({key: TaskType.RETRIEVE_COMMENTS, options}));
    const toggle: HTMLButtonElement = fixture.nativeElement.querySelector('button[role="switch"][name="excludeSpotify"]');
    expect(fixture.nativeElement.querySelector('#task-exclude-spotify-title').textContent).toBe('Exclude Spotify playlists');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    toggle.click();
    fixture.detectChanges();
    saveButton().click();

    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.RETRIEVE_COMMENTS, {...options, exclude_spotify: true});
  });

  it('leaves YouTube Music playlists in until told to leave them out, apart from Spotify playlists', () => {
    const options = {update_existing: false, max_comments: 100, include_threads: true, delete_all: false, exclude_spotify: true};
    openOn(task({key: TaskType.RETRIEVE_COMMENTS, options}));
    const toggle: HTMLButtonElement = fixture.nativeElement.querySelector('button[role="switch"][name="excludeYouTubeMusic"]');
    expect(fixture.nativeElement.querySelector('#task-exclude-youtube-music-title').textContent).toBe('Exclude YouTube Music playlists');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    toggle.click();
    fixture.detectChanges();
    saveButton().click();

    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.RETRIEVE_COMMENTS, {...options, exclude_youtube_music: true});
  });

  it('does not save Delete all comments back on after a run switched it off', () => {
    const options = {update_existing: false, max_comments: 100, include_threads: true, delete_all: true};
    openOn(task({key: TaskType.RETRIEVE_COMMENTS, options}));

    component.task = task({key: TaskType.RETRIEVE_COMMENTS, options: {...options, delete_all: false}});
    component.ngOnChanges();

    expect(component.options['delete_all']).toBe(false);
    expect(component.changed).toBe(false);
  });

  it('offers to redo and to delete all trickplay images, neither of which a run leaves on', () => {
    const options = {redo_all: false, delete_all: false, auto_confirm: false};
    openOn(task({key: TaskType.GENERATE_TRICKPLAY, options}));
    expect(fixture.nativeElement.querySelector('#task-auto-confirm-title')).toBeNull();
    const toggle = (name: string): HTMLButtonElement => fixture.nativeElement.querySelector(`button[role="switch"][name="${name}"]`);
    const warning = (): HTMLElement => fixture.nativeElement.querySelector('.hint-invalid');
    expect(warning()).toBeNull();

    toggle('redoAllTrickplay').click();
    toggle('deleteAllTrickplay').click();
    fixture.detectChanges();
    expect(warning().textContent).toContain('Warning: the next run deletes every trickplay image');
    saveButton().click();
    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.GENERATE_TRICKPLAY, {...options, redo_all: true, delete_all: true});

    // Left open while a run switches off the one that was saved. The other was not saved yet.
    component.cancel();
    openOn(task({key: TaskType.GENERATE_TRICKPLAY, options: {...options, redo_all: true}}));
    component.setOption('delete_all', true);
    component.task = task({key: TaskType.GENERATE_TRICKPLAY, options});
    component.ngOnChanges();
    expect(component.options).toEqual({...options, delete_all: true});
    expect(component.changed).toBe(true);
  });

  it('limits automatic transcription batches and hides irrelevant confirmation controls', () => {
    openOn(task({key: TaskType.AUTO_TRANSCRIBE, options: {max_files: 10}}));
    expect(fixture.nativeElement.querySelector('#task-auto-confirm-title')).toBeNull();
    component.setOption('max_files', 0);
    component.save();
    expect(postsService.updateTaskOptions).not.toHaveBeenCalled();
    component.setOption('max_files', 25);
    component.save();
    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.AUTO_TRANSCRIBE, {max_files: 25});
  });

  it('chooses how speech is written up, and offers visual cues only when the model can see', () => {
    const options = {max_files: 10, audio_style: 'exact', vision_style: 'off'};
    postsService.config = {Advanced: {ai: {vision: false, audio: true}}};
    openOn(task({key: TaskType.AUTO_TRANSCRIBE, options}));
    const text = () => fixture.nativeElement.textContent;
    expect(text()).toContain('Speech');
    expect(text()).toContain('How the model writes up what is said.');
    expect(text()).not.toContain('Visual cues');
    expect(component.speechOptions.map(option => option.value)).toEqual(['exact', 'brief', 'detailed', 'descriptive', 'novel']);

    postsService.config = {Advanced: {ai: {vision: true, audio: false}}};
    openOn(task({key: TaskType.AUTO_TRANSCRIBE, options}));
    expect(text()).toContain('Visual cues');
    expect(text()).toContain('Set a Whisper server or turn on Audio for the model in Settings');
    expect(component.visualCueOptions.map(option => option.value)).toEqual(['off', 'exact', 'brief', 'detailed', 'descriptive', 'novel']);

    // A Whisper server hears it instead.
    postsService.config = {Advanced: {ai: {vision: false, audio: false, whisper_url: 'tcp://192.168.1.20:10300'}}};
    openOn(task({key: TaskType.AUTO_TRANSCRIBE, options}));
    expect(text()).toContain('How the model writes up what is said.');

    component.setOption('audio_style', 'novel');
    component.setOption('vision_style', 'descriptive');
    component.save();
    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.AUTO_TRANSCRIBE,
      {max_files: 10, audio_style: 'novel', vision_style: 'descriptive'});
  });

  beforeEach(async () => {
    postsService = {
      updateTaskSchedule: vi.fn().mockName('updateTaskSchedule').mockReturnValue(of({ success: true })),
      updateTaskOptions: vi.fn().mockName('updateTaskOptions').mockReturnValue(of({ success: true })),
      openSnackBar: vi.fn().mockName('openSnackBar')
    };

    await configureTestBed({
      imports: [TaskSettingsComponent],
      providers: [{ provide: PostsService, useValue: postsService }]
    }).compileComponents();

    fixture = TestBed.createComponent(TaskSettingsComponent);
    component = fixture.componentInstance;
    openOn(task());
  });

  it('opens on a task that has no schedule with nothing to save', () => {
    expect(component.repeat).toBe('off');
    expect(component.changed).toBe(false);
  });

  it('reads a daily schedule, padding the time out for the field', () => {
    openOn(task({ schedule: { type: 'recurring', data: { hour: 3, minute: 5 } } }));

    expect(component.repeat).toBe('daily');
    expect(component.time).toBe('03:05');
    expect(component.changed).toBe(false);
  });

  it('reads a weekly schedule as its days', () => {
    openOn(task({ schedule: { type: 'recurring', data: { hour: 12, minute: 0, dayOfWeek: [0, 4] } } }));

    expect(component.repeat).toBe('weekly');
    expect(component.days_of_week).toEqual([0, 4]);
    expect(component.isDaySelected(4)).toBe(true);
  });

  it('reads a schedule that repeats every few hours as that choice, at the time it lines up with', () => {
    openOn(task({ schedule: { type: 'recurring', data: { hour: 13, minute: 30, everyHours: 6 } } }));

    expect(component.repeat).toBe('every_6_hours');
    expect(component.everyHours).toBe(6);
    expect(component.time).toBe('13:30');
    expect(component.changed).toBe(false);
  });

  it('saves a choice that repeats every few hours with how many hours apart it runs', () => {
    component.chooseRepeat('every_3_hours');
    component.time = '01:15';
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('It runs at this time and repeats from there.');

    component.save();

    expect(postsService.updateTaskSchedule).toHaveBeenCalledWith(TaskType.BACKUP_LOCAL_DB, {
      type: 'recurring',
      data: { hour: 1, minute: 15, everyHours: 3, tz: component.timeZone }
    });
  });

  it('counts a change between hourly and daily as a change to save', () => {
    openOn(task({ schedule: { type: 'recurring', data: { hour: 3, minute: 0 } } }));

    component.chooseRepeat('hourly');

    expect(component.changed).toBe(true);
    component.save();
    expect(postsService.updateTaskSchedule.mock.lastCall[1].data.everyHours).toBe(1);
  });

  it('will not save a schedule that has no day picked yet', () => {
    component.chooseRepeat('weekly');
    component.days_of_week = [];

    expect(component.incomplete).toBe(true);

    component.save();

    expect(postsService.updateTaskSchedule).not.toHaveBeenCalled();
  });

  it('starts a new schedule off with a time so it can be saved straight away', () => {
    component.chooseRepeat('daily');

    expect(component.time).toBe('03:00');
    expect(component.incomplete).toBe(false);
    expect(component.changed).toBe(true);
  });

  it('saves the schedule and closes', () => {
    const closed = vi.fn();
    component.closed.subscribe(closed);

    component.chooseRepeat('daily');
    component.time = '07:30';
    component.save();

    expect(postsService.updateTaskSchedule).toHaveBeenCalledTimes(1);
    const [key, schedule] = postsService.updateTaskSchedule.mock.lastCall;
    expect(key).toBe(TaskType.BACKUP_LOCAL_DB);
    expect(schedule.type).toBe('recurring');
    expect(schedule.data.hour).toBe(7);
    expect(schedule.data.minute).toBe(30);
    expect(closed).toHaveBeenCalled();
  });

  describe('a single run', () => {
    // Only the clock, so the change detection the panel runs on keeps its real timers.
    const at = (hours: number, minutes = 0) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 9, 3, hours, minutes));
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("starts on tomorrow's 03:00 once today's has gone by", () => {
      // It started on today's, which for most of the day was already past and never ran.
      at(10);

      component.chooseRepeat('once');

      expect(component.time).toBe('03:00');
      expect(component.date).toBe('2026-10-04');
      expect(component.alreadyPassed).toBe(false);
    });

    it("starts on today's 03:00 while that is still to come", () => {
      at(1, 30);

      component.chooseRepeat('once');

      expect(component.date).toBe('2026-10-03');
    });

    it('will not save a time that has already gone by', () => {
      at(10);
      component.chooseRepeat('once');
      component.date = '2026-10-03';
      component.time = '09:00';
      fixture.detectChanges();

      expect(component.alreadyPassed).toBe(true);
      expect(saveButton().disabled).toBe(true);
      expect(fixture.nativeElement.querySelector('.hint-invalid').textContent).toContain('already gone by');
      component.save();
      expect(postsService.updateTaskSchedule).not.toHaveBeenCalled();

      component.time = '11:00';
      component.save();

      expect(postsService.updateTaskSchedule).toHaveBeenCalledWith(TaskType.BACKUP_LOCAL_DB, {
        type: 'timestamp',
        data: { timestamp: new Date(2026, 9, 3, 11, 0).getTime(), tz: component.timeZone }
      });
    });

    it('reads a single run back as its date and time', () => {
      at(10);

      openOn(task({ schedule: { type: 'timestamp', data: { timestamp: new Date(2026, 9, 5, 6, 45).getTime() } } }));

      expect(component.repeat).toBe('once');
      expect(component.date).toBe('2026-10-05');
      expect(component.time).toBe('06:45');
      expect(component.changed).toBe(false);
    });
  });

  it('turns a schedule off by saving none at all', () => {
    openOn(task({ schedule: { type: 'recurring', data: { hour: 3, minute: 0 } } }));

    component.chooseRepeat('off');
    component.save();

    expect(postsService.updateTaskSchedule).toHaveBeenCalledWith(TaskType.BACKUP_LOCAL_DB, null);
  });

  it('sends only the options when only they changed', () => {
    component.setOption('auto_confirm', true);
    component.save();

    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.BACKUP_LOCAL_DB, { auto_confirm: true });
    expect(postsService.updateTaskSchedule).not.toHaveBeenCalled();
  });

  it('stays on subscription files only when everything it deletes is blacklisted', () => {
    // Blacklisting everything used to switch this off, and with it the task went back to
    // deleting old files from the whole library.
    openOn(task({ key: TaskType.DELETE_OLD_FILES, options: { blacklist_subscription_files: true } }));

    component.setOption('blacklist_files', true);
    fixture.detectChanges();

    expect(component.options['blacklist_subscription_files']).toBe(true);
    const toggle: HTMLButtonElement = fixture.nativeElement.querySelector('button[role="switch"][name="subscriptionFilesOnly"]');
    expect(toggle.disabled).toBe(false);
  });

  it('will not save an age to delete files after that is not more than zero days', () => {
    // A negative age put the cutoff in the future, and every file in the library is older.
    openOn(task({ key: TaskType.DELETE_OLD_FILES, options: { threshold_days: '' } }));
    expect(component.thresholdInvalid).toBe(false);

    component.setOption('threshold_days', -30);
    fixture.detectChanges();

    expect(component.thresholdInvalid).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('.hint-invalid').textContent).toContain('more than zero days');
    component.save();
    expect(postsService.updateTaskOptions).not.toHaveBeenCalled();

    component.setOption('threshold_days', 0);
    expect(component.thresholdInvalid).toBe(true);

    component.setOption('threshold_days', 30);
    fixture.detectChanges();
    expect(saveButton().disabled).toBe(false);
    component.save();
    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.DELETE_OLD_FILES, { threshold_days: 30 });
  });

  it('offers its own options only to the task that has them', () => {
    expect(component.hasOwnOptions).toBe(false);

    openOn(task({ key: TaskType.DELETE_OLD_FILES }));

    expect(component.hasOwnOptions).toBe(true);
  });

  it('offers the conversion options only to codec discovery, and saves a blank limit as none', () => {
    expect(component.hasCodecOptions).toBe(false);

    openOn(task({ key: TaskType.CODEC_DISCOVERY, options: { auto_confirm: false, convert_to_preferred: true, max_conversions: 0 } }));
    expect(component.hasCodecOptions).toBe(true);
    expect(component.hasOwnOptions).toBe(false);

    component.setMaxConversions('');
    expect(component.changed).toBe(false);

    component.setMaxConversions('5');
    component.setOption('convert_to_preferred', false);
    component.save();

    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.CODEC_DISCOVERY, {
      auto_confirm: false, convert_to_preferred: false, max_conversions: 5
    });
  });

  it('offers Rename clips only to the duplicate check, off until turned on', () => {
    expect(component.hasDuplicateOptions).toBe(false);
    expect(fixture.nativeElement.textContent).not.toContain('Rename clips');

    openOn(task({ key: TaskType.DUPLICATE_FILES_CHECK, options: { auto_confirm: false, rename_clips: false } }));
    expect(component.hasDuplicateOptions).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('Rename clips');
    const toggle = fixture.nativeElement.querySelector('#task-rename-clips-title').closest('.settings-row').querySelector('button[role="switch"]');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    component.setOption('rename_clips', true);
    component.save();

    expect(postsService.updateTaskOptions).toHaveBeenCalledWith(TaskType.DUPLICATE_FILES_CHECK, { auto_confirm: false, rename_clips: true });
  });

  it('keeps what is being typed while the page polls', () => {
    component.chooseRepeat('daily');
    component.time = '09:15';

    // The same task arrives again from the next poll.
    component.task = task({ last_ran: 1 });
    component.ngOnChanges();

    expect(component.time).toBe('09:15');
    expect(component.repeat).toBe('daily');
  });

  it('picks days for a weekly schedule in order, and lets go of one picked again', () => {
    component.chooseRepeat('weekly');
    expect(component.days_of_week).toEqual([0]);

    component.toggleDay(4);
    component.toggleDay(2);
    expect(component.days_of_week).toEqual([0, 2, 4]);

    component.toggleDay(0);
    expect(component.days_of_week).toEqual([2, 4]);
    expect(component.isDaySelected(0)).toBe(false);
  });

  it('just closes when saved with nothing changed', () => {
    const closed = vi.fn();
    component.closed.subscribe(closed);

    component.save();

    expect(postsService.updateTaskSchedule).not.toHaveBeenCalled();
    expect(postsService.updateTaskOptions).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalled();
  });

  it('stays open and says so when the settings could not be saved', () => {
    // The server turns down a schedule that could never run.
    const closed = vi.fn();
    component.closed.subscribe(closed);
    postsService.updateTaskSchedule.mockReturnValue(of({ success: false }));

    component.chooseRepeat('daily');
    component.save();

    expect(component.saving).toBe(false);
    expect(postsService.openSnackBar).toHaveBeenCalledWith("Couldn't save the task settings.");
    expect(closed).not.toHaveBeenCalled();

    postsService.openSnackBar.mockClear();
    postsService.updateTaskSchedule.mockReturnValue(throwError(() => new Error('offline')));
    component.save();

    expect(postsService.openSnackBar).toHaveBeenCalledWith("Couldn't save the task settings.");
    expect(closed).not.toHaveBeenCalled();
  });

  it('saves a schedule without a timezone when the browser cannot name its own', () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => { throw new RangeError('no timezone data'); });

    try {
      expect(component.timeZone).toBeNull();
      component.chooseRepeat('daily');
      component.save();

      expect(postsService.updateTaskSchedule.mock.lastCall[1].data.tz).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('closes without saving when cancelled', () => {
    const closed = vi.fn();
    component.closed.subscribe(closed);

    component.chooseRepeat('daily');
    component.cancel();

    expect(postsService.updateTaskSchedule).not.toHaveBeenCalled();
    expect(component.repeat).toBe('off');
    expect(closed).toHaveBeenCalled();
  });

  it('offers a synced Spotify playlist its type, and nothing to confirm', () => {
    openOn(task({key: 'spotify_playlist_1', title: 'Spotify: Mix', options: {type: 'audio'}}));
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Download as');
    expect(text).toContain('Switching downloads every track again as the other type.');
    expect(fixture.nativeElement.querySelector('#task-auto-confirm-title')).toBeNull();

    component.setOption('type', 'video');
    component.save();
    expect(postsService.updateTaskOptions).toHaveBeenCalledWith('spotify_playlist_1', {type: 'video'});
  });

  it('offers a synced YouTube playlist its type, in videos, and nothing to confirm', () => {
    openOn(task({key: 'youtube_playlist_1', title: 'YouTube: Favorites', options: {type: 'video'}}));
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Download as');
    expect(text).toContain('Switching downloads every video again as the other type.');
    expect(text).not.toContain('every track');
    expect(component.syncTypeOptions.map(option => option.detail)).toEqual(['The audio of each video', 'Each video as it is']);
    expect(fixture.nativeElement.querySelector('#task-auto-confirm-title')).toBeNull();

    component.setOption('type', 'audio');
    component.save();
    expect(postsService.updateTaskOptions).toHaveBeenCalledWith('youtube_playlist_1', {type: 'audio'});
  });
});
