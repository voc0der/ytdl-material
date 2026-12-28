import { ChangeDetectionStrategy, Component } from '@angular/core';
import { MediaLibraryComponent } from '../media-library/media-library.component';

/** The Watch later page: the library, with only the files marked for it. */
@Component({
  selector: 'app-watch-later',
  template: '<app-media-library [watchLater]="true"></app-media-library>',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [MediaLibraryComponent]
})
export class WatchLaterComponent {}
