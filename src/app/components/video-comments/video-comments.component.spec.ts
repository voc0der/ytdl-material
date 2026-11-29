import { ComponentFixture, TestBed } from '@angular/core/testing';
import { VideoComment } from '../../../api-types';
import { configureTestBed } from '../../../testing/test-bed';
import { buildThreads, VideoCommentsComponent } from './video-comments.component';

describe('VideoCommentsComponent', () => {
  let fixture: ComponentFixture<VideoCommentsComponent>;
  let component: VideoCommentsComponent;
  let observed: Element[];

  const comments: VideoComment[] = [
    {id: 'a', parent: null, text: 'First <b>not markup</b> https://example.com', author: '@zoe', like_count: 4800000,
      is_pinned: true, is_favorited: true, author_is_verified: true, edited: true, timestamp: 0},
    {id: 'a.1', parent: 'a', text: 'A reply', author: 'Uploader', author_is_uploader: true},
    {id: 'a.1.1', parent: 'a.1', text: 'A reply to the reply', author: '@amy'},
    {id: 'b', parent: null, text: 'Second\n'.repeat(8), author: ''},
    {id: 'z.1', parent: 'z', text: 'Its comment is missing'}
  ];

  const set = (inputs: Partial<VideoCommentsComponent>) => {
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  };
  const element = () => fixture.nativeElement as HTMLElement;

  beforeEach(async () => {
    observed = [];
    vi.stubGlobal('IntersectionObserver', class {
      observe(target: Element) { observed.push(target); }
      disconnect() {}
    });
    await configureTestBed({imports: [VideoCommentsComponent]}).compileComponents();
    fixture = TestBed.createComponent(VideoCommentsComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => vi.unstubAllGlobals());

  it('keeps the source order, with every reply under the comment it belongs to', () => {
    const threads = buildThreads(comments);
    expect(threads.map(thread => thread.id)).toEqual(['a', 'b', 'z.1']);
    expect(threads[0].replies.map(reply => reply.id)).toEqual(['a.1', 'a.1.1']);
    expect([threads[0].initial, threads[1].initial]).toEqual(['Z', '?']);
  });

  it('draws comments as text, with replies closed until asked for', () => {
    set({comments});
    expect(element().querySelector('.comments-meta').textContent).toContain('5 comments');
    expect(element().querySelector('.comment-text b')).toBeNull();
    expect(element().querySelector('.comment-text a').getAttribute('href')).toBe('https://example.com/');
    expect(element().textContent).toContain('Pinned');
    expect(element().querySelector('img')).toBeNull();
    expect(element().querySelectorAll('.comment-reply').length).toBe(0);

    const toggle = element().querySelector<HTMLButtonElement>('.replies-toggle');
    expect(toggle.textContent).toContain('2 replies');
    toggle.click();
    fixture.detectChanges();
    expect(element().querySelectorAll('.comment-reply').length).toBe(2);

    // A refreshed list leaves what was opened open.
    set({comments: [...comments]});
    expect(element().querySelectorAll('.comment-reply').length).toBe(2);
  });

  it('cuts a long comment short until asked for in full', () => {
    set({comments});
    expect(element().querySelectorAll('.comment-text.clamped').length).toBe(1);
    component.toggle(component.openText, 'b');
    fixture.detectChanges();
    expect(element().querySelectorAll('.comment-text.clamped').length).toBe(0);
  });

  it('has no end to reach when there is nothing more to ask for', () => {
    set({comments, canLoadMore: false});
    expect(element().querySelector('.comments-end')).toBeNull();
    expect(observed).toEqual([]);
  });

  it('asks for more on reaching the end, once each time, but not for being there already', () => {
    const asked = vi.fn();
    component.loadMore.subscribe(asked);
    set({comments, canLoadMore: true});
    expect(observed.length).toBe(1);

    // A short list is on screen as soon as it appears.
    component.onEndVisibility(true);
    expect(asked).not.toHaveBeenCalled();

    component.onEndVisibility(false);
    component.onEndVisibility(true);
    component.onEndVisibility(true);
    expect(asked).toHaveBeenCalledTimes(1);

    element().querySelector<HTMLButtonElement>('.load-more').click();
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('shows that it is loading, or why it could not, with a way to try again', () => {
    const asked = vi.fn();
    component.loadMore.subscribe(asked);
    set({comments, canLoadMore: true, loadingMore: true});
    expect(element().querySelector('.comments-end').textContent).toContain('Loading more comments');

    set({loadingMore: false, error: 'Rate limited'});
    expect(element().querySelector('.comments-end').textContent).toContain('Rate limited');
    element().querySelector<HTMLButtonElement>('.retry').click();
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
