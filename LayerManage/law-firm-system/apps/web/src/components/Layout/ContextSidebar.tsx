import { useEffect, useRef, useState, type ReactNode } from 'react';
import './context-sidebar.css';

const minimum = 168;
const maximum = (viewport: number) => Math.max(minimum, Math.min(420, Math.floor(viewport * 0.38)));

export default function ContextSidebar({ storageKey, children }: { storageKey: string; children: ReactNode }) {
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferred, setPreferred] = useState<number | undefined>(() => {
    try {
      const n = Number(localStorage.getItem(storageKey));
      if (Number.isInteger(n) && n >= minimum && n <= 420) return n;
    } catch { /* Resizing also works without storage. */ }
  });
  const drag = useRef<{ id: number; startX: number; initial: number; next: number } | null>(null);
  const max = maximum(viewport);
  const clamp = (n: number) => Math.max(minimum, Math.min(max, Math.round(n)));
  const width = clamp(preferred ?? (viewport <= 1100 ? 184 : 210));
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const save = (value?: number) => {
    setPreferred(value);
    try {
      if (value === undefined) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(value));
    } catch { /* Do not block navigation when storage is disabled. */ }
  };
  const finish = () => {
    const current = drag.current;
    drag.current = null;
    if (current) save(current.next);
  };
  return <>
    <aside className="unified-context" id="area-directory" style={{ width }}>{children}</aside>
    <div className="context-width-grip" role="separator" tabIndex={0} aria-controls="area-directory"
      aria-label="调整区域目录宽度" aria-orientation="vertical" aria-valuemin={minimum} aria-valuemax={max}
      aria-valuenow={width} title="拖动或按左右键调整目录宽度，双击或按 Home 恢复默认"
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.preventDefault();
        drag.current = { id: e.pointerId, startX: e.clientX, initial: width, next: width };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onPointerMove={e => {
        const current = drag.current;
        if (!current || current.id !== e.pointerId) return;
        current.next = clamp(current.initial + e.clientX - current.startX);
        setPreferred(current.next);
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onDoubleClick={() => save()}
      onKeyDown={e => {
        if (!['ArrowLeft','ArrowRight','Home'].includes(e.key)) return;
        e.preventDefault();
        save(e.key === 'Home' ? undefined : clamp(width + (e.key === 'ArrowRight' ? 16 : -16)));
      }}
    />
  </>;
}
