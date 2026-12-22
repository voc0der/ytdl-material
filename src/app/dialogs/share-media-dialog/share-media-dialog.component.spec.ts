import { ComponentFixture, TestBed, waitForAsync } from '@angular/core/testing';
import { Clipboard } from '@angular/cdk/clipboard';
import { MAT_DIALOG_DATA } from '@angular/material/dialog';
import { of, throwError } from 'rxjs';

import { ShareMediaDialogComponent } from './share-media-dialog.component';
import { PostsService } from '../../posts.services';
import { endOfDateInput, toDateInput } from '../../utils/date-input';
import { configureTestBed } from '../../../testing/test-bed';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('ShareMediaDialogComponent', () => {
  let component: ShareMediaDialogComponent;
  let fixture: ComponentFixture<ShareMediaDialogComponent>;
  let posts: any;
  let copy: ReturnType<typeof vi.fn>;

  beforeEach(waitForAsync(() => {
    configureTestBed({
      imports: [ ShareMediaDialogComponent ]
    })
    .compileComponents();
  }));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function open(data: Record<string, unknown>, {burn_links = false, expiry_days = 0} = {}): void {
    TestBed.overrideProvider(MAT_DIALOG_DATA, {useValue: {uid: 'f1', sharing_enabled: true, current_timestamp: 83600, ...data}});
    posts = TestBed.inject(PostsService);
    posts.path = 'https://media.example.com/api/';
    posts.canCreateBurnLinks = burn_links;
    posts.config.Extra.share_expiry_days = expiry_days;
    posts.openSnackBar = vi.fn();
    posts.enableSharing = vi.fn().mockImplementation((uid, is_playlist, expires) => of({success: true, expires}));
    posts.disableSharing = vi.fn().mockReturnValue(of({success: true}));
    posts.createBurnLink = vi.fn().mockImplementation(({expires}) => of({success: true, link_path: 's/burn/OnlyOnce', expires}));
    copy = vi.spyOn(TestBed.inject(Clipboard), 'copy').mockReturnValue(true) as unknown as ReturnType<typeof vi.fn>;
    fixture = TestBed.createComponent(ShareMediaDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  const element = (): HTMLElement => fixture.nativeElement;
  const titles = (): string[] => Array.from(element().querySelectorAll('.settings-row-title')).map(title => title.textContent.trim());
  const linkField = (): HTMLInputElement | null => element().querySelector('.link-result input');
  const inDays = (days: number): string => toDateInput(new Date(Date.now() + days * DAY_MS));

  function press(label: string): void {
    Array.from(element().querySelectorAll('button')).find(button => button.textContent.includes(label)).click();
    fixture.detectChanges();
  }

  function pickDate(value: string): void {
    const input = element().querySelector<HTMLInputElement>('input[type=date]');
    input.value = value;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  }

  // Ad blockers hide elements named after sharing, as social buttons are. One hid the link.
  it('should have nothing in it that is named after sharing', () => {
    const names = (): string[] => Array.from(element().querySelectorAll('[class], [id]'))
      .flatMap(each => [...Array.from(each.classList), each.id]).filter(name => /share|social/i.test(name));
    open({share_id: 'AbCdEf12345', part: {start: 1, end: 2}}, {burn_links: true, expiry_days: 7});
    expect(names()).toEqual([]);
    press('Burn after view');
    press('Create link');
    expect(linkField().value).toContain('/s/burn/');
    expect(names()).toEqual([]);
  });

  describe('a regular link', () => {
    it('should give the short link, opening at the time asked for', () => {
      open({share_id: 'AbCdEf12345'});
      expect(component.share_url).toBe('https://media.example.com/s/AbCdEf12345');
      // Where the video was, in whole seconds.
      expect(component.current_timestamp).toBe(83);

      component.timestamp_enabled = true;
      expect(component.share_url).toBe('https://media.example.com/s/AbCdEf12345?t=83');

      component.timestamp_enabled = false;
      expect(component.share_url).toBe('https://media.example.com/s/AbCdEf12345');
    });

    it('should start at the time it was asked for with', () => {
      open({share_id: 'AbCdEf12345', use_timestamp: true});
      expect(component.share_url).toBe('https://media.example.com/s/AbCdEf12345?t=83');
    });

    it('should play only the part it was asked for with, until that is turned off', () => {
      open({share_id: 'AbCdEf12345', part: {start: 83.6, end: 95.2}});
      expect(titles()).toEqual(['Sharing', 'Only this part', 'Last day it works']);
      expect(element().textContent).toContain('The link plays 1:23–1:35.');
      expect(component.share_url).toBe('https://media.example.com/s/AbCdEf12345?t=83&end=95');

      component.part_enabled = false;
      expect(component.share_url).toBe('https://media.example.com/s/AbCdEf12345');
    });

    it('should fall back to the player link for an automatic playlist, which has no short one', () => {
      open({uid: 'category-1', is_playlist: true}, {burn_links: true});
      expect(component.share_url).toMatch(/;playlist_id=category-1$/);
      // The server has no record of one to burn a link to.
      expect(component.can_burn).toBe(false);
    });

    it('should be the only kind while links that work once are off', () => {
      open({share_id: 'AbCdEf12345'});
      expect(element().querySelector('.link-kinds')).toBeNull();
    });

    it('should share until the end of the day picked, and follow it when it changes', () => {
      open({sharing_enabled: false});
      pickDate('2099-03-04');
      expect(posts.enableSharing).not.toHaveBeenCalled();

      component.sharingChanged({checked: true});
      expect(posts.enableSharing).toHaveBeenLastCalledWith('f1', false, endOfDateInput('2099-03-04'));
      expect(component.share_expires).toBe(endOfDateInput('2099-03-04'));

      fixture.detectChanges();
      pickDate('2099-03-05');
      expect(posts.enableSharing).toHaveBeenLastCalledWith('f1', false, endOfDateInput('2099-03-05'));
      pickDate('');
      expect(posts.enableSharing).toHaveBeenLastCalledWith('f1', false, null);

      component.sharingChanged({checked: false});
      expect(component.sharing_enabled).toBe(false);
      expect(component.share_expires).toBeNull();
    });

    it('should not send a year that is still being typed, and put back one left that way', () => {
      open({share_expires: endOfDateInput('2099-03-04')});
      expect(component.share_date).toBe('2099-03-04');
      pickDate('0002-03-04');
      expect(posts.enableSharing).not.toHaveBeenCalled();

      element().querySelector('input[type=date]').dispatchEvent(new Event('blur'));
      expect(component.share_date).toBe('2099-03-04');
    });

    it('should show the date the server settled on, which may be sooner', () => {
      open({sharing_enabled: false}, {expiry_days: 7});
      expect(component.share_date).toBe(inDays(7));
      expect(element().querySelector<HTMLInputElement>('input[type=date]').max).toBe(inDays(7));
      expect(element().textContent).toContain('at the latest');

      posts.enableSharing.mockReturnValue(of({success: true, expires: Date.now() + 2 * DAY_MS}));
      component.sharingChanged({checked: true});
      expect(component.share_date).toBe(inDays(2));
    });

    it('should say a share past its date is off', () => {
      open({share_id: 'AbCdEf12345', share_expires: Date.now() - 1});
      expect(component.sharing_enabled).toBe(false);
      expect(component.share_expires).toBeNull();
      expect(linkField().disabled).toBe(true);
    });

    it('should not offer whoever watches a share to change it', () => {
      open({uuid: 'alice', share_id: 'AbCdEf12345'});
      expect(component.locked).toBe(true);
      expect(element().querySelector('input[type=date]')).toBeNull();
    });
  });

  describe('a link that works once', () => {
    beforeEach(() => {
      open({share_id: 'AbCdEf12345', sharing_enabled: false}, {burn_links: true});
      press('Burn after view');
    });

    it('should be made on request, copied, and have nothing to do with sharing', () => {
      expect(titles()).toEqual(['Start at a time', 'Last day it works']);
      expect(linkField()).toBeNull();

      press('Create link');
      expect(posts.createBurnLink).toHaveBeenCalledWith({uid: 'f1', is_playlist: false, expires: null});
      expect(linkField().value).toBe('https://media.example.com/s/burn/OnlyOnce');
      expect(linkField().disabled).toBe(false);
      expect(copy).toHaveBeenCalledWith('https://media.example.com/s/burn/OnlyOnce');
      expect(posts.openSnackBar).toHaveBeenCalledWith('Copied to clipboard!');
      expect(posts.enableSharing).not.toHaveBeenCalled();
      expect(component.sharing_enabled).toBe(false);

      // One for each person it goes to.
      press('Create another');
      expect(posts.createBurnLink).toHaveBeenCalledTimes(2);
    });

    it('should have the start and the date it was made with, and no longer be shown once they change', () => {
      component.timestamp_enabled = true;
      pickDate('2099-03-04');
      press('Create link');
      expect(posts.createBurnLink).toHaveBeenCalledWith({uid: 'f1', is_playlist: false, expires: endOfDateInput('2099-03-04'), start: 83});

      pickDate('2099-03-05');
      expect(linkField()).toBeNull();
      expect(posts.createBurnLink).toHaveBeenCalledTimes(1);
      // The other kind keeps its own date.
      expect(component.share_date).toBe('');
    });

    it('should wait for a date that is not over', () => {
      pickDate('2001-03-04');
      expect(element().querySelector<HTMLButtonElement>('.create-link').disabled).toBe(true);
      element().querySelector('input[type=date]').dispatchEvent(new Event('blur'));
      expect(component.burn_date).toBe('');
    });

    it('should say when it could not be made, and leave the link to be copied when the browser would not', () => {
      posts.createBurnLink.mockReturnValueOnce(throwError(() => new Error('offline')));
      press('Create link');
      expect(posts.openSnackBar).toHaveBeenLastCalledWith('Couldn\'t create the link.');
      expect(linkField()).toBeNull();

      posts.openSnackBar.mockClear();
      copy.mockReturnValue(false);
      press('Create link');
      expect(posts.openSnackBar).not.toHaveBeenCalled();
      expect(linkField().value).toContain('/s/burn/OnlyOnce');
    });
  });

  it('should make one that works once for a part of a file', () => {
    open({share_id: 'AbCdEf12345', part: {start: 83.6, end: 95.2}}, {burn_links: true});
    component.createBurnLink();
    expect(posts.createBurnLink).toHaveBeenCalledWith({uid: 'f1', is_playlist: false, expires: null, start: 83, end: 95});
  });

  it('should make one that works once for a playlist', () => {
    open({uid: 'p1', is_playlist: true, share_id: 'AbCdEf12345'}, {burn_links: true, expiry_days: 3});
    expect(component.can_burn).toBe(true);
    component.createBurnLink();
    expect(posts.createBurnLink).toHaveBeenCalledWith({uid: 'p1', is_playlist: true, expires: endOfDateInput(inDays(3))});
  });
});
