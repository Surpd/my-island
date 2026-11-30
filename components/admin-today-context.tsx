'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

export type ComparisonMode = 'template' | 'revision' | 'calendar';
export type ChangeFilters = {type: string; className: string; group: string; teacher: string};
export const emptyChangeFilters: ChangeFilters = {type: '', className: '', group: '', teacher: ''};
export const todayRowLimit = 18;

type Disclosure = {open: boolean; limit: number};
type TodayView = {
  comparison?: ComparisonMode;
  filters?: ChangeFilters;
  disclosures?: Record<string, Disclosure>;
  schoolView?: boolean;
  draftPreview?: {id: string; base: string};
};
type TodayViews = {
  views: ReadonlyMap<string, TodayView>;
  update: (key: string, change: (view: TodayView) => TodayView) => void;
};
const Views = createContext<TodayViews | null>(null);
export const TodayViewScope = createContext('');

export function TodayViewsProvider({children}: {children: ReactNode}) {
  const [views, setViews] = useState<ReadonlyMap<string, TodayView>>(() => new Map());
  function update(key: string, change: (view: TodayView) => TodayView) {
    setViews(previous => {
      const next = new Map(previous);
      const view = change(next.get(key) || {});
      next.delete(key);
      next.set(key, view);
      const oldest = next.keys().next().value;
      if (next.size > 240 && oldest !== undefined) next.delete(oldest);
      return next;
    });
  }
  return <Views.Provider value={{views, update}}>{children}</Views.Provider>;
}

export function useTodayViews() {
  const value = useContext(Views);
  if (!value) throw new Error('Today views require an admin session');
  return value;
}

export function useTodayView() {
  const store = useTodayViews();
  const key = useContext(TodayViewScope);
  return {...store, key, view: store.views.get(key)};
}

export function widgetViewKey(day: string, instance: string) {
  return JSON.stringify(['widget', day, instance]);
}

export function operationsViewKey(day: string, view: string, todayReturn: string) {
  const params = new URLSearchParams(todayReturn.split('?')[1]);
  return JSON.stringify(['operations', day, view, params.get('day'), params.get('return_widget')]);
}
