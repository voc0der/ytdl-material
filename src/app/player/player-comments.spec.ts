import { of, Subject, throwError } from 'rxjs';
import { VideoComment } from '../../api-types';
import { PostsService } from '../posts.services';
import { COMMENT_POLL_INTERVAL_MS, CommentSource, PlayerComments } from './player-comments';

const comment = (id: string): VideoComment => ({id, text: id});
const source = (uid: string): CommentSource => ({uid, uuid: null, playlist_id: null, library: null});

describe('PlayerComments', () => {
  let posts: any;
  let notify: ReturnType<typeof vi.fn<(message: string) => void>>;
  let comments: PlayerComments;

  const saved = (items: VideoComment[] = [], extra = {}) => of({success: true, comments: items, fetched_at: items.length ? '2026-01-01T00:00:00Z' : null,
    supported: true, retrieving: false, can_retrieve: true, ...extra});
  const done = (items: VideoComment[], extra = {}) => of({success: true, status: 'complete', available: true, comments: items, has_more: true, ...extra});

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    posts = {
      config: {Extra: {enable_comments: true, allow_interactive_comment_scroll: true}},
      getComments: vi.fn().mockReturnValue(saved()),
      retrieveComments: vi.fn().mockReturnValue(of({success: true})),
      getCommentRetrievalStatus: vi.fn().mockReturnValue(done([comment('a')]))
    };
    notify = vi.fn<(message: string) => void>();
    comments = new PlayerComments(posts as PostsService, notify);
  });

  afterEach(() => {
    comments.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads a file once, with what its share needs, and follows the player to the next', () => {
    const shared = {uid: 'one', uuid: 'owner', playlist_id: 'list', library: null};
    comments.show(shared);
    comments.show(shared);
    expect(posts.getComments).toHaveBeenCalledTimes(1);
    expect(posts.getComments).toHaveBeenCalledWith('one', 'owner', 'list', null);

    posts.getComments.mockReturnValue(saved([comment('b')]));
    comments.show(source('two'));
    expect(comments.comments.map(item => item.id)).toEqual(['b']);
    comments.show(null);
    expect(comments.comments).toEqual([]);
    expect(comments.offerRetrieve).toBe(false);
  });

  it('drops an answer about a file the player has moved on from', () => {
    const late = new Subject<any>();
    posts.getComments.mockReturnValueOnce(late).mockReturnValue(saved());
    comments.show(source('one'));
    comments.show(source('two'));
    late.next({success: true, comments: [comment('stale')], supported: true, can_retrieve: true});
    expect(comments.comments).toEqual([]);
  });

  it('offers to retrieve them only while there are none and the viewer may', () => {
    comments.show(source('one'));
    expect(comments.offerRetrieve).toBe(true);
    for (const extra of [{supported: false}, {can_retrieve: false}]) {
      posts.getComments.mockReturnValue(saved([], extra));
      comments.show(source(JSON.stringify(extra)));
      expect(comments.offerRetrieve).toBe(false);
    }
    posts.getComments.mockReturnValue(saved([comment('a')]));
    comments.show(source('has-some'));
    expect(comments.offerRetrieve).toBe(false);
  });

  it('retrieves, asking how it goes until it is done, and then stops offering', () => {
    posts.getCommentRetrievalStatus.mockReturnValueOnce(of({success: true, status: 'running'}));
    comments.show(source('one'));
    comments.retrieve();
    comments.retrieve();
    expect(posts.retrieveComments).toHaveBeenCalledTimes(1);
    expect(posts.retrieveComments).toHaveBeenCalledWith('one', 1);
    expect(comments.retrieving).toBe(true);

    vi.advanceTimersByTime(COMMENT_POLL_INTERVAL_MS);

    expect(comments.retrieving).toBe(false);
    expect(comments.comments.map(item => item.id)).toEqual(['a']);
    expect(comments.offerRetrieve).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('says why there is still nothing to show', () => {
    comments.show(source('one'));
    for (const [response, message] of [
      [done([]), 'No comments found.'],
      [done([], {available: false}), 'Comments are turned off for this video.'],
      [of({success: true, status: 'failed', error: 'Private video'}), 'Private video']
    ] as const) {
      posts.getCommentRetrievalStatus.mockReturnValue(response);
      comments.retrieve();
      expect(notify).toHaveBeenLastCalledWith(message);
      expect(comments.offerRetrieve).toBe(true);
    }
    posts.retrieveComments.mockReturnValue(of({success: false, error: 'Too many'}));
    comments.retrieve();
    expect(notify).toHaveBeenLastCalledWith('Too many');
    posts.retrieveComments.mockReturnValue(throwError(() => 'offline'));
    comments.retrieve();
    expect(notify).toHaveBeenLastCalledWith('Couldn\'t retrieve the comments.');
    expect(comments.retrieving).toBe(false);
  });

  it('shows a file as one without comments when they cannot be read', () => {
    posts.getComments.mockReturnValue(throwError(() => 'offline'));
    comments.show(source('one'));
    expect(comments.comments).toEqual([]);
    expect(comments.offerRetrieve).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('Failed to get comments', 'offline');
  });

  it('gives up on a retrieval it can no longer ask about, or whose result it cannot read', () => {
    posts.getCommentRetrievalStatus.mockReturnValueOnce(throwError(() => 'offline'));
    comments.show(source('one'));
    comments.retrieve();
    expect(notify).toHaveBeenLastCalledWith('Couldn\'t retrieve the comments.');
    expect(comments.retrieving).toBe(false);

    // The server forgot the retrieval, and what it saved cannot be read either.
    posts.getCommentRetrievalStatus.mockReturnValue(of({success: true, status: null}));
    posts.getComments.mockReturnValue(throwError(() => 'offline'));
    comments.retrieve();
    expect(comments.retrieving).toBe(false);
    expect(comments.offerRetrieve).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('offers a later page again when the server has forgotten retrieving it', () => {
    posts.getComments.mockReturnValue(saved([comment('a')]));
    posts.getCommentRetrievalStatus.mockReturnValue(of({success: true, status: null}));
    comments.show(source('one'));
    comments.loadMore();
    expect(comments.comments.map(item => item.id)).toEqual(['a']);
    expect(comments.error).toBe('Couldn\'t retrieve the comments.');
    expect(comments.canLoadMore).toBe(true);
  });

  it('waits for a retrieval a download started, and reads what it saved', () => {
    posts.getComments.mockReturnValueOnce(saved([], {retrieving: true})).mockReturnValue(saved([comment('a')]));
    // A retrieval nobody asked about is forgotten as soon as it finishes.
    posts.getCommentRetrievalStatus.mockReturnValue(of({success: true, status: null}));

    comments.show(source('one'));

    expect(posts.retrieveComments).not.toHaveBeenCalled();
    expect(comments.retrieving).toBe(false);
    expect(comments.comments.map(item => item.id)).toEqual(['a']);
  });

  it('replaces the saved comments with what a later page read from the top', () => {
    posts.getComments.mockReturnValue(saved([comment('old-a'), comment('old-b')]));
    posts.getCommentRetrievalStatus.mockReturnValue(done([comment('new-b'), comment('old-a'), comment('c'), comment('d')],
      {fetched_at: '2026-02-02T00:00:00Z'}));
    comments.show(source('one'));
    expect(comments.canLoadMore).toBe(true);

    comments.loadMore();

    expect(posts.retrieveComments).toHaveBeenCalledWith('one', 2);
    expect(comments.comments.map(item => item.id)).toEqual(['new-b', 'old-a', 'c', 'd']);
    expect(comments.fetched_at).toBe('2026-02-02T00:00:00Z');
    comments.loadMore();
    expect(posts.retrieveComments).toHaveBeenLastCalledWith('one', 3);
  });

  it('stops at the end of the source, and keeps what it has when nothing comes back', () => {
    posts.getComments.mockReturnValue(saved([comment('a')]));
    posts.getCommentRetrievalStatus.mockReturnValue(done([]));
    comments.show(source('one'));
    comments.loadMore();
    expect(comments.comments.map(item => item.id)).toEqual(['a']);
    expect(comments.canLoadMore).toBe(false);
    comments.loadMore();
    expect(posts.retrieveComments).toHaveBeenCalledTimes(1);
  });

  it('shows why a page could not be read, and tries the same one again', () => {
    posts.getComments.mockReturnValue(saved([comment('a')]));
    posts.getCommentRetrievalStatus.mockReturnValueOnce(of({success: true, status: 'failed', error: 'Rate limited'}))
      .mockReturnValue(done([comment('a'), comment('b')], {has_more: false}));
    comments.show(source('one'));
    comments.loadMore();
    expect(comments.error).toBe('Rate limited');
    expect(comments.loading_more).toBe(false);

    comments.loadMore();

    expect(posts.retrieveComments.mock.calls).toEqual([['one', 2], ['one', 2]]);
    expect(comments.error).toBeNull();
    expect(comments.comments.length).toBe(2);
    expect(comments.canLoadMore).toBe(false);
  });

  it('never reads past what is saved unless interactive scrolling is on and allowed', () => {
    posts.getComments.mockReturnValue(saved([comment('a')]));
    posts.config.Extra.allow_interactive_comment_scroll = false;
    comments.show(source('one'));
    comments.loadMore();
    posts.config.Extra.allow_interactive_comment_scroll = true;
    posts.getComments.mockReturnValue(saved([comment('a')], {can_retrieve: false}));
    comments.show(source('two'));
    comments.loadMore();
    expect(posts.retrieveComments).not.toHaveBeenCalled();
  });
});
