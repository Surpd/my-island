'use client';

import { useCallback, useLayoutEffect, useRef } from 'react';

type View = { top: number; anchor?: string; offset?: number; table?: { top: number; left: number; offset: number } };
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

function saveView(): View {
  for (const element of scrollAnchors()) {
    const box = element.getBoundingClientRect();
    const scrollport = element.closest<HTMLElement>('.analytics-table-scroll');
    const tableBox = scrollport?.getBoundingClientRect();
    const top = Math.max(80, tableBox?.top ?? 0);
    const bottom = Math.min(window.innerHeight, tableBox?.bottom ?? window.innerHeight);
    if (box.height <= 0 || box.bottom <= top || box.top >= bottom) continue;
    return { top: window.scrollY, anchor: element.dataset.adminScrollAnchor, offset: box.top,
      table: scrollport && tableBox ? { top: scrollport.scrollTop, left: scrollport.scrollLeft, offset: box.top - tableBox.top } : undefined };
  }
  return { top: window.scrollY };
}

export function useAdminRouteScroll(path: string, search: string, account: string, currentKey: () => string) {
  const state = useRef<{ account: string; views: Map<string, View> }>({ account, views: new Map() });
  const pending = useRef(false);
  const save = useCallback((key: string) => {
    const current = state.current;
    if (key && !pending.current && current.account === account) {
      if (current.views.size >= 30 && !current.views.has(key)) current.views.delete(current.views.keys().next().value || '');
      current.views.set(key, saveView());
    }
  }, [account]);

  useLayoutEffect(() => {
    if (state.current.account !== account) state.current = { account, views: new Map() };
    const key = adminViewKey(path, search);
    if (!key || !account) return;
    const widget = new URLSearchParams(search).get('return_widget');
    const stored = state.current.views.get(key);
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
      const found = previous.anchor && scrollAnchors().find(element => element.dataset.adminScrollAnchor === previous.anchor);
      if (found) {
        const scrollport = found.closest<HTMLElement>('.analytics-table-scroll');
        if (scrollport && previous.table) {
          const targetTop = scrollport.scrollTop + found.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - previous.table.offset;
          scrollport.scrollTo({ top: Number.isFinite(targetTop) ? targetTop : previous.table.top, left: previous.table.left, behavior: 'instant' });
        }
        window.scrollTo({ top: window.scrollY + found.getBoundingClientRect().top - (previous.offset ?? 90), behavior: 'instant' });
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
      else if (pending.current && main) observer.observe(main, { childList: true, subtree: true });
    });
    const cancel = () => { window.cancelAnimationFrame(restoreFrame); restoreFrame = 0; finish(); };
    const fallback = window.setTimeout(() => {
      if (!pending.current) return;
      window.scrollTo({ top: previous.top, behavior: 'instant' });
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
