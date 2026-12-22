import { ComponentFixture, TestBed, waitForAsync } from '@angular/core/testing';
import { Clipboard } from '@angular/cdk/clipboard';
import { MatDialog } from '@angular/material/dialog';
import { Subject, of, throwError } from 'rxjs';
import type { SharedLink } from 'api-types';

import { SharedLinksComponent } from './shared-links.component';
import { PostsService } from 'app/posts.services';
import { configureTestBed } from '../../../testing/test-bed';

describe('SharedLinksComponent', () => {
  let component: SharedLinksComponent;
  let fixture: ComponentFixture<SharedLinksComponent>;
  let posts: any;
  let dialog: any;
  let copy: ReturnType<typeof vi.fn>;

  const link = (overrides: Partial<SharedLink> = {}): SharedLink => ({
    type: 'file', title: 'A video', is_audio: false, user_uid: 'alice', id: 'file-1', burn: false,
    link_path: 's/AbCdEf12345', created: null, expires: null, ...overrides
  }) as SharedLink;

  const burn_link = link({id: 'burn-1', burn: true, link_path: 's/burn/OnlyOnce', created: 1, expires: 4_070_000_000_000});
  const playlist = link({type: 'playlist' as any, id: 'list-1', title: null, link_path: 's/LiStLiNk123'});

  beforeEach(waitForAsync(() => {
    posts = {
      path: 'https://media.example.com/api/',
      config: {Extra: {}, Advanced: {multi_user_mode: true}},
      user: {uid: 'alice', role: 'user'},
      getSharedLinks: vi.fn().mockImplementation(() => of({links: [burn_link, link(), playlist]})),
      deleteSharedLink: vi.fn().mockReturnValue(of({success: true})),
      openSnackBar: vi.fn()
    };
    dialog = {open: vi.fn().mockReturnValue({afterClosed: () => of(true)})};
    configureTestBed({
      imports: [SharedLinksComponent],
      providers: [{provide: PostsService, useValue: posts}, {provide: MatDialog, useValue: dialog}]
    }).compileComponents();
  }));

  beforeEach(() => {
    copy = vi.spyOn(TestBed.inject(Clipboard), 'copy').mockReturnValue(true) as unknown as ReturnType<typeof vi.fn>;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function open(): void {
    fixture = TestBed.createComponent(SharedLinksComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  const element = (): HTMLElement => fixture.nativeElement;
  const rows = (): HTMLElement[] => Array.from(element().querySelectorAll<HTMLElement>('.link-row'));
  const text = (row: HTMLElement): string => Array.from(row.querySelectorAll('.link-title, .link-meta > span')).map(part => part.textContent.trim()).join(' ');
  const button = (row: HTMLElement, label: string): HTMLButtonElement => row.querySelector(`button[aria-label="${label}"]`);

  it('lists what is shared, and marks the links that work once', () => {
    open();
    expect(posts.getSharedLinks).toHaveBeenCalledWith(false);
    expect(rows().map(row => row.querySelector('.link-symbol').getAttribute('aria-label')))
      .toEqual(['Burn after view', 'Regular link', 'Regular link']);
    expect(rows().map(row => row.querySelector('.link-symbol').textContent.trim())).toEqual(['local_fire_department', 'link', 'link']);
    expect(text(rows()[0])).toMatch(/^A video Video · Until \d+\/\d+\/98, /);
    expect(text(rows()[1])).toBe('A video Video · No end date');
    expect(text(rows()[2])).toBe('Untitled Playlist · No end date');
    expect(component.typeLabel(link({is_audio: true}))).toBe('Audio');
  });

  it('copies a link', () => {
    open();
    button(rows()[0], 'Copy to clipboard').click();
    expect(copy).toHaveBeenLastCalledWith('https://media.example.com/s/burn/OnlyOnce');
    expect(posts.openSnackBar).toHaveBeenLastCalledWith('Copied to clipboard!');

    copy.mockReturnValue(false);
    button(rows()[1], 'Copy to clipboard').click();
    expect(posts.openSnackBar).toHaveBeenLastCalledWith('Couldn\'t copy');
  });

  it('deletes a link once that is confirmed', () => {
    open();
    dialog.open.mockReturnValueOnce({afterClosed: () => of(undefined)});
    button(rows()[0], 'Delete').click();
    expect(dialog.open.mock.lastCall[1].data.dialogText).toContain('cannot be brought back');
    expect(posts.deleteSharedLink).not.toHaveBeenCalled();

    button(rows()[1], 'Delete').click();
    fixture.detectChanges();
    expect(dialog.open.mock.lastCall[1].data.dialogText).toContain('Sharing is turned off for A video');
    expect(posts.deleteSharedLink).toHaveBeenCalledWith(expect.objectContaining({id: 'file-1', burn: false}));
    expect(rows()).toHaveLength(2);
    expect(posts.openSnackBar).toHaveBeenLastCalledWith('Link deleted.');
  });

  it('looks again when a link could not be deleted, since somebody may have opened it', () => {
    open();
    posts.deleteSharedLink.mockReturnValueOnce(of({success: false}));
    button(rows()[0], 'Delete').click();
    fixture.detectChanges();
    expect(rows()).toHaveLength(3);

    posts.deleteSharedLink.mockReturnValueOnce(throwError(() => new Error('not found')));
    posts.getSharedLinks.mockReturnValue(of({links: []}));
    button(rows()[0], 'Delete').click();
    fixture.detectChanges();
    expect(posts.openSnackBar).toHaveBeenLastCalledWith('Couldn\'t delete that link.');
    expect(element().textContent).toContain('Nothing is shared');
  });

  it('gives an administrator everybody\'s, with their owners', () => {
    posts.user.role = 'admin';
    open();
    const others = new Subject<{links: SharedLink[]}>();
    posts.getSharedLinks.mockReturnValue(others);
    const [yours, everyones] = Array.from(element().querySelectorAll<HTMLButtonElement>('.whose-links button'));
    everyones.click();
    expect(posts.getSharedLinks).toHaveBeenLastCalledWith(true);

    // Back before it came, so it is not shown in place of your own.
    posts.getSharedLinks.mockReturnValue(of({links: [link()]}));
    yours.click();
    others.next({links: [link({user_name: 'Bob'}), link({user_name: 'Alice', id: 'file-2'})]});
    fixture.detectChanges();
    expect(rows()).toHaveLength(1);

    posts.getSharedLinks.mockReturnValue(of({links: [link({user_name: 'Bob'})]}));
    everyones.click();
    fixture.detectChanges();
    expect(text(rows()[0])).toBe('A video Video · No end date · Bob');
  });

  it('offers nobody else that', () => {
    open();
    expect(element().querySelector('.whose-links')).toBeNull();
    // Nobody has an account in single-user mode.
    posts.user = null;
    posts.config.Advanced.multi_user_mode = false;
    expect(component.can_see_all).toBe(false);
  });

  it('shows a long list in pages, and the last one that is left', () => {
    posts.getSharedLinks.mockReturnValue(of({links: Array.from({length: 26}, (_, i) => link({id: `file-${i}`}))}));
    open();
    expect(rows()).toHaveLength(25);
    element().querySelector<HTMLButtonElement>('button[aria-label="Next page"]').click();
    fixture.detectChanges();
    expect(rows()).toHaveLength(1);
    expect(element().querySelector('.pager-range').textContent).toContain('26–26 of 26');

    button(rows()[0], 'Delete').click();
    fixture.detectChanges();
    expect(rows()).toHaveLength(25);
    expect(element().querySelector('.pager')).toBeNull();
  });

  it('says when the links could not be had', () => {
    posts.getSharedLinks.mockReturnValue(throwError(() => new Error('offline')));
    open();
    expect(element().textContent).toContain('Couldn\'t load the links');
  });
});
