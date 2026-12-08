import { fireEvent, render, screen, within } from '@testing-library/react';
import ExcelJS from 'exceljs';
import { expect, test } from 'vitest';
import { WorkbookGrid } from './SpreadsheetPreview';

test('workbook preview shows cached values and original row numbers with optional formulas and blank rows', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('测试工资表');
  sheet.addRows([['工号', '金额'], [6, { formula: '500+500', result: 1000 }, '隐藏列'], [7, { formula: '0', result: 0 }]]);
  sheet.getColumn('C').hidden = true;
  sheet.getRow(4).values = ['隐藏行'];
  sheet.getRow(4).hidden = true;
  sheet.getCell('A2').numFmt = '000';
  sheet.getCell('B2').numFmt = '#,##0.00';
  sheet.getCell('B8').value = { formula: 'B3' };
  render(<WorkbookGrid workbook={workbook} />);
  const table = screen.getByRole('table', { name: '测试工资表' });
  expect(within(table).getByText('006')).toBeInTheDocument();
  expect(within(table).getByText('1,000.00')).toBeInTheDocument();
  expect(within(table).getByText('0')).toBeInTheDocument();
  expect(within(table).queryByText('=500+500')).not.toBeInTheDocument();
  expect(within(table).queryByRole('rowheader', { name: '8' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: '显示空白行' }));
  expect(within(table).getByRole('rowheader', { name: '8' })).toBeInTheDocument();
  expect(within(table).queryByText('隐藏列')).not.toBeInTheDocument();
  expect(within(table).queryByText('隐藏行')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: '查看公式' }));
  expect(within(table).getByText('=500+500')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索工作表' }), { target: { value: '006' } });
  expect(within(table).getByRole('rowheader', { name: '2' })).toBeInTheDocument();
  expect(within(table).queryByRole('rowheader', { name: '8' })).not.toBeInTheDocument();
});

test('workbook editor keeps formulas read-only and marks cached results stale after editing', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('计算');
  sheet.addRow(['初始值', { formula: 'A1', result: 10 }]);
  render(<WorkbookGrid workbook={workbook} modified onChange={() => undefined} />);
  expect(screen.getByRole('textbox', { name: '计算 A1' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: '计算 B1' })).not.toBeInTheDocument();
  expect(screen.getByText('待重算')).toBeInTheDocument();
});

test('payroll preview keeps real rows and saved results while suppressing cached template rows', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('合成工资');
  sheet.addRow(['员工编号', '姓名', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资', '备注']);
  for (let row = 2; row <= 5; row++) {
    sheet.addRow([`00${row}`, '合成员工', 1000, 100, 0,
      { formula: `SUM(C${row}:E${row})`, result: 1100 }, 10, { formula: `F${row}-G${row}`, result: row === 2 ? 0 : 1090 }]);
  }
  for (let row = 6; row <= 25; row++) {
    sheet.getCell(`F${row}`).value = { formula: 'F3', result: 1100 };
    sheet.getCell(`G${row}`).value = 0;
    sheet.getCell(`H${row}`).value = { formula: 'H3', result: row === 6 ? 0 : undefined };
  }
  sheet.getCell('I26').value = '实际有备注';
  render(<WorkbookGrid workbook={workbook} payroll />);
  const table = screen.getByRole('table', { name: '合成工资' });
  expect(within(table).getByRole('columnheader', { name: '实发工资' })).toBeInTheDocument();
  const normal = within(table).getByRole('row', { name: /^3 / });
  expect(within(normal).getByText('1090', { exact: true })).toBeInTheDocument();
  expect(within(table).getByRole('rowheader', { name: '2' }).parentElement?.children.item(8)).toHaveTextContent('1090');
  for (let row = 6; row <= 25; row++)
    expect(within(table).queryByRole('rowheader', { name: String(row) })).not.toBeInTheDocument();
  expect(within(table).getByText('实际有备注')).toBeInTheDocument();
  expect(table).not.toHaveTextContent(/SUM|=F3|=H3/);
  expect(screen.queryByRole('checkbox', { name: '查看公式' })).not.toBeInTheDocument();
});

test('payroll preview shows only final totals and searches only displayed values', () => {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('工资核对');
  sheet.addRows([
    ['员工编号', '姓名', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资'],
    ['001', '甲', 1000, 840, 0, { formula: 'SUM(C2:E2)', result: 1000 }, 10, { formula: 'F2-G2', result: 990 }],
  ]);
  const before = JSON.stringify(sheet.model);
  render(<WorkbookGrid workbook={workbook} payroll />);
  expect(screen.getByText(/预览核算不改变原附件/)).toBeInTheDocument();
  const table = screen.getByRole('table', { name: '工资核对' });
  expect(within(table).getByText('1840', { exact: true })).toBeInTheDocument();
  expect(within(table).getByText('1830', { exact: true })).toBeInTheDocument();
  expect(table).not.toHaveTextContent(/原保存|核算|990/);
  fireEvent.change(screen.getByRole('textbox', { name: '搜索工作表' }), { target: { value: '1840' } });
  expect(screen.getByText('甲')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索工作表' }), { target: { value: '990' } });
  expect(screen.queryByText('甲')).not.toBeInTheDocument();
  expect(JSON.stringify(sheet.model)).toBe(before);
});

test('consistent payroll does not produce a warning and editing never displays reference amounts', () => {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('工资');
  sheet.addRows([
    ['员工编号', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资'],
    ['001', 1000, 840, 0, 1840, 10, 1830],
  ]);
  const { rerender } = render(<WorkbookGrid workbook={workbook} payroll />);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  sheet.getCell('E2').value = 1000;
  rerender(<WorkbookGrid workbook={workbook} payroll modified onChange={() => undefined} />);
  expect(screen.queryByText(/核算 1,840/)).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '工资 E2' })).toHaveValue('1000');
});
