import ExcelJS from 'exceljs';
import { expect, test } from 'vitest';
import { payrollPreviewCheck } from './payroll-sheet';

function fixture() {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('工资');
  sheet.addRows([
    ['员工编号', '姓名', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资'],
    ['001', '甲', 1000, 840, 0, { formula: 'SUM(C2:E2)', result: 1000 }, 10, { formula: 'F2-G2', result: 990 }],
    ['002', '乙', 1000, 2360, 0, { sharedFormula: 'F2', result: 1000 }, 0, { sharedFormula: 'H2', result: 1000 }],
    ['003', '丙', 1000, null, 0, { sharedFormula: 'F2', result: 1000 }, 0, { sharedFormula: 'H2', result: 1000 }],
    ['004', '丁', 1500, 800, 500, { sharedFormula: 'F2', result: 2000 }, 0, { sharedFormula: 'H2', result: 2000 }],
  ]);
  return { book, sheet };
}

test('compares shared formula caches with wage identities without changing source values', () => {
  const { sheet } = fixture();
  const before = JSON.stringify(sheet.model);
  const audit = payrollPreviewCheck(sheet);
  expect(audit.affectedRows).toBe(3);
  expect([...audit.differences]).toEqual([
    ['F2', '1,840.00'], ['H2', '1,830.00'],
    ['F3', '3,360.00'], ['H3', '3,360.00'],
    ['F5', '2,800.00'], ['H5', '2,800.00'],
  ]);
  expect(audit.uncheckedRows).toEqual([]);
  expect(JSON.stringify(sheet.model)).toBe(before);
});

test('preserves exact cents and negative adjustments', () => {
  const { sheet } = fixture();
  sheet.getCell('C2').value = 0.1;
  sheet.getCell('D2').value = -0.2;
  sheet.getCell('G2').value = 0.01;
  expect(payrollPreviewCheck(sheet).differences.get('F2')).toBe('-0.10');
  expect(payrollPreviewCheck(sheet).differences.get('H2')).toBe('-0.11');
});

test('does not trust stale formulas, text or invalid precision in wage inputs', () => {
  for (const invalid of [{ formula: '100+10', result: 100 }, '1000', 0.001, 1e13]) {
    const { sheet } = fixture();
    sheet.getCell('C2').value = invalid;
    const audit = payrollPreviewCheck(sheet);
    expect(audit.uncheckedRows).toContain(2);
    expect(audit.differences.has('F2')).toBe(false);
    expect(audit.differences.has('H2')).toBe(false);
  }
});

test('identifies missing cached results, skips template/hidden rows, and accepts net alias', () => {
  const { sheet } = fixture();
  sheet.getCell('H1').value = '实发合计';
  sheet.getCell('H2').value = { formula: 'F2-G2' };
  sheet.getRow(3).hidden = true;
  sheet.getCell('F20').value = { formula: 'F2', result: 1000 };
  const audit = payrollPreviewCheck(sheet);
  expect(audit.differences.get('H2')).toBe('1,830.00');
  expect(audit.affectedRows).toBe(2);
  expect(audit.differences.has('F20')).toBe(false);
});

test('ambiguous or missing headers never yield guessed reference amounts', () => {
  const { sheet } = fixture();
  sheet.getCell('I1').value = '基本工资';
  expect(payrollPreviewCheck(sheet).supported).toBe(false);
  sheet.getCell('I1').value = null;
  sheet.getCell('E1').value = '其他';
  expect(payrollPreviewCheck(sheet).differences.size).toBe(0);
});
