import { Component, ElementRef, EventEmitter, OnInit, OnDestroy, Output, ChangeDetectionStrategy } from '@angular/core';
import { Router } from '@angular/router';
import { PostsService } from 'app/posts.services';
import { Notification, NotificationType } from 'api-types';
import { NotificationAction } from 'api-types/models/NotificationAction';
import { filter, take } from 'rxjs/operators';
import { Subscription } from 'rxjs';
import { NotificationsListComponent, NOTIFICATION_ROW_HEIGHT } from '../notifications-list/notifications-list.component';
import { MatIcon } from '@angular/material/icon';
import { KeyValuePipe } from '@angular/common';

@Component({
    selector: 'app-notifications',
    templateUrl: './notifications.component.html',
    styleUrls: ['./notifications.component.css'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [NotificationsListComponent, MatIcon, KeyValuePipe]
})
export class NotificationsComponent implements OnInit, OnDestroy {

  notifications: Notification[] = null;
  filtered_notifications: Notification[] = null;
  list_height = '65vh';
  private notificationsSubscription: Subscription;

  @Output() notificationCount = new EventEmitter<number>();
  // How many of the unread ones say that something failed, which is what turns the bell red.
  @Output() failedNotificationCount = new EventEmitter<number>();

  notificationFilters: { [key in NotificationType]: {key: string, label: string} } = {
    download_complete: {
      key: 'download_complete',
      label: $localize`Download completed`
    },
    download_error: {
      key: 'download_error',
      label: $localize`Download error`
    },
    task_finished: {
      key: 'task_finished',
      label: $localize`Task`
    },
  };

  selectedFilters: string[] = [];

  readonly filtersLabel = $localize`:Notification filters group label:Filter notifications`;

  constructor(public postsService: PostsService, private router: Router, private elRef: ElementRef) { }

  ngOnInit(): void {
    this.notificationsSubscription = this.postsService.notifications_changed.subscribe(() => this.getNotifications());
    // wait for init
    if (this.postsService.initialized) {
      this.getNotifications();
    } else {
      this.postsService.service_initialized
        .pipe(filter(Boolean), take(1))
        .subscribe(() => this.getNotifications());
    }
  }

  ngOnDestroy(): void {
    this.notificationsSubscription?.unsubscribe();
  }

  getNotifications(): void {
    // Nobody is logged in to have any.
    if (!this.postsService.hasSession()) return;
    this.postsService.getNotifications().subscribe(res => {
      this.notifications = res['notifications'];
      this.notifications.sort((a, b) => b.timestamp - a.timestamp);
      this.emitCounts();

      this.filterNotifications();
    });
  }

  notificationAction(action_info: {notification: Notification, action: NotificationAction}): void {
    switch (action_info['action']) {
      case NotificationAction.PLAY:
        this.router.navigate(['/'], {queryParams: {uid: action_info['notification']['data']['file_uid']}});
        break;
      case NotificationAction.VIEW_DOWNLOAD_ERROR:
        this.router.navigate(['downloads']);
        break;
      case NotificationAction.RETRY_DOWNLOAD:
        this.postsService.restartDownload(action_info['notification']['data']['download_uid']).subscribe(res => {
          this.postsService.openSnackBar($localize`Download restarted!`);
          this.deleteNotification(action_info['notification']['uid']);
        });
        break;
      case NotificationAction.VIEW_TASKS:
        this.router.navigate(['tasks']);
        break;
      default:
        console.error(`Notification action ${action_info['action']} does not exist!`);
        break;
    }
  }

  deleteNotification(uid: string): void {
    this.postsService.deleteNotification(uid).subscribe(res => {
      if (!this.notifications) return;
      this.notifications = this.notifications.filter(notification => notification['uid'] !== uid);
      this.filterNotifications();
      this.emitCounts();
    });
  }

  deleteAllNotifications(): void {
    this.postsService.deleteAllNotifications().subscribe(res => {
      this.notifications = [];
      this.filtered_notifications = [];
      this.getNotifications();
    });
    this.emitCounts([]);
  }

  setNotificationsToRead(): void {
    const uids = this.notifications.map(notification => notification.uid);
    this.postsService.setNotificationsToRead(uids).subscribe(res => {
      this.getNotifications();
    });
    this.emitCounts([]);
  }

  // The server files a download that was cancelled on purpose as a download error, but nothing
  // went wrong with it, so it is not counted as a failure.
  static isFailure(notification: Notification): boolean {
    return notification.type === NotificationType.DOWNLOAD_ERROR
      && notification.data?.download_error_type !== 'cancelled';
  }

  private emitCounts(notifications: Notification[] = this.notifications ?? []): void {
    const unread = notifications.filter(notification => !notification.read);
    this.notificationCount.emit(unread.length);
    this.failedNotificationCount.emit(unread.filter(NotificationsComponent.isFailure).length);
  }

  filterNotifications(): void {
    this.filtered_notifications = this.notifications.filter(notification => this.selectedFilters.length === 0 || this.selectedFilters.includes(notification.type));
    // We need to do this to get the virtual scroll component to have an appropriate height
    this.calculateListHeight();
  }

  toggleFilter(type: string): void {
    this.selectedFilters = this.selectedFilters.includes(type)
      ? this.selectedFilters.filter(entry => entry !== type)
      : [...this.selectedFilters, type];
    this.filterNotifications();
  }

  // The list is virtualized, so it needs a height of its own rather than one its rows give
  // it: as tall as the rows when there are few, and capped when there are many.
  calculateListHeight() {
    const calcHeight = this.filtered_notifications.length * NOTIFICATION_ROW_HEIGHT;
    this.list_height = calcHeight > window.innerHeight*0.6 ? '60vh' : `${calcHeight}px`;
  }

  originalOrder = (): number => {
    return 0;
  }

}
