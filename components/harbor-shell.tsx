'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, List, Maximize2, Minimize2, X } from 'lucide-react';
import { HarborMap, travelTime, type HarborBuilding, type HarborLocation, type HarborTheme, type HarborWorld } from './harbor-map';
import { worlds } from './harbor-worlds';
import { captureHarborScroll, readHarborScroll, restoreHarborScroll, type HarborScrollAnchor } from './harbor-scroll';
import './harbor-fonts.css';
import './harbor.css';

type Lighting = 'auto' | HarborTheme;
type Preferences = { lighting: Lighting; reduceMotion: boolean; largeText: boolean };
type LightingState = { theme: HarborTheme; pending: boolean; failed: boolean };
const defaultPreferences: Preferences = { lighting: 'auto', reduceMotion: false, largeText: false };

function readPreferences(key: string): Preferences {
  try {
    const saved: Partial<Preferences> = JSON.parse(window.localStorage.getItem(key) || '{}');
    return {
      lighting: saved.lighting === 'day' || saved.lighting === 'night' ? saved.lighting : 'auto',
      reduceMotion: saved.reduceMotion === true,
      largeText: saved.largeText === true,
    };
  } catch {
    return defaultPreferences;
  }
}

function requestedLight(lighting: Lighting) {
  if (lighting !== 'auto') return lighting;
  const hour = new Date().getHours();
  return hour >= 20 || hour < 7 ? 'night' : 'day';
}

function useHarborViewport() {
  const [viewport, setViewport] = useState<number | null>(null);
  useEffect(() => {
    const update = () => setViewport(window.visualViewport?.height || window.innerHeight);
    update();
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
    };
  }, []);
  return viewport;
}

export type HarborLesson = { label: string; name: string; time?: string; place?: string; context?: string; detailKey?: string; date?: string };
export function HarborSettings({
  preferences, change, lighting, systemReduce,
}: {
  preferences: Preferences;
  change: (next: Preferences) => void;
  lighting: LightingState;
  systemReduce: boolean;
}) {
  return <div className="harbor-settings">
    <fieldset>
      <legend>Освещение</legend>
      {([{ value: 'day', title: 'День' }, { value: 'night', title: 'Ночь' }, { value: 'auto', title: 'Автоматически' }] as const).map(({ value, title }) => <label key={value}>
        <input type="radio" name="harbor-lighting" value={value} checked={preferences.lighting === value} onChange={() => change({ ...preferences, lighting: value })} />
        <span>{title}{value === 'auto' ? <small>Ночь с 20:00 до 07:00 по времени телефона</small> : null}</span>
      </label>)}
      {lighting.pending && lighting.theme !== requestedLight(preferences.lighting) ? <output>Загружаем освещение…</output> : null}
      {lighting.failed ? <output>Карта для выбранного освещения временно недоступна.</output> : null}
    </fieldset>
    <fieldset>
      <legend>Читаемость</legend>
      <label><input type="checkbox" checked={preferences.reduceMotion || systemReduce} disabled={systemReduce} onChange={event => change({ ...preferences, reduceMotion: event.target.checked })} /><span>Уменьшить движение{systemReduce ? <small>Включено в настройках устройства</small> : null}</span></label>
      <label><input type="checkbox" checked={preferences.largeText} onChange={event => change({ ...preferences, largeText: event.target.checked })} /><span>Крупный текст</span></label>
    </fieldset>
  </div>;
}

