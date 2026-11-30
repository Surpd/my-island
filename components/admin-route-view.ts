'use client';

import { useCallback, useLayoutEffect, useRef } from 'react';

type View = { top: number; anchor?: string; offset?: number; today?: string; table?: { top: number; left: number; offset: number } };
const savedPaths = new Set(['/admin', '/admin/analytics', '/admin/operations/day']);

export function adminReturnPath(value: string | null | undefined): string | null {
  if (!value || !/^\/admin(?:\/(?:analytics|journals|operations\/day|schedule\/published))?(?:\?|$)/.test(value)) return null;
  return value;
}

export function adminTodayReturnPath(value: string | null | undefined): string | null {
  if (!value || !/^\/admin(?:\?|$)/.test(value)) return null;
  const [path, query] = value.split('?');
  const params = new URLSearchParams(query);
  if (path !== '/admin' || [...params.keys()].some(name => name !== 'day' && name !== 'return_widget')) return null;
  if (params.has('day') && !/^\d{4}-\d{2}-\d{2}$/.test(params.get('day') || '')) return null;
  if (params.has('return_widget') && !/^[\w:-]{1,128}$/.test(params.get('return_widget') || '')) return null;
  return value;
}

export function adminOperationsReturnPath(value: string | null | undefined): string | null {
  if (!value?.startsWith('/admin/operations/day?')) return null;
  const params = new URLSearchParams(value.split('?')[1]);
  if ([...params.keys()].some(name => !['day', 'view', 'compare', 'return_to'].includes(name))) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.get('day') || '')) return null;
  if (!['changes', 'problems'].includes(params.get('view') || '')) return null;
  if (params.has('compare') && !['template', 'revision', 'calendar'].includes(params.get('compare') || '')) return null;
  if (params.has('return_to') && !adminTodayReturnPath(params.get('return_to'))) return null;
  return value;
}

export function adminViewKey(path: string, search: string) {
  if (!savedPaths.has(path)) return '';
  const params = new URLSearchParams(search);
  params.delete('role');
  params.delete('return_widget');
  params.sort();
  const query = params.toString();
  return path + (query ? '?' + query : '');
}

function scrollAnchors() {
  return [...document.querySelectorAll<HTMLElement>('[data-admin-scroll-anchor]')];
}

function todayDate() {
  return document.querySelector<HTMLElement>('[data-admin-today-day]')?.dataset.adminTodayDay;
}

function saveView(widget?: string): View {
  const today = todayDate();
  const available = scrollAnchors();
  const card = widget && available.find(element => element.dataset.adminScrollAnchor === 'widget:' + widget);
  const anchors = card ? available.filter(element => card.contains(element)) : available;
  // Inside a long widget, a visible list or row is more precise than its card.
  const contents = anchors.filter(element => element.hasAttribute('data-admin-scroll-detail'));
  const sections = anchors.filter(element => !element.hasAttribute('data-admin-scroll-detail'));
  for (const element of [...contents.filter(element => element.tagName === 'LI'), ...contents, ...sections]) {
    const box = element.getBoundingClientRect();
    const scrollport = element.closest<HTMLElement>('.analytics-table-scroll');
    const tableBox = scrollport?.getBoundingClientRect();
    const top = Math.max(80, tableBox?.top ?? 0);
    const bottom = Math.min(window.innerHeight, tableBox?.bottom ?? window.innerHeight);
    if (box.height <= 0 || box.bottom <= top || box.top >= bottom) continue;
    return { top: window.scrollY, today, anchor: element.dataset.adminScrollAnchor, offset: box.top,
      table: scrollport && tableBox ? { top: scrollport.scrollTop, left: scrollport.scrollLeft, offset: box.top - tableBox.top } : undefined };
  }
  return { top: window.scrollY, today };
}

export function useAdminRouteScroll(path: string, search: string, account: string, currentKey: () => string) {
  const state = useRef<{ account: string; views: Map<string, View> }>({ account, views: new Map() });
  const pending = useRef(false);
  const save = useCallback((key: string, widget?: string) => {
    const current = state.current;
    if (key && !pending.current && current.account === account) {
      const view = saveView(widget);
      const keys = key === '/admin' && view.today ? [key, '/admin?day=' + view.today] : [key];
      if (widget) keys.push(...keys.map(route => route + '#widget:' + widget));
      for (const routeKey of keys) {
        current.views.delete(routeKey);
        current.views.set(routeKey, view);
        if (current.views.size > 30) current.views.delete(current.views.keys().next().value || '');
      }
    }
  }, [account]);

  useLayoutEffect(() => {
    if (state.current.account !== account) state.current = { account, views: new Map() };
    const key = adminViewKey(path, search);
    if (!key || !account) return;
    const widget = new URLSearchParams(search).get('return_widget');
    const stored = (widget ? state.current.views.get(key + '#widget:' + widget) : undefined) || state.current.views.get(key);
    const previous: View | undefined = stored || (widget ? { top: 0, anchor: 'widget:' + widget, offset: 90 } : undefined);
    let frame = 0;
    const track = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (currentKey() === key) save(key);
      });
    };
    window.addEventListener('scroll', track, { passive: true, capture: true });
    if (!previous) return () => { window.removeEventListener('scroll', track, true); window.cancelAnimationFrame(frame); };

    const restore = () => {
      if (previous.today) {
        const day = todayDate();
        if (!day) return false;
        if (day !== previous.today) return true;
      }
      const found = previous.anchor && scrollAnchors().find(element => element.dataset.adminScrollAnchor === previous.anchor);
      if (found) {
        const scrollport = found.closest<HTMLElement>('.analytics-table-scroll');
        if (scrollport && previous.table) {
          const targetTop = scrollport.scrollTop + found.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - previous.table.offset;
          scrollport.scrollTo({ top: Number.isFinite(targetTop) ? targetTop : previous.table.top, left: previous.table.left, behavior: 'instant' });
        }
        const top = window.scrollY + found.getBoundingClientRect().top - (previous.offset ?? 90);
        if (document.documentElement.scrollHeight - window.innerHeight < top - 2) return false;
        window.scrollTo({ top, behavior: 'instant' });
        return true;
      }
      if (previous.anchor || document.documentElement.scrollHeight - window.innerHeight < previous.top) return false;
      window.scrollTo({ top: previous.top, behavior: 'instant' });
      return true;
    };
    pending.current = true;
    const finish = () => {
      pending.current = false;
      observer.disconnect();
    };
    const observer = new MutationObserver(() => {
      if (pending.current && restore()) finish();
    });
    const main = document.getElementById('admin-content');
    let restoreFrame = window.requestAnimationFrame(() => {
      if (pending.current && restore()) finish();
      else if (pending.current && main) observer.observe(main, { childList: true, subtree: true, characterData: true });
    });
    const cancel = () => { window.cancelAnimationFrame(restoreFrame); restoreFrame = 0; finish(); };
    const fallback = window.setTimeout(() => {
      if (!pending.current) return;
      if (!previous.today || todayDate() === previous.today) window.scrollTo({ top: previous.top, behavior: 'instant' });
      finish();
    }, 8000);
    window.addEventListener('wheel', cancel, { passive: true });
    window.addEventListener('touchmove', cancel, { passive: true });
    window.addEventListener('keydown', cancel);
    return () => {
      cancel();
      window.clearTimeout(fallback);
      window.removeEventListener('wheel', cancel);
      window.removeEventListener('touchmove', cancel);
      window.removeEventListener('keydown', cancel);
      window.removeEventListener('scroll', track, true);
      window.cancelAnimationFrame(frame);
    };
  }, [path, search, account, save, currentKey]);
  return save;
}
