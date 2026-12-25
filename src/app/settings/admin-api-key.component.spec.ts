import { Clipboard } from '@angular/cdk/clipboard';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { configureTestBed } from '../../testing/test-bed';
import { PostsService } from 'app/posts.services';
import { AdminAPIKeyComponent } from './admin-api-key.component';

// Generating and revoking a key as the settings page shows them is in settings-view.spec.ts.
describe('AdminAPIKeyComponent when something fails', () => {
  let fixture: ComponentFixture<AdminAPIKeyComponent>;
  let posts: any;
  let clipboard: any;
  const failure = throwError(() => new Error('offline'));

  const text = () => fixture.nativeElement.textContent.replace(/\s+/g, ' ');
  const press = (label: string) => {
    ([...fixture.nativeElement.querySelectorAll('button')] as HTMLButtonElement[]).find(button => button.textContent.includes(label)).click();
    fixture.detectChanges();
  };

  function render(status: any) {
    posts.getAdminAPIKeyStatus.mockReturnValue(status);
    fixture = TestBed.createComponent(AdminAPIKeyComponent);
    fixture.detectChanges();
  }

  beforeEach(() => {
    posts = {
      getAdminAPIKeyStatus: vi.fn(),
      generateAdminAPIKey: vi.fn().mockReturnValue(of({id: 'key-1', token: 'shown-once'})),
      revokeAdminAPIKey: vi.fn(),
      openSnackBar: vi.fn()
    };
    clipboard = {copy: vi.fn()};
    configureTestBed({
      imports: [AdminAPIKeyComponent],
      providers: [{provide: PostsService, useValue: posts}, {provide: Clipboard, useValue: clipboard}]
    });
  });

  it('offers to read the status again when it could not be', () => {
    render(failure);
    expect(posts.openSnackBar).toHaveBeenCalledWith('Could not load the admin API key status.');

    posts.getAdminAPIKeyStatus.mockReturnValue(of({source: 'unset'}));
    press('Retry');
    expect(text()).toContain('Generate');
    expect(text()).not.toContain('Retry');
  });

  it('reads the status again after a key could not be generated, in case one was', () => {
    render(of({source: 'unset'}));
    posts.generateAdminAPIKey.mockReturnValue(failure);
    posts.getAdminAPIKeyStatus.mockReturnValue(of({source: 'generated', id: 'key-1'}));
    press('Generate');
    expect(posts.openSnackBar).toHaveBeenCalledExactlyOnceWith('Could not generate a token.');
    expect(text()).toContain('Revoke');
  });

  it('keeps a key that could not be revoked, and has none to revoke without one', () => {
    render(of({source: 'generated', id: 'key-1'}));
    posts.revokeAdminAPIKey.mockReturnValue(failure);
    press('Revoke');
    expect(posts.revokeAdminAPIKey).toHaveBeenCalledExactlyOnceWith('key-1');
    expect(posts.openSnackBar).toHaveBeenCalledExactlyOnceWith('Could not revoke that token.');
    expect(text()).toContain('Revoke');

    fixture.componentInstance.status = {source: 'unset'};
    fixture.componentInstance.revoke();
    expect(posts.revokeAdminAPIKey).toHaveBeenCalledTimes(1);
  });

  it('copies a new key, or says to select it by hand', () => {
    render(of({source: 'unset'}));
    fixture.componentInstance.copy();
    expect(clipboard.copy).not.toHaveBeenCalled();

    press('Generate');
    clipboard.copy.mockReturnValueOnce(true).mockReturnValueOnce(false);
    press('Copy');
    expect(clipboard.copy).toHaveBeenCalledWith('shown-once');
    expect(posts.openSnackBar).toHaveBeenLastCalledWith('Token copied to the clipboard.');
    press('Copy');
    expect(posts.openSnackBar).toHaveBeenLastCalledWith('Could not copy automatically -- select the token and copy it.');
  });
});
