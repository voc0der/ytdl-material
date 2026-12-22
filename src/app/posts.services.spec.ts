import { Subject } from 'rxjs';
import { OWN_LIBRARY_PAGES, PostsService } from './posts.services';

describe('PostsService route guard while browsing someone else\'s library', () => {
  const guard = (path: string, service: any) =>
    PostsService.prototype._canActivate.call(service, { routeConfig: { path } } as any);

  let service: any;

  beforeEach(() => {
    service = { hasPermission: vi.fn().mockReturnValue(true), viewLibrary: vi.fn() };
  });

  it.each(OWN_LIBRARY_PAGES)('goes back to your own library before opening %s', async path => {
    expect(await guard(path, service)).toBe(true);
    expect(service.viewLibrary).toHaveBeenCalledWith(null);
  });

  it.each(['home', 'player', 'settings', 'tasks'])('stays in the library you are browsing on %s', async path => {
    expect(await guard(path, service)).toBe(true);
    expect(service.viewLibrary).not.toHaveBeenCalled();
  });

  it('still refuses a page you have no permission for', async () => {
    service.hasPermission.mockReturnValue(false);

    expect(await guard('downloads', service)).toBe(false);
    expect(service.hasPermission).toHaveBeenCalledWith('downloads_manager');
  });
});

describe('PostsService shared links', () => {
  const canCreate = (service: object): boolean =>
    Object.getOwnPropertyDescriptor(PostsService.prototype, 'canCreateBurnLinks').get.call(service);

  it('offers links that work once when they are on, to those who may share', () => {
    const service = {config: {Extra: {allow_burn_links: true}}, isShadowReadOnly: false, hasPermission: vi.fn().mockReturnValue(true)};
    expect(canCreate(service)).toBe(true);
    expect(service.hasPermission).toHaveBeenCalledWith('sharing');

    expect(canCreate({...service, hasPermission: () => false})).toBe(false);
    expect(canCreate({...service, isShadowReadOnly: true})).toBe(false);
    expect(canCreate({...service, config: {Extra: {}}})).toBe(false);
    // Asked for by a page before the settings have come.
    expect(canCreate({...service, config: null})).toBe(false);
  });

  it('says which link was deleted, once it was', () => {
    const link = {type: 'file', id: 'file-1', burn: false} as any;
    const answer = new Subject<{success: boolean}>();
    const service = {path: '/api/', http: {post: vi.fn().mockReturnValue(answer)}, shared_link_deleted: new Subject()};
    const deleted = vi.fn();
    service.shared_link_deleted.subscribe(deleted);

    PostsService.prototype.deleteSharedLink.call(service, link).subscribe();
    expect(service.http.post.mock.lastCall.slice(0, 2)).toEqual(['/api/deleteSharedLink', link]);
    answer.next({success: false});
    expect(deleted).not.toHaveBeenCalled();
    answer.next({success: true});
    expect(deleted).toHaveBeenCalledWith(link);
  });
});
