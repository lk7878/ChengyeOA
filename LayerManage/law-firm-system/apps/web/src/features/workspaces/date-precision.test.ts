import {test,expect} from 'vitest';
import {dateText,editTime,precisionOf} from './date-precision';
test('Beijing year boundary and precision preserve hidden seconds and milliseconds',()=>{
  const raw='2026-12-31T16:02:37.432Z';
  expect(precisionOf(undefined,'intake.signedDate')).toBe('date');
  expect(dateText(raw,'date')).toBe('2027/01/01');
  expect(dateText(raw,'minute')).toBe('2027/01/01 00:02');
  expect(dateText(raw,'second')).toBe('2027/01/01 00:02:37');
  expect(dateText('2026-12-31','date')).toBe('2026/12/31');
  expect(editTime('2027-01-01',raw,'date')).toBe(raw);
  expect(editTime('2027-01-02',raw,'date')).toBe('2027-01-01T16:02:37.432Z');
  expect(editTime('2027-01-01T01:02',raw,'minute')).toBe('2026-12-31T17:02:37.432Z');
  expect(editTime('2027-01-01T00:02',raw,'second')).toBe('2026-12-31T16:02:00.432Z');
});
