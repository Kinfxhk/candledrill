// SPDX-License-Identifier: AGPL-3.0-or-later
// Viewport-clamped, keyboard-accessible context menu. One menu at a time.

export interface ContextMenuItem {
  /** Becomes `data-testid="ctx-${id}"` unless `testid` is set. */
  id: string;
  testid?: string;
  label?: string;
  /** Inline SVG markup (static). */
  icon?: string;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  separator?: boolean;
  onSelect?: () => void;
  /** Inline color / width / dash row. Does not close the menu. */
  swatches?: {
    colors: readonly string[];
    color: string;
    width: 1 | 2 | 3;
    dashed: boolean;
    onColor: (color: string) => void;
    onWidth: (width: 1 | 2 | 3) => void;
    onDashed: (dashed: boolean) => void;
  };
}

let open: HTMLElement | undefined;
let closer: ((ev: Event) => void) | undefined;
let onKey: ((ev: KeyboardEvent) => void) | undefined;

export function closeContextMenu(): void {
  if (onKey) document.removeEventListener('keydown', onKey, true);
  if (closer) {
    document.removeEventListener('pointerdown', closer, true);
    document.removeEventListener('contextmenu', closer, true);
  }
  onKey = undefined;
  closer = undefined;
  open?.remove();
  open = undefined;
}

function itemTestId(item: ContextMenuItem): string {
  return item.testid ?? `ctx-${item.id}`;
}

function focusables(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(
    (el) => el.getAttribute('aria-disabled') !== 'true' && !el.hasAttribute('disabled'),
  );
}

/** Open a menu at viewport coordinates. Replaces any menu already open. */
export function openContextMenu(x: number, y: number, items: ContextMenuItem[]): HTMLElement {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.dataset.testid = 'context-menu';
  menu.setAttribute('role', 'presentation');
  const body = document.createElement('div');
  body.className = 'ctx-menu-body';
  body.dataset.testid = 'bar-menu';
  body.setAttribute('role', 'menu');
  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      sep.setAttribute('role', 'separator');
      body.append(sep);
      continue;
    }
    if (item.swatches) {
      body.append(swatchRow(item));
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ctx-item${item.danger ? ' danger' : ''}`;
    btn.dataset.testid = itemTestId(item);
    btn.setAttribute('role', 'menuitem');
    if (item.disabled) {
      btn.disabled = true;
      btn.setAttribute('aria-disabled', 'true');
    }
    if (item.icon) {
      const ico = document.createElement('span');
      ico.className = 'ctx-ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.innerHTML = item.icon;
      btn.append(ico);
    }
    const label = document.createElement('span');
    label.className = 'ctx-label';
    label.textContent = item.label ?? '';
    btn.append(label);
    if (item.shortcut) {
      const k = document.createElement('span');
      k.className = 'ctx-key';
      k.textContent = item.shortcut;
      btn.append(k);
    }
    btn.addEventListener('click', () => {
      if (item.disabled) return;
      const fn = item.onSelect;
      closeContextMenu();
      fn?.();
    });
    body.append(btn);
  }
  menu.append(body);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth - 8)
    menu.style.left = `${Math.max(8, window.innerWidth - rect.width - 8)}px`;
  if (rect.bottom > window.innerHeight - 8)
    menu.style.top = `${Math.max(8, window.innerHeight - rect.height - 8)}px`;
  open = menu;
  const itemsEls = focusables(body);
  itemsEls[0]?.focus();
  onKey = (ev: KeyboardEvent) => {
    if (!open) return;
    const list = focusables(body);
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeContextMenu();
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault();
      if (!list.length) return;
      const next =
        ev.key === 'Home'
          ? 0
          : ev.key === 'End'
            ? list.length - 1
            : ev.key === 'ArrowDown'
              ? (i + 1 + list.length) % list.length
              : (i - 1 + list.length) % list.length;
      list[i < 0 ? 0 : next]?.focus();
    }
  };
  document.addEventListener('keydown', onKey, true);
  closer = (ev: Event) => {
    if (menu.contains(ev.target as Node)) return;
    closeContextMenu();
  };
  setTimeout(() => {
    if (open !== menu || !closer) return;
    document.addEventListener('pointerdown', closer, true);
    document.addEventListener('contextmenu', closer, true);
  }, 0);
  return menu;
}

function swatchRow(item: ContextMenuItem): HTMLElement {
  const spec = item.swatches!;
  const row = document.createElement('div');
  row.className = 'ctx-swatches';
  row.dataset.testid = item.testid ?? 'ctx-style';
  row.setAttribute('role', 'group');
  if (item.label) row.setAttribute('aria-label', item.label);
  for (const color of spec.colors) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ctx-swatch';
    b.dataset.testid = `ctx-color-${color.slice(1)}`;
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', String(spec.color.toLowerCase() === color.toLowerCase()));
    b.setAttribute('aria-label', color);
    b.style.background = color;
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      spec.onColor(color);
      for (const other of row.querySelectorAll<HTMLButtonElement>('.ctx-swatch'))
        other.setAttribute('aria-checked', String(other === b));
    });
    row.append(b);
  }
  for (const w of [1, 2, 3] as const) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ctx-width';
    b.dataset.testid = `ctx-width-${w}`;
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', String(spec.width === w));
    b.textContent = String(w);
    b.title = `${w}px`;
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      spec.onWidth(w);
      for (const other of row.querySelectorAll<HTMLButtonElement>('.ctx-width'))
        other.setAttribute('aria-checked', String(other === b));
    });
    row.append(b);
  }
  const dash = document.createElement('button');
  dash.type = 'button';
  dash.className = 'ctx-dash';
  dash.dataset.testid = 'ctx-dashed';
  dash.setAttribute('role', 'menuitemcheckbox');
  dash.setAttribute('aria-checked', String(spec.dashed));
  dash.textContent = '– –';
  dash.title = 'Dashed';
  dash.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const next = dash.getAttribute('aria-checked') !== 'true';
    dash.setAttribute('aria-checked', String(next));
    spec.onDashed(next);
  });
  row.append(dash);
  return row;
}

/** Still pointer held ~550ms opens `open` (mobile long-press). Movement cancels it. */
export function bindLongPress(el: HTMLElement, openAt: (x: number, y: number) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { x: number; y: number } | null = null;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    start = null;
  };
  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY };
    clearTimeout(timer);
    timer = setTimeout(() => {
      const held = start;
      clear();
      if (held) openAt(held.x, held.y);
    }, 550);
  };
  const move = (e: PointerEvent) => {
    if (!start || !timer) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) clear();
  };
  el.addEventListener('pointerdown', down);
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', clear);
  el.addEventListener('pointercancel', clear);
  return () => {
    clear();
    el.removeEventListener('pointerdown', down);
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', clear);
    el.removeEventListener('pointercancel', clear);
  };
}
