export type HarborScrollAnchor = { id?: string; offset: number; top: number };

function harborRecords(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>('[data-harbor-record]')];
}

export function captureHarborScroll(container: HTMLElement): HarborScrollAnchor {
  const viewport = container.getBoundingClientRect();
  const header = container.querySelector<HTMLElement>('[data-harbor-scroll-header]');
  const visibleTop = Math.max(viewport.top, header?.getBoundingClientRect().bottom ?? viewport.top);
  const first = harborRecords(container).find(item => {
    const record = item.getBoundingClientRect();
    return record.height > 0 && record.bottom > visibleTop + 1 && record.top < viewport.bottom;
  });
  return { id: first?.dataset.harborRecord, offset: first ? first.getBoundingClientRect().top - viewport.top : 0, top: container.scrollTop };
}

export function restoreHarborScroll(container: HTMLElement, anchor: HarborScrollAnchor) {
  const target = anchor.id ? harborRecords(container).find(item => item.dataset.harborRecord === anchor.id) : undefined;
  if (anchor.id && !target) return false;
  const viewport = container.getBoundingClientRect();
  const targetTop = target ? container.scrollTop + target.getBoundingClientRect().top - viewport.top - anchor.offset : anchor.top;
  const maxTop = container.scrollHeight - container.clientHeight;
  if (maxTop < targetTop - 1 && !target) return false;
  container.scrollTop = Math.max(0, targetTop);
  return true;
}

export function readHarborScroll(key: string): HarborScrollAnchor | undefined {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) || 'null');
    if (!value || !Number.isFinite(value.offset) || !Number.isFinite(value.top) || value.top < 0) return undefined;
    return { id: typeof value.id === 'string' ? value.id : undefined, offset: value.offset, top: value.top };
  } catch {
    return undefined;
  }
}
