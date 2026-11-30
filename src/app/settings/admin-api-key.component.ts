import { ChangeDetectionStrategy, Component, OnInit } from '@angular/core';
import { Clipboard } from '@angular/cdk/clipboard';
import { MatIcon } from '@angular/material/icon';
import { AdminAPIKeyStatus, PostsService } from 'app/posts.services';

@Component({
  selector: 'app-admin-api-key',
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [MatIcon],
  host: { class: 'settings-row' },
  template: `
    <div class="settings-row-text">
      <span class="settings-row-title" i18n>Admin API key</span>
      <span class="settings-row-hint" i18n>Grants full access to server settings and every user's library.</span>
      @if (status?.source === 'environment') {
        <span class="settings-row-hint" i18n="Setting set by an environment variable hint">Set with <code>{{environmentVariable}}</code>.</span>
      }
      @if (newKey) {
        <div role="status">
          <div class="settings-row-hint" i18n="New API token warning">Copy this now &mdash; it is not shown again.</div>
          <code class="secret">{{newKey}}</code>
        </div>
        <div class="actions">
          <button type="button" class="kit-chip kit-primary" (click)="copy()"><mat-icon>content_copy</mat-icon><span i18n>Copy</span></button>
          <button type="button" class="kit-chip" (click)="newKey = null" i18n>Done</button>
        </div>
      }
    </div>
    @if (status?.source === 'unset') {
      <button type="button" class="kit-chip" [disabled]="busy" (click)="generate()" i18n>Generate</button>
    } @else if (status?.source === 'generated') {
      <button type="button" class="kit-chip kit-danger" [disabled]="busy" (click)="revoke()" i18n>Revoke</button>
    } @else if (!status && busy) {
      <span role="status" i18n>Loading…</span>
    } @else if (!status) {
      <button type="button" class="kit-chip" (click)="load()" i18n>Retry</button>
    }
  `,
  styles: [`.secret { overflow-wrap: anywhere; user-select: all; } .actions { display: flex; flex-wrap: wrap; gap: 8px; }`]
})
export class AdminAPIKeyComponent implements OnInit {
  readonly environmentVariable = 'ytdl_admin_api_key';
  status: AdminAPIKeyStatus | null = null;
  newKey: string | null = null;
  busy = false;

  constructor(private posts: PostsService, private clipboard: Clipboard) {}

  ngOnInit() { this.load(); }

  load() {
    this.busy = true;
    this.newKey = null;
    this.posts.getAdminAPIKeyStatus().subscribe({
      next: status => { this.status = status; this.busy = false; },
      error: () => {
        this.status = null;
        this.busy = false;
        this.posts.openSnackBar($localize`Could not load the admin API key status.`);
      }
    });
  }

  generate() {
    this.busy = true;
    this.posts.generateAdminAPIKey().subscribe({
      next: ({id, token}) => {
        this.status = {source: 'generated', id};
        this.newKey = token;
        this.busy = false;
      },
      error: () => {
        this.posts.openSnackBar($localize`Could not generate a token.`);
        this.load();
      }
    });
  }

  revoke() {
    if (this.status?.source !== 'generated') return;
    this.busy = true;
    this.posts.revokeAdminAPIKey(this.status.id).subscribe({
      next: () => {
        this.newKey = null;
        this.status = {source: 'unset'};
        this.busy = false;
      },
      error: () => {
        this.posts.openSnackBar($localize`Could not revoke that token.`);
        this.load();
      }
    });
  }

  copy() {
    if (this.newKey) this.posts.openSnackBar(this.clipboard.copy(this.newKey)
      ? $localize`Token copied to the clipboard.`
      : $localize`Could not copy automatically -- select the token and copy it.`);
  }
}
