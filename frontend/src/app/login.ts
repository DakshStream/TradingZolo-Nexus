import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MarketService, errMsg } from './api';

@Component({
  selector: 'tz-login',
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="card" (ngSubmit)="submit()">
      <h1>Trading<span>Zolo</span></h1>
      <p class="sub">Sign in to see your watchlist, alerts and portfolio.</p>
      @if (svc.authNotice() || error()) {
        <div class="err" role="alert">{{ error() || svc.authNotice() }}</div>
      }
      <label>Username
        <input name="u" [(ngModel)]="username" autocomplete="username" autofocus required />
      </label>
      <label>Password
        <input name="p" type="password" [(ngModel)]="password" autocomplete="current-password" required />
      </label>
      <button type="submit" [disabled]="busy() || !username || !password">
        {{ busy() ? 'Signing in…' : 'Sign in' }}
      </button>
    </form>
  `,
  styles: `
    :host { display: grid; place-items: center; min-height: 100vh; padding: 16px; }
    .card { width: 100%; max-width: 360px; display: grid; gap: 14px; padding: 28px; background: var(--panel);
      border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 8px 32px #0003; }
    h1 { margin: 0; font-size: 24px; span { color: var(--accent); } }
    .sub { margin: 0; color: var(--muted); font-size: 14px; }
    label { display: grid; gap: 6px; font-size: 13px; color: var(--muted); }
    input { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px;
      padding: 10px 12px; font-size: 15px; &:focus { outline: 2px solid var(--accent); outline-offset: -1px; } }
    button { padding: 11px; border: 0; border-radius: 8px; background: var(--accent); color: #04110f;
      font-weight: 600; font-size: 15px; cursor: pointer; &:disabled { opacity: .5; cursor: default; } }
    .err { background: #ef535022; color: #ef5350; border: 1px solid #ef535055; border-radius: 8px; padding: 8px 12px; font-size: 13px; }
  `,
})
export class Login {
  protected readonly svc = inject(MarketService);
  protected username = '';
  protected password = '';
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected submit() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.svc.login(this.username.trim(), this.password).subscribe({
      error: (e) => {
        this.busy.set(false);
        this.error.set(errMsg(e, 'Sign in failed'));
      },
    });
  }
}
