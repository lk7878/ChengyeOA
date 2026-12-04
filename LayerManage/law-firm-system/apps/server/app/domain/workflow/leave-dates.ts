import { empty, type FormField, type Values } from './schema';

export interface LeaveDateFields {
  start: string;
  end: string;
  days: string;
}

function fieldKey(fields: FormField[], type: FormField['type'], label: string) {
  const matches = fields.filter(field => field.type === type &&
    field.label.normalize('NFKC').replace(/\s/g, '') === label);
  return matches.length === 1 ? matches[0].key : undefined;
}

// The published leave form is a custom workflow. Its field keys can differ between installations.
export function leaveDateFields(fields: FormField[]): LeaveDateFields | undefined {
  if (!fieldKey(fields, 'select', '假期类型')) return;
  const start = fieldKey(fields, 'date', '开始时间');
  const end = fieldKey(fields, 'date', '结束时间');
  const days = fieldKey(fields, 'number', '请假时长(天)');
  if (start && end && days) return { start, end, days };
}

function calendarDay(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value) return timestamp;
}

export function leaveDateRange(fields: LeaveDateFields, values: Values): { days: number | null; error?: string } {
  const from = values[fields.start];
  const to = values[fields.end];
  if (empty(from) || empty(to)) return { days: null };
  const start = calendarDay(from);
  const end = calendarDay(to);
  if (start === undefined || end === undefined) return { days: null, error: '请选择有效的请假日期' };
  if (end < start) return { days: null, error: '结束时间不能早于开始时间' };
  return { days: (end - start) / 86_400_000 + 1 };
}
