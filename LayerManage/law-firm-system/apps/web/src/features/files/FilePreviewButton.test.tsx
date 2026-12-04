import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import ExcelJS from 'exceljs';
import FilePreviewButton from './FilePreviewButton';
import { authenticatedFetch } from '../workspaces/api';

vi.mock('../workspaces/api', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

test.each([
  ['html', '<h1>文件内容</h1><form><input></form><img alt="外链" src="https://example.invalid/image.png">'],
  ['markdown', '# 文件内容\n\n|项目|数量|\n|---|---|\n|材料|2|'],
])('%s opens as a read-only document in an isolated frame', async (format, sample) => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(sample, { headers: { 'X-OA-Preview': format } }));
  render(<FilePreviewButton name="材料" url="/api/v1/workflows/files/one?instance=two" />);
  expect(authenticatedFetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTitle('在线预览'));
  const frame = await screen.findByTitle('材料');
  expect(authenticatedFetch).toHaveBeenCalledWith('/api/v1/workflows/files/one?instance=two&preview=1&presentation=sheet', expect.any(AbortSignal));
  expect(frame).toHaveAttribute('sandbox', '');
  expect(frame.getAttribute('srcdoc')).toContain('<h1>文件内容</h1>');
  expect(frame.getAttribute('srcdoc')).not.toContain('<form>');
  expect(frame.getAttribute('srcdoc')).not.toContain('https://example.invalid');
});
test('denied access opens an error without retrying through the administrator route', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(null, { status: 403 }));
  render(<FilePreviewButton name="授权材料" url="/api/v1/personal-files/one/versions/2/content" />);
  fireEvent.click(screen.getByTitle('在线预览'));
  expect(await screen.findByText(/当前账号没有阅读权限/)).toBeInTheDocument();
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
});

test('payroll file entry opens the original worksheet without formula or print controls', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('合成工资');
  sheet.addRows([['员工编号', '姓名', '实发工资'], ['001', '合成员工', { formula: '500+500', result: 1000 }]]);
  sheet.getCell('C6').value = { formula: 'C2', result: 1000 };
  const content = new Uint8Array(await workbook.xlsx.writeBuffer());
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(content, { headers: { 'X-OA-Preview': 'spreadsheet' } }));
  render(<FilePreviewButton payroll name="测试工资.xlsx" url="/api/v1/approval-files/file" />);
  fireEvent.click(screen.getByTitle('在线预览'));
  expect(await screen.findByText('1,000.00')).toBeInTheDocument();
  expect(screen.queryByText('=500+500')).not.toBeInTheDocument();
  expect(screen.queryByRole('rowheader', { name: '6' })).not.toBeInTheDocument();
  expect(screen.queryByText('打印版式')).not.toBeInTheDocument();
});
