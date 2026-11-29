import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, output, signal, viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Subject, catchError, debounceTime, distinctUntilChanged, map, of, switchMap, tap } from 'rxjs';
import { MarketService, errMsg } from './api';
import { SearchHit } from './models';

@Component({
  selector: 'tz-search',
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:click)': 'onDocClick($event)' },
  template: `
    <div class="box">
      <input #inp type="search" placeholder="Search company to add…  ( / )" autocomplete="off" spellcheck="false"
        aria-label="Search company" [ngModel]="q()" (ngModelChange)="onType($event)"
        (focus)="open.set(true)" (keydown)="onKey($event)" />
      @if (open() && q().trim().length >= 2) {
        <ul class="dd" role="listbox">
          @if (busy()) { <li class="msg">Searching…</li> }
          @else if (err()) { <li class="msg bad">{{ err() }}</li> }
          @else if (!hits().length) { <li class="msg">No Indian (NSE/BSE) match for "{{ q().trim() }}"</li> }
          @for (h of hits(); track h.symbol; let i = $index) {
            <li role="option" [class.hl]="i === idx()" [attr.aria-selected]="i === idx()"
                (mouseenter)="idx.set(i)" (click)="add(h)">
              <span class="nm">{{ h.name }}<small>{{ h.symbol }} · {{ h.exchange }}</small></span>
              @if (have().has(h.symbol)) { <em>added</em> } @else { <b>+ Add</b> }
            </li>
          }
        </ul>
      }
    </div>
  `,
  styles: `
    .box { position: relative; }
    input { width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px;
      padding: 9px 12px; font-size: 14px; &:focus { outline: 2px solid var(--accent); outline-offset: -1px; } }
    .dd { position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 20; margin: 0; padding: 4px; list-style: none;
      background: var(--panel); border: 1px solid var(--border); border-radius: 8px; box-shadow: 0 8px 24px #0005; max-height: 340px; overflow-y: auto; }
    li { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 6px; cursor: pointer; font-size: 14px; }
    li.hl { background: var(--hover); }
    li.msg { color: var(--muted); cursor: default; font-size: 13px; } li.msg.bad { color: #ef5350; }
    .nm { display: grid; min-width: 0; small { color: var(--muted); font-size: 11px; } }
    b { color: var(--accent); font-size: 12px; white-space: nowrap; } em { color: var(--muted); font-size: 12px; font-style: normal; }
  `,
})
export class SymbolSearch {
  private readonly svc = inject(MarketService);
  private readonly el = inject(ElementRef<HTMLElement>);
  readonly added = output<string>();

  protected readonly q = signal('');
  protected readonly open = signal(false);
  protected readonly busy = signal(false);
  protected readonly err = signal('');
  protected readonly hits = signal<SearchHit[]>([]);
  protected readonly idx = signal(0);
  protected readonly have = computed(() => new Set(this.svc.symbols().map((s) => s.symbol)));
  private readonly inp = viewChild.required<ElementRef<HTMLInputElement>>('inp');
  private readonly terms = new Subject<string>();

  constructor() {
    const sub = this.terms
      .pipe(
        map((t) => t.trim()),
        distinctUntilChanged(),
        debounceTime(300),
        tap((t) => { this.err.set(''); this.busy.set(t.length >= 2); if (t.length < 2) this.hits.set([]); }),
        switchMap((t) =>
          t.length < 2
            ? of(null)
            : this.svc.search(t).pipe(catchError((e) => { this.err.set(errMsg(e, 'Search failed')); return of(null); })),
        ),
      )
      .subscribe((r) => {
        this.busy.set(false);
        if (r) { this.hits.set(r); this.idx.set(0); }
      });
    inject(DestroyRef).onDestroy(() => sub.unsubscribe());
  }

  focus() {
    this.inp().nativeElement.focus();
  }

  protected onType(v: string) {
    this.q.set(v);
    this.open.set(true);
    this.terms.next(v);
  }

  protected onKey(e: KeyboardEvent) {
    const n = this.hits().length;
    if (e.key === 'ArrowDown' && n) { e.preventDefault(); this.idx.set((this.idx() + 1) % n); }
    else if (e.key === 'ArrowUp' && n) { e.preventDefault(); this.idx.set((this.idx() - 1 + n) % n); }
    else if (e.key === 'Enter') { const h = this.hits()[this.idx()]; if (h) { e.preventDefault(); this.add(h); } }
    else if (e.key === 'Escape') { this.open.set(false); this.inp().nativeElement.blur(); }
  }

  protected onDocClick(e: Event) {
    if (!this.el.nativeElement.contains(e.target)) this.open.set(false);
  }

  protected add(h: SearchHit) {
    if (this.have().has(h.symbol)) {
      this.added.emit(h.symbol); // already there: just jump to it
      this.reset();
      return;
    }
    this.svc.addToWatchlist(h).subscribe({
      next: () => { this.svc.toast(`${h.name} added`, 'info'); this.added.emit(h.symbol); this.reset(); },
      error: (e) => this.svc.toast(errMsg(e, 'Could not add stock'), 'error'),
    });
  }

  private reset() {
    this.q.set('');
    this.hits.set([]);
    this.open.set(false);
    this.terms.next('');
  }
}