export function HarborShell({
  telegramChrome, world, identityKey, locations, active, title, level, expanded, roomKey, persistentScrollKey, settings, directory, activeDay, lead, following,
  nextLesson, roleControl, children, onDirectory, onBack, onClose, onToggle, onRetry, bookNotice,
}: {
  telegramChrome: boolean;
  world: HarborWorld | null;
  identityKey: string;
  locations: HarborLocation[];
  active: HarborBuilding | null;
  title: string;
  level: 'closed' | 'peek' | 'expanded' | 'detail';
  roomKey: string;
  persistentScrollKey?: string;
  settings: boolean;
  directory: boolean;
  activeDay: string;
  lead: HarborLesson;
  following: HarborLesson[];
  nextLesson: (lesson: HarborLesson) => void;
  roleControl?: ReactNode;
  children?: ReactNode;
  expanded: boolean;
  onDirectory: () => void;
  onBack: () => void;
  onClose: () => void;
  onToggle: () => void;
  onRetry?: () => void;
  bookNotice?: ReactNode;
}) {
  const key = 'my-island:harbor:preferences:' + identityKey;
  const [preferences, setPreferences] = useState(() => readPreferences(key));
  const [systemReduce, setSystemReduce] = useState(false);
  const [clock, setClock] = useState(() => requestedLight(preferences.lighting));
  const [lighting, setLighting] = useState<LightingState>({ theme: 'day', pending: true, failed: false });
  const [arrived, setArrived] = useState<HarborBuilding | null>(null);
  const [frozenTheme, setFrozenTheme] = useState<HarborTheme>('day');
  const area = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const scrollByRoute = useRef(new Map<string, HarborScrollAnchor>());
  const pendingRestore = useRef(false);
  const pointerPosition = useRef<{ roomKey: string; anchor: HarborScrollAnchor } | null>(null);
  const dragY = useRef<number | null>(null);
  const suppressClick = useRef(false);

  const viewport = useHarborViewport();
  const reduceMotion = systemReduce || preferences.reduceMotion;
  const inTravel = Boolean(world && active !== arrived && !reduceMotion);
  const shown = level !== 'closed';

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setSystemReduce(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const sync = () => setClock(requestedLight(preferences.lighting));
    sync();
    const timer = window.setInterval(sync, 15000);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', sync);
    };
  }, [preferences.lighting]);

  const changePreferences = (next: Preferences) => {
    setPreferences(next);
    try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { /* Settings still work for this visit. */ }
  };

  const commitLighting = useCallback((next: LightingState) => {
    setFrozenTheme(next.theme);
    setLighting(previous => previous.theme === next.theme && previous.pending === next.pending && previous.failed === next.failed ? previous : next);
  }, []);

  useLayoutEffect(() => {
    const timer = window.setTimeout(() => setArrived(active), !reduceMotion ? travelTime : 0);
    return () => window.clearTimeout(timer);
  }, [active, reduceMotion]);

  useLayoutEffect(() => {
    const dialog = sheet.current;
    if (!dialog) return;
    const wasFull = dialog.matches(':modal');
    if (dialog.open && (!shown || wasFull !== expanded)) dialog.close();
    if (shown && !dialog.open) {
      if (!trigger.current && document.activeElement instanceof HTMLElement) trigger.current = document.activeElement;
      if (expanded) dialog.showModal();
      else dialog.show();
    }
    if (level === 'closed' && trigger.current) {
      trigger.current.focus({ preventScroll: true });
      trigger.current = null;
    }
  }, [shown, level, expanded]);

  const storePosition = useCallback((anchor: HarborScrollAnchor) => {
    scrollByRoute.current.set(roomKey, anchor);
    if (persistentScrollKey) {
      try { window.sessionStorage.setItem(persistentScrollKey, JSON.stringify(anchor)); } catch { /* Keep this position in memory. */ }
    }
  }, [roomKey, persistentScrollKey]);

  const rememberPosition = () => {
    if (area.current && shown && !pendingRestore.current) storePosition(captureHarborScroll(area.current));
  };

  useLayoutEffect(() => {
    const container = area.current;
    if (!shown || !container) return;
    const previous = scrollByRoute.current.get(roomKey) || (persistentScrollKey && readHarborScroll(persistentScrollKey));
    heading.current?.focus({ preventScroll: true });
    if (!previous) {
      container.scrollTop = 0;
      return;
    }
    if (restoreHarborScroll(container, previous)) return;

    // A restored journal or assignment can load after the new room is mounted.
    container.scrollTop = previous.top;
    pendingRestore.current = true;
    const stop = () => {
      pendingRestore.current = false;
      mutations.disconnect();
      layout.disconnect();
      window.clearTimeout(fallback);
    };
    const restore = () => { if (pendingRestore.current && restoreHarborScroll(container, previous)) stop(); };
    const mutations = new MutationObserver(restore);
    const layout = new ResizeObserver(restore);
    mutations.observe(container, { childList: true, subtree: true });
    layout.observe(container);
    const fallback = window.setTimeout(() => {
      if (pendingRestore.current) container.scrollTop = previous.top;
      stop();
    }, 8000);
    container.addEventListener('wheel', stop, { passive: true });
    container.addEventListener('touchmove', stop, { passive: true });
    container.addEventListener('keydown', stop);
    return () => {
      stop();
      container.removeEventListener('wheel', stop);
      container.removeEventListener('touchmove', stop);
      container.removeEventListener('keydown', stop);
    };
  }, [shown, roomKey, expanded, persistentScrollKey]);

  function openLocation(location: HarborLocation) {
    if (!trigger.current && document.activeElement instanceof HTMLElement) trigger.current = document.activeElement;
    rememberPosition();
    setFrozenTheme(lighting.theme);
    location.open();
  }

  const areaStyle = { '--harbor-browser-height': viewport ? viewport + 'px' : undefined } as CSSProperties;
  const publishedTheme = world ? lighting.theme : clock;
  useEffect(() => {
    if (!telegramChrome) return;
    let timer: ReturnType<typeof setTimeout>;
    let detach = () => {};
    const connect = () => {
      const app = window.Telegram?.WebApp;
      if (!app) { timer = setTimeout(connect, 200); return; }
      const header = publishedTheme === 'night' ? '#131c30' : '#233750';
      const paper = publishedTheme === 'night' ? '#171c2c' : '#f7f3e8';
      const apply = (top: string, background: string, bottom: string) => {
        if (app.isVersionAtLeast?.('6.9')) app.setHeaderColor?.(top);
        if (app.isVersionAtLeast?.('6.1')) app.setBackgroundColor?.(background);
        if (app.isVersionAtLeast?.('7.10')) app.setBottomBarColor?.(bottom);
      };
      const previous = [app.headerColor || 'bg_color', app.backgroundColor || 'bg_color', app.bottomBarColor || 'bottom_bar_bg_color'] as const;
      const sync = () => apply(header, paper, paper);
      sync();
      const events = ['themeChanged', 'fullscreenChanged', 'activated'];
      events.forEach(event => app.onEvent?.(event, sync));
      detach = () => {
        events.forEach(event => app.offEvent?.(event, sync));
        apply(...previous);
      };
    };
    connect();
    return () => { clearTimeout(timer); detach(); };
  }, [publishedTheme, telegramChrome]);
  const detailBody = <span className="harbor-lesson-meta">{lead.time ? <time>{lead.time}</time> : null}{lead.place ? <span>{lead.place}</span> : null}</span>;
  return <div className="harbor" style={areaStyle} data-world={world || 'unmapped'} data-theme={publishedTheme} data-motion={reduceMotion ? 'reduce' : 'full'} data-text={preferences.largeText ? 'large' : undefined}>
    <main className="harbor-layout" data-workspace={shown || undefined}>
      <section className="harbor-map" aria-label="Интерактивный остров">
        {world ? <HarborMap world={world} theme={inTravel ? frozenTheme : clock} motionReduced={reduceMotion} active={directory || settings ? null : active} locked={inTravel} locations={locations.map(location => ({ ...location, open: () => openLocation(location) }))} onLighting={commitLighting} onCancel={onClose} /> :
          <div className="harbor-unmapped"><h1>Школьный класс не указан</h1><p>Карта появится, когда школа подтвердит класс. Ваш профиль и доступные разделы уже можно открыть.</p></div>}
      </section>
      {!shown && <aside className="harbor-daybook" aria-label="Учебный день">
        <div className="harbor-daybook-head"><h1>{activeDay}</h1><button type="button" onClick={onDirectory}><List size={17} aria-hidden="true" /> Все места</button></div>
        {roleControl ? <div className="harbor-role">{roleControl}</div> : null}
        <button type="button" className="harbor-lead" onClick={() => { setFrozenTheme(lighting.theme); nextLesson(lead); }}>
          <span className="harbor-lesson-label">{lead.label}</span>
          <strong>{lead.name}</strong>
          {detailBody}
          {lead.context ? <small className="harbor-lesson-context">{lead.context}</small> : null}
          <ArrowUpRight className="harbor-lesson-arrow" size={24} aria-hidden="true" />
        </button>
        {bookNotice}
        {onRetry ? <button type="button" className="harbor-retry" onClick={onRetry}>Повторить загрузку</button> : null}
        {following.length ? <section className="harbor-following" aria-label="Дальше по расписанию"><h2>Дальше по расписанию</h2><ol>
          {following.map((lesson, index) => <li key={lesson.detailKey || index}><button type="button" onClick={() => { setFrozenTheme(lighting.theme); nextLesson(lesson); }}><time>{lesson.time}</time><strong>{lesson.name}</strong><small>{lesson.place}</small></button></li>)}
        </ol></section> : null}
      </aside>}
    <dialog ref={sheet} className={'harbor-room context-sheet' + (expanded ? ' is-full' : ' is-partial') + (active === 'results' ? ' student-journal-sheet' : '')} aria-labelledby="harbor-room-title" data-expanded={expanded || undefined}
      onCancel={event => { event.preventDefault(); rememberPosition(); onBack(); }}>
      <header className="harbor-room-head">
        {!expanded && level === 'peek' && !directory
          ? <button type="button" aria-label="Все места" title="Все места" onClick={() => { rememberPosition(); onDirectory(); }}><List size={20} /></button>
          : <button type="button" aria-label="Назад" onClick={() => { rememberPosition(); onBack(); }}><ArrowLeft size={20} /></button>}
        <h2 ref={heading} tabIndex={-1} id="harbor-room-title">{title}</h2>
        {!settings && !directory && level !== 'detail' ? <button type="button" className="sheet-grabber" aria-controls="harbor-room-content" aria-expanded={expanded} aria-label={expanded ? 'Свернуть раздел' : 'Развернуть раздел'}
          onPointerDown={event => { dragY.current = event.clientY; suppressClick.current = false; event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerUp={event => {
            const dy = dragY.current === null ? 0 : event.clientY - dragY.current;
            if (Math.abs(dy) > 28) {
              suppressClick.current = true;
              if (expanded ? dy > 0 : dy < 0) { rememberPosition(); onToggle(); }
            }
          }}
          onClick={event => { if (!suppressClick.current || event.detail === 0) { rememberPosition(); onToggle(); } suppressClick.current = false; }}>
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          <span aria-hidden="true">{expanded ? 'Свернуть' : 'Развернуть'}</span>
        </button> : null}
        <button type="button" aria-label="Вернуться на остров" onClick={() => { rememberPosition(); onClose(); }}><X size={20} /></button>
      </header>
      <div ref={area} className="harbor-room-content" id="harbor-room-content" onScroll={rememberPosition}
        onPointerDownCapture={event => {
          pointerPosition.current = null;
          if (event.target instanceof Element && event.target.closest('button, a') && !pendingRestore.current) {
            pointerPosition.current = { roomKey, anchor: captureHarborScroll(event.currentTarget) };
          }
        }}
        onClickCapture={event => {
          const previous = pointerPosition.current;
          pointerPosition.current = null;
          if (event.detail !== 0 && previous?.roomKey === roomKey) storePosition(previous.anchor);
          else rememberPosition();
        }}>
        {directory ? <div className="harbor-directory">
          {locations.map(location => {
            const sites = world ? worlds[world].sites as Partial<Record<HarborBuilding, string>> : {};
            return <button key={location.id} type="button" onClick={() => openLocation(location)}><location.icon size={19} aria-hidden="true" /><span><strong>{location.title}</strong>{sites[location.id] ? <small>{sites[location.id]}</small> : null}</span><ChevronRight size={16} aria-hidden="true" /></button>;
          })}
        </div> : null}
        {settings ? <HarborSettings preferences={preferences} change={changePreferences} lighting={lighting} systemReduce={systemReduce} /> : null}
        {shown && !directory && !settings ? <section aria-label={title}>
          <div className="sheet-full">{children}</div>
        </section> : null}
      </div>
    </dialog>
    </main>
  </div>;
}
