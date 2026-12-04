import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { expect, test } from 'vitest';
import type { FormField, Values } from './api';
import WorkflowForm from './WorkflowForm';

const fields: FormField[] = [
  { key: 'kind', label: '假期类型', type: 'select', options: ['病假'], required: true },
  { key: 'from', label: '开始时间', type: 'date', required: true },
  { key: 'to', label: '结束时间', type: 'date', required: true },
  { key: 'days', label: '请假时长(天)', type: 'number', required: true },
];

function LeaveForm({ editable = fields.map(field => field.key) }: { editable?: string[] }) {
  const [values, setValues] = useState<Values>({ kind: '病假', from: '2026-12-10', to: '2026-12-10', days: 8 });
  return <WorkflowForm fields={fields} values={values} onChange={setValues} editable={editable} users={[]} />;
}

test('a same-day vacation counts as one and the end calendar prevents earlier dates', async () => {
  render(<LeaveForm />);
  const days = screen.getByRole('spinbutton', { name: '请假时长(天)' });
  expect(days).toBeDisabled();
  expect(days).toHaveValue('1');

  fireEvent.click(screen.getByLabelText('结束时间'));
  const earlier = await screen.findByTitle('2026-12-09');
  expect(earlier).toHaveClass('ant-picker-cell-disabled');
  const endCalendar = earlier.closest('.ant-picker-dropdown');
  fireEvent.click(screen.getByTitle('2026-12-12'));
  expect(days).toHaveValue('3');

  fireEvent.click(screen.getByLabelText('开始时间'));
  const activeDay = await waitFor(() => {
    const day = screen.getAllByTitle('2026-12-13').find(cell =>
      cell.closest('.ant-picker-dropdown') !== endCalendar,
    );
    expect(day).toBeDefined();
    return day!;
  });
  fireEvent.click(activeDay);
  expect(screen.getByRole('alert')).toHaveTextContent('结束时间不能早于开始时间');
  expect(days).toHaveValue('');
});

test('read-only historical leave retains its stored duration', () => {
  render(<LeaveForm editable={[]} />);
  expect(screen.getByRole('spinbutton', { name: '请假时长(天)' })).toHaveValue('8');
});
