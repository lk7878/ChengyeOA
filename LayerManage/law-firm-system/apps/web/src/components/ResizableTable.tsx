import { Table as AntTable, type TableProps } from 'antd';
import type { ColumnsType, ColumnType } from 'antd/es/table';
import { isValidElement, useRef, useState, type ReactNode, type PointerEvent, type KeyboardEvent } from 'react';
import { useAuthStore } from '@/stores/authStore';
import './resizable-table.css';

const MIN = 72, MAX = 1200;
const clamp = (value: number, min = MIN) => Math.max(min, Math.min(MAX, Math.round(value)));
type Widths = Record<string, number>;
function readWidths(key: string): Widths {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, width]) => typeof width === 'number' && Number.isFinite(width) && width >= MIN && width <= MAX));
  } catch { return {}; }
}
function columnKey<T>(column: ColumnType<T>, path: string) { return String(column.key ?? (Array.isArray(column.dataIndex) ? column.dataIndex.join('.') : column.dataIndex) ?? path); }
function schemaKey<T>(columns: ColumnsType<T>, prefix = ''): string {
  return columns.map((column, index) => 'children' in column ? schemaKey(column.children, `${prefix}${index}.`) : columnKey(column, `${prefix}${index}`)).join('|');
}

function firstVisibleColumn<T>(columns: ColumnsType<T>): ColumnType<T> | undefined {
  for (const column of columns) {
    if (column.hidden) continue;
    const leaf = 'children' in column ? firstVisibleColumn(column.children) : column;
    if (leaf) return leaf;
  }
}

/** Shared business table: compatible with AntD columns, selection, fixed columns and pagination. */
export default function ResizableTable<T extends object>(props: TableProps<T> & { columnWidthsKey?: string }) {
  const { columnWidthsKey, ...tableProps } = props;
  const account = useAuthStore(state => state.userInfo?.id);
  const key = `chengye:table-widths:v1:${columnWidthsKey || `${account ?? 'anonymous'}:${window.location.pathname}:${schemaKey(props.columns || [])}`}`;
  return <TableWithWidths<T> key={key} {...tableProps} storageKey={key} />;
}

