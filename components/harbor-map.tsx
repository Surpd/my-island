'use client';

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { LucideIcon } from 'lucide-react';
import { buildingGeometry, worlds } from './harbor-worlds';
import { placeHarborLabels } from './harbor-labels';

export type HarborWorld = keyof typeof worlds;
export type HarborBuilding = 'schedule' | 'work' | 'results' | 'news' | 'profile' | 'homeroom';
export type HarborTheme = 'day' | 'night';
export type HarborLocation = { id: HarborBuilding; title: string; icon: LucideIcon; open: () => void };
type Layout = NonNullable<ReturnType<typeof placeHarborLabels>>;
type Frame = { width: number; height: number; side: number; chips: Partial<Record<HarborBuilding, { width: number; height: number }>> };
type Scene = { world: HarborWorld; theme: HarborTheme; requestSrc: string; src: string; width: number };
const visitZoom = 2.25;
export const travelTime = 320;
type Pose = { extent: number; x: number; y: number };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const standardWidth = 1254;
const sharpWidth = 1800;

export function harborWorldForClass(className: string | null | undefined): HarborWorld | null {
  const grade = Number(className?.trim().match(/^(?:класс\s+)?(5|6|7|8|9|10|11)(?!\d)(?:$|[\s.-]|[a-zа-яё])/i)?.[1]);
  if (grade >= 5 && grade <= 6) return 'junior';
  if (grade >= 7 && grade <= 9) return 'middle';
  if (grade === 10) return 'senior';
  if (grade === 11) return 'graduate';
  return null;
}

function imagePath(name: string, sharp: boolean) {
  return '/harbor/' + (sharp ? 'hd-' : '') + name + '.webp';
}

async function decodeImage(src: string) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image.naturalWidth;
}

