import { formatBusinessDate } from '@/utils/business-format';
import type { Field } from './types';

export const precisionLabels = { date: '年月日', minute: '年月日 时分', second: '年月日 时分秒' };
export type Precision = keyof typeof precisionLabels;
export const precisionOptions = (Object.keys(precisionLabels) as Precision[]).map(value => ({value,label:precisionLabels[value]}));
export const supportsPrecision = (type: string) => ['DATETIME','CREATED_AT','UPDATED_AT'].includes(type);
export function precisionOf(field?: Field, key = field?.options.businessKey): Precision {
  const opts = field?.options;
  if (field?.type === 'DATE') return 'date';
  if (opts?.hrPartialDate) return 'date';
  if (opts?.datePrecision) return opts.datePrecision;
  if (opts?.dateOnly || key === 'intake.signedDate' || ['领取日期','日期'].includes(opts?.inventoryKey || '')) return 'date';
  return 'minute';
}
export function beijingTime(raw: unknown) {
  const value = String(raw ?? '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value + 'T00:00:00';
  if (/^\d{4}-\d{2}-\d{2}[T ]\d\d:\d\d(:\d\d)?$/.test(value)) return value.replace(' ','T').padEnd(19,':00');
  return formatBusinessDate(value).replace(' ','T');
}
export function dateText(raw: unknown, precision: Precision) {
  return beijingTime(raw).slice(0, {date:10,minute:16,second:19}[precision]).replace('T',' ').replace(/-/g,'/');
}
// An edit to the visible part of an instant must not erase its hidden time or milliseconds.
export function editTime(input: string, previous: unknown, precision: Precision) {
  if (!input) return null;
  const old = previous ? beijingTime(previous) : '1970-01-01T00:00:00';
  const n = {date:10,minute:16,second:19}[precision];
  const next = input.replace(' ','T').slice(0,n).padEnd(n,':00') + old.slice(n);
  if (previous && old === next) return String(previous);
  const ms = String(previous ?? '').match(/\.\d{1,3}(?=Z|[+-]\d\d:\d\d$)/)?.[0] ?? '';
  return new Date(next + ms + '+08:00').toISOString();
}
