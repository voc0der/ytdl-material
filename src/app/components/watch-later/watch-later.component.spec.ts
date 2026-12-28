import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { configureTestBed } from '../../../testing/test-bed';
import { MediaLibraryComponent } from '../media-library/media-library.component';
import { WatchLaterComponent } from './watch-later.component';

describe('WatchLaterComponent', () => {
  it('is the library, limited to the files marked for it', async () => {
    await configureTestBed({imports: [WatchLaterComponent]}).compileComponents();
    const fixture = TestBed.createComponent(WatchLaterComponent);
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(MediaLibraryComponent)).componentInstance.watchLater).toBe(true);
  });
});