export function HarborMap({
  world, theme, motionReduced, active, locked, onLighting, locations, onCancel,
}: {
  world: HarborWorld;
  theme: HarborTheme;
  motionReduced: boolean;
  active: HarborBuilding | null;
  locked: boolean;
  onLighting: (lighting: { theme: HarborTheme; pending: boolean; failed: boolean }) => void;
  locations: HarborLocation[];
  onCancel: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const camera = useRef<HTMLDivElement>(null);
  const labels = useRef<Partial<Record<HarborBuilding, HTMLButtonElement | null>>>({});
  const [frame, setFrame] = useState<Frame>({ width: 0, height: 0, side: 0, chips: {} });
  const size = frame.side;
  const painted = useRef<Pose | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [scene, setScene] = useState<Scene | null>(null);
  const [failure, setFailure] = useState('');
  const criteria = worlds[world];
  const geometry: Partial<Record<HarborBuilding, readonly [string, string]>> = buildingGeometry[world];
  const points: Partial<Record<HarborBuilding, readonly [number, number]>> = criteria.points;
  const sites: Partial<Record<HarborBuilding, string>> = criteria.sites;
  const pixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
  const sourceName = criteria[theme];
  const renderWidth = Math.max(size * visitZoom, frame.width, frame.height);
  const sharp = renderWidth * pixelRatio > standardWidth;
  const requestSrc = size ? imagePath(sourceName, sharp) : '';
  const current = scene?.world === world ? scene : null;
  const pending = !requestSrc || (current?.requestSrc !== requestSrc && failure !== requestSrc);
  const failed = Boolean(requestSrc && failure === requestSrc);
  useLayoutEffect(() => {
    onLighting({ theme: current?.theme || 'day', pending, failed });
  }, [current?.theme, pending, failed, onLighting]);

  useEffect(() => {
    if (!requestSrc || current?.requestSrc === requestSrc) return;
    let canceled = false;
    const prepare = async () => {
      const standard = imagePath(sourceName, false);
      for (const src of new Set([requestSrc, standard])) {
        const width = await decodeImage(src).catch(() => 0);
        if (canceled) return;
        if (!width) continue;
        setFailure('');
        setScene({ world, theme, src, requestSrc, width });
        return;
      }
      setFailure(requestSrc);
      if (current || theme === 'day') return;
      const src = imagePath(criteria.day, false);
      const width = await decodeImage(src).catch(() => 0);
      if (!canceled && width) setScene({ world, theme: 'day', src, requestSrc: src, width });
    };
    void prepare();
    return () => { canceled = true; };
  }, [world, theme, current, criteria.day, requestSrc, sourceName]);

  const locationIds = locations.map(item => item.id).join(' ');
  useLayoutEffect(() => {
    const map = camera.current;
    const parent = stage.current;
    if (!map || !parent) return;
    const ids = locationIds.split(' ') as HarborBuilding[];
    const measure = () => {
      const side = map.offsetWidth;
      const placements = ids.flatMap(id => {
        const chip = labels.current[id]?.firstElementChild as HTMLElement | undefined;
        const point = points[id];
        return chip && point ? [{ id, point, label: { width: chip.offsetWidth, height: chip.offsetHeight } }] : [];
      });
      setFrame({ width: parent.clientWidth, height: parent.clientHeight, side,
        chips: Object.fromEntries(placements.map(item => [item.id, item.label])) });
      setLayout(placeHarborLabels({ geometry, locations: placements, side, width: parent.clientWidth, height: parent.clientHeight }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(map);
    observer.observe(parent);
    for (const id of ids) {
      const chip = labels.current[id]?.firstElementChild;
      if (chip) observer.observe(chip);
    }
    measure();
    return () => observer.disconnect();
  }, [locationIds, geometry, points, active]);

  const point = active ? points[active] : null;
  const targetPolygon = active ? geometry[active]?.[0] : undefined;
  const chip = active ? frame.chips[active] : undefined;
  const width = frame.width, height = frame.height;
  const raster = current?.width || sharpWidth;
  useLayoutEffect(() => {
    const node = camera.current;
    if (!node || !size || !width || !height) return;
    const cover = Math.max(width, height);
    let target: Pose = { extent: size, x: (width - size) / 2, y: (height - size) / 2 };
    if (point && targetPolygon) {
      const vertices = targetPolygon.split(' ').map(pair => pair.split(',').map(Number));
      const bounds = (axis: number) => {
        const values = vertices.map(vertex => vertex[axis] / 100);
        return { min: Math.min(...values), max: Math.max(...values) };
      };
      const horizontal = bounds(0), vertical = bounds(1);
      // Keep some coastline. Widest facades can use up to 95% of the frame
      // when the usual margins would make the visit smaller than double size.
      const fit = (viewport: number, span: number) =>
        Math.min(viewport * .95 / span, Math.max(viewport * .88 / span, size * 2));
      const sharpExtent = raster / Math.min(pixelRatio, 2);
      const extent = Math.max(cover, Math.min(size * visitZoom, sharpExtent,
        fit(width, horizontal.max - horizontal.min), fit(height, vertical.max - vertical.min)));
      const focus = (viewport: number, anchor: number, center: number, limits: typeof horizontal) => {
        const origin = viewport * center - anchor / 100 * extent;
        const inset = Math.min(viewport * .025, 8);
        const framed = clamp(origin, inset - limits.min * extent, viewport - inset - limits.max * extent);
        return clamp(framed, viewport - extent, 0);
      };
      target = { extent, x: focus(width, point[0], .5, horizontal), y: focus(height, point[1], .47, vertical) };
    }
    const previous = painted.current || target;
    const start = performance.now();
    let tick = 0;
    const draw = (now: number) => {
      const t = motionReduced || previous === target ? 1 : clamp((now - start) / travelTime, 0, 1);
      // Overview labels use their final positions. Reveal them when the return
      // settles so a tap cannot chase a moving label on WebKit.
      node.toggleAttribute('data-returning', !point && t < 1);
      const ease = 1 - (1 - t) ** 3;
      const mix = (a: number, b: number) => a + (b - a) * ease;
      const side = Math.max(point ? cover : 0, mix(previous.extent, target.extent));
      const offset = (a: number, b: number, viewport: number) => point
        ? clamp(mix(a, b), viewport - side, 0) : mix(a, b);
      const x = offset(previous.x, target.x, width), y = offset(previous.y, target.y, height);
      node.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + side / size + ')';
      if (point) {
        const halfW = (chip?.width || 0) / 2 + 5, halfH = (chip?.height || 0) / 2 + 5;
        const centerX = clamp(x + point[0] * side / 100, halfW, width - halfW);
        const centerY = clamp(y + point[1] * side / 100 + halfH * 1.6, halfH, height - halfH);
        node.style.setProperty('--pin-x', (centerX - x) / side * 100 + '%');
        node.style.setProperty('--pin-y', (centerY - y) / side * 100 + '%');
        node.style.setProperty('--pin-scale', String(size / side));
      }
      painted.current = { extent: side, x, y };
      if (t < 1) tick = requestAnimationFrame(draw);
    };
    if (previous.extent === target.extent && previous.x === target.x && previous.y === target.y) draw(start + travelTime);
    else draw(start);
    return () => cancelAnimationFrame(tick);
  }, [width, height, size, point, targetPolygon, raster, pixelRatio, motionReduced, chip?.width, chip?.height]);
  return <div className="harbor-stage" ref={stage} data-selected={active || undefined} data-lighting-pending={pending || undefined} data-lighting-error={failed || undefined}>
    {!current ? <output className="harbor-map-status">{failed ? 'Карта недоступна. Разделы можно открыть через «Все места».' : 'Загружаем остров…'}</output> : null}
    <div className="harbor-camera" ref={camera}>
      {/* The approved WebPs already have DPR-specific variants and are decoded before the theme changes. */}
      {/* oxlint-disable-next-line next/no-img-element */}
      {current ? <img className="harbor-image" src={current.src} width={current.width} height={current.width} alt="" decoding="async" draggable={false} data-scene-world={world} data-image-theme={current.theme} /> : null}
      <div className="harbor-shimmer" aria-hidden="true" />
      <div className="harbor-buildings">
        <svg className="harbor-hit-map" viewBox="0 0 100 100" aria-hidden="true">
          {locations.map(({ id, open }) => <polygon key={id} points={geometry[id]?.[0]} className="harbor-hit" data-location={id}
            onClick={() => { labels.current[id]?.focus({ preventScroll: true }); open(); }} />)}
        </svg>
        <svg className="harbor-leaders" viewBox="0 0 100 100" aria-hidden="true">
          {locations.map(({ id }) => {
            const point = points[id], leader = layout?.[id]?.leader;
            return !active && point && leader ? <g key={id}><path d={'M' + point.join(' ') + 'L' + leader.join(' ')} /><circle cx={point[0]} cy={point[1]} r="1" /></g> : null;
          })}
        </svg>
        {locations.map(({ id, icon: Icon, title, open }) => {
          const point = points[id];
          if (!point) return null;
          const chosen = id === active;
          const style: CSSProperties = chosen ? { left: 'var(--pin-x)', top: 'var(--pin-y)', scale: 'var(--pin-scale)' }
            : { left: (layout?.[id]?.x ?? point[0]) + '%', top: (layout?.[id]?.y ?? point[1] + 7) + '%' };
          return <button type="button" key={id} data-selected={chosen || undefined} ref={node => { labels.current[id] = node; }} className="harbor-marker" data-location={id} aria-label={title} title={sites[id]}
            style={style} onClick={open}>
            <span><Icon size={14} aria-hidden="true" />{title}</span>
          </button>;
        })}
      </div>
    </div>
    {locked && active ? <button type="button" className="harbor-travel-back" onClick={onCancel}>← К острову</button> : null}
  </div>;
}
