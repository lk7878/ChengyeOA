import type { Cell, CellValue, Workbook, Worksheet } from 'exceljs';

export async function readWorkbook(buffer: ArrayBuffer): Promise<Workbook> {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  if (!workbook.worksheets.length || workbook.worksheets.length > 30 || workbook.worksheets.some(sheet => sheet.rowCount > 5000 || sheet.columnCount > 100 || sheet.rowCount * sheet.columnCount > 100000))
    throw new Error('表格超出在线显示范围，请下载原件使用 Excel/WPS 查看');
  return workbook;
}

export function cellText(value: CellValue, modified = false): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value !== 'object') return String(value);
  if ('formula' in value || 'sharedFormula' in value) return '=' + ('formula' in value ? value.formula : value.sharedFormula) + (modified ? '（待重算）' : value.result !== undefined ? `（${String(value.result)}）` : '');
  if ('richText' in value) return value.richText.map(run => run.text).join('');
  if ('text' in value) return value.text;
  if ('error' in value) return value.error;
  return '';
}

export function displayedCell(cell: Cell, modified: boolean, showFormula = false, fallbackNumberFormat = '') {
  if (cell.formula && showFormula) return '=' + cell.formula;
  if (cell.formula && modified) return '待重算';
  const value = cell.formula ? cell.result : cell.value;
  const configuredFormat = cell.numFmt?.split(';')[0];
  const format = configuredFormat && configuredFormat !== 'General' ? configuredFormat : fallbackNumberFormat;
  if (typeof value === 'number') {
    if (/^0{2,}$/.test(format) && Number.isSafeInteger(value))
      return (value < 0 ? '-' : '') + String(Math.abs(value)).padStart(format.length, '0');
    if (/^(?:#,##)?0(?:\.[0#]{1,8})?%?$/.test(format)) {
      const decimals = format.split('.')[1]?.replace('%', '') ?? '';
      return new Intl.NumberFormat('zh-CN', {
        style: format.endsWith('%') ? 'percent' : 'decimal',
        useGrouping: format.includes(','),
        minimumFractionDigits: [...decimals].filter(char => char === '0').length,
        maximumFractionDigits: decimals.length,
      }).format(value);
    }
  }
  return cellText(value);
}

export function setCellText(sheet: Worksheet, row: number, column: number, text: string): void {
  const cell = sheet.getCell(row, column);
  if (cell.formula || cell.isMerged) throw new Error('公式或合并单元格请在 Excel/WPS 中修改');
  // Treat =/+/@ input as text so editing cannot introduce formulas.
  cell.value = text === '' ? null : /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : text;
}

export async function writeWorkbook(workbook: Workbook): Promise<Blob> {
  workbook.calcProperties.fullCalcOnLoad = true;
  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([new Uint8Array(buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