// Row keys may contain business data. Keep per-record adjustments in memory only.
const rowHeight = (height: number) => Math.min(600, Math.max(28, Math.round(height)));
function RowGrip({ height, change }: { height?: number; change: (height?: number) => void }) {
  const drag = useRef<{ pointer: number; start: number; height: number } | null>(null);
  const measure = (node: HTMLElement) => node.closest('.ant-table-row')?.getBoundingClientRect().height || height || 40;
  return <span className="row-resize-handle" title="拖动或按上下键调整行高，双击或按 Home 恢复默认" role="slider"
    aria-label="调整本行高度" aria-orientation="vertical" aria-valuemin={28} aria-valuemax={600}
    aria-valuenow={height ?? 40} tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0) return;
      event.preventDefault(); event.stopPropagation();
      drag.current = { pointer: event.pointerId, start: event.clientY, height: measure(event.currentTarget) };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (!start || start.pointer !== event.pointerId) return;
      event.preventDefault(); event.stopPropagation();
      change(rowHeight(start.height + event.clientY - start.start));
    }}
    onPointerUp={() => { drag.current = null; }}
    onLostPointerCapture={() => { drag.current = null; }}
    onPointerCancel={() => { drag.current = null; }}
    onClick={event => event.stopPropagation()}
    onDoubleClick={event => { event.stopPropagation(); change(); }}
    onKeyDown={event => {
      if (!['ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
      event.stopPropagation(); event.preventDefault();
      change(event.key === 'Home' ? undefined : rowHeight(measure(event.currentTarget) + (event.key === 'ArrowDown' ? 8 : -8)));
    }}
  />;
}

function TableWithWidths<T extends object>({ storageKey, columns = [], scroll, className, ...props }: TableProps<T> & { storageKey: string; columnWidthsKey?: string }) {
  const [widths, setWidths] = useState<Widths>(() => readWidths(storageKey));
  const [heights, setHeights] = useState(() => new Map<React.Key, number>());
  const recordKey = (row: T, index?: number) => typeof props.rowKey === 'function'
    ? props.rowKey(row, index) : (row[(props.rowKey ?? 'key') as keyof T] as React.Key | undefined) ?? index;
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ key: string; startX: number; width: number; min: number; widths: Widths } | null>(null);
  const current = useRef(widths);
  const set = (next: Widths, persist: boolean) => {
    current.current = next; setWidths(next);
    if (persist) { try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Private/disabled storage does not disable resizing. */ } }
  };
  const reset = (key: string) => { const next = { ...current.current }; delete next[key]; set(next, true); };
  const finish = () => { if (drag.current) { set(current.current, true); drag.current = null; setDragging(false); } };
  const start = (event: PointerEvent<HTMLSpanElement>, key: string, width: number, min: number) => {
    if (event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    const measured = event.currentTarget.closest('th')?.getBoundingClientRect().width;
    drag.current = { key, startX: event.clientX, width: measured || width, min, widths: current.current };
    event.currentTarget.setPointerCapture?.(event.pointerId); setDragging(true);
  };
  const move = (event: PointerEvent<HTMLSpanElement>) => {
    if (!drag.current) return;
    event.preventDefault(); event.stopPropagation();
    const { key, startX, width, min, widths: initial } = drag.current;
    set({ ...initial, [key]: clamp(width + event.clientX - startX, min) }, false);
  };
  const keyboard = (event: KeyboardEvent<HTMLSpanElement>, key: string, width: number, min: number) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Home') reset(key);
    else set({ ...current.current, [key]: clamp(width + (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 1 : 10), min) }, true);
  };

  const first = firstVisibleColumn(columns);
  const decorate = (items: ColumnsType<T>, prefix = ''): ColumnsType<T> => items.map((column, index) => {
    if ('children' in column) return { ...column, children: decorate(column.children, `${prefix}${index}.`) };
    if (column.hidden) return column;
    const key = columnKey(column, `${prefix}${index}`);
    const min = clamp(column.minWidth ?? MIN);
    const preferredWidth = Object.hasOwn(widths, key) ? widths[key] : column.width;
    const width = clamp(typeof preferredWidth === 'number' ? preferredWidth : 180, min);
    const titleLabel = isValidElement<{ 'aria-label'?: string }>(column.title) ? column.title.props['aria-label'] : undefined;
    const label = typeof column.title === 'string' ? column.title : titleLabel ?? `第 ${index + 1}`;
    const title = (content: ReactNode) => <span className="resizable-column-title">{content}<span
      role="separator" aria-orientation="vertical" aria-label={`${label}列宽`} aria-valuemin={min} aria-valuemax={MAX} aria-valuenow={width}
      tabIndex={0} className="column-resize-handle" title="拖动调整列宽；双击恢复默认。左右键调整，Home 恢复。"
      onPointerDown={event => start(event, key, width, min)} onPointerMove={move}
      onPointerUp={event => { event.stopPropagation(); finish(); }} onPointerCancel={finish} onLostPointerCapture={finish}
      onClick={event => event.stopPropagation()} onDoubleClick={event => { event.stopPropagation(); reset(key); }}
      onKeyDown={event => keyboard(event, key, width, min)}
    /></span>;
    const originalTitle = column.title;
    const withGrip = column === first;
    const render: ColumnType<T>['render'] = (value, row, i) => {
      const content = column.render ? column.render(value, row, i) : value;
      const id = recordKey(row, i);
      if (id == null || (content && typeof content === 'object' && 'props' in content && !isValidElement(content))) return content;
      return <>{content}<RowGrip height={heights.get(id)} change={height => setHeights(previous => {
        const next = new Map(previous);
        if (height == null) next.delete(id); else next.set(id, height);
        return next;
      })} /></>;
    };
    return { ...column, width, ...(withGrip && { render }), title: typeof originalTitle === 'function' ? state => title(originalTitle(state)) : title(originalTitle),
      onHeaderCell: item => { const existing = column.onHeaderCell?.(item) || {}; return { ...existing, style: { ...existing.style, position: column.fixed ? 'sticky' : 'relative' } }; },
    };
  });
  // The decorator only attaches event handlers; refs are read when those events fire.
  // eslint-disable-next-line react-hooks/refs
  const adjustedColumns = decorate(columns);
  const sumWidths = (items: ColumnsType<T>): number => items.reduce((sum, column) => sum + (column.hidden ? 0 : 'children' in column ? sumWidths(column.children) : Number(column.width) || 0), 0);
  const total = sumWidths(adjustedColumns) + (props.rowSelection ? 48 : 0) + (props.expandable ? 48 : 0);
  return <AntTable<T> {...props} className={`resizable-table${dragging ? ' table-resizing' : ''}${className ? ` ${className}` : ''}`}
    onRow={(row, index) => {
      const original = props.onRow?.(row, index);
      const id = recordKey(row, index);
      const height = id == null ? undefined : heights.get(id);
      return height ? {
        ...original, className: [original?.className, 'row-height-adjusted'].filter(Boolean).join(' '),
        style: { ...original?.style, height },
      } : original ?? {};
    }}
    columns={adjustedColumns} tableLayout="fixed" scroll={{ ...scroll, x: total || scroll?.x }} />;
}
